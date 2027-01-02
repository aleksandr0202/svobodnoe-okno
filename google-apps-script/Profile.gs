/* ═══════════════════════════════════════════════════════════════════════
   «Свободное Окно» — профиль мастера: подпись роли, услуги и цены, работы.
   Отдельный файл Apps Script: работает вместе с Code.gs (функции общие).
   Лист Admins, новые колонки: role_title, services, works (добавляются сами).
   ═══════════════════════════════════════════════════════════════════════ */

const PROFILE_COLS = ['role_title', 'services', 'works'];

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

/* Работы мастера: ссылки или data:image, через перевод строки или запятую.
   До 8 штук, каждая проверяется normPhoto_ (лимит 48000 знаков). */
function normWorks_(v) {
  let arr = Object.prototype.toString.call(v) === '[object Array]' ? v
    : String(v === null || v === undefined ? '' : v).split(/[\n,]+/);
  const out = [];
  arr.forEach(function (x) {
    if (out.length >= 8) return;
    const u = normPhoto_(String(x === null || x === undefined ? '' : x).trim());
    if (u && out.indexOf(u) === -1) out.push(u);
  });
  return out.join('\n');
}

function worksArr_(v) {
  return String(v || '').split('\n').filter(Boolean).slice(0, 8);
}

/* Публичный профиль мастера (без логина, хеша и соли) */
function profileOut_(a) {
  return {
    id: a.id,
    name: a.name,
    role_title: a.role_title || 'Стилист',
    specialty: a.specialty || '',
    photo: a.photo || '',
    services: servicesArr_(a.services),
    services_raw: normServices_(a.services),
    works: worksArr_(a.works)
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
  if (p.works !== undefined) put('works', normWorks_(p.works));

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
  return { ok: true, id: id, profile: profileOut_(fresh), admins: adminsOut_(), token: newToken };
}
