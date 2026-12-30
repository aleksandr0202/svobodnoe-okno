/**
 * «Свободное Окно» — приём онлайн-записи через Google Apps Script.
 *
 * doGet  — отдаёт список занятых окошек (всем) или все записи (с админ-токеном).
 * doPost — принимает запись, проверяет занятость, пишет строку в таблицу,
 *          уведомляет владельца в Telegram (и по желанию — на почту).
 *
 * Свои значения вставьте в блок SETTINGS ниже (или в Script properties).
 * Инструкция — SETUP_GAS.md.
 */

/* ═══════════════════ НАСТРОЙКИ ═══════════════════ */
const SETTINGS = {
  // ID таблицы — кусок адреса между /d/ и /edit
  SPREADSHEET_ID: 'PASTE_SPREADSHEET_ID',

  // Имя листа; создастся сам с шапкой
  SHEET_NAME: 'Bookings',

  // ПИН владельца для admin.html
  ADMIN_TOKEN: 'PASTE_ADMIN_PIN',

  // Telegram: токен бота и chat_id владельца
  TELEGRAM_BOT_TOKEN: 'PASTE_BOT_TOKEN',
  TELEGRAM_CHAT_ID: 'PASTE_CHAT_ID',

  // Почта владельца (дублирует уведомление, если SEND_EMAIL = true)
  OWNER_EMAIL: 'PASTE_OWNER_EMAIL',
  SEND_EMAIL: false,

  // Часовой пояс, в котором записаны даты
  TIMEZONE: 'Europe/Moscow'
};

/* Значения можно перекрыть через Script properties
   (Project Settings → Script properties): они приоритетнее констант. */
function prop_(name) {
  const v = PropertiesService.getScriptProperties().getProperty(name);
  return (v !== null && v !== '' && String(v).trim() !== '') ? v : SETTINGS[name];
}

const HEADER = ['id', 'created', 'date', 'time', 'master', 'service', 'price', 'name', 'contact', 'comment', 'status'];
const STATUS_NEW = 'new';
const STATUS_CANCELLED = 'cancelled';

/* Конкретные мастера — должны совпадать с MASTERS в app.js.
   Нужны, чтобы при выборе «Любой мастер» (any) сервер сам назначал свободного. */
const MASTER_IDS = ['anna', 'maria', 'dmitry'];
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
      return out_({ ok: true, bookings: rows, timezone: prop_('TIMEZONE'), time: nowIso_() }, callback);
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

  // ── защита от одновременных записей
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }

    const rows = readBookings_();
    const cancelled = STATUS_CANCELLED;

    function isTaken(masterId) {
      return rows.some(function (r) {
        return r.status !== cancelled && r.date === date && r.time === time && r.master === masterId;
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

/* ═══════════════════ Таблица ═══════════════════ */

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

  const text = [
    '<b>Новая запись</b>',
    'Дата: ' + b.date + ' в ' + b.time,
    'Мастер: ' + b.master,
    'Услуга: ' + b.service + (b.price ? ' — ' + b.price + ' ₽' : ''),
    'Клиент: ' + b.name,
    'Контакт: ' + b.contact,
    b.comment ? 'Комментарий: ' + b.comment : '',
    'Код: ' + b.id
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
 * проверит доступ к таблице, создаст лист с шапкой и напишет в лог.
 * В логе (Execution log) должно быть: «Таблица доступна, строк: 1».
 */
function testSetup() {
  const sh = getSheet_();
  Logger.log('Таблица доступна, строк: ' + sh.getLastRow() + ' (ожидается 1 — только шапка)');
  Logger.log('SPREADSHEET_ID: ' + prop_('SPREADSHEET_ID'));
  Logger.log('Telegram настроен: ' + (String(prop_('TELEGRAM_BOT_TOKEN')).indexOf('PASTE_') !== 0));
  Logger.log('ADMIN_TOKEN заполнен: ' + (String(prop_('ADMIN_TOKEN')).indexOf('PASTE_') !== 0));
}
