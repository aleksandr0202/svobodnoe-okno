/**
 * «Свободное Окно» — онлайн-запись в парикмахерскую через Google Apps Script.
 *
 * Владелец в админке (admin.html) открывает дни и время приёма.
 * Клиент на сайте (index.html) выбирает окошко, оставляет имя, телефон
 * и (по желанию) email. Владельцу приходит уведомление в Telegram,
 * клиенту — письмо с кодом записи и ссылкой на manage.html, где запись
 * можно перенести или отменить.
 *
 * Листы таблицы:
 *   Bookings   — id, created, date, time, name, contact, email, comment, status, reminded
 *   Exceptions — date, enabled, slots, note
 *
 * GET:  ?action=ping | schedule | busy | admin&token=PIN
 * POST: {name, phone, email, date, time, comment}                 — новая запись
 *       {action:'lookup', id, phone}                               — найти свою запись
 *       {action:'cancelByClient', id, phone}                       — отменить
 *       {action:'rescheduleByClient', id, phone, date, time}       — перенести
 *       {action:'saveExceptions'|'cancelBooking'|'restoreBooking', token, ...} — владелец
 *
 * Напоминания: функции sendReminders() и installReminders() — запустить один раз.
 */

/* ═══════════════════ НАСТРОЙКИ ═══════════════════ */
const SETTINGS = {
  // ID таблицы — кусок адреса между /d/ и /edit
  SPREADSHEET_ID: '1SLgzJIWi9_pr_u1U2LoLb_cRO23VFyBv7vjjnKK6suI',

  // Имя листа с записями; создастся сам с шапкой
  BOOKINGS_SHEET: 'Bookings',

  // Имя листа с открытыми датами; создастся сам
  EXCEPTIONS_SHEET: 'Exceptions',

  // ПИН владельца для admin.html
  ADMIN_TOKEN: 'PASTE_ADMIN_PIN',

  // Telegram: токен бота и chat_id владельца
  TELEGRAM_BOT_TOKEN: 'PASTE_BOT_TOKEN',
  TELEGRAM_CHAT_ID: 'PASTE_CHAT_ID',

  // Почта владельца (дублирует уведомление, если SEND_EMAIL = true)
  OWNER_EMAIL: 'PASTE_OWNER_EMAIL',
  SEND_EMAIL: false,

  // Адрес сайта — из него строятся ссылки в письмах клиенту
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
const HEADER = ['id', 'created', 'date', 'time', 'name', 'contact', 'email', 'comment', 'status', 'reminded'];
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
  else arr = String(v === null || v === undefined ? '' : v).split(/[,;\s]+/);
  const out = [];
  arr.forEach(function (s) {
    const m = String(s).trim().match(/^(\d{1,2})[:.\-]?(\d{2})$/);
    if (!m) return;
    const h = Number(m[1]), mi = Number(m[2]);
    if (h > 23 || mi > 59) return;
    const t = ('0' + h).slice(-2) + ':' + ('0' + mi).slice(-2);
    if (out.indexOf(t) === -1) out.push(t);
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

/* ═══════════════════ doGet ═══════════════════ */

function doGet(e) {
  const p = (e && e.parameter) || {};
  const callback = /^[A-Za-z_$][A-Za-z0-9_$]{0,60}$/.test(p.callback || '') ? p.callback : '';

  try {
    const action = p.action || 'busy';

    if (action === 'ping') return out_({ ok: true, pong: true, time: nowIso_() }, callback);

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
      const rows = readBookings_();
      const busy = rows
        .filter(function (r) { return r.status !== STATUS_CANCELLED; })
        .filter(function (r) { return r.date && r.time; })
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
  let data;
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    data = JSON.parse(raw);
  } catch (err) {
    return out_({ ok: false, error: 'BAD_JSON', message: 'Некорректный формат запроса' });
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

/* Новая запись: {date, time, name, phone, email, comment} */
function createBooking_(data) {
  const name = clean_(data.name).slice(0, 80);
  const contact = clean_(data.phone || data.contact).slice(0, 60);
  const email = clean_(data.email).slice(0, 120);
  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);
  const comment = clean_(data.comment).slice(0, 300);

  const problems = [];
  if (name.length < 2) problems.push('name');
  if (!/^\d{10,15}$/.test(contact.replace(/\D/g, ''))) problems.push('phone');
  if (!isValidDateStr_(date)) problems.push('date');
  if (!/^\d{2}:\d{2}$/.test(time)) problems.push('time');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) problems.push('email');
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

    booking = { id: id, date: date, time: time, name: name, contact: contact, email: email, comment: comment };
    appendBooking_(booking);
    result = { ok: true, id: id, date: date, time: time, emailSent: false };

  } catch (err) {
    result = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  /* Уведомления — уже без лока */
  if (booking) {
    try { notifyTelegram_(booking, 'new'); } catch (e1) {}
    try { notifyOwnerEmail_(booking); } catch (e2) {}
    try { result.emailSent = !!notifyClientEmail_(booking, 'created'); } catch (e3) {}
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
    status: b.status, comment: b.comment, email: b.email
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
  return { ok: true, booking: publicBooking_(found.booking), time: nowIso_() };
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
    changed = { id: b.id, date: b.date, time: b.time, name: b.name, contact: b.contact, email: b.email, comment: b.comment };
    res = { ok: true, booking: publicBooking_(Object.assign({}, b, { status: STATUS_CANCELLED })) };
  } catch (err) {
    res = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  if (changed) {
    try { notifyTelegram_(changed, 'cancelled'); } catch (e1) {}
    try { notifyClientEmail_(changed, 'cancelled'); } catch (e2) {}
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

    const rows = readBookings_();
    if (isSlotTaken_(rows, date, time, b.id)) {
      return { ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже занято — выберите другое время' };
    }

    old = { date: b.date, time: b.time };
    updateBookingFields_(b.id, { date: date, time: time, reminded: '' });
    changed = { id: b.id, date: date, time: time, name: b.name, contact: b.contact, email: b.email, comment: b.comment };
    res = { ok: true, booking: publicBooking_(Object.assign({}, b, { date: date, time: time })) };
  } catch (err) {
    res = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  if (changed) {
    try { notifyTelegram_(changed, 'moved', old); } catch (e1) {}
    try { notifyClientEmail_(changed, 'moved', old); } catch (e2) {}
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

    updateBookingFields_(id, { status: status });
    return { ok: true, id: id, status: status, time: nowIso_() };
  } catch (err) {
    return { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* ═══════════════════ Открытые даты ═══════════════════ */

function openSs_() {
  const id = prop_('SPREADSHEET_ID');
  if (!id || String(id).indexOf('PASTE_') === 0) throw new Error('SPREADSHEET_ID не заполнен');
  return SpreadsheetApp.openById(id);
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
  if (rows.length) sh.getRange(2, 1, rows.length, EXC_HEADER.length).setValues(rows);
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
    ensureColumns_(sh, ['email', 'reminded']);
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
    email: b.email || '',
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
    email: String(pick('email') || '').trim(),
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

/* ═══════════════════ Уведомления ═══════════════════ */

function siteUrl_() {
  const u = String(prop_('SITE_URL') || '').trim();
  if (!u || u.indexOf('PASTE_') === 0) return '';
  return u.charAt(u.length - 1) === '/' ? u : u + '/';
}

function notifyTelegram_(b, kind, old) {
  const token = prop_('TELEGRAM_BOT_TOKEN');
  const chatId = prop_('TELEGRAM_CHAT_ID');
  if (!token || !chatId) return;
  if (String(token).indexOf('PASTE_') === 0 || String(chatId).indexOf('PASTE_') === 0) return;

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
  if (b.comment) lines.push('Комментарий: ' + escHtml_(b.comment));
  if (b.email) lines.push('Почта: ' + escHtml_(b.email));
  lines.push('Код: ' + escHtml_(b.id));

  UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ chat_id: chatId, text: lines.join('\n'), parse_mode: 'HTML' }),
    muteHttpExceptions: true
  });
}

function notifyOwnerEmail_(b) {
  if (!propBool_('SEND_EMAIL')) return;
  const to = prop_('OWNER_EMAIL');
  if (!to || String(to).indexOf('PASTE_') === 0) return;
  MailApp.sendEmail({
    to: to,
    subject: 'Новая запись: ' + b.date + ' ' + b.time,
    body: [
      'Имя: ' + b.name,
      'Контакт: ' + b.contact,
      b.email ? 'Почта: ' + b.email : '',
      'Дата и время: ' + b.date + ' ' + b.time,
      b.comment ? 'Комментарий: ' + b.comment : '',
      'Код записи: ' + b.id
    ].filter(Boolean).join('\n')
  });
}

/* Письмо клиенту: подтверждение, отмена, перенос, напоминание */
function notifyClientEmail_(b, kind, old) {
  const to = String(b.email || '').trim();
  if (!to) return false;

  const site = siteUrl_();
  const manage = site ? site + 'manage.html?id=' + encodeURIComponent(b.id) : '';
  const when = b.date + ' в ' + b.time;

  let subject, lines;
  if (kind === 'created') {
    subject = 'Вы записаны: ' + when;
    lines = [
      'Здравствуйте, ' + b.name + '!',
      '',
      'Ваша запись принята: ' + when + '.',
      'Код записи: ' + b.id,
      '',
      'Если планы изменятся, запись можно перенести или отменить:',
      manage ? manage : '(ссылка на страницу управления)',
      'Понадобятся код записи и телефон, на который записывались.',
      '',
      'За день до визита мы пришлём напоминание.'
    ];
  } else if (kind === 'cancelled') {
    subject = 'Запись отменена: ' + when;
    lines = [
      'Здравствуйте, ' + b.name + '!',
      '',
      'Запись на ' + when + ' отменена. Окошко снова свободно.',
      'Код записи: ' + b.id,
      '',
      'Если хотите записаться снова — выберите другое время на сайте:',
      site
    ];
  } else if (kind === 'moved') {
    subject = 'Запись перенесена: ' + when;
    lines = [
      'Здравствуйте, ' + b.name + '!',
      '',
      'Запись перенесена: было ' + (old ? (old.date + ' в ' + old.time) : '—') + ', стало ' + when + '.',
      'Код записи: ' + b.id,
      '',
      'Перенести или отменить запись снова:',
      manage
    ];
  } else if (kind === 'reminder') {
    subject = 'Напоминание: вы записаны на ' + when;
    lines = [
      'Здравствуйте, ' + b.name + '!',
      '',
      'Напоминаем о записи: ' + when + '.',
      'Код записи: ' + b.id,
      '',
      'Если не сможете прийти — отмените или перенесите запись:',
      manage
    ];
  } else {
    return false;
  }

  lines.push('', '— Свободное Окно');
  MailApp.sendEmail({ to: to, subject: subject, body: lines.join('\n') });
  return true;
}

/* ═══════════════════ Напоминания (триггер) ═══════════════════ */

/**
 * Рассылает напоминания на завтра: клиенту на почту и владельцу в Telegram.
 * Запускается триггером раз в день (см. installReminders), либо вручную кнопкой Run.
 */
function sendReminders() {
  const tomorrow = addDaysIso_(todayStr_(), 1);
  const rows = readBookings_();
  let sent = 0;

  rows.forEach(function (b) {
    if (b.status === STATUS_CANCELLED) return;
    if (b.date !== tomorrow) return;
    if (b.reminded === 'sent') return;

    try { notifyClientEmail_(b, 'reminder'); } catch (e1) {}
    try { notifyTelegram_(b, 'reminder'); } catch (e2) {}
    updateBookingFields_(b.id, { reminded: 'sent' });
    sent++;
  });

  Logger.log('Напоминаний отправлено: ' + sent + ' (на ' + tomorrow + ')');
  return sent;
}

/** Один раз запустить в редакторе: включает ежедневную проверку напоминаний (~10:00). */
function installReminders() {
  removeReminders();
  ScriptApp.newTrigger('sendReminders').timeBased().everyDays(1).atHour(10).create();
  Logger.log('Напоминания включены: каждый день около 10:00.');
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
      .setMimeType(ContentService.MimeType JAVASCRIPT_TYPO_GUARD);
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
function testSetup() {
  const sh = getBookingsSheet_();
  Logger.log('Таблица доступна, строк: ' + sh.getLastRow() + ' (ожидается 1 — только шапка)');
  Logger.log('Колонки: ' + sheetHeader_(sh).join(', '));
  Logger.log('SPREADSHEET_ID: ' + prop_('SPREADSHEET_ID'));
  Logger.log('ADMIN_TOKEN заполнен: ' + (!!prop_('ADMIN_TOKEN') && String(prop_('ADMIN_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('Telegram настроен: ' + (!!prop_('TELEGRAM_BOT_TOKEN') && String(prop_('TELEGRAM_BOT_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('Ссылка на сайт в письмах: ' + (siteUrl_() || 'НЕ ЗАДАНА (SITE_URL)'));

  let triggers = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'sendReminders') triggers++; });
  Logger.log('Триггер напоминаний: ' + (triggers ? 'включён' : 'не установлен (запустите installReminders)') + '.');

  const ex = readExceptions_();
  const dates = Object.keys(ex).sort().filter(function (d) { return d >= todayStr_(); });
  Logger.log('Открытых дат: ' + dates.length);
  dates.slice(0, 20).forEach(function (d) {
    Logger.log(d + ': ' + (ex[d].on ? ex[d].slots.join(', ') : 'выходной'));
  });
  Logger.log('Если дат нет — откройте дни в админке (admin.html): на сайте до этого записи не будет.');
}
