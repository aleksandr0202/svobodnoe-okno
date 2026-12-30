/**
 * «Свободное Окно» — онлайн-запись в парикмахерскую через Google Apps Script.
 *
 * Владелец в админке (admin.html) открывает дни и время приёма.
 * Клиент на сайте (index.html) выбирает окошко, оставляет имя, телефон
 * и (по желанию) ник Telegram. Владельцу о новой записи приходит сообщение
 * от бота Telegram. Клиент на странице manage.html находит свою запись
 * по коду и телефону, переносит или отменяет её и подключает напоминания
 * в Telegram (бот пишет ему за день до визита).
 *
 * Листы таблицы:
 *   Bookings   — id, created, date, time, name, contact, telegram, tgchat, comment, status, reminded
 *   Exceptions — date, enabled, slots, note
 *
 * GET:  ?action=ping | schedule | busy | botinfo | admin&token=PIN
 * POST: {name, phone, telegram, date, time, comment}                — новая запись
 *       {action:'lookup', id, phone}                                — найти свою запись
 *       {action:'cancelByClient', id, phone}                        — отменить
 *       {action:'rescheduleByClient', id, phone, date, time}        — перенести
 *       {action:'saveExceptions'|'cancelBooking'|'restoreBooking', token, ...} — владелец
 *       Telegram-обновления (вебхук бота)                           — /start <код> подключает напоминания
 *
 * Таблица ищется так: ID из SETTINGS / Script properties → привязанная таблица
 * (если скрипт создан из таблицы: Расширения → Apps Script) → файл с именем
 * TABLE_NAME в Google Drive.
 *
 * Один раз после вставки: installReminders() (ежедневные напоминания)
 * и installWebhook() (если хотите, чтобы клиент подключал напоминания в Telegram).
 */

/* ═══════════════════ НАСТРОЙКИ ═══════════════════ */
const SETTINGS = {
  // ID таблицы — кусок адреса между /d/ и /edit
  SPREADSHEET_ID: '1SLgzJiWi9_pr_u1U2LoLb_cRO23VFyBv7vjjnKK6suI',

  // Имя файла таблицы в Google Drive — запасной вариант, если ID не сработал
  TABLE_NAME: 'Свободное окно',

  // Имя листа с записями; создастся сам с шапкой
  BOOKINGS_SHEET: 'Bookings',

  // Имя листа с открытыми датами; создастся сам
  EXCEPTIONS_SHEET: 'Exceptions',

  // ПИН владельца для admin.html
  ADMIN_TOKEN: 'PASTE_ADMIN_PIN',

  // Telegram: токен бота и chat_id владельца
  TELEGRAM_BOT_TOKEN: 'PASTE_BOT_TOKEN',
  TELEGRAM_CHAT_ID: 'PASTE_CHAT_ID',

  // Адрес сайта — из него строятся ссылки на manage.html
  SITE_URL: 'https://aleksandr0202.github.io/svobodnoe-okno/',

  // Часовой пояс, в котором записаны даты
  TIMEZONE: 'Europe/Moscow',

  // На сколько дней вперёд показывать даты (если владелец открыл дату дальше — горизонт растянется до неё)
  DAYS_AHEAD: 21,

  // Защита PIN от перебора: сколько неверных попыток подряд и на сколько минут блокировать
  PIN_MAX_FAILS: 5,
  PIN_BLOCK_MINUTES: 15
};

function prop_(name) {
  const v = PropertiesService.getScriptProperties().getProperty(name);
  return (v !== null && v !== '' && String(v).trim() !== '') ? v : SETTINGS[name];
}
function propNum_(name, fallback) {
  const v = Number(prop_(name));
  return isFinite(v) && v > 0 ? v : fallback;
}
function propBool_(name) {
  const v = prop_(name);
  if (typeof v === 'boolean') return v;
  const s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  return s === 'true' || s === 'да' || s === '1' || s === 'yes' || s === 'on';
}

/* Колонки листа записей. Старая таблица может быть шире — данные читаются по именам колонок. */
const HEADER = ['id', 'created', 'date', 'time', 'name', 'contact', 'telegram', 'tgchat', 'comment', 'status', 'reminded'];
const EXC_HEADER = ['date', 'enabled', 'slots', 'note'];

const STATUS_NEW = 'new';
const STATUS_CANCELLED = 'cancelled';

const PIN_FAILS_KEY = 'so_pin_fails';
const PIN_BLOCK_KEY = 'so_pin_block';

/* ═══════════════════ Вход по PIN ═══════════════════ */

function authError_(token) {
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const blockedUntil = Number(cache.get(PIN_BLOCK_KEY) || 0);
  if (blockedUntil > now) {
    const mins = Math.max(1, Math.ceil((blockedUntil - now) / 60000));
    return { error: 'AUTH_BLOCKED', message: 'Слишком много неверных попыток. Вход по PIN закрыт на ' + mins + ' мин.' };
  }
  if (checkAdmin_(token)) {
    cache.remove(PIN_FAILS_KEY);
    return null;
  }

  const max = Math.max(3, Math.floor(propNum_('PIN_MAX_FAILS', 5)));
  const blockMin = Math.max(1, Math.floor(propNum_('PIN_BLOCK_MINUTES', 15)));
  const fails = Number(cache.get(PIN_FAILS_KEY) || 0) + 1;

  if (fails >= max) {
    cache.remove(PIN_FAILS_KEY);
    cache.put(PIN_BLOCK_KEY, String(now + blockMin * 60000), blockMin * 60);
    return { error: 'AUTH_BLOCKED', message: 'Слишком много неверных попыток. Вход по PIN закрыт на ' + blockMin + ' мин.' };
  }
  cache.put(PIN_FAILS_KEY, String(fails), 900);
  return { error: 'AUTH', message: 'Неверный PIN. Осталось попыток: ' + (max - fails) };
}

function resetAdminBlock() {
  const cache = CacheService.getScriptCache();
  cache.remove(PIN_FAILS_KEY);
  cache.remove(PIN_BLOCK_KEY);
  Logger.log('Блокировка входа по PIN снята.');
}

function authFail_(authErr) {
  return out_({ ok: false, error: authErr.error, message: authErr.message });
}

/* ═══════════════════ Дата и время ═══════════════════ */

function isValidDateStr_(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const p = String(s).split('-');
  const y = Number(p[0]), m = Number(p[1]), d = Number(p[2]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isoToMs_(dateStr) {
  const p = String(dateStr).split('-');
  return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}
function addDaysIso_(dateStr, n) {
  const d = new Date(isoToMs_(dateStr) + n * 86400000);
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}
function diffDays_(fromStr, toStr) { return Math.round((isoToMs_(toStr) - isoToMs_(fromStr)) / 86400000); }
function todayStr_() { return Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyyy-MM-dd'); }
function nowHm_() { return Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'HH:mm'); }

function daysAhead_() {
  const n = Math.floor(propNum_('DAYS_AHEAD', 21));
  return Math.max(1, Math.min(366, n));
}
function horizonDays_(exceptions) {
  const today = todayStr_();
  let h = daysAhead_();
  Object.keys(exceptions || {}).forEach(function (d) {
    if (d >= today) {
      const n = diffDays_(today, d);
      if (n > h) h = n;
    }
  });
  return Math.min(366, h);
}

function parseSlots_(v) {
  let arr;
  if (Object.prototype.toString.call(v) === '[object Array]') arr = v;
  else if (v instanceof Date || typeof v === 'number') arr = [v];
  else arr = String(v === null || v === undefined ? '' : v).split(/[,;\s]+/);

  const out = [];
  const tz = prop_('TIMEZONE');

  function add(t) { if (out.indexOf(t) === -1) out.push(t); }

  arr.forEach(function (s) {
    /* Google Таблица сама превращает одиночное «09:00» в время (Date) или долю суток (Number):
       из-за этого слот терялся, и день, открытый на одно время, казался выходным.
       Понимаем и такие значения. */
    if (s instanceof Date) {
      add(Utilities.formatDate(s, tz, 'HH:mm'));
      return;
    }
    if (typeof s === 'number' && isFinite(s) && s >= 0 && s < 1) {
      const totalMin = Math.round(s * 24 * 60);
      add(('0' + Math.floor(totalMin / 60)).slice(-2) + ':' + ('0' + (totalMin % 60)).slice(-2));
      return;
    }
    const m = String(s).trim().match(/^(\d{1,2})[:.\-]?(\d{2})$/);
    if (!m) return;
    const h = Number(m[1]), mi = Number(m[2]);
    if (h > 23 || mi > 59) return;
    add(('0' + h).slice(-2) + ':' + ('0' + mi).slice(-2));
  });
  out.sort();
  return out;
}

/* Можно ли записаться на дату/время (без проверки занятости) */
function validateSlot_(date, time, exceptions) {
  const today = todayStr_();
  if (date < today) return { ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла — выберите другую' };
  if (diffDays_(today, date) > horizonDays_(exceptions)) {
    return { ok: false, error: 'DATE_FAR', message: 'На эту дату запись ещё не открыта — выберите дату поближе' };
  }
  if (date === today && time <= nowHm_()) {
    return { ok: false, error: 'TIME_PAST', message: 'Это время уже прошло — выберите другое' };
  }
  const day = schedFor_(date, exceptions);
  if (!day.on || !day.slots.length) {
    return { ok: false, error: 'DAY_CLOSED', message: 'В этот день мы не принимаем — выберите другую дату' };
  }
  if (day.slots.indexOf(time) === -1) {
    return { ok: false, error: 'TIME_CLOSED', message: 'На это время мы не работаем — выберите время из списка' };
  }
  return { ok: true };
}

function isSlotTaken_(rows, date, time, exceptId) {
  return rows.some(function (r) {
    return r.status !== STATUS_CANCELLED && r.date === date && r.time === time && r.id !== exceptId;
  });
}

/* Ник Telegram: '@nick', 'nick', 't.me/nick' → '@nick'; '' — пусто; null — некорректно */
function normalizeTelegram_(v) {
  let s = String(v === null || v === undefined ? '' : v).trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '').replace(/^@/, '').replace(/\/+$/, '');
  if (!/^[A-Za-z0-9_]{4,32}$/.test(s)) return null;
  return '@' + s;
}

/* ═══════════════════ doGet ═══════════════════ */

function doGet(e) {
  const p = (e && e.parameter) || {};
  const callback = /^[A-Za-z_$][A-Za-z0-9_$]{0,60}$/.test(p.callback || '') ? p.callback : '';

  try {
    const action = p.action || 'busy';

    if (action === 'ping') return out_({ ok: true, pong: true, time: nowIso_() }, callback);

    if (action === 'botinfo') {
      return out_({ ok: true, bot: botUsername_(), time: nowIso_() }, callback);
    }

    if (action === 'schedule') {
      const ex = readExceptions_();
      return out_({
        ok: true,
        exceptions: publicExceptions_(ex, todayStr_(), false),
        daysAhead: horizonDays_(ex),
        timezone: prop_('TIMEZONE'),
        time: nowIso_()
      }, callback);
    }

    if (action === 'busy') {
      const today = todayStr_();
      const rows = readBookings_();
      /* отдаём только сегодня и дальше — прошедшие записи не нужны и только раздувают ответ */
      const busy = rows
        .filter(function (r) { return r.status !== STATUS_CANCELLED; })
        .filter(function (r) { return r.date && r.time && r.date >= today; })
        .map(function (r) { return { date: r.date, time: r.time }; });
      return out_({ ok: true, busy: busy, timezone: prop_('TIMEZONE'), time: nowIso_() }, callback);
    }

    if (action === 'admin') {
      const authErr = authError_(p.token);
      if (authErr) return out_({ ok: false, error: authErr.error, message: authErr.message }, callback);

      const rows = readBookings_();
      rows.sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        if (a.time !== b.time) return a.time < b.time ? -1 : 1;
        return 0;
      });
      const ex = readExceptions_();
      return out_({
        ok: true,
        bookings: rows,
        exceptions: publicExceptions_(ex, '', true),
        daysAhead: horizonDays_(ex),
        timezone: prop_('TIMEZONE'),
        time: nowIso_()
      }, callback);
    }

    return out_({ ok: false, error: 'UNKNOWN_ACTION' }, callback);
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) }, callback);
  }
}

/* ═══════════════════ doPost ═══════════════════ */

function doPost(e) {
  const p = (e && e.parameter) || {};

  let data;
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    data = JSON.parse(raw);
  } catch (err) {
    return out_({ ok: false, error: 'BAD_JSON', message: 'Некорректный формат запроса' });
  }

  /* Тело должно быть объектом: null, строка или массив раньше роняли обработчик на data.action */
  if (!data || typeof data !== 'object' || Object.prototype.toString.call(data) === '[object Array]') {
    return out_({ ok: false, error: 'BAD_JSON', message: 'Некорректный формат запроса' });
  }

  /* Обновление от Telegram (вебхук бота) */
  if (data.update_id) {
    const secret = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET');
    if (secret && p.secret !== secret) return out_({ ok: true });
    return handleTelegramUpdate_(data);
  }

  const action = clean_(data.action);
  if (action === 'saveExceptions') return saveExceptionsRequest_(data);
  if (action === 'cancelBooking') return out_(setBookingStatus_(data, STATUS_CANCELLED));
  if (action === 'restoreBooking') return out_(setBookingStatus_(data, STATUS_NEW));
  if (action === 'lookup') return out_(clientLookup_(data));
  if (action === 'cancelByClient') return out_(cancelByClient_(data));
  if (action === 'rescheduleByClient') return out_(rescheduleByClient_(data));

  return out_(createBooking_(data));
}

/* Новая запись: {date, time, name, phone, telegram, comment} */
function createBooking_(data) {
  const name = clean_(data.name).slice(0, 80);
  const contact = clean_(data.phone || data.contact).slice(0, 60);
  const telegramRaw = clean_(data.telegram || data.tg).slice(0, 120);
  const telegram = normalizeTelegram_(telegramRaw);
  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);
  const comment = clean_(data.comment).slice(0, 300);

  const problems = [];
  if (name.length < 2) problems.push('name');
  if (!/^\d{10,15}$/.test(contact.replace(/\D/g, ''))) problems.push('phone');
  if (telegramRaw && telegram === null) problems.push('telegram');
  if (!isValidDateStr_(date)) problems.push('date');
  if (!/^\d{2}:\d{2}$/.test(time)) problems.push('time');
  if (problems.length) {
    return { ok: false, error: 'VALIDATION', fields: problems, message: 'Заполните обязательные поля' };
  }

  const exceptions = readExceptions_();
  const slotCheck = validateSlot_(date, time, exceptions);
  if (!slotCheck.ok) return slotCheck;

  const lock = LockService.getScriptLock();
  let locked = false;
  let result;
  let booking = null;

  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' };
    }

    const rows = readBookings_();
    if (isSlotTaken_(rows, date, time, null)) {
      return { ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже заняли — выберите другое' };
    }

    const id = 'B-' + Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyMMdd') + '-' +
      time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);

    booking = { id: id, date: date, time: time, name: name, contact: contact, telegram: telegram || '', tgchat: '', comment: comment };
    appendBooking_(booking);
    result = { ok: true, id: id, date: date, time: time };

  } catch (err) {
    result = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  /* Уведомление владельцу — уже без лока */
  if (booking) {
    try { notifyTelegram_(booking, 'new'); } catch (e1) {}
  }
  return result;
}

/* ── Клиент: найти свою запись по коду и телефону ── */

function samePhone_(a, b) {
  const da = String(a || '').replace(/\D/g, '');
  const db = String(b || '').replace(/\D/g, '');
  if (da.length < 10 || db.length < 10) return false;
  return da.slice(-10) === db.slice(-10);
}

function publicBooking_(b) {
  return {
    id: b.id, date: b.date, time: b.time, name: b.name,
    status: b.status, comment: b.comment,
    telegram: b.telegram || '',
    tgConnected: !!b.tgchat
  };
}

function clientLookup_(data) {
  const id = clean_(data.id).slice(0, 60);
  const phone = clean_(data.phone || data.contact);
  if (!id) return { ok: false, error: 'VALIDATION', fields: ['id'], message: 'Укажите код записи' };
  if (phone.replace(/\D/g, '').length < 10) {
    return { ok: false, error: 'VALIDATION', fields: ['phone'], message: 'Укажите телефон, на который записывались' };
  }
  const found = findBookingRow_(id);
  if (!found || !samePhone_(found.booking.contact, phone)) {
    return { ok: false, error: 'NOT_FOUND', message: 'Запись с таким кодом и телефоном не найдена' };
  }
  return {
    ok: true,
    booking: publicBooking_(found.booking),
    bot: botUsername_(),
    time: nowIso_()
  };
}

function cancelByClient_(data) {
  const id = clean_(data.id).slice(0, 60);
  const phone = clean_(data.phone || data.contact);

  const lock = LockService.getScriptLock();
  let locked = false;
  let res;
  let changed = null;

  try {
    locked = lock.tryLock(25000);
    if (!locked) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' };

    const found = findBookingRow_(id);
    if (!found || !samePhone_(found.booking.contact, phone)) {
      return { ok: false, error: 'NOT_FOUND', message: 'Запись с таким кодом и телефоном не найдена' };
    }
    const b = found.booking;
    if (b.status === STATUS_CANCELLED) {
      return { ok: true, already: true, booking: publicBooking_(b) };
    }
    if (b.date < todayStr_() || (b.date === todayStr_() && b.time <= nowHm_())) {
      return { ok: false, error: 'DATE_PAST', message: 'Запись уже прошла — отменить её нельзя' };
    }

    updateBookingFields_(b.id, { status: STATUS_CANCELLED, reminded: '' });
    changed = { id: b.id, date: b.date, time: b.time, name: b.name, contact: b.contact, telegram: b.telegram, tgchat: b.tgchat, comment: b.comment };
    res = { ok: true, booking: publicBooking_(Object.assign({}, b, { status: STATUS_CANCELLED })) };
  } catch (err) {
    res = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  if (changed) {
    try { notifyTelegram_(changed, 'cancelled'); } catch (e1) {}
    try { notifyClientTelegram_(changed, 'cancelled'); } catch (e2) {}
  }
  return res;
}

function rescheduleByClient_(data) {
  const id = clean_(data.id).slice(0, 60);
  const phone = clean_(data.phone || data.contact);
  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);

  if (!isValidDateStr_(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return { ok: false, error: 'VALIDATION', fields: ['date', 'time'], message: 'Выберите новый день и время' };
  }

  const exceptions = readExceptions_();
  const slotCheck = validateSlot_(date, time, exceptions);
  if (!slotCheck.ok) return slotCheck;

  const lock = LockService.getScriptLock();
  let locked = false;
  let res;
  let changed = null;
  let old = null;

  try {
    locked = lock.tryLock(25000);
    if (!locked) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' };

    const found = findBookingRow_(id);
    if (!found || !samePhone_(found.booking.contact, phone)) {
      return { ok: false, error: 'NOT_FOUND', message: 'Запись с таким кодом и телефоном не найдена' };
    }
    const b = found.booking;
    if (b.status === STATUS_CANCELLED) {
      return { ok: false, error: 'CANCELLED', message: 'Запись отменена — её нельзя перенести. Оформите новую запись.' };
    }
    if (b.date === date && b.time === time) {
      return { ok: true, booking: publicBooking_(b), unchanged: true };
    }
    if (b.date < todayStr_() || (b.date === todayStr_() && b.time <= nowHm_())) {
      return { ok: false, error: 'DATE_PAST', message: 'Запись уже прошла — перенести её нельзя' };
    }

    const rows = readBookings_();
    if (isSlotTaken_(rows, date, time, b.id)) {
      return { ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже занято — выберите другое время' };
    }

    old = { date: b.date, time: b.time };
    updateBookingFields_(b.id, { date: date, time: time, reminded: '' });
    changed = { id: b.id, date: date, time: time, name: b.name, contact: b.contact, telegram: b.telegram, tgchat: b.tgchat, comment: b.comment };
    res = { ok: true, booking: publicBooking_(Object.assign({}, b, { date: date, time: time })) };
  } catch (err) {
    res = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  if (changed) {
    try { notifyTelegram_(changed, 'moved', old); } catch (e1) {}
    try { notifyClientTelegram_(changed, 'moved', old); } catch (e2) {}
  }
  return res;
}

/* Особые даты (владелец): {action:'saveExceptions', token, from, to, mode:'closed'|'open'|'clear', slots, note} */
function saveExceptionsRequest_(data) {
  const authErr = authError_(data.token);
  if (authErr) return authFail_(authErr);

  const from = clean_(data.from).slice(0, 10);
  const to = clean_(data.to).slice(0, 10) || from;
  const mode = clean_(data.mode);
  const slots = parseSlots_(data.slots);
  const note = clean_(data.note).slice(0, 120);

  if (!isValidDateStr_(from) || !isValidDateStr_(to)) {
    return out_({ ok: false, error: 'DATE_BAD', message: 'Укажите даты в формате ГГГГ-ММ-ДД' });
  }
  if (to < from) return out_({ ok: false, error: 'DATE_BAD', message: 'Дата «по» раньше даты «с»' });
  if (diffDays_(from, to) > 366) return out_({ ok: false, error: 'DATE_BAD', message: 'Период длиннее года — выберите диапазон короче' });
  if (['closed', 'open', 'clear'].indexOf(mode) === -1) return out_({ ok: false, error: 'VALIDATION', message: 'Неизвестное действие' });
  if (mode === 'open' && !slots.length) {
    return out_({ ok: false, error: 'VALIDATION', message: 'Впишите время для открытия (например 10:00, 11:30)' });
  }

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });

    const map = readExceptions_();
    let changed = 0;
    for (let d = from; d <= to; d = addDaysIso_(d, 1)) {
      if (mode === 'clear') {
        if (map[d]) { delete map[d]; changed++; }
      } else {
        map[d] = { on: mode === 'open', slots: mode === 'open' ? slots : [], note: note };
        changed++;
      }
    }
    writeExceptions_(map);

    return out_({
      ok: true, changed: changed,
      exceptions: publicExceptions_(map, todayStr_(), true),
      daysAhead: horizonDays_(map),
      time: nowIso_()
    });
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* Отмена и возврат записи владельцем: {action:'cancelBooking'|'restoreBooking', token, id} */
function setBookingStatus_(data, status) {
  const authErr = authError_(data.token);
  if (authErr) return { ok: false, error: authErr.error, message: authErr.message };

  const id = clean_(data.id).slice(0, 60);
  if (!id) return { ok: false, error: 'VALIDATION', message: 'Не указан код записи' };

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' };

    const found = findBookingRow_(id);
    if (!found) return { ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' };
    const b = found.booking;

    if (status === STATUS_NEW && b.status === STATUS_CANCELLED) {
      const rows = readBookings_();
      if (isSlotTaken_(rows, b.date, b.time, b.id)) {
        return { ok: false, error: 'SLOT_BUSY', message: 'Окошко уже занято другой записью — вернуть нельзя' };
      }
    }

    /* при возврате записи сбрасываем отметку о напоминании — иначе оно не придёт заново */
    const patch = { status: status };
    if (status === STATUS_NEW) patch.reminded = '';
    updateBookingFields_(id, patch);

    return { ok: true, id: id, status: status, time: nowIso_() };
  } catch (err) {
    return { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* ═══════════════════ Telegram ═══════════════════ */

function tgToken_() {
  const t = String(prop_('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!t || t.indexOf('PASTE_') === 0) return '';
  return t;
}
function tgOwnerChat_() {
  const c = String(prop_('TELEGRAM_CHAT_ID') || '').trim();
  if (!c || c.indexOf('PASTE_') === 0) return '';
  return c;
}

function tgApi_(method) {
  const token = tgToken_();
  if (!token) return null;
  try {
    const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method, { muteHttpExceptions: true });
    const data = JSON.parse(res.getContentText());
    return data && data.ok ? data.result : null;
  } catch (e) {
    return null;
  }
}

function botUsername_() {
  const me = tgApi_('getMe');
  return (me && me.username) ? String(me.username) : '';
}

/* Отправка сообщения. true — только если Telegram ответил ok */
function tgSend_(chatId, text) {
  const token = tgToken_();
  if (!token || !chatId) return false;
  try {
    const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ chat_id: String(chatId), text: text, parse_mode: 'HTML' }),
      muteHttpExceptions: true
    });
    const data = JSON.parse(res.getContentText());
    return !!(data && data.ok);
  } catch (e) {
    return false;
  }
}

/* Сообщение владельцу о новой записи / отмене / переносе / напоминании */
function notifyTelegram_(b, kind, old) {
  const chatId = tgOwnerChat_();
  if (!chatId || !tgToken_()) return false;

  let title = 'Новая запись';
  if (kind === 'cancelled') title = 'Клиент отменил запись';
  if (kind === 'moved') title = 'Клиент перенёс запись';
  if (kind === 'reminder') title = 'Напоминание: запись завтра';

  const lines = [
    '<b>' + title + '</b>',
    'Дата: ' + escHtml_(b.date) + ' в ' + escHtml_(b.time),
    'Клиент: ' + escHtml_(b.name),
    'Контакт: ' + escHtml_(b.contact)
  ];
  if (kind === 'moved' && old) lines.push('Было: ' + escHtml_(old.date) + ' в ' + escHtml_(old.time));
  if (b.telegram) lines.push('Telegram: ' + escHtml_(b.telegram) + (b.tgchat ? ' ✅ напоминания' : ''));
  if (b.comment) lines.push('Комментарий: ' + escHtml_(b.comment));
  lines.push('Код: ' + escHtml_(b.id));

  return tgSend_(chatId, lines.join('\n'));
}

/* Сообщение клиенту в Telegram — только если он подключил напоминания (/start <код>) */
function notifyClientTelegram_(b, kind, old) {
  if (!b || !b.tgchat) return false;

  const lines = [];
  if (kind === 'cancelled') {
    lines.push('Ваша запись на ' + escHtml_(b.date) + ' в ' + escHtml_(b.time) + ' отменена.');
    lines.push('Код записи: ' + escHtml_(b.id));
    lines.push('Если хотите записаться снова — выберите другое время на сайте.');
  } else if (kind === 'moved') {
    lines.push('Ваша запись перенесена.');
    if (old) lines.push('Было: ' + escHtml_(old.date) + ' в ' + escHtml_(old.time));
    lines.push('Стало: ' + escHtml_(b.date) + ' в ' + escHtml_(b.time));
    lines.push('Код записи: ' + escHtml_(b.id));
  } else if (kind === 'reminder') {
    lines.push('<b>Напоминание</b>');
    lines.push('Вы записаны на ' + escHtml_(b.date) + ' в ' + escHtml_(b.time) + '.');
    lines.push('Код записи: ' + escHtml_(b.id));
    if (b.comment) lines.push('Комментарий: ' + escHtml_(b.comment));
    lines.push('Если не сможете прийти — отмените или перенесите запись на странице «Моя запись».');
  } else {
    return false;
  }

  return tgSend_(b.tgchat, lines.join('\n'));
}

/**
 * Обновления от Telegram (вебхук).
 * /start <код записи> — подключает напоминания клиента; /start без кода — присылает chat_id (для настройки).
 * /stop — отключает напоминания для этого чата.
 */
function handleTelegramUpdate_(update) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat || !msg.text) return out_({ ok: true });

  const chatId = String(msg.chat.id);
  const text = String(msg.text).trim();
  const parts = text.split(/\s+/).filter(Boolean);
  const cmd = (parts[0] || '').replace(/@\S+$/, '').toLowerCase();
  const arg = parts[1] || '';

  if (cmd === '/start') {
    if (!arg) {
      tgSend_(chatId, 'Здравствуйте! Это бот «Свободное Окно».\n\nВаш chat_id: <code>' + escHtml_(chatId) + '</code>\n\n' +
        'Чтобы подключить напоминания о записи, откройте страницу «Моя запись» на сайте и нажмите там кнопку «Подключить напоминания».');
      return out_({ ok: true });
    }
    const found = findBookingRow_(arg);
    if (!found) {
      tgSend_(chatId, 'Запись с кодом ' + escHtml_(arg) + ' не найдена. Проверьте код на странице «Моя запись».');
      return out_({ ok: true });
    }
    const b = found.booking;
    if (b.status === STATUS_CANCELLED) {
      tgSend_(chatId, 'Эта запись отменена. Если хотите записаться снова — выберите время на сайте.');
      return out_({ ok: true });
    }
    const nickname = msg.from && msg.from.username ? '@' + msg.from.username : '';
    const patch = { tgchat: chatId };
    if (!b.telegram && nickname) patch.telegram = nickname;
    updateBookingFields_(b.id, patch);
    tgSend_(chatId, 'Готово — напоминания подключены.\n\nЗапись: ' + escHtml_(b.date) + ' в ' + escHtml_(b.time) + '.\n' +
      'Код: ' + escHtml_(b.id) + '\n\nЗа день до визита я пришлю напоминание.');
    return out_({ ok: true });
  }

  if (cmd === '/stop') {
    const rows = readBookings_().filter(function (r) { return String(r.tgchat) === chatId; });
    rows.forEach(function (r) { updateBookingFields_(r.id, { tgchat: '' }); });
    tgSend_(chatId, 'Напоминания отключены. Чтобы включить снова — нажмите кнопку «Подключить напоминания» на странице «Моя запись».');
    return out_({ ok: true });
  }

  tgSend_(chatId, 'Не понял команду. Откройте страницу «Моя запись» на сайте — там можно подключить напоминания.');
  return out_({ ok: true });
}

/** Один раз запустить: вебхук бота, чтобы клиент мог подключать напоминания командой /start <код>. */
function installWebhook() {
  const token = tgToken_();
  if (!token) { Logger.log('Не задан TELEGRAM_BOT_TOKEN'); return; }
  const url = ScriptApp.getService().getUrl() + '?secret=' + webhookSecret_(true);
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/setWebhook', {
    method: 'post',
    payload: { url: url, allowed_updates: JSON.stringify(['message']) },
    muteHttpExceptions: true
  });
  Logger.log(res.getContentText());
}

function removeWebhook() {
  const token = tgToken_();
  if (!token) return;
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/deleteWebhook', { muteHttpExceptions: true });
  Logger.log(res.getContentText());
}

function webhookSecret_(createIfMissing) {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty('WEBHOOK_SECRET');
  if (!s && createIfMissing) {
    s = Utilities.getUuid().replace(/-/g, '').slice(0, 24);
    props.setProperty('WEBHOOK_SECRET', s);
  }
  return s || '';
}

/* ═══════════════════ Таблица: как её найти ═══════════════════ */

/**
 * Открывает таблицу. Порядок поиска:
 *   1) SPREADSHEET_ID из Script properties / SETTINGS;
 *   2) таблица, к которой привязан скрипт (Расширения → Apps Script) — ID не нужен вовсе;
 *   3) файл TABLE_NAME на Google Drive (берётся первая таблица с таким именем).
 * Если ничего не найдено — понятная ошибка вместо «Illegal spreadsheet id».
 */
function openSs_() {
  const id = String(prop_('SPREADSHEET_ID') || '').trim();
  const tried = [];

  if (id && id.indexOf('PASTE_') !== 0) {
    try {
      return SpreadsheetApp.openById(id);
    } catch (e) {
      tried.push('ID «' + id + '»: ' + (e && e.message || e));
    }
  } else {
    tried.push('SPREADSHEET_ID не заполнен');
  }

  /* Привязанный скрипт: getActiveSpreadsheet() работает, если скрипт создан из таблицы */
  try {
    const active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active;
    tried.push('привязанной таблицы нет');
  } catch (e2) {
    tried.push('привязанной таблицы нет');
  }

  /* Запасной вариант — та же таблица по имени файла */
  const name = String(prop_('TABLE_NAME') || '').trim();
  if (name) {
    try {
      const files = DriveApp.getFilesByName(name);
      while (files.hasNext()) {
        const f = files.next();
        if (f.getMimeType() === MimeType.GOOGLE_SHEETS) {
          return SpreadsheetApp.open(f);
        }
      }
      tried.push('файл «' + name + '» в Google Drive не найден');
    } catch (e3) {
      tried.push('поиск по имени: ' + (e3 && e3.message || e3));
    }
  }

  throw new Error('Не удалось открыть таблицу. ' + tried.join('; ') +
    '. Откройте таблицу → Расширения → Apps Script (скрипт сам найдёт её) или впишите ID из адреса.');
}

function exceptionsSheet_() {
  const ss = openSs_();
  const name = prop_('EXCEPTIONS_SHEET') || 'Exceptions';
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(EXC_HEADER);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, EXC_HEADER.length).setFontWeight('bold');
  }
  return sh;
}

function readExceptions_() {
  const sh = exceptionsSheet_();
  const last = sh.getLastRow();
  const map = {};
  if (last < 2) return map;

  const tz = prop_('TIMEZONE');
  const values = sh.getRange(2, 1, last - 1, EXC_HEADER.length).getValues();
  values.forEach(function (r) {
    const date = r[0] instanceof Date ? Utilities.formatDate(r[0], tz, 'yyyy-MM-dd') : String(r[0] || '').trim().slice(0, 10);
    if (!isValidDateStr_(date)) return;
    const flag = r[1];
    const on = flag === true || String(flag).toLowerCase() === 'true' || String(flag).toLowerCase() === 'да' || String(flag) === '1';
    map[date] = { on: on, slots: on ? parseSlots_(r[2]) : [], note: String(r[3] || '').trim() };
  });
  return map;
}

function writeExceptions_(map) {
  const sh = exceptionsSheet_();
  const dates = Object.keys(map).sort();
  const rows = dates.map(function (d) {
    const e = map[d];
    return [d, !!e.on, e.on ? parseSlots_(e.slots).join(', ') : '', String(e.note || '').slice(0, 120)];
  });
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, EXC_HEADER.length).clearContent();
  if (rows.length) {
    /* столбец slots — текстом: иначе одиночное «09:00» Таблица превращает во время (Date),
       и при чтении слот теряется */
    sh.getRange(2, 3, rows.length, 1).setNumberFormat('@');
    sh.getRange(2, 1, rows.length, EXC_HEADER.length).setValues(rows);
  }
}

function publicExceptions_(map, fromDate, withNote) {
  const out = [];
  Object.keys(map).sort().forEach(function (d) {
    if (fromDate && d < fromDate) return;
    const e = map[d];
    const item = { date: d, on: !!e.on, slots: (e.slots || []).slice() };
    if (withNote) item.note = e.note || '';
    out.push(item);
  });
  return out;
}

function schedFor_(dateStr, exceptions) {
  const ex = exceptions && exceptions[dateStr];
  if (ex) return { on: !!ex.on, slots: ex.on ? (ex.slots || []).slice() : [] };
  return { on: false, slots: [] };
}

/* ═══════════════════ Таблица записей ═══════════════════ */

function getBookingsSheet_() {
  const ss = openSs_();
  const name = prop_('BOOKINGS_SHEET') || 'Bookings';
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADER);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEADER.length).setFontWeight('bold');
  } else {
    ensureColumns_(sh, ['telegram', 'tgchat', 'reminded']);
  }
  return sh;
}

/* Дописывает недостающие колонки в шапку (для старых таблиц) */
function ensureColumns_(sh, names) {
  const last = Math.max(sh.getLastColumn(), 1);
  const hdr = sh.getRange(1, 1, 1, last).getValues()[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  const add = names.filter(function (n) { return hdr.indexOf(n) === -1; });
  if (!add.length) return;
  sh.getRange(1, last + 1, 1, add.length).setValues([add]);
}

function sheetHeader_(sh) {
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const row = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  return row.map(function (h) { return String(h || '').trim().toLowerCase(); });
}

function appendBooking_(b) {
  const sh = getBookingsSheet_();
  const hdr = sheetHeader_(sh);
  const row = new Array(hdr.length).fill('');
  const values = {
    id: b.id,
    created: new Date(),
    date: b.date,
    time: b.time,
    name: b.name,
    contact: b.contact,
    telegram: b.telegram || '',
    tgchat: b.tgchat || '',
    comment: b.comment || '',
    status: STATUS_NEW,
    reminded: ''
  };
  for (let i = 0; i < hdr.length; i++) {
    const k = hdr[i];
    if (Object.prototype.hasOwnProperty.call(values, k)) row[i] = values[k];
  }
  sh.appendRow(row);
}

function rowToBooking_(r, idx, tz) {
  function pick(name) { const i = idx[name]; return (i === undefined) ? '' : r[i]; }
  const created = pick('created');
  const d = pick('date');
  const t = pick('time');
  return {
    id: String(pick('id') || ''),
    created: created instanceof Date ? Utilities.formatDate(created, tz, 'yyyy-MM-dd HH:mm') : String(created || ''),
    date: d instanceof Date ? Utilities.formatDate(d, tz, 'yyyy-MM-dd') : String(d || '').trim(),
    time: t instanceof Date ? Utilities.formatDate(t, tz, 'HH:mm') : String(t || '').trim().slice(0, 5),
    name: String(pick('name') || '').trim(),
    contact: String(pick('contact') || '').trim(),
    telegram: String(pick('telegram') || '').trim(),
    tgchat: String(pick('tgchat') || '').trim(),
    comment: String(pick('comment') || '').trim(),
    status: String(pick('status') || STATUS_NEW).trim(),
    reminded: String(pick('reminded') || '').trim()
  };
}

function readBookings_() {
  const sh = getBookingsSheet_();
  const last = sh.getLastRow();
  if (last < 2) return [];

  const hdr = sheetHeader_(sh);
  const idx = {};
  hdr.forEach(function (h, i) { if (h && !(h in idx)) idx[h] = i; });
  const values = sh.getRange(2, 1, last - 1, Math.max(hdr.length, 1)).getValues();
  const tz = prop_('TIMEZONE');

  return values.map(function (r) { return rowToBooking_(r, idx, tz); })
    .filter(function (r) { return r.id || r.date; });
}

/* Находит строку записи по коду */
function findBookingRow_(id) {
  const sh = getBookingsSheet_();
  const last = sh.getLastRow();
  if (last < 2) return null;

  const hdr = sheetHeader_(sh);
  const idx = {};
  hdr.forEach(function (h, i) { if (h && !(h in idx)) idx[h] = i; });
  if (idx['id'] === undefined) return null;

  const values = sh.getRange(2, 1, last - 1, Math.max(hdr.length, 1)).getValues();
  const tz = prop_('TIMEZONE');
  const needle = String(id).trim().toLowerCase();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][idx['id']]).trim().toLowerCase() === needle) {
      return { sheet: sh, rowIndex: i + 2, header: hdr, booking: rowToBooking_(values[i], idx, tz) };
    }
  }
  return null;
}

/* Меняет поля записи по именам колонок: updateBookingFields_('B-…', {status:'cancelled'}) */
function updateBookingFields_(id, patch) {
  const found = findBookingRow_(id);
  if (!found) return false;
  const sh = found.sheet, hdr = found.header;
  Object.keys(patch).forEach(function (k) {
    const i = hdr.indexOf(k);
    if (i !== -1) sh.getRange(found.rowIndex, i + 1).setValue(patch[k]);
  });
  return true;
}

/* ═══════════════════ Напоминания (триггер) ═══════════════════ */

/**
 * Рассылает напоминания на завтра: клиенту в Telegram (если подключил)
 * и владельцу в Telegram. Запускается триггером раз в день (installReminders),
 * либо вручную кнопкой Run.
 */
function sendReminders() {
  const tomorrow = addDaysIso_(todayStr_(), 1);
  const rows = readBookings_();
  let sentClient = 0, sentOwner = 0;

  rows.forEach(function (b) {
    if (b.status === STATUS_CANCELLED) return;
    if (b.date !== tomorrow) return;
    if (b.reminded === 'sent') return;

    /* отмечаем «отправлено», только если сообщение действительно ушло:
       иначе при следующем запуске триггера напоминание попробует уйти снова */
    let sent = false;
    if (b.tgchat) {
      try { if (notifyClientTelegram_(b, 'reminder')) { sentClient++; sent = true; } } catch (e1) {}
    }
    try { if (notifyTelegram_(b, 'reminder')) { sentOwner++; sent = true; } } catch (e2) {}
    if (sent) updateBookingFields_(b.id, { reminded: 'sent' });
  });

  Logger.log('Напоминаний на ' + tomorrow + ': клиентам — ' + sentClient + ', владельцу — ' + sentOwner);
  return sentClient;
}

/** Один раз запустить в редакторе: включает ежедневную проверку напоминаний (~10:00). */
function installReminders() {
  removeReminders();
  ScriptApp.newTrigger('sendReminders').timeBased().everyDays(1).atHour(10).create();
  ScriptApp.newTrigger('sendReminders').timeBased().everyDays(1).atHour(18).create();
  Logger.log('Напоминания включены: каждый день около 10:00 и 18:00.');
}

function removeReminders() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendReminders') { ScriptApp.deleteTrigger(t); n++; }
  });
  Logger.log('Удалено триггеров напоминаний: ' + n);
}

/* ═══════════════════ Служебное ═══════════════════ */

function escHtml_(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function checkAdmin_(token) {
  const real = prop_('ADMIN_TOKEN');
  if (!real || String(real).indexOf('PASTE_') === 0) return false;
  if (!token) return false;
  return String(token) === String(real);
}

function out_(obj, callback) {
  const json = JSON.stringify(obj);
  if (callback) {
    return ContentService.createTextOutput(callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function clean_(v) {
  return String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
}

function nowIso_() {
  return Utilities.formatDate(new Date(), prop_('TIMEZONE'), "yyyy-MM-dd'T'HH:mm:ss");
}

/* ═══════════════════ Проверка после вставки ═══════════════════ */
/**
 * Запустите эту функцию один раз в редакторе Apps Script (кнопка Run):
 * покажет, какая таблица найдена, колонки, бота, триггеры и открытые даты.
 */
function testSetup() {
  const ss = openSs_();
  Logger.log('Таблица найдена: «' + ss.getName() + '»');
  Logger.log('ID таблицы: ' + ss.getId());
  Logger.log('ID из настроек: ' + prop_('SPREADSHEET_ID'));

  const sh = getBookingsSheet_();
  Logger.log('Лист записей: ' + sh.getName() + ', строк: ' + sh.getLastRow());
  Logger.log('Колонки: ' + sheetHeader_(sh).join(', '));
  Logger.log('ADMIN_TOKEN заполнен: ' + (!!prop_('ADMIN_TOKEN') && String(prop_('ADMIN_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('Telegram: токен ' + (tgToken_() ? 'задан' : 'НЕ задан') + ', chat владельца ' + (tgOwnerChat_() ? 'задан' : 'НЕ задан') + ', бот @' + (botUsername_() || '—'));

  const hook = tgToken_() ? tgApi_('getWebhookInfo') : null;
  Logger.log('Вебхук бота: ' + (tgToken_() ? String((hook && hook.url) || 'не установлен (запустите installWebhook)') : '—'));

  let triggers = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'sendReminders') triggers++; });
  Logger.log('Триггер напоминаний: ' + (triggers ? 'включён (' + triggers + ')' : 'не установлен (запустите installReminders)') + '.');

  const ex = readExceptions_();
  const dates = Object.keys(ex).sort().filter(function (d) { return d >= todayStr_(); });
  Logger.log('Открытых дат: ' + dates.length);
  dates.slice(0, 20).forEach(function (d) {
    Logger.log(d + ': ' + (ex[d].on ? ex[d].slots.join(', ') : 'выходной'));
  });
  Logger.log('Если дат нет — откройте дни в админке (admin.html): на сайте до этого записи не будет.');
}
