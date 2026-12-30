/**
 * «Свободное Окно» — онлайн-запись в парикмахерскую через Google Apps Script.
 *
 * Владелец в админке (admin.html) отмечает конкретные дни и время, когда принимает.
 * Клиент на сайте видит только эти дни и эти окошки, выбирает время
 * и оставляет имя с телефоном.
 *
 * Листы таблицы:
 *   Bookings   — записи: id, created, date, time, name, contact, comment, status;
 *   Exceptions — открытые даты: date, enabled (TRUE/FALSE), slots (время через запятую), note.
 *
 * GET:  ?action=ping | schedule | busy | admin&token=PIN
 * POST: запись клиента {date, time, name, phone, comment};
 *       {action:'saveExceptions'|'cancelBooking'|'restoreBooking', token: PIN, ...}
 *
 * Свои значения вставьте в блок SETTINGS ниже (или в Script properties).
 * Инструкция — SETUP_GAS.md.
 */

/* ═══════════════════ НАСТРОЙКИ ═══════════════════ */
const SETTINGS = {
  // ID таблицы — кусок адреса между /d/ и /edit
  SPREADSHEET_ID: 'PASTE_SPREADSHEET_ID',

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

  // Часовой пояс, в котором записаны даты
  TIMEZONE: 'Europe/Moscow',

  // На сколько дней вперёд показывать даты (если владелец открыл дату дальше — горизонт растянется до неё)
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

/* Колонки листа записей. Старая таблица может быть шире (колонки master/service/price) —
   данные читаются и пишутся по именам колонок из первой строки. */
const HEADER = ['id', 'created', 'date', 'time', 'name', 'contact', 'comment', 'status'];
const EXC_HEADER = ['date', 'enabled', 'slots', 'note'];

const STATUS_NEW = 'new';
const STATUS_CANCELLED = 'cancelled';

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

/* Сколько дней вперёд показывать даты (настройка владельца) */
function daysAhead_() {
  const n = Math.floor(propNum_('DAYS_AHEAD', 21));
  return Math.max(1, Math.min(366, n));
}

/* Горизонт: DAYS_AHEAD, а если владелец открыл дату дальше — до неё (не больше года) */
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

    /* Открытые даты и их время — публично: клиент видит только то, что открыл владелец */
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
      // наружу — только дата и время занятых окошек, без имён и телефонов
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

  return out_(createBooking_(data));
}

/* Запись клиента: {date, time, name, phone, comment} */
function createBooking_(data) {
  const name = clean_(data.name).slice(0, 80);
  const contact = clean_(data.phone || data.contact).slice(0, 60);
  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);
  const comment = clean_(data.comment).slice(0, 300);

  // ── обязательные поля
  const problems = [];
  if (name.length < 2) problems.push('name');
  if (!/^\d{10,15}$/.test(contact.replace(/\D/g, ''))) problems.push('phone');
  if (!isValidDateStr_(date)) problems.push('date');
  if (!/^\d{2}:\d{2}$/.test(time)) problems.push('time');
  if (problems.length) {
    return { ok: false, error: 'VALIDATION', fields: problems, message: 'Заполните обязательные поля' };
  }

  // ── дата: не в прошлом и не дальше горизонта
  const today = todayStr_();
  if (date < today) {
    return { ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла — выберите другую' };
  }

  const exceptions = readExceptions_();
  if (diffDays_(today, date) > horizonDays_(exceptions)) {
    return { ok: false, error: 'DATE_FAR', message: 'На эту дату запись ещё не открыта — выберите дату поближе' };
  }
  if (date === today && time <= nowHm_()) {
    return { ok: false, error: 'TIME_PAST', message: 'Это время уже прошло — выберите другое' };
  }

  // ── день и время должны быть открыты владельцем
  const day = schedFor_(date, exceptions);
  if (!day.on || !day.slots.length) {
    return { ok: false, error: 'DAY_CLOSED', message: 'В этот день мы не принимаем — выберите другую дату' };
  }
  if (day.slots.indexOf(time) === -1) {
    return { ok: false, error: 'TIME_CLOSED', message: 'На это время мы не работаем — выберите время из списка' };
  }

  // ── защита от одновременных записей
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
    const taken = rows.some(function (r) {
      return r.status !== STATUS_CANCELLED && r.date === date && r.time === time;
    });
    if (taken) {
      return { ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже заняли — выберите другое' };
    }

    const id = 'B-' + Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyMMdd') + '-' +
      time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);

    appendBooking_({ id: id, date: date, time: time, name: name, contact: contact, comment: comment });
    booking = { id: id, date: date, time: time, name: name, contact: contact, comment: comment };
    result = { ok: true, id: id, date: date, time: time };

  } catch (err) {
    result = { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  } finally {
    if (locked) lock.releaseLock();
  }

  /* Уведомления — уже без лока: медленная отправка не держит очередь других записей */
  if (booking) {
    try { notifyTelegram_(booking); } catch (e1) {}
    try { notifyEmail_(booking); } catch (e2) {}
  }
  return result;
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

/* Отмена и возврат записи: {action:'cancelBooking'|'restoreBooking', token, id} */
function setBookingStatus_(data, status) {
  const authErr = authError_(data.token);
  if (authErr) return { ok: false, error: authErr.error, message: authErr.message };

  const id = clean_(data.id).slice(0, 60);
  if (!id) return { ok: false, error: 'VALIDATION', message: 'Не указан код записи' };

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' };
    }

    const sh = getBookingsSheet_();
    const last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' };

    const hdr = sheetHeader_(sh);
    const idCol = hdr.indexOf('id');
    const statusCol = hdr.indexOf('status');
    if (idCol === -1 || statusCol === -1) {
      return { ok: false, error: 'SERVER', message: 'В листе записей нет колонок id/status' };
    }

    const values = sh.getRange(2, 1, last - 1, hdr.length).getValues();
    let rowIndex = -1;
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][idCol]).trim() === id) { rowIndex = i + 2; break; }
    }
    if (rowIndex === -1) return { ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' };

    sh.getRange(rowIndex, statusCol + 1).setValue(status);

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

/* Для ответа: список дат, не раньше fromDate; заметки — только владельцу */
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

/* Что открыто на конкретную дату. Всё, чего нет в списке, — выходной */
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
  }
  return sh;
}

/* Имена колонок из первой строки (в нижнем регистре) */
function sheetHeader_(sh) {
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const row = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  return row.map(function (h) { return String(h || '').trim().toLowerCase(); });
}

/* Пишет строку записи по именам колонок — подходит и для старой таблицы с лишними колонками */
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
    comment: b.comment,
    status: STATUS_NEW
  };
  for (let i = 0; i < hdr.length; i++) {
    const k = hdr[i];
    if (Object.prototype.hasOwnProperty.call(values, k)) row[i] = values[k];
  }
  sh.appendRow(row);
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

  function pick(r, name) {
    const i = idx[name];
    return (i === undefined) ? '' : r[i];
  }
  function dt(v) { return v instanceof Date ? v : null; }

  return values.map(function (r) {
    const created = pick(r, 'created');
    const d = pick(r, 'date');
    const t = pick(r, 'time');
    return {
      id: String(pick(r, 'id') || ''),
      created: created instanceof Date
        ? Utilities.formatDate(created, tz, 'yyyy-MM-dd HH:mm')
        : String(created || ''),
      date: d instanceof Date
        ? Utilities.formatDate(d, tz, 'yyyy-MM-dd')
        : String(d || '').trim(),
      time: t instanceof Date
        ? Utilities.formatDate(t, tz, 'HH:mm')
        : String(t || '').trim().slice(0, 5),
      name: String(pick(r, 'name') || '').trim(),
      contact: String(pick(r, 'contact') || '').trim(),
      comment: String(pick(r, 'comment') || '').trim(),
      status: String(pick(r, 'status') || STATUS_NEW).trim()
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
    subject: 'Новая запись: ' + b.date + ' ' + b.time,
    body: [
      'Имя: ' + b.name,
      'Контакт: ' + b.contact,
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
 * проверит доступ к таблице, создаст листы «Bookings» и «Exceptions» и напишет в лог.
 * В логе (Execution log) должно быть: «Таблица доступна, строк: 1».
 */
function testSetup() {
  const sh = getBookingsSheet_();
  Logger.log('Таблица доступна, строк: ' + sh.getLastRow() + ' (ожидается 1 — только шапка)');
  Logger.log('SPREADSHEET_ID: ' + prop_('SPREADSHEET_ID'));
  Logger.log('ADMIN_TOKEN заполнен: ' + (String(prop_('ADMIN_TOKEN') || '').indexOf('PASTE_') !== 0 && !!prop_('ADMIN_TOKEN')));
  Logger.log('Telegram настроен: ' + (String(prop_('TELEGRAM_BOT_TOKEN') || '').indexOf('PASTE_') !== 0 && !!prop_('TELEGRAM_BOT_TOKEN')));

  const ex = readExceptions_();
  const dates = Object.keys(ex).sort().filter(function (d) { return d >= todayStr_(); });
  Logger.log('Открытых дат: ' + dates.length);
  dates.slice(0, 20).forEach(function (d) {
    Logger.log(d + ': ' + (ex[d].on ? ex[d].slots.join(', ') : 'выходной'));
  });
  Logger.log('Если дат нет — откройте дни в админке (admin.html): на сайте до этого записи не будет.');
}
