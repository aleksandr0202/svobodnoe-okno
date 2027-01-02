/**
 * «Свободное Окно» — онлайн-запись в парикмахерскую. Мультиадмин.
 *
 * Роли: owner — видит всех, управляет админами и настройками сайта; admin — только свои брони и свой график.
 * Владелец НЕ является мастером: в publicMasters/publicSchedule он не участвует.
 * Вход: логин + PIN (в таблице только SHA-256(PIN + соль), соль у каждого своя).
 * Сессии: лист Sessions, токен живёт 8 часов.
 * Все данные фильтруются на сервере по admin_id из сессии — клиентской фильтрации недостаточно.
 *
 * Действия (action):
 *   без токена: ping, publicMasters, publicSchedule, publicBook, publicSettings, login, logout,
 *               lookup, cancelByClient, rescheduleByClient (по коду + телефону)
 *   с токеном:  admin, saveExceptions, cancelBooking, restoreBooking, addAdmin, updateAdmin,
 *               createBooking, deleteAdmin, getSettings, saveSettings, updateOwnProfile
 *
 * Профиль мастера (лист Admins): photo, specialty, role_title, services, works.
 * Работы мастера — отдельный лист Works (id, admin_id, photo, sort, created_at).
 * Функции профиля (нормализация, updateOwnProfile_, работы) — в файле Profile.gs.
 * Настройки сайта: лист Settings (key/value), см. DEFAULT_SETTINGS_.
 */

/* ═══════════════════ НАСТРОЙКИ ═══════════════════ */
const SETTINGS = {
  SITE_URL: 'https://aleksandr0202.github.io/svobodnoe-okno/',
  TIMEZONE: 'Europe/Moscow',
  DAYS_AHEAD: 21,
  SESSION_HOURS: 8,
  PIN_MIN_LEN: 4,
  LOGIN_MAX_FAILS: 5,
  LOGIN_BLOCK_SEC: 300,
  TABLE_NAME: 'Свободное окно',
  DEFAULT_SLOTS: ['09:00', '10:00', '10:45', '11:30', '12:15', '13:00', '14:00', '14:45', '15:30', '16:15', '17:00', '18:00', '18:45', '19:30', '20:15']
};

const SH_ADMINS = 'Admins';
const SH_SESSIONS = 'Sessions';
const SH_BOOKINGS = 'Bookings';
const SH_EXCEPTIONS = 'Exceptions';
const SH_AUDIT = 'Audit';
const SH_SETTINGS = 'Settings';

/* Колонки профиля: photo и specialty были раньше; role_title, services, works — добавлены */
const ADMIN_EXTRA = ['photo', 'specialty', 'role_title', 'services', 'works'];
const H_ADMINS = ['id', 'login', 'pin_hash', 'salt', 'name', 'role', 'active', 'created_at', 'photo', 'specialty', 'role_title', 'services', 'works'];
const H_SESSIONS = ['token', 'admin_id', 'expires_at', 'created_at'];
const H_BOOKINGS = ['id', 'admin_id', 'date', 'time', 'name', 'contact', 'comment', 'status', 'created_at'];
const H_EXCEPTIONS = ['admin_id', 'date', 'on', 'slots', 'note'];
const H_AUDIT = ['ts', 'admin_id', 'action', 'target', 'meta'];
const H_SETTINGS = ['key', 'value'];

const STATUS_NEW = 'new';
const STATUS_CANCELLED = 'cancelled';
const ROLE_OWNER = 'owner';
const ROLE_ADMIN = 'admin';

/* Настройки сайта по умолчанию — владелец меняет их в админке (вкладка «Настройки сайта») */
const DEFAULT_SETTINGS_ = {
  hero_line1: 'Звонить не надо',
  hero_line2: 'надо красиво выглядеть',
  hero_lead: 'Выберите мастера, день и свободное окошко прямо на сайте. Подтверждение придёт сразу, а напоминание — накануне визита.',
  hero_badge: 'Онлайн-запись открыта',
  promo_title: 'Скидка 20%',
  promo_sub: 'на первое посещение',
  promo_time: '9:00',
  promo_time_label: 'свободно',
  stat1_num: '6',
  stat1_label: 'мастеров в команде',
  stat2_num: '1 200+',
  stat2_label: 'записей за месяц',
  stat3_num: '7:00–21:00',
  stat3_label: 'ежедневно',
  phone: '+7 900 123-45-67',
  address: 'г. Москва, ул. Примерная, д. 10, 1 этаж',
  work_hours: '7:00–21:00',
  prices_title: 'Прайс-лист',
  prices_sub: 'Цены финальные — без скрытых доплат.',
  prices_text: [
    'Стрижки | Женская стрижка | 60 мин | 1 500 ₽',
    'Стрижки | Мужская стрижка | 45 мин | 800 ₽',
    'Стрижки | Детская стрижка (до 12 лет) | 30 мин | 600 ₽',
    'Стрижки | Оформление бороды | 30 мин | 600 ₽',
    'Окрашивание и уход | Окрашивание в один тон | 120 мин | 3 500 ₽',
    'Окрашивание и уход | Мелирование / аэртейч | 180 мин | от 4 500 ₽',
    'Окрашивание и уход | Укладка / сушка | 40 мин | 1 000 ₽',
    'Окрашивание и уход | Уход для волос | 30 мин | от 1 200 ₽'
  ].join('\n'),
  default_slots: '09:00, 10:00, 10:45, 11:30, 12:15, 13:00, 14:00, 14:45, 15:30, 16:15, 17:00, 18:00, 18:45, 19:30, 20:15'
};

/* ═══════════════════ УТИЛИТЫ ═══════════════════ */
function nowIso_() {
  return Utilities.formatDate(new Date(), SETTINGS.TIMEZONE, "yyyy-MM-dd'T'HH:mm:ss");
}
function todayStr_() {
  return Utilities.formatDate(new Date(), SETTINGS.TIMEZONE, 'yyyy-MM-dd');
}
function clean_(v) {
  return String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
}
function flagOn_(v) {
  if (v === true) return true;
  if (v === false || v === null || v === undefined || v === '') return false;
  if (typeof v === 'number') return v === 1;
  var s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'да' || s === 'истина' || s === 'yes' || s === 'y';
}
function escHtml_(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function obj_(header, row) {
  const o = {};
  for (let i = 0; i < header.length; i++) o[header[i]] = row[i];
  return o;
}
function isValidDateStr_(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const p = String(s).split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  return d.getUTCFullYear() === Number(p[0]) && d.getUTCMonth() === Number(p[1]) - 1 && d.getUTCDate() === Number(p[2]);
}
function diffDays_(a, b) {
  const pa = String(a).split('-'), pb = String(b).split('-');
  const da = Date.UTC(Number(pa[0]), Number(pa[1]) - 1, Number(pa[2]));
  const db = Date.UTC(Number(pb[0]), Number(pb[1]) - 1, Number(pb[2]));
  return Math.round((db - da) / 86400000);
}
function dateRange_(from, to) {
  const out = [];
  let cur = from;
  let guard = 0;
  while (cur <= to && guard++ < 400) {
    out.push(cur);
    const p = cur.split('-');
    const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + 1));
    cur = Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
  }
  return out;
}
function out_(obj, callback) {
  const json = JSON.stringify(obj);
  if (callback && /^[A-Za-z_$][A-Za-z0-9_$]{0,60}$/.test(String(callback))) {
    return ContentService.createTextOutput(callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

/* ═══════════════════ ФОТО И СПЕЦИАЛИЗАЦИЯ МАСТЕРА ═══════════════════ */

/* Приводит значение photo к безопасному виду.
   Разрешено: пусто, http(s)-ссылка, data:image/(jpeg|jpg|png|webp);base64 (до 48000 знаков),
   относительный путь img/... (на случай, если фото лежит в репозитории). */
function normPhoto_(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  if (!s) return '';
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(s)) {
    return s.length <= 48000 ? s : '';
  }
  if (/^https?:\/\//i.test(s)) {
    const m = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?[^#]*id=)([A-Za-z0-9_-]{20,})/);
    if (m) return 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w400';
    return s.slice(0, 500);
  }
  if (/^(img|assets|images|photo|photos)\//i.test(s)) return s.slice(0, 300);
  if (/^[A-Za-z0-9_.-]+\.(jpg|jpeg|png|webp)$/i.test(s)) return s.slice(0, 300);
  return '';
}

function normSpecialty_(v) {
  return clean_(v).slice(0, 60);
}

/* ═══════════════════ ТАБЛИЦА ═══════════════════ */
function getSpreadsheet() {
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty('SPREADSHEET_ID');
  if (saved) {
    try { return SpreadsheetApp.openById(saved); }
    catch (e) { throw new Error('Таблица с сохранённым ID «' + saved + '» недоступна: ' + e.message); }
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) { props.setProperty('SPREADSHEET_ID', active.getId()); return active; }
  const files = DriveApp.getFilesByName(SETTINGS.TABLE_NAME);
  if (files.hasNext()) {
    const f = files.next();
    props.setProperty('SPREADSHEET_ID', f.getId());
    return SpreadsheetApp.openById(f.getId());
  }
  throw new Error('Таблица не найдена. Выполните saveSpreadsheetId("ID или ссылка") один раз.');
}

function saveSpreadsheetId(value) {
  let v = String(value || '').trim();
  const m = v.match(/\/d\/([A-Za-z0-9_-]{20,})/);
  if (m) v = m[1];
  if (!v) return { ok: false, message: 'Укажите ID таблицы или ссылку' };
  const ss = SpreadsheetApp.openById(v);
  PropertiesService.getScriptProperties().setProperty('SPREADSHEET_ID', v);
  return { ok: true, id: v, name: ss.getName() };
}
function getSpreadsheetId() {
  return PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID') || '';
}
function clearSpreadsheetId() {
  PropertiesService.getScriptProperties().deleteProperty('SPREADSHEET_ID');
  return { ok: true };
}

function sheet_(name, header) {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0 || sh.getLastColumn() === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, header.length).setFontWeight('bold');
  }
  return sh;
}

function ensureColumns_(sh, needed) {
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (x) { return String(x).trim(); });
  const add = [];
  (needed || []).forEach(function (n) { if (head.indexOf(n) === -1 && add.indexOf(n) === -1) add.push(n); });
  if (add.length) {
    const start = head.length + 1;
    sh.getRange(1, start, 1, add.length).setValues([add]);
    sh.getRange(1, 1, 1, start + add.length - 1).setFontWeight('bold');
    add.forEach(function (n) { head.push(n); });
  }
  return head;
}

function table_(name, header, extra) {
  const sh = sheet_(name, header);
  const hdr = ensureColumns_(sh, extra);
  const last = sh.getLastRow();
  const rows = last < 2 ? [] : sh.getRange(2, 1, last - 1, hdr.length).getValues();
  return { sh: sh, header: hdr, rows: rows };
}

function appendByHeader_(sh, header, obj) {
  const row = header.map(function (h) {
    const v = obj[h];
    return v === undefined || v === null ? '' : v;
  });
  sh.appendRow(row);
}

/* ═══════════════════ СХЕМА И МИГРАЦИЯ ═══════════════════ */
function ensureSchema_() {
  sheet_(SH_ADMINS, H_ADMINS);
  sheet_(SH_SESSIONS, H_SESSIONS);
  sheet_(SH_BOOKINGS, H_BOOKINGS);
  sheet_(SH_EXCEPTIONS, H_EXCEPTIONS);
  sheet_(SH_AUDIT, H_AUDIT);
  sheet_(SH_SETTINGS, H_SETTINGS);
  ensureColumns_(sheet_(SH_BOOKINGS, H_BOOKINGS), ['admin_id', 'telegram', 'tgchat', 'reminded']);
  ensureColumns_(sheet_(SH_EXCEPTIONS, H_EXCEPTIONS), ['admin_id']);
  /* профиль мастера: photo, specialty, role_title, services, works */
  ensureColumns_(sheet_(SH_ADMINS, H_ADMINS), ADMIN_EXTRA);
  ensureColumns_(sheet_(SH_SETTINGS, H_SETTINGS), ['key', 'value']);
  /* работы мастера — отдельный лист (в одной ячейке таблицы не больше 50 000 знаков) */
  sheet_(SH_WORKS, H_WORKS);
}

function setupOwnerWithPin(pin) {
  const p = String(pin || '').trim();
  if (p.length < SETTINGS.PIN_MIN_LEN) throw new Error('PIN не короче ' + SETTINGS.PIN_MIN_LEN + ' символов');
  ensureSchema_();
  const t = adminsTable_();
  const hdr = t.header;
  let owner = null, rowNum = -1;
  for (let i = 0; i < t.rows.length; i++) {
    const a = adminFromRow_(hdr, t.rows[i]);
    if (a.role === ROLE_OWNER) { owner = a; rowNum = i + 2; break; }
  }
  const salt = newSalt_();
  const hash = hashPin_(p, salt);
  if (!owner) {
    const id = 'a' + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    appendByHeader_(t.sh, hdr, { id: id, login: 'owner', pin_hash: hash, salt: salt, name: 'Владелец', role: ROLE_OWNER, active: 1, created_at: new Date() });
    Logger.log('Создан владелец: id=' + id + ', логин=owner');
    return { ok: true, id: id, login: 'owner' };
  }
  t.sh.getRange(rowNum, hdr.indexOf('pin_hash') + 1).setValue(hash);
  t.sh.getRange(rowNum, hdr.indexOf('salt') + 1).setValue(salt);
  deleteSessionsForAdmin_(owner.id);
  Logger.log('PIN владельца обновлён: id=' + owner.id + ', логин=' + owner.login);
  return { ok: true, id: owner.id, login: owner.login };
}

function setupOwner() {
  const p = PropertiesService.getScriptProperties().getProperty('OWNER_PIN');
  if (!p) throw new Error('Задайте Script property OWNER_PIN или вызовите setupOwnerWithPin("1234")');
  return setupOwnerWithPin(p);
}

function migrate() {
  ensureSchema_();
  const admins = readAdmins_();
  const owner = admins.filter(function (a) { return a.role === ROLE_OWNER; })[0];
  if (!owner) throw new Error('Сначала создайте владельца: setupOwnerWithPin("1234")');

  const tb = table_(SH_BOOKINGS, H_BOOKINGS);
  const iAdm = tb.header.indexOf('admin_id');
  let n1 = 0;
  for (let i = 0; i < tb.rows.length; i++) {
    if (!String(tb.rows[i][iAdm] || '').trim()) {
      tb.sh.getRange(i + 2, iAdm + 1).setValue(owner.id);
      n1++;
    }
  }
  const te = table_(SH_EXCEPTIONS, H_EXCEPTIONS);
  const iAdmE = te.header.indexOf('admin_id');
  let n2 = 0;
  for (let i = 0; i < te.rows.length; i++) {
    if (!String(te.rows[i][iAdmE] || '').trim()) {
      te.sh.getRange(i + 2, iAdmE + 1).setValue(owner.id);
      n2++;
    }
  }
  Logger.log('migrate: bookings=' + n1 + ', exceptions=' + n2 + ', owner=' + owner.id);
  return { ok: true, bookings: n1, exceptions: n2, owner: owner.id };
}

function cleanOwnerData() {
  ensureSchema_();
  const owners = readAdmins_().filter(function (a) { return a.role === ROLE_OWNER; })
    .map(function (a) { return a.id; });
  if (!owners.length) return { ok: false, message: 'Владелец не найден' };

  const tb = table_(SH_BOOKINGS, H_BOOKINGS);
  const iAdm = tb.header.indexOf('admin_id');
  let db = 0;
  for (let i = tb.rows.length - 1; i >= 0; i--) {
    if (owners.indexOf(String(tb.rows[i][iAdm] || '').trim()) >= 0) { tb.sh.deleteRow(i + 2); db++; }
  }

  const te = table_(SH_EXCEPTIONS, H_EXCEPTIONS);
  const iAdmE = te.header.indexOf('admin_id');
  let de = 0;
  for (let i = te.rows.length - 1; i >= 0; i--) {
    if (owners.indexOf(String(te.rows[i][iAdmE] || '').trim()) >= 0) { te.sh.deleteRow(i + 2); de++; }
  }

  Logger.log('cleanOwnerData: bookings=' + db + ', exceptions=' + de);
  return { ok: true, bookingsDeleted: db, exceptionsDeleted: de };
}

/* ═══════════════════ АДМИНЫ ═══════════════════ */
function adminsTable_() { return table_(SH_ADMINS, H_ADMINS, ADMIN_EXTRA); }

function adminFromRow_(h, r) {
  const o = obj_(h, r);
  const fl = o.active;
  const active = fl === true || String(fl).toLowerCase() === 'true' || String(fl) === '1' || Number(fl) === 1;
  return {
    id: String(o.id || '').trim(),
    login: String(o.login || '').trim().toLowerCase(),
    pin_hash: String(o.pin_hash || ''),
    salt: String(o.salt || ''),
    name: String(o.name || '').trim(),
    role: String(o.role || ROLE_ADMIN).trim().toLowerCase() === ROLE_OWNER ? ROLE_OWNER : ROLE_ADMIN,
    active: active,
    created_at: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at || ''),
    photo: normPhoto_(o.photo),
    specialty: normSpecialty_(o.specialty),
    role_title: normRoleTitle_(o.role_title),
    services: normServices_(o.services),
    works: worksArr_(o.works)
  };
}

function readAdmins_() {
  const t = adminsTable_();
  return t.rows.map(function (r) { return adminFromRow_(t.header, r); })
    .filter(function (a) { return a.id; });
}
function findAdminById_(id) {
  const s = String(id || '').trim();
  if (!s) return null;
  return readAdmins_().filter(function (a) { return a.id === s; })[0] || null;
}
function findAdminByLogin_(login) {
  const s = String(login || '').trim().toLowerCase();
  if (!s) return null;
  return readAdmins_().filter(function (a) { return a.login === s; })[0] || null;
}

/* Публичный профиль (без логина, хеша, соли) — с услугами и работами */
function publicAdmin_(a) {
  return {
    id: a.id, name: a.name, role: a.role, active: a.active,
    photo: a.photo || '', specialty: a.specialty || '',
    role_title: a.role_title || 'Стилист',
    services: servicesArr_(a.services), works: worksFor_(a.id)
  };
}

/* Список админов для админки (владелец видит логин, active и тексты профиля).
   works — строка (по строке на картинку): так удобно показывать в поле и править. */
function adminsOut_() {
  const wm = worksMap_();
  return readAdmins_().map(function (a) {
    const list = (wm[a.id] && wm[a.id].length) ? wm[a.id] : worksArr_(a.works);
    return {
      id: a.id, name: a.name, role: a.role, login: a.login, active: a.active,
      photo: a.photo || '', specialty: a.specialty || '',
      role_title: a.role_title || 'Стилист',
      services: a.services || '', works: list.join('\n')
    };
  });
}

/* ═══════════════════ PIN И ТОКЕНЫ ═══════════════════ */
function newSalt_() {
  return Utilities.getUuid().replace(/-/g, '').slice(0, 16);
}
function hashPin_(pin, salt) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(pin) + ':' + String(salt), Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = (bytes[i] + 256) % 256;
    hex += ('0' + b.toString(16)).slice(-2);
  }
  return hex;
}
function newToken_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 48);
}

/* ═══════════════════ СЕССИИ ═══════════════════ */
function sessionsTable_() { return table_(SH_SESSIONS, H_SESSIONS); }

function createSession_(adminId) {
  const token = newToken_();
  const now = Date.now();
  const exp = now + SETTINGS.SESSION_HOURS * 3600 * 1000;
  const t = sessionsTable_();
  appendByHeader_(t.sh, t.header, { token: token, admin_id: adminId, expires_at: exp, created_at: new Date(now) });
  const iExp = t.header.indexOf('expires_at');
  if (iExp >= 0) t.sh.getRange(t.sh.getLastRow(), iExp + 1).setNumberFormat('0');
  return { token: token, expires: new Date(exp) };
}

function sessionExpMs_(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (Object.prototype.toString.call(v) === '[object Date]') return v.getTime();
  if (typeof v === 'number') return v < 1e12 ? Math.round(v * 1000) : v;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) { const n = Number(s); return n < 1e12 ? Math.round(n * 1000) : n; }
  const t = Date.parse(s);
  return isNaN(t) ? 0 : t;
}

function getSession_(token) {
  const tok = String(token || '').trim();
  if (!tok) return null;
  const t = sessionsTable_();
  const now = Date.now();
  for (let i = 0; i < t.rows.length; i++) {
    const o = obj_(t.header, t.rows[i]);
    if (String(o.token || '').trim() !== tok) continue;
    const exp = sessionExpMs_(o.expires_at);
    if (!exp || exp <= now) return null;
    const a = findAdminById_(String(o.admin_id || '').trim());
    if (!a || !a.active) return null;
    return { token: tok, adminId: a.id, role: a.role, admin: a };
  }
  return null;
}

function deleteSession_(token) {
  const tok = String(token || '').trim();
  if (!tok) return false;
  const t = sessionsTable_();
  const iTok = t.header.indexOf('token');
  if (iTok < 0) return false;
  for (let i = t.rows.length - 1; i >= 0; i--) {
    if (String(t.rows[i][iTok] || '').trim() === tok) { t.sh.deleteRow(i + 2); return true; }
  }
  return false;
}

function deleteSessionsForAdmin_(adminId) {
  const id = String(adminId || '').trim();
  if (!id) return 0;
  const t = sessionsTable_();
  const iAdm = t.header.indexOf('admin_id');
  if (iAdm < 0) return 0;
  let n = 0;
  for (let i = t.rows.length - 1; i >= 0; i--) {
    if (String(t.rows[i][iAdm] || '').trim() === id) { t.sh.deleteRow(i + 2); n++; }
  }
  return n;
}

/* ═══════════════════ RATE LIMIT ═══════════════════ */
function rlKey_(login) { return 'rl:' + String(login || '').toLowerCase().slice(0, 40); }
function rlBlocked_(login) {
  const v = CacheService.getScriptCache().get(rlKey_(login));
  return Number(v || 0) >= SETTINGS.LOGIN_MAX_FAILS;
}
function rlFail_(login) {
  const c = CacheService.getScriptCache();
  const k = rlKey_(login);
  const n = Number(c.get(k) || 0) + 1;
  c.put(k, String(n), SETTINGS.LOGIN_BLOCK_SEC);
  return n;
}
function rlReset_(login) { CacheService.getScriptCache().remove(rlKey_(login)); }

/* ═══════════════════ АУТЕНТИФИКАЦИЯ ═══════════════════ */
function login_(p) {
  const login = String(p.login || '').trim().toLowerCase();
  const pin = String(p.pin || '').trim();
  if (!login || !pin) return { ok: false, error: 'VALIDATION', message: 'Введите логин и PIN' };
  if (rlBlocked_(login)) {
    return { ok: false, error: 'AUTH_BLOCKED', message: 'Слишком много попыток. Повторите через 5 минут' };
  }
  const a = findAdminByLogin_(login);
  const okPin = !!a && a.active && hashPin_(pin, a.salt) === a.pin_hash;
  if (!okPin) {
    const n = rlFail_(login);
    return { ok: false, error: 'AUTH', left: Math.max(0, SETTINGS.LOGIN_MAX_FAILS - n), message: 'Неверный логин или PIN' };
  }
  rlReset_(login);
  const s = createSession_(a.id);
  audit_(a.id, 'login', a.id, '');
  return { ok: true, token: s.token, me: { id: a.id, name: a.name, role: a.role, login: a.login }, expires: s.expires.toISOString() };
}

function logout_(p) {
  const token = String(p.token || '').trim();
  if (token) deleteSession_(token);
  return { ok: true };
}

/* ═══════════════════ НАСТРОЙКИ САЙТА ═══════════════════ */
function readSettings_() {
  const out = {};
  Object.keys(DEFAULT_SETTINGS_).forEach(function (k) { out[k] = DEFAULT_SETTINGS_[k]; });
  const t = table_(SH_SETTINGS, H_SETTINGS);
  t.rows.forEach(function (r) {
    const o = obj_(t.header, r);
    const k = String(o.key || '').trim();
    if (!k || !(k in DEFAULT_SETTINGS_)) return;
    out[k] = String(o.value === null || o.value === undefined ? '' : o.value);
  });
  return out;
}

function saveSettings_(s, p) {
  if (s.role !== ROLE_OWNER) return { ok: false, error: 'FORBIDDEN', message: 'Только владелец может менять настройки сайта' };
  const src = (p.settings && typeof p.settings === 'object') ? p.settings : {};
  const cur = readSettings_();
  const t = table_(SH_SETTINGS, H_SETTINGS);
  const keys = Object.keys(DEFAULT_SETTINGS_);
  const rows = keys.map(function (k) {
    const v = src[k] === undefined ? cur[k] : src[k];
    return [k, String(v === null || v === undefined ? '' : v).slice(0, 4000)];
  });
  const sh = t.sh;
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, H_SETTINGS.length).clearContent();
  sh.getRange(2, 1, rows.length, H_SETTINGS.length).setValues(rows);
  sh.getRange(2, 2, rows.length, 1).setNumberFormat('@');
  audit_(s.adminId, 'saveSettings', '', keys.length + ' keys');
  return { ok: true, settings: readSettings_() };
}

function publicSettings_() {
  return { ok: true, settings: readSettings_() };
}

/* ═══════════════════ ПУБЛИЧНЫЕ ═══════════════════ */
/* Список мастеров для сайта: с подписью роли, услугами и работами.
   Работы читаем один раз (worksMap_) — чтобы не открывать лист Works на каждого мастера. */
function publicMasters_() {
  const wm = worksMap_();
  const list = readAdmins_()
    .filter(function (a) { return a.active && a.role === ROLE_ADMIN; })
    .map(function (a) {
      const w = (wm[a.id] && wm[a.id].length) ? wm[a.id] : worksArr_(a.works);
      return profileOut_(a, w);
    });
  return { ok: true, masters: list };
}

function readExceptions_() {
  const t = table_(SH_EXCEPTIONS, H_EXCEPTIONS);
  const out = [];
  t.rows.forEach(function (r) {
    const o = obj_(t.header, r);
    const date = o.date instanceof Date ? Utilities.formatDate(o.date, SETTINGS.TIMEZONE, 'yyyy-MM-dd') : String(o.date || '').trim();
    if (!date) return;
    const slots = parseSlots_(o.slots);
    const on = flagOn_(o.on) || slots.length > 0;
    out.push({
      admin_id: String(o.admin_id || '').trim(),
      date: date,
      on: on,
      slots: slots,
      note: String(o.note || '').trim()
    });
  });
  return out;
}

function parseSlots_(v) {
  let arr;
  if (Object.prototype.toString.call(v) === '[object Array]') arr = v;
  else if (v instanceof Date) arr = [Utilities.formatDate(v, SETTINGS.TIMEZONE, 'HH:mm')];
  else if (typeof v === 'number' && isFinite(v)) {
    const mins = Math.round(v * 24 * 60);
    arr = [('0' + Math.floor(mins / 60)).slice(-2) + ':' + ('0' + (mins % 60)).slice(-2)];
  } else {
    arr = String(v === null || v === undefined ? '' : v).split(/[,;\s]+/);
  }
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

function writeExceptions_(all) {
  const t = table_(SH_EXCEPTIONS, H_EXCEPTIONS);
  const sh = t.sh, hdr = t.header;
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, hdr.length).clearContent();

  const iOn = hdr.indexOf('on'), iSlots = hdr.indexOf('slots');
  const total = Math.max(sh.getMaxRows() - 1, 1);
  if (iOn >= 0) sh.getRange(2, iOn + 1, total, 1).setNumberFormat('@');
  if (iSlots >= 0) sh.getRange(2, iSlots + 1, total, 1).setNumberFormat('@');

  if (!all.length) return;
  const rows = all.map(function (e) {
    const o = { admin_id: e.admin_id, date: e.date, on: e.on ? '1' : '0', slots: (e.slots || []).join(', '), note: e.note || '' };
    return hdr.map(function (h) { return o[h] !== undefined ? o[h] : ''; });
  });
  sh.getRange(2, 1, rows.length, hdr.length).setValues(rows);
}

function schedFor_(adminId, date, exceptions) {
  const list = (exceptions || []).filter(function (e) { return e.admin_id === adminId && e.date === date; });
  if (!list.length) return { on: false, slots: [] };
  return { on: !!list[0].on, slots: (list[0].slots || []).slice() };
}

function readBookings_() {
  const t = table_(SH_BOOKINGS, H_BOOKINGS, ['telegram', 'tgchat', 'reminded']);
  const tz = SETTINGS.TIMEZONE;
  return t.rows.map(function (r) {
    const o = obj_(t.header, r);
    return {
      id: String(o.id || '').trim(),
      admin_id: String(o.admin_id || '').trim(),
      date: o.date instanceof Date ? Utilities.formatDate(o.date, tz, 'yyyy-MM-dd') : String(o.date || '').trim(),
      time: o.time instanceof Date ? Utilities.formatDate(o.time, tz, 'HH:mm') : String(o.time || '').trim().slice(0, 5),
      name: String(o.name || '').trim(),
      contact: String(o.contact || '').trim(),
      comment: String(o.comment || '').trim(),
      status: String(o.status || STATUS_NEW).trim(),
      created_at: o.created_at instanceof Date ? Utilities.formatDate(o.created_at, tz, 'yyyy-MM-dd HH:mm') : String(o.created_at || ''),
      telegram: String(o.telegram || '').trim(),
      tgchat: String(o.tgchat || '').trim(),
      reminded: String(o.reminded || '').trim()
    };
  }).filter(function (b) { return b.id || b.date; });
}

function publicSchedule_(p) {
  const key = String(p.admin_id || p.login || p.m || '').trim();
  if (!key) return { ok: false, error: 'NO_ADMIN', message: 'Не выбран мастер' };
  const a = findAdminById_(key) || findAdminByLogin_(key);
  if (!a || !a.active || a.role !== ROLE_ADMIN) return { ok: false, error: 'NO_ADMIN', message: 'Мастер не найден или недоступен' };
  const today = todayStr_();
  const exc = readExceptions_().filter(function (e) { return e.admin_id === a.id && e.date >= today; });
  const busy = readBookings_()
    .filter(function (b) { return b.admin_id === a.id && b.status !== STATUS_CANCELLED && b.date >= today; })
    .map(function (b) { return { date: b.date, time: b.time }; });
  return {
    ok: true,
    admin: profileOut_(a, worksFor_(a.id)),
    exceptions: exc,
    busy: busy,
    daysAhead: SETTINGS.DAYS_AHEAD,
    timezone: SETTINGS.TIMEZONE,
    time: nowIso_()
  };
}

function publicBook_(p) {
  const adminId = String(p.admin_id || '').trim();
  const date = String(p.date || '').trim();
  const time = String(p.time || '').trim();
  const name = clean_(p.name).slice(0, 80);
  const contact = clean_(p.contact).slice(0, 60);
  const comment = clean_(p.comment).slice(0, 300);

  if (!adminId) return { ok: false, error: 'VALIDATION', message: 'Не выбран мастер' };
  if (name.length < 2) return { ok: false, error: 'VALIDATION', field: 'name', message: 'Укажите имя' };
  if (!/^\d{10,15}$/.test(contact.replace(/\D/g, ''))) return { ok: false, error: 'VALIDATION', field: 'contact', message: 'Укажите телефон' };
  if (!isValidDateStr_(date)) return { ok: false, error: 'VALIDATION', field: 'date', message: 'Некорректная дата' };
  if (!/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'VALIDATION', field: 'time', message: 'Некорректное время' };
  if (date < todayStr_()) return { ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла' };

  const a = findAdminById_(adminId);
  if (!a || !a.active || a.role !== ROLE_ADMIN) return { ok: false, error: 'NO_ADMIN', message: 'Мастер недоступен' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' };
  try {
    const exc = readExceptions_();
    const day = schedFor_(a.id, date, exc);
    if (!day.on || !day.slots.length) return { ok: false, error: 'DAY_CLOSED', message: 'В этот день мастер не принимает' };
    if (day.slots.indexOf(time) === -1) return { ok: false, error: 'TIME_CLOSED', message: 'На это время запись не ведётся' };

    const rows = readBookings_();
    const taken = rows.some(function (b) {
      return b.status !== STATUS_CANCELLED && b.admin_id === a.id && b.date === date && b.time === time;
    });
    if (taken) return { ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже заняли — выберите другое' };

    const id = 'B-' + Utilities.formatDate(new Date(), SETTINGS.TIMEZONE, 'yyMMdd') + '-' + time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);
    const tb = table_(SH_BOOKINGS, H_BOOKINGS);
    const booking = {
      id: id, admin_id: a.id, date: date, time: time, name: name, contact: contact,
      comment: comment, status: STATUS_NEW, created_at: new Date()
    };
    appendByHeader_(tb.sh, tb.header, booking);
    audit_(a.id, 'publicBook', id, a.id);
    try { notifyOwner_(a, booking); } catch (e) {}
    return { ok: true, id: id, admin: { id: a.id, name: a.name }, date: date, time: time };
  } finally {
    lock.releaseLock();
  }
}

/* ═══════════════════ КЛИЕНТ: СВОЯ ЗАПИСЬ ═══════════════════ */
function clientFind_(p) {
  const code = String(p.code || p.id || '').trim().toUpperCase();
  const phone = String(p.phone || p.contact || '').replace(/\D/g, '').slice(-10);
  if (!code || phone.length < 10) return { ok: false, error: 'VALIDATION', message: 'Укажите код записи и телефон' };
  const b = readBookings_().filter(function (x) { return String(x.id).toUpperCase() === code; })[0];
  if (!b || String(b.contact).replace(/\D/g, '').slice(-10) !== phone) {
    return { ok: false, error: 'NOT_FOUND', message: 'Запись с таким кодом и телефоном не найдена' };
  }
  const a = findAdminById_(b.admin_id);
  return {
    ok: true,
    booking: {
      id: b.id, date: b.date, time: b.time, status: b.status, name: b.name,
      comment: b.comment, admin_id: b.admin_id, master: a ? a.name : ''
    }
  };
}

function clientCancel_(p) {
  const f = clientFind_(p);
  if (!f.ok) return f;
  const b = f.booking;
  if (b.status === STATUS_CANCELLED) return { ok: true, already: true, booking: b };
  if (b.date < todayStr_() || (b.date === todayStr_() && b.time <= Utilities.formatDate(new Date(), SETTINGS.TIMEZONE, 'HH:mm'))) {
    return { ok: false, error: 'DATE_PAST', message: 'Запись уже прошла' };
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз' };
  try {
    const t = table_(SH_BOOKINGS, H_BOOKINGS);
    const iId = t.header.indexOf('id'), iSt = t.header.indexOf('status');
    for (let i = 0; i < t.rows.length; i++) {
      if (String(t.rows[i][iId] || '').trim() === b.id) {
        t.sh.getRange(i + 2, iSt + 1).setValue(STATUS_CANCELLED);
        audit_(b.admin_id, 'clientCancel', b.id, '');
        return { ok: true, booking: { id: b.id, status: STATUS_CANCELLED } };
      }
    }
    return { ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' };
  } finally { lock.releaseLock(); }
}

function clientReschedule_(p) {
  const f = clientFind_(p);
  if (!f.ok) return f;
  const b = f.booking;
  const date = String(p.date || '').trim();
  const time = String(p.time || '').trim();
  if (!isValidDateStr_(date) || !/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'VALIDATION', message: 'Выберите дату и время' };
  if (b.status === STATUS_CANCELLED) return { ok: false, error: 'CANCELLED', message: 'Запись отменена' };
  if (b.date < todayStr_() || (b.date === todayStr_() && b.time <= Utilities.formatDate(new Date(), SETTINGS.TIMEZONE, 'HH:mm'))) {
    return { ok: false, error: 'DATE_PAST', message: 'Запись уже прошла' };
  }
  if (date === b.date && time === b.time) return { ok: true, unchanged: true, booking: b };

  const master = findAdminById_(b.admin_id);
  if (!master || !master.active || master.role !== ROLE_ADMIN) {
    return { ok: false, error: 'NO_ADMIN', message: 'Мастер больше не принимает — позвоните нам' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз' };
  try {
    const day = schedFor_(b.admin_id, date, readExceptions_());
    if (!day.on || day.slots.indexOf(time) === -1) return { ok: false, error: 'TIME_CLOSED', message: 'На это время запись не ведётся' };
    const rows = readBookings_();
    if (rows.some(function (x) { return x.status !== STATUS_CANCELLED && x.admin_id === b.admin_id && x.date === date && x.time === time && x.id !== b.id; })) {
      return { ok: false, error: 'SLOT_BUSY', message: 'Это окошко уже заняли' };
    }
    const t = table_(SH_BOOKINGS, H_BOOKINGS);
    const iId = t.header.indexOf('id'), iD = t.header.indexOf('date'), iT = t.header.indexOf('time');
    const iRem = t.header.indexOf('reminded');
    for (let i = 0; i < t.rows.length; i++) {
      if (String(t.rows[i][iId] || '').trim() === b.id) {
        t.sh.getRange(i + 2, iD + 1).setValue(date);
        t.sh.getRange(i + 2, iT + 1).setValue(time);
        if (iRem >= 0) t.sh.getRange(i + 2, iRem + 1).setValue('');
        audit_(b.admin_id, 'clientReschedule', b.id, b.date + ' ' + b.time + ' -> ' + date + ' ' + time);
        return { ok: true, booking: { id: b.id, date: date, time: time, status: b.status } };
      }
    }
    return { ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' };
  } finally { lock.releaseLock(); }
}

/* ═══════════════════ АДМИНКА ═══════════════════ */
function handleAdmin_(s, p) {
  const allB = readBookings_();
  const allE = readExceptions_();
  const allA = readAdmins_();
  const st = readSettings_();
  const defSlots = parseSlots_(st.default_slots);

  let bookings, exceptions, adminsList = null, settingsOut = null;

  if (s.role === ROLE_OWNER) {
    bookings = allB;
    exceptions = allE;
    adminsList = adminsOut_();
    settingsOut = st;
  } else {
    bookings = allB.filter(function (b) { return b.admin_id === s.adminId; });
    exceptions = allE.filter(function (e) { return e.admin_id === s.adminId; });
  }

  return {
    ok: true,
    me: { id: s.adminId, name: s.admin.name, role: s.role, login: s.admin.login },
    /* свой профиль — для вкладки «Мой профиль» (услуги, работы, фото) */
    profile: profileOut_(s.admin, worksFor_(s.adminId)),
    admins: adminsList,
    settings: settingsOut,
    bookings: bookings,
    exceptions: exceptions,
    defaultSlots: defSlots,
    daysAhead: SETTINGS.DAYS_AHEAD,
    timezone: SETTINGS.TIMEZONE,
    time: nowIso_()
  };
}

function saveExceptions_(s, p) {
  const from = String(p.from || '').trim();
  const to = String(p.to || '').trim() || from;
  const mode = String(p.mode || '').trim().toLowerCase();
  const slots = parseSlots_(p.slots);

  if (!isValidDateStr_(from) || !isValidDateStr_(to)) return { ok: false, error: 'VALIDATION', message: 'Некорректная дата' };
  if (from > to) return { ok: false, error: 'VALIDATION', message: 'Дата начала позже даты конца' };
  if (diffDays_(from, to) > 366) return { ok: false, error: 'VALIDATION', message: 'Период длиннее года' };
  if (mode !== 'open' && mode !== 'closed' && mode !== 'clear') return { ok: false, error: 'VALIDATION', message: 'Неизвестный режим' };
  if (mode === 'open' && !slots.length) return { ok: false, error: 'VALIDATION', message: 'Впишите время, например 10:00, 11:30' };

  let adminId = s.adminId;
  if (s.role === ROLE_OWNER) {
    adminId = String(p.admin_id || '').trim();
    const target = adminId ? findAdminById_(adminId) : null;
    if (!target || target.role !== ROLE_ADMIN || !target.active) {
      return { ok: false, error: 'VALIDATION', message: 'Выберите мастера' };
    }
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз' };
  try {
    const all = readExceptions_();
    const dates = dateRange_(from, to);
    const keep = all.filter(function (e) { return !(e.admin_id === adminId && dates.indexOf(e.date) >= 0); });
    if (mode !== 'clear') {
      dates.forEach(function (d) {
        keep.push({ admin_id: adminId, date: d, on: mode === 'open', slots: mode === 'open' ? slots.slice() : [], note: '' });
      });
    }
    writeExceptions_(keep);
    audit_(s.adminId, 'saveExceptions', adminId, mode + ' ' + from + '..' + to);

    const all2 = readExceptions_();
    const excOut = (s.role === ROLE_OWNER) ? all2 : all2.filter(function (e) { return e.admin_id === adminId; });
    return { ok: true, exceptions: excOut, time: nowIso_() };
  } finally {
    lock.releaseLock();
  }
}

function createBooking_(s, p) {
  let targetId;
  if (s.role === ROLE_OWNER) {
    targetId = String(p.admin_id || '').trim();
    const target = targetId ? findAdminById_(targetId) : null;
    if (!target || target.role !== ROLE_ADMIN || !target.active) {
      return { ok: false, error: 'VALIDATION', message: 'Выберите мастера' };
    }
  } else {
    targetId = s.adminId;
  }

  const date = String(p.date || '').trim();
  const time = String(p.time || '').trim();
  const name = clean_(p.name).slice(0, 80);
  const contact = clean_(p.contact).slice(0, 60);
  const comment = clean_(p.comment).slice(0, 300);

  if (!isValidDateStr_(date)) return { ok: false, error: 'VALIDATION', message: 'Некорректная дата' };
  if (date < todayStr_()) return { ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла' };
  if (!/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'VALIDATION', message: 'Время в формате ЧЧ:ММ' };
  if (name.length < 2) return { ok: false, error: 'VALIDATION', message: 'Укажите имя клиента' };
  if (!/^\d{10,15}$/.test(contact.replace(/\D/g, ''))) return { ok: false, error: 'VALIDATION', message: 'Укажите телефон' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз' };
  try {
    const day = schedFor_(targetId, date, readExceptions_());
    if (!day.on || !day.slots.length) return { ok: false, error: 'DAY_CLOSED', message: 'В этот день мастер не принимает' };
    if (day.slots.indexOf(time) === -1) return { ok: false, error: 'TIME_CLOSED', message: 'На это время запись не ведётся' };

    const rows = readBookings_();
    if (rows.some(function (b) {
      return b.status !== STATUS_CANCELLED && b.admin_id === targetId && b.date === date && b.time === time;
    })) {
      return { ok: false, error: 'SLOT_BUSY', message: 'Окошко уже занято' };
    }

    const id = 'B-' + Utilities.formatDate(new Date(), SETTINGS.TIMEZONE, 'yyMMdd') + '-' +
               time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);
    const tb = table_(SH_BOOKINGS, H_BOOKINGS);
    const booking = { id: id, admin_id: targetId, date: date, time: time, name: name,
                      contact: contact, comment: comment, status: STATUS_NEW, created_at: new Date() };
    appendByHeader_(tb.sh, tb.header, booking);
    audit_(s.adminId, 'createBooking', id, targetId);
    return { ok: true, booking: { id: id, admin_id: targetId, date: date, time: time,
                                  name: name, contact: contact, comment: comment, status: STATUS_NEW } };
  } finally {
    lock.releaseLock();
  }
}

function handleBookingStatus_(s, p, status) {
  const id = String(p.id || '').trim();
  if (!id) return { ok: false, error: 'VALIDATION', message: 'Не указан код записи' };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз' };
  try {
    const t = table_(SH_BOOKINGS, H_BOOKINGS);
    const hdr = t.header;
    const iId = hdr.indexOf('id'), iStatus = hdr.indexOf('status'), iAdmin = hdr.indexOf('admin_id');
    const iDate = hdr.indexOf('date'), iTime = hdr.indexOf('time');

    let rowNum = -1, row = null;
    for (let i = 0; i < t.rows.length; i++) {
      if (String(t.rows[i][iId] || '').trim() === id) { rowNum = i + 2; row = t.rows[i]; break; }
    }
    if (rowNum < 0) return { ok: false, error: 'NOT_FOUND', message: 'Запись не найдена' };

    const ownerId = String(row[iAdmin] || '').trim();
    if (ownerId !== s.adminId && s.role !== ROLE_OWNER) {
      return { ok: false, error: 'FORBIDDEN', message: 'Это запись другого администратора' };
    }

    const toDate = function (v) { return v instanceof Date ? Utilities.formatDate(v, SETTINGS.TIMEZONE, 'yyyy-MM-dd') : String(v || '').trim(); };
    const toTime = function (v) { return v instanceof Date ? Utilities.formatDate(v, SETTINGS.TIMEZONE, 'HH:mm') : String(v || '').trim().slice(0, 5); };

    if (status === STATUS_NEW) {
      const date = toDate(row[iDate]);
      const time = toTime(row[iTime]);
      const taken = t.rows.some(function (r) {
        const rId = String(r[iId] || '').trim();
        if (rId === id) return false;
        if (String(r[iStatus] || STATUS_NEW).trim() === STATUS_CANCELLED) return false;
        if (String(r[iAdmin] || '').trim() !== ownerId) return false;
        return toDate(r[iDate]) === date && toTime(r[iTime]) === time;
      });
      if (taken) return { ok: false, error: 'SLOT_BUSY', message: 'Окошко уже занято другой записью' };
    }

    t.sh.getRange(rowNum, iStatus + 1).setValue(status === STATUS_NEW ? STATUS_NEW : STATUS_CANCELLED);
    audit_(s.adminId, status === STATUS_NEW ? 'restoreBooking' : 'cancelBooking', id, ownerId);
    return { ok: true, id: id, status: status };
  } finally {
    lock.releaseLock();
  }
}

/* ═══════════════════ ВЛАДЕЛЕЦ ═══════════════════ */
function addAdmin_(s, p) {
  if (s.role !== ROLE_OWNER) return { ok: false, error: 'FORBIDDEN', message: 'Только владелец может добавлять администраторов' };
  const login = String(p.login || '').trim().toLowerCase();
  const pin = String(p.pin || '').trim();
  const name = clean_(p.name).slice(0, 60) || ('Мастер ' + login);
  const specialty = normSpecialty_(p.specialty);
  const photo = normPhoto_(p.photo);
  if (!/^[a-z0-9_.-]{3,32}$/.test(login)) return { ok: false, error: 'VALIDATION', message: 'Логин: 3–32 символа, латиница, цифры, точка, дефис' };
  if (pin.length < SETTINGS.PIN_MIN_LEN) return { ok: false, error: 'VALIDATION', message: 'PIN не короче ' + SETTINGS.PIN_MIN_LEN + ' символов' };
  if (p.photo !== undefined && String(p.photo).trim() !== '' && !photo) {
    return { ok: false, error: 'VALIDATION', message: 'Фото: нужна ссылка http(s) или картинка из админки (data:image/...;base64)' };
  }

  const t = adminsTable_();
  const exists = t.rows.some(function (r) { return String(obj_(t.header, r).login || '').trim().toLowerCase() === login; });
  if (exists) return { ok: false, error: 'VALIDATION', message: 'Такой логин уже занят' };

  const id = 'a' + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
  const salt = newSalt_();
  appendByHeader_(t.sh, t.header, {
    id: id, login: login, pin_hash: hashPin_(pin, salt), salt: salt, name: name,
    role: ROLE_ADMIN, active: 1, created_at: new Date(), photo: photo, specialty: specialty,
    role_title: normRoleTitle_(p.role_title), services: normServices_(p.services), works: ''
  });
  /* работы — в лист Works */
  if (p.works !== undefined) setWorks_(id, normWorks_(p.works));

  audit_(s.adminId, 'addAdmin', id, login);
  return {
    ok: true,
    admin: { id: id, login: login, name: name, role: ROLE_ADMIN, active: true, photo: photo, specialty: specialty,
             role_title: normRoleTitle_(p.role_title), services: normServices_(p.services), works: worksFor_(id) },
    admins: adminsOut_()
  };
}

function updateAdmin_(s, p) {
  if (s.role !== ROLE_OWNER) return { ok: false, error: 'FORBIDDEN', message: 'Только владелец может менять администраторов' };
  const id = String(p.id || '').trim();
  if (!id) return { ok: false, error: 'VALIDATION', message: 'Не указан администратор' };

  const t = adminsTable_();
  const hdr = t.header;
  const iId = hdr.indexOf('id');
  let rowNum = -1, cur = null;
  for (let i = 0; i < t.rows.length; i++) {
    if (String(t.rows[i][iId] || '').trim() === id) { rowNum = i + 2; cur = adminFromRow_(hdr, t.rows[i]); break; }
  }
  if (rowNum < 0) return { ok: false, error: 'NOT_FOUND', message: 'Администратор не найден' };
  if (cur.role === ROLE_OWNER && cur.id !== s.adminId) {
    return { ok: false, error: 'FORBIDDEN', message: 'Владельца не может менять другой администратор' };
  }
  if (cur.role === ROLE_OWNER && p.active !== undefined && !p.active) {
    return { ok: false, error: 'FORBIDDEN', message: 'Нельзя деактивировать владельца' };
  }

  let pinChanged = false;
  if (p.name !== undefined) t.sh.getRange(rowNum, hdr.indexOf('name') + 1).setValue(clean_(p.name).slice(0, 60));

  if (p.specialty !== undefined) {
    const iSpec = hdr.indexOf('specialty');
    if (iSpec >= 0) t.sh.getRange(rowNum, iSpec + 1).setValue(normSpecialty_(p.specialty));
  }

  /* подпись роли, услуги и цены — текстовые колонки */
  function putText(col, val) {
    const i = hdr.indexOf(col);
    if (i < 0) return;
    const cell = t.sh.getRange(rowNum, i + 1);
    cell.setNumberFormat('@');
    cell.setValue(val);
  }
  if (p.role_title !== undefined) putText('role_title', normRoleTitle_(p.role_title));
  if (p.services !== undefined) putText('services', normServices_(p.services));

  /* работы мастера — отдельный лист Works (в одной ячейке таблицы не больше 50 000 знаков) */
  if (p.works !== undefined) {
    const want = splitWorks_(p.works);
    const list = normWorks_(p.works);
    if (want.length && !list.length) {
      return { ok: false, error: 'VALIDATION', message: 'Работы: нужны ссылки http(s) или картинки из админки (до 8 штук)' };
    }
    setWorks_(id, list);
    putText('works', '');          /* старую колонку больше не используем */
  }

  if (p.photo !== undefined) {
    const rawPhoto = String(p.photo === null ? '' : p.photo).trim();
    const photo = rawPhoto ? normPhoto_(rawPhoto) : '';
    if (rawPhoto && !photo) {
      return { ok: false, error: 'VALIDATION', message: 'Фото: нужна ссылка http(s) или картинка из админки (data:image/...;base64)' };
    }
    putText('photo', photo);
  }

  if (p.login !== undefined) {
    const login = String(p.login).trim().toLowerCase();
    if (login && login !== cur.login) {
      if (!/^[a-z0-9_.-]{3,32}$/.test(login)) return { ok: false, error: 'VALIDATION', message: 'Логин: 3–32 символа, латиница, цифры, точка, дефис' };
      const dup = t.rows.some(function (r) {
        const o = obj_(hdr, r);
        return String(o.id || '').trim() !== id && String(o.login || '').trim().toLowerCase() === login;
      });
      if (dup) return { ok: false, error: 'VALIDATION', message: 'Такой логин уже занят' };
      putText('login', login);
      pinChanged = true;
    }
  }

  if (p.active !== undefined) t.sh.getRange(rowNum, hdr.indexOf('active') + 1).setValue(p.active ? 1 : 0);
  if (p.pin !== undefined && String(p.pin).trim() !== '') {
    const pin = String(p.pin).trim();
    if (pin.length < SETTINGS.PIN_MIN_LEN) return { ok: false, error: 'VALIDATION', message: 'PIN не короче ' + SETTINGS.PIN_MIN_LEN + ' символов' };
    const salt = newSalt_();
    t.sh.getRange(rowNum, hdr.indexOf('salt') + 1).setValue(salt);
    t.sh.getRange(rowNum, hdr.indexOf('pin_hash') + 1).setValue(hashPin_(pin, salt));
    pinChanged = true;
  }

  const deactivated = p.active !== undefined && !p.active;
  let killed = 0;
  if (pinChanged || deactivated) killed = deleteSessionsForAdmin_(id);
  audit_(s.adminId, 'updateAdmin', id, (pinChanged ? 'pin ' : '') + (deactivated ? 'off' : ''));
  return { ok: true, id: id, sessionsKilled: killed, admins: adminsOut_() };
}

function deleteAdmin_(s, p) {
  if (s.role !== ROLE_OWNER) return { ok: false, error: 'FORBIDDEN', message: 'Только владелец может удалять администраторов' };
  const id = String(p.id || '').trim();
  if (!id) return { ok: false, error: 'VALIDATION', message: 'Не указан администратор' };

  const t = adminsTable_();
  const iId = t.header.indexOf('id');
  let rowNum = -1, cur = null;
  for (let i = 0; i < t.rows.length; i++) {
    if (String(t.rows[i][iId] || '').trim() === id) { rowNum = i + 2; cur = adminFromRow_(t.header, t.rows[i]); break; }
  }
  if (rowNum < 0) return { ok: false, error: 'NOT_FOUND', message: 'Администратор не найден' };
  if (cur.role === ROLE_OWNER) return { ok: false, error: 'FORBIDDEN', message: 'Нельзя удалить владельца' };

  const future = readBookings_().filter(function (b) {
    return b.admin_id === id && b.status !== STATUS_CANCELLED && b.date >= todayStr_();
  }).length;

  t.sh.deleteRow(rowNum);
  deleteSessionsForAdmin_(id);
  try { setWorks_(id, []); } catch (e) {}      /* работы мастера — тоже удаляем */

  const all = readExceptions_();
  const keep = all.filter(function (e) { return e.admin_id !== id; });
  const removed = all.length - keep.length;
  writeExceptions_(keep);

  audit_(s.adminId, 'deleteAdmin', id, cur.login || '');
  return { ok: true, futureBookings: future, removedExceptions: removed, admins: adminsOut_() };
}

/* ═══════════════════ АУДИТ И УВЕДОМЛЕНИЕ ═══════════════════ */
function audit_(adminId, action, target, meta) {
  try {
    const t = table_(SH_AUDIT, H_AUDIT);
    appendByHeader_(t.sh, t.header, { ts: new Date(), admin_id: adminId || '', action: action || '', target: target || '', meta: meta || '' });
  } catch (e) {}
}

function notifyOwner_(admin, booking) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TELEGRAM_BOT_TOKEN');
  const chat = props.getProperty('TELEGRAM_CHAT_ID');
  if (!token || !chat) return false;
  const text = '<b>Новая запись</b>\n' +
    'Мастер: ' + escHtml_(admin.name) + '\n' +
    'Дата: ' + escHtml_(booking.date) + ' в ' + escHtml_(booking.time) + '\n' +
    'Клиент: ' + escHtml_(booking.name) + '\n' +
    'Телефон: ' + escHtml_(booking.contact) + '\n' +
    (booking.comment ? 'Комментарий: ' + escHtml_(booking.comment) + '\n' : '') +
    'Код: ' + escHtml_(booking.id);
  UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ chat_id: chat, text: text, parse_mode: 'HTML' }),
    muteHttpExceptions: true
  });
  return true;
}

/* ═══════════════════ ОБРАБОТЧИК ═══════════════════ */
function handle(payload) {
  const p = payload || {};
  const action = String(p.action || '').trim();
  try {
    if (action === 'ping') return { ok: true, pong: true, time: nowIso_() };
    if (action === 'publicMasters') return publicMasters_();
    if (action === 'publicSchedule') return publicSchedule_(p);
    if (action === 'publicBook') return publicBook_(p);
    if (action === 'publicSettings') return publicSettings_();
    if (action === 'login') return login_(p);
    if (action === 'logout') return logout_(p);
    if (action === 'lookup') return clientFind_(p);
    if (action === 'cancelByClient') return clientCancel_(p);
    if (action === 'rescheduleByClient') return clientReschedule_(p);

    /* всё остальное — только с валидной сессией */
    const s = getSession_(p.token);
    if (!s) return { ok: false, error: 'AUTH', message: 'Сессия истекла — войдите снова' };

    if (action === 'admin') return handleAdmin_(s, p);
    if (action === 'saveExceptions') return saveExceptions_(s, p);
    if (action === 'cancelBooking') return handleBookingStatus_(s, p, STATUS_CANCELLED);
    if (action === 'restoreBooking') return handleBookingStatus_(s, p, STATUS_NEW);
    if (action === 'addAdmin') return addAdmin_(s, p);
    if (action === 'updateAdmin') return updateAdmin_(s, p);
    if (action === 'updateOwnProfile') return updateOwnProfile_(s, p);
    if (action === 'createBooking') return createBooking_(s, p);
    if (action === 'deleteAdmin') return deleteAdmin_(s, p);
    if (action === 'getSettings') {
      if (s.role !== ROLE_OWNER) return { ok: false, error: 'FORBIDDEN', message: 'Только владелец' };
      return { ok: true, settings: readSettings_() };
    }
    if (action === 'saveSettings') return saveSettings_(s, p);

    return { ok: false, error: 'UNKNOWN_ACTION' };
  } catch (err) {
    return { ok: false, error: 'SERVER', message: String(err && err.message || err) };
  }
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  const cb = p.callback || '';
  const payload = {};
  Object.keys(p).forEach(function (k) { if (k !== 'callback') payload[k] = p[k]; });
  return out_(handle(payload), cb);
}

function doPost(e) {
  let payload;
  try {
    payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return out_({ ok: false, error: 'BAD_JSON', message: 'Некорректный формат запроса' });
  }
  if (!payload || typeof payload !== 'object' || Object.prototype.toString.call(payload) === '[object Array]') {
    return out_({ ok: false, error: 'BAD_JSON', message: 'Некорректный формат запроса' });
  }
  return out_(handle(payload), '');
}

/* ═══════════════════ ПРОВЕРКА ═══════════════════ */
function testSetup() {
  ensureSchema_();
  Logger.log('ID таблицы: ' + getSpreadsheet().getId());
  Logger.log('Сохранённый ID: ' + getSpreadsheetId());
  const admins = readAdmins_();
  Logger.log('Админов: ' + admins.length);
  admins.forEach(function (a) {
    Logger.log('  ' + a.id + ' · ' + a.login + ' · ' + a.name + ' · ' + a.role + ' · active=' + a.active +
      ' · role_title=' + (a.role_title || '—') +
      ' · specialty=' + (a.specialty || '—') +
      ' · photo=' + (a.photo ? 'есть' : 'нет') +
      ' · услуг=' + servicesArr_(a.services).length +
      ' · работ=' + worksFor_(a.id).length);
  });
  const b = readBookings_();
  Logger.log('Записей: ' + b.length + ', без admin_id: ' + b.filter(function (x) { return !x.admin_id; }).length);
  const e = readExceptions_();
  Logger.log('Исключений: ' + e.length + ', без admin_id: ' + e.filter(function (x) { return !x.admin_id; }).length);
  const s = sessionsTable_();
  Logger.log('Сессий: ' + s.rows.length);
  const st = readSettings_();
  Logger.log('Настроек: ' + Object.keys(st).length + ' (default_slots=' + st.default_slots.slice(0, 40) + '…)');
  const w = worksMap_();
  Logger.log('Мастеров с работами: ' + Object.keys(w).length);
}

function debugExceptions() {
  const t = table_(SH_EXCEPTIONS, H_EXCEPTIONS);
  Logger.log('Заголовок: ' + JSON.stringify(t.header));
  t.rows.slice(-12).forEach(function (r) {
    Logger.log(r.map(function (v) { return typeof v + ':' + String(v); }).join(' | '));
  });
  Logger.log('Прочитано: ' + JSON.stringify(readExceptions_().slice(-6)));
}

/* Диагностика работ: сколько строк в листе Works и какие у них длины */
function debugWorks() {
  const t = worksTable_();
  Logger.log('Заголовок Works: ' + JSON.stringify(t.header) + ', строк: ' + t.rows.length);
  t.rows.forEach(function (r, i) {
    const o = obj_(t.header, r);
    const s = String(o.photo || '');
    Logger.log((i + 2) + ' · admin=' + o.admin_id + ' · sort=' + o.sort + ' · длина=' + s.length +
      ' · начало=' + s.slice(0, 40));
  });
  Logger.log('Карта работ: ' + JSON.stringify(Object.keys(worksMap_())));
}
