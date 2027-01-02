/* ═══════════════════════════════════════════════════════════════════════
   «Свободное Окно» — профиль мастера: подпись роли, услуги и цены, работы.
   Отдельный файл Apps Script: работает вместе с Code.gs (функции общие).
   Лист Admins, новые колонки: role_title, services, works (добавляются сами).
   Работы хранятся в отдельном листе Works: id | admin_id | photo | sort | created_at.
   Отдельный лист нужен потому, что в одной ячейке Google Таблиц не больше
   50 000 знаков, а сжатая картинка (data:image/...;base64) — до 48 000.
   ═══════════════════════════════════════════════════════════════════════ */

const PROFILE_COLS = ['role_title', 'services', 'works'];
const SH_WORKS = 'Works';
const H_WORKS = ['id', 'admin_id', 'photo', 'sort', 'created_at'];
const WORKS_MAX = 8;                 /* максимум работ у мастера */
const WORK_PHOTO_LIMIT = 48000;      /* максимум знаков в одной картинке data:image */

/* Подпись под именем: «Стилист», «Топ-барбер» и т. п. Пусто → «Стилист» */
function normRoleTitle_(v) {
  const s = clean_(v).slice(0, 40);
  return s || 'Стилист';
}

/* Услуги и цены: строка «Название | Длительность | Цена», каждая с новой строки.
   Чистим пробелы, до 20 услуг, каждая до 120 знаков. Возвращаем нормализованный текст. */
function normServices_(v) {
  let s = Object.prototype.toString.call(v) === '[object Array]' ? v.join('\n')
    : String(v === null || v === undefined ? '' : v);
  s = s.replace(/\r/g, '').replace(/[\t\u0000-\u001F\u007F]/g, ' ');
  const out = [];
  s.split('\n').forEach(function (line) {
    const t = line.replace(/\s*\|\s*/g, ' | ').replace(/\s+/g, ' ').trim();
    if (!t || t === '|') return;
    if (out.length < 20) out.push(t.slice(0, 120));
  });
  return out.join('\n');
}

/* Текст услуг → массив для публичного ответа: [{name, dur, price}] */
function servicesArr_(v) {
  return normServices_(v).split('\n').filter(Boolean).map(function (line) {
    const p = line.split('|').map(function (x) { return x.trim(); });
    return { name: p[0] || '', dur: p[1] || '', price: p[2] || '' };
  });
}

/* ═══ Работы мастера ═══ */

/* Разбивает текст или массив работ на отдельные адреса.
   ВАЖНО: у data:image/png;base64,AAAA... внутри есть запятая — её резать нельзя!
   Поэтому строки делим только по переводу строки, а запятая — разделитель лишь
   для обычных ссылок (http://…). */
function splitWorks_(v) {
  const src = Object.prototype.toString.call(v) === '[object Array]'
    ? v.slice()
    : String(v === null || v === undefined ? '' : v).split('\n');
  const out = [];
  src.forEach(function (x) {
    const s = String(x === null || x === undefined ? '' : x).trim();
    if (!s) return;
    if (/^data:image\//i.test(s)) { out.push(s); return; }
    s.split(',').forEach(function (t) { const q = t.trim(); if (q) out.push(q); });
  });
  return out;
}

/* Работы → МАССИВ проверенных ссылок (до 8). Не строка! */
function normWorks_(v) {
  const out = [];
  splitWorks_(v).forEach(function (x) {
    if (out.length >= WORKS_MAX) return;
    const raw = String(x).trim();
    /* своя проверка для data:image — свой лимит знаков, чтобы работы были легче аватарки */
    let u = '';
    if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(raw)) {
      u = raw.length <= WORK_PHOTO_LIMIT ? raw : '';
    } else {
      u = normPhoto_(raw);
    }
    if (u && out.indexOf(u) === -1) out.push(u);
  });
  return out;
}

/* Старое поле Admins.works (ссылки через перевод строки) → массив */
function worksArr_(v) {
  return normWorks_(v);
}

function worksTable_() {
  return table_(SH_WORKS, H_WORKS);
}

/* Все работы всех мастеров: { adminId: [ссылка, ...] } — одно чтение листа */
function worksMap_() {
  const tmp = {};
  let rows = [];
  try {
    const t = worksTable_();
    const iA = t.header.indexOf('admin_id');
    const iP = t.header.indexOf('photo');
    const iS = t.header.indexOf('sort');
    t.rows.forEach(function (r) {
      const aid = String(r[iA] || '').trim();
      if (!aid) return;
      const p = normWorks_(r[iP])[0] || '';
      if (!p) return;
      if (!tmp[aid]) tmp[aid] = [];
      tmp[aid].push({ p: p, s: Number(r[iS]) || 0 });
    });
  } catch (e) { /* листа ещё нет — работ нет */ }

  const out = {};
  Object.keys(tmp).forEach(function (aid) {
    out[aid] = tmp[aid]
      .sort(function (a, b) { return a.s - b.s; })
      .map(function (x) { return x.p; })
      .slice(0, WORKS_MAX);
  });
  return out;
}

/* Работы одного мастера: лист Works, а если там пусто — старая колонка Admins.works */
function worksFor_(adminId) {
  const id = String(adminId || '').trim();
  if (!id) return [];
  const m = worksMap_();
  if (m[id] && m[id].length) return m[id];
  const a = findAdminById_(id);
  return a ? worksArr_(a.works) : [];
}

/* Полностью перезаписывает работы мастера (до 8). Возвращает сохранённый массив. */
function setWorks_(adminId, list) {
  const id = String(adminId || '').trim();
  if (!id) return [];
  const arr = normWorks_(list).slice(0, WORKS_MAX);
  const t = worksTable_();
  const iA = t.header.indexOf('admin_id');
  const iP = t.header.indexOf('photo');

  /* сначала удаляем старые строки этого мастера (снизу вверх, чтобы не сбить номера) */
  for (let i = t.rows.length - 1; i >= 0; i--) {
    if (String(t.rows[i][iA] || '').trim() === id) t.sh.deleteRow(i + 2);
  }

  arr.forEach(function (u, k) {
    /* формат ячейки — текст: data:image/... не должен превратиться в число или дату */
    if (iP >= 0) t.sh.getRange(t.sh.getLastRow() + 1, iP + 1).setNumberFormat('@');
    appendByHeader_(t.sh, t.header, {
      id: 'w' + Utilities.getUuid().replace(/-/g, '').slice(0, 10),
      admin_id: id, photo: u, sort: k, created_at: new Date()
    });
  });
  return arr;
}

/* Публичный профиль мастера (без логина, хеша и соли).
   works — уже готовый массив (когда считаем список мастеров, удобно передать карту),
   иначе читаем из листа Works. */
function profileOut_(a, works) {
  const w = (Object.prototype.toString.call(works) === '[object Array]')
    ? works.slice(0, WORKS_MAX)
    : worksFor_(a.id);
  return {
    id: a.id,
    name: a.name,
    role_title: a.role_title || 'Стилист',
    specialty: a.specialty || '',
    photo: a.photo || '',
    services: servicesArr_(a.services),
    services_raw: normServices_(a.services),
    works: w
  };
}

/* ═══ Смена своего профиля: admin — только своей строки, owner — любого ═══
   Поля: name, role_title, specialty, photo, services, works, login, pin.
   Пустая строка у photo/services/works — сброс. role/active чужого не меняются. */
function updateOwnProfile_(s, p) {
  const isOwner = s.role === ROLE_OWNER;
  const want = String(p.id || '').trim();
  const id = isOwner ? (want || s.adminId) : s.adminId;
  if (!isOwner && want && want !== s.adminId) {
    return { ok: false, error: 'FORBIDDEN', message: 'Можно менять только свой профиль' };
  }

  const t = adminsTable_();
  const hdr = ensureColumns_(t.sh, PROFILE_COLS);
  const iId = hdr.indexOf('id');
  let rowNum = -1, cur = null;
  for (let i = 0; i < t.rows.length; i++) {
    if (String(t.rows[i][iId] || '').trim() === id) { rowNum = i + 2; cur = adminFromRow_(hdr, t.rows[i]); break; }
  }
  if (rowNum < 0) return { ok: false, error: 'NOT_FOUND', message: 'Профиль не найден' };

  const sh = t.sh;
  function put(col, val) {
    const i = hdr.indexOf(col);
    if (i < 0) return;
    const cell = sh.getRange(rowNum, i + 1);
    cell.setNumberFormat('@');          /* текст: base64 и переносы не превращаются в число/дату */
    cell.setValue(val);
  }

  if (p.name !== undefined) put('name', clean_(p.name).slice(0, 60) || cur.name);
  if (p.role_title !== undefined) put('role_title', normRoleTitle_(p.role_title));
  if (p.specialty !== undefined) put('specialty', normSpecialty_(p.specialty));

  if (p.photo !== undefined) {
    const raw = String(p.photo === null ? '' : p.photo).trim();
    const ph = raw ? normPhoto_(raw) : '';
    if (raw && !ph) return { ok: false, error: 'VALIDATION', message: 'Фото: ссылка http(s) или картинка из админки' };
    put('photo', ph);
  }
  if (p.services !== undefined) put('services', normServices_(p.services));

  /* работы — отдельный лист Works */
  if (p.works !== undefined) {
    const wantWorks = splitWorks_(p.works);
    const list = normWorks_(p.works);
    if (wantWorks.length && !list.length) {
      return { ok: false, error: 'VALIDATION', message: 'Работы: нужны ссылки http(s) или картинки из админки (до 8 штук)' };
    }
    setWorks_(id, list);
  }

  /* логин: формат и уникальность; смена — только при отличии от текущего */
  if (p.login !== undefined) {
    const login = String(p.login).trim().toLowerCase();
    if (login && login !== cur.login) {
      if (!/^[a-z0-9_.-]{3,32}$/.test(login)) {
        return { ok: false, error: 'VALIDATION', message: 'Логин: 3–32 символа, латиница, цифры, точка, дефис' };
      }
      const dup = t.rows.some(function (r) {
        const o = obj_(hdr, r);
        return String(o.id || '').trim() !== id && String(o.login || '').trim().toLowerCase() === login;
      });
      if (dup) return { ok: false, error: 'VALIDATION', message: 'Такой логин уже занят' };
      put('login', login);
    }
  }

  /* PIN: пусто — не меняем; иначе новая соль и хеш */
  let pinChanged = false;
  if (p.pin !== undefined && String(p.pin).trim() !== '') {
    const pin = String(p.pin).trim();
    if (pin.length < SETTINGS.PIN_MIN_LEN) {
      return { ok: false, error: 'VALIDATION', message: 'PIN не короче ' + SETTINGS.PIN_MIN_LEN + ' символов' };
    }
    const salt = newSalt_();
    put('salt', salt);
    put('pin_hash', hashPin_(pin, salt));
    pinChanged = true;
  }

  /* сменили логин или PIN — старые сессии закрываем, себе выдаём новый токен */
  let newToken = '';
  if (pinChanged || (p.login !== undefined && String(p.login).trim().toLowerCase() !== cur.login)) {
    deleteSessionsForAdmin_(id);
    if (id === s.adminId) newToken = createSession_(id).token;
  }

  audit_(s.adminId, id === s.adminId ? 'updateOwnProfile' : 'updateAdmin', id, pinChanged ? 'pin' : '');
  const fresh = findAdminById_(id);
  return {
    ok: true, id: id,
    profile: profileOut_(fresh, worksFor_(id)),
    admins: adminsOut_(),
    token: newToken
  };
}
