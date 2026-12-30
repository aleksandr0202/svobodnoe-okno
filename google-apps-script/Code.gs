/**
 * «Свободное Окно» — приём онлайн-записи через Google Apps Script.
 *
 * doGet  — занятые окошки и график работы (всем);
 *          все записи, график и особые даты (с PIN владельца).
 * doPost — новая запись, сохранение графика и особых дат, горизонт записи,
 *          отмена и возврат записи, запись из админки (с PIN).
 *
 * Листы таблицы:
 *   Bookings   — записи;
 *   Schedule   — недельный график: день недели (1 = Пн … 7 = Вс), включён ли, время;
 *   Exceptions — особые даты: дата, открыта ли, своё время, заметка
 *                (особая дата важнее недельного графика).
 *
 * Свои значения вставьте в блок SETTINGS ниже (или в Script properties).
 * Инструкция — SETUP_GAS.md.
 */

/* ═══════════════════ НАСТРОЙКИ ═══════════════════ */
const SETTINGS = {
  // ID таблицы — кусок адреса между /d/ и /edit
  SPREADSHEET_ID: 'PASTE_SPREADSHEET_ID',

  // Имя листа с записями; создастся сам с шапкой
  SHEET_NAME: 'Bookings',

  // Имя листа с графиком работы; создастся сам
  SCHEDULE_SHEET: 'Schedule',

  // Имя листа с особыми датами; создастся сам
  EXCEPTIONS_SHEET: 'Exceptions',

  // ПИН владельца для admin.html
  ADMIN_TOKEN: 'PASTE_ADMIN_PIN',

  // Telegram: токен бота и chat_id владельца
  TELEGRAM_BOT_TOKEN: 'PASTE_BOT_TOKEN',
  TELEGRAM_CHAT_ID: 'PASTE_CHAT_ID',

  // Почта владельца (дублирует уведомление, если SEND_EMAIL = true)
  OWNER_EMAIL: 'PASTE_OWNER_EMAIL',
  SEND_EMAIL: false,

  // Часовой пояс, в котором записаны даты
  TIMEZONE: 'Europe/Moscow',

  // Окошки по умолчанию — пока график не заполнен в админке (можно строкой через запятую)
  DEFAULT_SLOTS: ['09:00', '10:00', '10:45', '11:30', '12:15', '13:00', '14:00', '14:45', '15:30', '16:15', '17:00', '18:00', '18:45', '19:30', '20:15'],

  // На сколько дней вперёд открыта запись (1–366). Меняется в админке.
  DAYS_AHEAD: 21,

  // Защита PIN от перебора: сколько неверных попыток подряд и на сколько минут блокировать
  PIN_MAX_FAILS: 5,
  PIN_BLOCK_MINUTES: 15
};

/* Значения можно перекрыть через Script properties
   (Project Settings → Script properties): они приоритетнее констант. */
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

const HEADER = ['id', 'created', 'date', 'time', 'master', 'service', 'price', 'name', 'contact', 'comment', 'status'];
const SCHED_HEADER = ['day', 'dayName', 'enabled', 'slots'];
const EXC_HEADER = ['date', 'enabled', 'slots', 'note'];
const STATUS_NEW = 'new';
const STATUS_CANCELLED = 'cancelled';

const DAY_NAMES = { 1: 'Понедельник', 2: 'Вторник', 3: 'Среда', 4: 'Четверг', 5: 'Пятница', 6: 'Суббота', 7: 'Воскресенье' };

/* Конкретные мастера — ДОЛЖНЫ совпадать с MASTERS в app.js (кроме 'any').
   Нужны, чтобы при выборе «Любой мастер» (any) сервер сам назначал свободного. */
const MASTER_IDS = ['anna', 'maria', 'dmitry', 'olga'];
const MASTER_ANY = 'any';

/* Ключи кэша для защиты PIN от перебора */
const PIN_FAILS_KEY = 'so_pin_fails';
const PIN_BLOCK_KEY = 'so_pin_block';

/* ═══════════════════ Вход по PIN ═══════════════════ */

/* Проверяет PIN и считает неверные попытки. Возвращает null, если всё в порядке,
   иначе {error, message}: после PIN_MAX_FAILS неверных попыток подряд вход
   блокируется на PIN_BLOCK_MINUTES минут (счётчик — в кэше скрипта). */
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

/* Снять блокировку входа вручную: запустите функцию в редакторе Apps Script */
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

/* Строгий формат ГГГГ-ММ-ДД: такой даты не бывает (2026-02-31) — false */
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

function diffDays_(fromStr, toStr) {
  return Math.round((isoToMs_(toStr) - isoToMs_(fromStr)) / 86400000);
}

function todayStr_() {
  return Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyyy-MM-dd');
}

function nowHm_() {
  return Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'HH:mm');
}

/* Номер дня недели 1=Пн … 7=Вс для даты 'ГГГГ-ММ-ДД' (по календарю, без часового пояса) */
function weekdayOf_(dateStr) {
  const wd = new Date(isoToMs_(dateStr)).getUTCDay();   // 0 = воскресенье
  return wd === 0 ? 7 : wd;
}

/* Сколько дней вперёд открыта запись (настройка владельца) */
function daysAhead_() {
  const n = Math.floor(propNum_('DAYS_AHEAD', 21));
  return Math.max(1, Math.min(366, n));
}

/* Горизонт записи: DAYS_AHEAD, а если особая дата задана дальше — до неё (не больше года) */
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

/* ═══════════════════ doGet ═══════════════════ */

function doGet(e) {
  const p = (e && e.parameter) || {};
  /* JSONP-колбэк — только имя javascript-функции, ничего лишнего */
  const callback = /^[A-Za-z_$][A-Za-z0-9_$]{0,60}$/.test(p.callback || '') ? p.callback : '';

  try {
    const action = p.action || 'busy';

    if (action === 'ping') {
      return out_({ ok: true, pong: true, time: nowIso_() }, callback);
    }

    /* График и особые даты — публичные: клиент видит только открытые дни и часы */
    if (action === 'schedule') {
      const week = readSchedule_();
      const ex = readExceptions_();
      return out_({
        ok: true,
        week: publicSchedule_(week),
        exceptions: publicExceptions_(ex, todayStr_(), false),
        daysAhead: horizonDays_(ex),
        daysAheadSetting: daysAhead_(),
        timezone: prop_('TIMEZONE'),
        time: nowIso_()
      }, callback);
    }

    if (action === 'busy') {
      const rows = readBookings_();
      // наружу — только дата/время/мастер занятых окошек, без имён и телефонов
      const busy = rows
        .filter(function (r) { return r.status !== STATUS_CANCELLED; })
        .filter(function (r) { return r.date && r.time && r.master; })
        .map(function (r) { return { date: r.date, time: r.time, master: r.master }; });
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
      const week = readSchedule_();
      const ex = readExceptions_();
      return out_({
        ok: true,
        bookings: rows,
        week: publicSchedule_(week),
        exceptions: publicExceptions_(ex, '', true),
        daysAhead: horizonDays_(ex),
        daysAheadSetting: daysAhead_(),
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
  if (action === 'saveSchedule') return saveScheduleRequest_(data);
  if (action === 'saveExceptions') return saveExceptionsRequest_(data);
  if (action === 'saveSettings') return saveSettingsRequest_(data);
  if (action === 'cancelBooking') return setBookingStatus_(data, STATUS_CANCELLED);
  if (action === 'restoreBooking') return setBookingStatus_(data, STATUS_NEW);
  if (action === 'adminBook') return adminBookRequest_(data);

  const name = clean_(data.name).slice(0, 80);
  const contact = clean_(data.phone || data.contact).slice(0, 60);
  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);
  let master = clean_(data.master).slice(0, 40);
  const service = clean_(data.service).slice(0, 120);
  const comment = clean_(data.comment).slice(0, 300);
  const price = Number(data.price) || 0;

  // ── обязательные поля
  const problems = [];
  if (name.length < 2) problems.push('name');
  if (!/^\d{10,15}$/.test(contact.replace(/\D/g, ''))) problems.push('phone');
  if (!isValidDateStr_(date)) problems.push('date');
  if (!/^\d{2}:\d{2}$/.test(time)) problems.push('time');
  if (!master) problems.push('master');
  if (!service) problems.push('service');
  if (problems.length) {
    return out_({ ok: false, error: 'VALIDATION', fields: problems, message: 'Заполните обязательные поля' });
  }

  // ── дата: не в прошлом и не дальше горизонта записи
  const today = todayStr_();
  if (date < today) {
    return out_({ ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла — выберите другую' });
  }
  const week = readSchedule_();
  const ex = readExceptions_();
  if (diffDays_(today, date) > horizonDays_(ex)) {
    return out_({ ok: false, error: 'DATE_FAR', message: 'На эту дату запись ещё не открыта — выберите дату поближе' });
  }
  if (date === today && time <= nowHm_()) {
    return out_({ ok: false, error: 'TIME_PAST', message: 'Это время уже прошло — выберите другое' });
  }

  // ── день и время должны входить в график (с учётом особых дат)
  const daySched = schedFor_(date, week, ex);
  if (!daySched.on || !daySched.slots.length) {
    return out_({ ok: false, error: 'DAY_CLOSED', message: 'В этот день мы не принимаем — выберите другую дату' });
  }
  if (daySched.slots.indexOf(time) === -1) {
    return out_({ ok: false, error: 'TIME_CLOSED', message: 'На это время мы не работаем — выберите время из списка' });
  }

  // ── защита от одновременных записей
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }

    const rows = readBookings_();

    function isTaken(masterId) {
      return rows.some(function (r) {
        return r.status !== STATUS_CANCELLED && r.date === date && r.time === time && r.master === masterId;
      });
    }

    // «Любой мастер» — подбираем первого свободного
    if (master === MASTER_ANY) {
      const free = MASTER_IDS.filter(function (m) { return !isTaken(m); });
      if (!free.length) {
        return out_({ ok: false, error: 'SLOT_BUSY', message: 'На это время все мастера заняты — выберите другое окошко' });
      }
      master = free[0];
    } else {
      if (MASTER_IDS.indexOf(master) === -1) {
        return out_({ ok: false, error: 'VALIDATION', fields: ['master'], message: 'Неизвестный мастер' });
      }
      if (isTaken(master)) {
        return out_({ ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже заняли — выберите другое' });
      }
    }

    const id = 'B-' + Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyMMdd') + '-' +
      time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);
    const created = new Date();

    const sheet = getSheet_();
    sheet.appendRow([id, created, date, time, master, service, price, name, contact, comment, STATUS_NEW]);

    // уведомления не должны ронять запись
    const booking = { id: id, date: date, time: time, master: master, service: service, price: price, name: name, contact: contact, comment: comment };
    try { notifyTelegram_(booking); } catch (e1) {}
    try { notifyEmail_(booking); } catch (e2) {}

    return out_({ ok: true, id: id, date: date, time: time, master: master });

  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* Запись, созданная владельцем из календаря админки:
   {action:'adminBook', token, date, time, master, name, phone, service, price, comment}.
   Имя, телефон, услуга и комментарий необязательны; время владелец задаёт сам
   (не обязательно из сетки графика). При master = 'any' подбирается свободный мастер. */
function adminBookRequest_(data) {
  const authErr = authError_(data.token);
  if (authErr) return authFail_(authErr);

  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);
  let master = clean_(data.master).slice(0, 40) || MASTER_ANY;
  const name = clean_(data.name).slice(0, 80) || 'Запись администратора';
  const contact = clean_(data.phone || data.contact).slice(0, 60);
  const service = clean_(data.service).slice(0, 120) || 'Запись через админку';
  const comment = clean_(data.comment).slice(0, 300);
  const price = Number(data.price) || 0;

  if (!isValidDateStr_(date)) return out_({ ok: false, error: 'VALIDATION', message: 'Неверная дата' });
  if (!/^\d{2}:\d{2}$/.test(time)) return out_({ ok: false, error: 'VALIDATION', message: 'Укажите время в формате ЧЧ:ММ' });
  if (date < todayStr_()) return out_({ ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла' });
  if (master !== MASTER_ANY && MASTER_IDS.indexOf(master) === -1) {
    return out_({ ok: false, error: 'VALIDATION', message: 'Неизвестный мастер' });
  }

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }

    const rows = readBookings_();

    function isTaken(m) {
      return rows.some(function (r) {
        return r.status !== STATUS_CANCELLED && r.date === date && r.time === time && r.master === m;
      });
    }

    if (master === MASTER_ANY) {
      const free = MASTER_IDS.filter(function (m) { return !isTaken(m); });
      if (!free.length) {
        return out_({ ok: false, error: 'SLOT_BUSY', message: 'На это время все мастера уже заняты' });
      }
      master = free[0];
    } else if (isTaken(master)) {
      return out_({ ok: false, error: 'SLOT_BUSY', message: 'На это время мастер уже занят — выберите другое время или мастера' });
    }

    const id = 'B-' + Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyMMdd') + '-' +
      time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);

    getSheet_().appendRow([id, new Date(), date, time, master, service, price, name, contact, comment, STATUS_NEW]);

    return out_({ ok: true, id: id, date: date, time: time, master: master, serverTime: nowIso_() });
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* Сохранение недельного графика: {action:'saveSchedule', token, week:{1:{on,slots:[...]}}} */
function saveScheduleRequest_(data) {
  const authErr = authError_(data.token);
  if (authErr) return authFail_(authErr);

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }
    const saved = saveSchedule_(data.week, true);
    return out_({ ok: true, week: publicSchedule_(saved), daysAhead: daysAhead_(), time: nowIso_() });
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* Особые даты: {action:'saveExceptions', token, from, to, mode:'closed'|'open'|'clear', slots, note} */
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
  if (to < from) {
    return out_({ ok: false, error: 'DATE_BAD', message: 'Дата «по» раньше даты «с»' });
  }
  if (diffDays_(from, to) > 366) {
    return out_({ ok: false, error: 'DATE_BAD', message: 'Период длиннее года — выберите диапазон короче' });
  }
  if (['closed', 'open', 'clear'].indexOf(mode) === -1) {
    return out_({ ok: false, error: 'VALIDATION', message: 'Неизвестное действие' });
  }
  if (mode === 'open' && !slots.length) {
    return out_({ ok: false, error: 'VALIDATION', message: 'Впишите время для открытия (например 10:00, 11:30)' });
  }

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }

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
      ok: true,
      changed: changed,
      exceptions: publicExceptions_(map, '', true),
      daysAhead: horizonDays_(map),
      daysAheadSetting: daysAhead_(),
      time: nowIso_()
    });
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* Горизонт записи: {action:'saveSettings', token, daysAhead: 30} */
function saveSettingsRequest_(data) {
  const authErr = authError_(data.token);
  if (authErr) return authFail_(authErr);

  const n = Math.floor(Number(data.daysAhead));
  if (!isFinite(n) || n < 1 || n > 366) {
    return out_({ ok: false, error: 'VALIDATION', message: 'Число дней — от 1 до 366' });
  }
  PropertiesService.getScriptProperties().setProperty('DAYS_AHEAD', String(n));
  const ex = readExceptions_();
  return out_({ ok: true, daysAheadSetting: n, daysAhead: horizonDays_(ex), time: nowIso_() });
}

/* Отмена и возврат записи: {action:'cancelBooking'|'restoreBooking', token, id} */
function setBookingStatus_(data, status) {
  const authErr = authError_(data.token);
  if (authErr) return authFail_(authErr);

  const id = clean_(data.id).slice(0, 60);
  if (!id) return out_({ ok: false, error: 'VALIDATION', message: 'Не указан код записи' });

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }

    const sh = getSheet_();
    const last = sh.getLastRow();
    if (last < 2) return out_({ ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' });

    const values = sh.getRange(2, 1, last - 1, HEADER.length).getValues();
    let rowIndex = -1;
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][0]).trim() === id) { rowIndex = i + 2; break; }
    }
    if (rowIndex === -1) return out_({ ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' });

    const statusCol = HEADER.indexOf('status') + 1;
    sh.getRange(rowIndex, statusCol).setValue(status);

    return out_({ ok: true, id: id, status: status, time: nowIso_() });
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* ═══════════════════ График работы ═══════════════════ */

function scheduleSheet_() {
  const id = prop_('SPREADSHEET_ID');
  if (!id || String(id).indexOf('PASTE_') === 0) throw new Error('SPREADSHEET_ID не заполнен');
  const ss = SpreadsheetApp.openById(id);
  const name = prop_('SCHEDULE_SHEET') || 'Schedule';
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(SCHED_HEADER);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, SCHED_HEADER.length).setFontWeight('bold');
  }
  return sh;
}

/* Окошки по умолчанию (можно задать строкой «09:00, 10:00» в Script properties) */
function defaultSlots_() {
  const slots = parseSlots_(prop_('DEFAULT_SLOTS'));
  return slots.length ? slots : ['09:00', '10:00', '10:45', '11:30', '12:15', '13:00', '14:00', '14:45', '15:30', '16:15', '17:00', '18:00', '18:45', '19:30', '20:15'];
}

/* График по умолчанию: все дни открыты, время из DEFAULT_SLOTS */
function defaultSchedule_() {
  const week = {};
  const slots = defaultSlots_();
  for (let d = 1; d <= 7; d++) week[d] = { on: true, slots: slots.slice() };
  return week;
}

/* Приводит «09:00, 10:00» или массив к отсортированному списку HH:MM без повторов */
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

function readSchedule_() {
  const week = defaultSchedule_();
  const sh = scheduleSheet_();
  const last = sh.getLastRow();
  if (last < 2) return week;

  const values = sh.getRange(2, 1, last - 1, SCHED_HEADER.length).getValues();
  const seen = {};
  values.forEach(function (r) {
    const d = Number(r[0]);
    if (!(d >= 1 && d <= 7) || seen[d]) return;
    seen[d] = true;
    const flag = r[2];
    const on = flag === true || String(flag).toLowerCase() === 'true' || String(flag).toLowerCase() === 'да' || String(flag) === '1';
    let slots = parseSlots_(r[3]);
    /* день включён, но время не вписано — берём время по умолчанию, чтобы сайт не остался пустым */
    if (on && !slots.length) slots = defaultSlots_();
    week[d] = { on: on, slots: slots };
  });
  return week;
}

/* Записывает график на лист. strict = true — ошибка, если у включённого дня нет времени */
function saveSchedule_(week, strict) {
  const clean = defaultSchedule_();
  for (let d = 1; d <= 7; d++) {
    const src = (week && (week[d] || week[String(d)])) || {};
    const on = !!src.on;
    const slots = parseSlots_(src.slots);
    if (on && !slots.length && strict) {
      throw new Error('В дне «' + DAY_NAMES[d] + '» не указано ни одного времени');
    }
    clean[d] = { on: on, slots: slots.length ? slots : clean[d].slots };
  }
  const sh = scheduleSheet_();
  const rows = [];
  for (let d = 1; d <= 7; d++) rows.push([d, DAY_NAMES[d], clean[d].on, clean[d].slots.join(', ')]);
  sh.getRange(2, 1, 7, SCHED_HEADER.length).setValues(rows);
  return clean;
}

/* График для ответа: ключи строками — так JSON остаётся предсказуемым */
function publicSchedule_(week) {
  const out = {};
  for (let d = 1; d <= 7; d++) {
    const s = week[d] || { on: false, slots: [] };
    out[String(d)] = { on: !!s.on, slots: (s.slots || []).slice() };
  }
  return out;
}

/* ═══════════════════ Особые даты ═══════════════════ */

function exceptionsSheet_() {
  const id = prop_('SPREADSHEET_ID');
  if (!id || String(id).indexOf('PASTE_') === 0) throw new Error('SPREADSHEET_ID не заполнен');
  const ss = SpreadsheetApp.openById(id);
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

/* {'ГГГГ-ММ-ДД': {on, slots, note}} */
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

/* Для ответа: список особых дат, не раньше fromDate; заметки — только владельцу */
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

/* График на конкретную дату: особая дата важнее недельного графика */
function schedFor_(dateStr, week, exceptions) {
  const ex = exceptions && exceptions[dateStr];
  if (ex) return { on: !!ex.on, slots: ex.on ? (ex.slots || []).slice() : [] };
  const d = week[weekdayOf_(dateStr)];
  return d ? { on: !!d.on, slots: (d.slots || []).slice() } : { on: false, slots: [] };
}

/* ═══════════════════ Таблица записей ═══════════════════ */

function getSheet_() {
  const id = prop_('SPREADSHEET_ID');
  if (!id || String(id).indexOf('PASTE_') === 0) throw new Error('SPREADSHEET_ID не заполнен');
  const ss = SpreadsheetApp.openById(id);
  let sh = ss.getSheetByName(prop_('SHEET_NAME'));
  if (!sh) sh = ss.insertSheet(prop_('SHEET_NAME'));
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADER);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEADER.length).setFontWeight('bold');
  }
  return sh;
}

function readBookings_() {
  const sh = getSheet_();
  const last = sh.getLastRow();
  if (last < 2) return [];
  const values = sh.getRange(2, 1, last - 1, HEADER.length).getValues();
  const tz = prop_('TIMEZONE');
  return values.map(function (r) {
    return {
      id: String(r[0] || ''),
      created: r[1] instanceof Date ? Utilities.formatDate(r[1], tz, 'yyyy-MM-dd HH:mm') : String(r[1] || ''),
      date: r[2] instanceof Date ? Utilities.formatDate(r[2], tz, 'yyyy-MM-dd') : String(r[2] || '').trim(),
      time: r[3] instanceof Date ? Utilities.formatDate(r[3], tz, 'HH:mm') : String(r[3] || '').trim().slice(0, 5),
      master: String(r[4] || '').trim(),
      service: String(r[5] || '').trim(),
      price: Number(r[6]) || 0,
      name: String(r[7] || '').trim(),
      contact: String(r[8] || '').trim(),
      comment: String(r[9] || '').trim(),
      status: String(r[10] || STATUS_NEW).trim()
    };
  }).filter(function (r) { return r.id || r.date; });
}

/* ═══════════════════ Уведомления ═══════════════════ */

function notifyTelegram_(b) {
  const token = prop_('TELEGRAM_BOT_TOKEN');
  const chatId = prop_('TELEGRAM_CHAT_ID');
  if (!token || !chatId) return;
  if (String(token).indexOf('PASTE_') === 0 || String(chatId).indexOf('PASTE_') === 0) return;

  /* parse_mode: HTML — поэтому символы < > & из полей клиента экранируем,
     иначе Telegram отклонит сообщение и уведомление не придёт */
  const text = [
    '<b>Новая запись</b>',
    'Дата: ' + escHtml_(b.date) + ' в ' + escHtml_(b.time),
    'Мастер: ' + escHtml_(b.master),
    'Услуга: ' + escHtml_(b.service) + (b.price ? ' — ' + escHtml_(b.price) + ' ₽' : ''),
    'Клиент: ' + escHtml_(b.name),
    'Контакт: ' + escHtml_(b.contact),
    b.comment ? 'Комментарий: ' + escHtml_(b.comment) : '',
    'Код: ' + escHtml_(b.id)
  ].filter(Boolean).join('\n');

  UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ chat_id: chatId, text: text, parse_mode: 'HTML' }),
    muteHttpExceptions: true
  });
}

function notifyEmail_(b) {
  if (!propBool_('SEND_EMAIL')) return;
  const to = prop_('OWNER_EMAIL');
  if (!to || String(to).indexOf('PASTE_') === 0) return;
  MailApp.sendEmail({
    to: to,
    subject: 'Новая запись: ' + b.date + ' ' + b.time + ' — ' + b.service,
    body: [
      'Имя: ' + b.name,
      'Контакт: ' + b.contact,
      'Услуга: ' + b.service + (b.price ? ' (' + b.price + ' ₽)' : ''),
      'Мастер: ' + b.master,
      'Дата и время: ' + b.date + ' ' + b.time,
      b.comment ? 'Комментарий: ' + b.comment : '',
      'Код записи: ' + b.id
    ].filter(Boolean).join('\n')
  });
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
 * проверит доступ к таблице, создаст листы «Bookings», «Schedule», «Exceptions» и напишет в лог.
 * В логе (Execution log) должно быть: «Таблица доступна, строк: 1».
 */
function testSetup() {
  const sh = getSheet_();
  Logger.log('Таблица доступна, строк: ' + sh.getLastRow() + ' (ожидается 1 — только шапка)');
  Logger.log('SPREADSHEET_ID: ' + prop_('SPREADSHEET_ID'));
  Logger.log('Telegram настроен: ' + (String(prop_('TELEGRAM_BOT_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('ADMIN_TOKEN заполнен: ' + (String(prop_('ADMIN_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('Запись открыта на дней: ' + daysAhead_());

  const week = readSchedule_();
  const parts = [];
  for (let d = 1; d <= 7; d++) {
    parts.push(DAY_NAMES[d] + ': ' + (week[d].on ? week[d].slots.join(', ') : 'выходной'));
  }
  Logger.log('График работы:\n' + parts.join('\n'));

  const ex = readExceptions_();
  Logger.log('Особых дат: ' + Object.keys(ex).length);
}
