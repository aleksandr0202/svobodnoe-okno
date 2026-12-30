/**
 * «Свободное Окно» — приём онлайн-записи через Google Apps Script.
 *
 * doGet  — список занятых окошек и график работы (всем);
 *          все записи (с PIN владельца).
 * doPost — новая запись (проверка занятости и графика) либо сохранение графика работы.
 *
 * График работы хранится на листе «Schedule»: день недели (1 = Пн … 7 = Вс),
 * включён ли день, и через запятую время, с которого принимают.
 * Если лист пуст — используется график по умолчанию (все дни, DEFAULT_SLOTS).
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

  // Окошки по умолчанию — пока график не заполнен в админке
  DEFAULT_SLOTS: ['09:00', '10:00', '10:45', '11:30', '12:15', '13:00', '14:00', '14:45', '15:30', '16:15', '17:00', '18:00', '18:45', '19:30', '20:15'],

  // На сколько дней вперёд сайт показывает даты
  DAYS_AHEAD: 21
};

/* Значения можно перекрыть через Script properties
   (Project Settings → Script properties): они приоритетнее констант. */
function prop_(name) {
  const v = PropertiesService.getScriptProperties().getProperty(name);
  return (v !== null && v !== '' && String(v).trim() !== '') ? v : SETTINGS[name];
}

const HEADER = ['id', 'created', 'date', 'time', 'master', 'service', 'price', 'name', 'contact', 'comment', 'status'];
const SCHED_HEADER = ['day', 'dayName', 'enabled', 'slots'];
const STATUS_NEW = 'new';
const STATUS_CANCELLED = 'cancelled';

const DAY_NAMES = { 1: 'Понедельник', 2: 'Вторник', 3: 'Среда', 4: 'Четверг', 5: 'Пятница', 6: 'Суббота', 7: 'Воскресенье' };

/* Конкретные мастера — ДОЛЖНЫ совпадать с MASTERS в app.js (кроме 'any').
   Нужны, чтобы при выборе «Любой мастер» (any) сервер сам назначал свободного. */
const MASTER_IDS = ['anna', 'maria', 'dmitry', 'olga'];
const MASTER_ANY = 'any';

/* ═══════════════════ doGet ═══════════════════ */

function doGet(e) {
  const p = (e && e.parameter) || {};
  const callback = p.callback || '';          // JSONP: ...?action=busy&callback=fn

  try {
    const action = p.action || 'busy';

    if (action === 'ping') {
      return out_({ ok: true, pong: true, time: nowIso_() }, callback);
    }

    /* График работы — публичный: клиент должен видеть только открытые дни и часы */
    if (action === 'schedule') {
      return out_({
        ok: true,
        week: publicSchedule_(readSchedule_()),
        daysAhead: Number(SETTINGS.DAYS_AHEAD) || 21,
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
      if (!checkAdmin_(p.token)) {
        return out_({ ok: false, error: 'AUTH', message: 'Неверный PIN' }, callback);
      }
      const rows = readBookings_();
      rows.sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        if (a.time !== b.time) return a.time < b.time ? -1 : 1;
        return 0;
      });
      return out_({
        ok: true,
        bookings: rows,
        week: publicSchedule_(readSchedule_()),
        daysAhead: Number(SETTINGS.DAYS_AHEAD) || 21,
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push('date');
  if (!/^\d{2}:\d{2}$/.test(time)) problems.push('time');
  if (!master) problems.push('master');
  if (!service) problems.push('service');
  if (problems.length) {
    return out_({ ok: false, error: 'VALIDATION', fields: problems, message: 'Заполните обязательные поля' });
  }

  // ── день и время должны входить в график работы
  const week = readSchedule_();
  const daySched = week[weekdayOf_(date)];
  if (!daySched || !daySched.on || !daySched.slots.length) {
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

/* Сохранение графика работы из админки: {action:'saveSchedule', token, week:{1:{on,slots:[...]}}} */
function saveScheduleRequest_(data) {
  if (!checkAdmin_(data.token)) {
    return out_({ ok: false, error: 'AUTH', message: 'Неверный PIN' });
  }
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }
    const saved = saveSchedule_(data.week, true);
    return out_({ ok: true, week: publicSchedule_(saved), daysAhead: Number(SETTINGS.DAYS_AHEAD) || 21, time: nowIso_() });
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
  let sh = ss.getSheetByName(prop_('SCHEDULE_SHEET') || 'Schedule');
  if (!sh) {
    sh = ss.insertSheet(prop_('SCHEDULE_SHEET') || 'Schedule');
    sh.appendRow(SCHED_HEADER);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, SCHED_HEADER.length).setFontWeight('bold');
  }
  return sh;
}

/* График по умолчанию: все дни открыты, время из DEFAULT_SLOTS */
function defaultSchedule_() {
  const week = {};
  const slots = (SETTINGS.DEFAULT_SLOTS || []).slice();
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
    if (on && !slots.length) slots = (SETTINGS.DEFAULT_SLOTS || []).slice();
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

/* Номер дня недели 1=Пн … 7=Вс для даты 'ГГГГ-ММ-ДД' (по календарю, без часового пояса) */
function weekdayOf_(dateStr) {
  const p = String(dateStr).split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  const wd = d.getUTCDay();                 // 0 = воскресенье
  return wd === 0 ? 7 : wd;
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
  if (!SETTINGS.SEND_EMAIL) return;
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
 * проверит доступ к таблице, создаст листы «Bookings» и «Schedule» и напишет в лог.
 * В логе (Execution log) должно быть: «Таблица доступна, строк: 1».
 */
function testSetup() {
  const sh = getSheet_();
  Logger.log('Таблица доступна, строк: ' + sh.getLastRow() + ' (ожидается 1 — только шапка)');
  Logger.log('SPREADSHEET_ID: ' + prop_('SPREADSHEET_ID'));
  Logger.log('Telegram настроен: ' + (String(prop_('TELEGRAM_BOT_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('ADMIN_TOKEN заполнен: ' + (String(prop_('ADMIN_TOKEN')).indexOf('PASTE_') !== 0));

  const week = readSchedule_();
  const parts = [];
  for (let d = 1; d <= 7; d++) {
    parts.push(DAY_NAMES[d] + ': ' + (week[d].on ? week[d].slots.join(', ') : 'выходной'));
  }
  Logger.log('График работы:\n' + parts.join('\n'));
}
