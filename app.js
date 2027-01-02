/* «Свободное Окно» — онлайн-запись. Выбор мастера → день → время → контакты. */
(function () {
  'use strict';
  var CFG = window.APP_CONFIG || {};
  var GAS = CFG.gasUrl || '';
  /* Фото мастеров: приходит из таблицы (колонка photo листа Admins) или из config.js
     masterPhotos: { '<id мастера>': 'img/masha.jpg' }.
     Если своего фото нет — берём из masterPhotoPool по хешу id: у разных мастеров
     фото разные, а при перезагрузке страницы не меняются. */
  var PHOTOS = CFG.masterPhotos || {};
  var PHOTO_POOL = CFG.masterPhotoPool || [];
  /* Настройки сайта из листа Settings (правит владелец в админке) */
  var SETTINGS = {};

  var state = { masterId: '', masterName: '', date: '', slot: '' };
  var masters = [];
  var schedule = {};      // date → { on, slots: [] }
  var busy = {};          // 'date|time' → true
  var daysAhead = CFG.daysAhead || 21;
  var sending = false;
  var serverSkew = null;

  function $(id) { return document.getElementById(id); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function todayIso() { var d = new Date(Date.now() + (serverSkew || 0)); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function addDays(iso, n) { var p = iso.split('-'); var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n)); return d.toISOString().slice(0, 10); }
  function normSlots(a) {
    var out = [];
    (a || []).forEach(function (s) {
      var m = String(s).trim().match(/^(\d{1,2})[:.\-]?(\d{2})$/);
      if (!m) return;
      var h = +m[1], mi = +m[2];
      if (h > 23 || mi > 59) return;
      var t = pad2(h) + ':' + pad2(mi);
      if (out.indexOf(t) === -1) out.push(t);
    });
    out.sort();
    return out;
  }
  function initial(name) {
    var s = String(name || '').trim();
    return s ? s.charAt(0).toUpperCase() : 'М';
  }

  /* Стабильный «случайный» выбор из пула: хеш от id (или имени) мастера.
     Один мастер всегда получает одно и то же фото, разные мастера — разные. */
  function hashStr(s) {
    var h = 0, str = String(s === null || s === undefined ? '' : s);
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return Math.abs(h);
  }
  function poolPhotoFor(m) {
    if (!PHOTO_POOL.length) return '';
    var key = String((m && (m.id || m.name)) || '');
    return PHOTO_POOL[hashStr(key) % PHOTO_POOL.length];
  }

  /* Фото мастера: своё (photo из таблицы/config), иначе — из пула по хешу. */
  function photoFor(m, i) {
    var own = String((m && m.photo) || PHOTOS[m && m.id] || '').trim();
    if (own) return own;
    return poolPhotoFor(m);
  }

  /* Если фото не загрузилось — на его месте буква имени (вёрстка не ломается) */
  window.__avaFail = function (img, letter) {
    img.onerror = null;
    var p = img.parentNode;
    if (p) p.textContent = letter || 'М';
  };

  /* Содержимое аватарки (круг/овал): фото, если есть, иначе первая буква имени */
  function avaHtml(m, i) {
    var photo = photoFor(m, i === undefined ? masters.indexOf(m) : i);
    var letter = initial(m && m.name);
    if (photo) {
      return '<img src="' + esc(photo) + '" alt="" loading="lazy" onerror="window.__avaFail(this,\'' + esc(letter) + '\')">';
    }
    return esc(letter);
  }

  /* ── профиль для модального окна (master-profile.js читает __SO_PROFILES) ── */
  function indexProfiles() {
    var map = {};
    (masters || []).forEach(function (m) {
      map[m.id] = {
        role_title: m.role_title || 'Стилист',
        specialty: m.specialty || '',
        services: m.services || [],
        works: m.works || [],
        photo: m.photo || ''
      };
    });
    window.__SO_PROFILES = map;
  }

  /* ── транспорт: fetch, при ошибке — JSONP ── */
  function apiGet(params) {
    var q = [];
    Object.keys(params).forEach(function (k) {
      if (params[k] !== undefined && params[k] !== null && params[k] !== '') q.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
    });
    q.push('_=' + Date.now());
    var url = GAS + '?' + q.join('&');
    return fetch(url, { method: 'GET', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .catch(function () { return jsonp(url); });
  }
  function jsonp(url) {
    return new Promise(function (resolve, reject) {
      var name = '__gas_cb_' + Math.floor(Math.random() * 1e6);
      var s = document.createElement('script');
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; cleanup(); reject(new Error('timeout')); } }, 20000);
      function cleanup() { try { delete window[name]; } catch (e) { window[name] = undefined; } s.remove(); clearTimeout(t); }
      window[name] = function (data) { if (done) return; done = true; cleanup(); resolve(data); };
      s.onerror = function () { if (done) return; done = true; cleanup(); reject(new Error('network')); };
      s.src = url + '&callback=' + name;
      document.head.appendChild(s);
    });
  }
  function apiPost(body) {
    return fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); });
  }

  function showMsg(text, kind) {
    var m = $('bk-msg');
    if (!text) { m.className = 'msg'; m.textContent = ''; return; }
    m.className = 'msg show ' + (kind || 'err');
    m.textContent = text;
  }

  /* ── настройки сайта ─────────────────────────────── */
  function setText(id, v) { var el = $(id); if (el && v !== undefined && v !== null && v !== '') el.textContent = v; }

  function loadSettings() {
    return apiGet({ action: 'publicSettings' }).then(function (d) {
      if (d && d.ok && d.settings) { SETTINGS = d.settings; applySettings(); }
    }).catch(function () { /* сайт работает и без настроек */ });
  }

  function applySettings() {
    [['hero-line1', 'hero_line1'], ['hero-line2', 'hero_line2']].forEach(function (p) {
      var el = $(p[0]), v = SETTINGS[p[1]];
      if (!el || !v) return;
      el.textContent = v;
      el.setAttribute('data-text', v);
    });

    setText('hero-lead', SETTINGS.hero_lead);
    setText('promo-title', SETTINGS.promo_title);
    setText('promo-sub', SETTINGS.promo_sub);
    setText('promo-time', SETTINGS.promo_time);
    setText('promo-time-label', SETTINGS.promo_time_label);
    setText('stat1-num', SETTINGS.stat1_num); setText('stat1-label', SETTINGS.stat1_label);
    setText('stat2-num', SETTINGS.stat2_num); setText('stat2-label', SETTINGS.stat2_label);
    setText('stat3-num', SETTINGS.stat3_num); setText('stat3-label', SETTINGS.stat3_label);
    setText('prices-title', SETTINGS.prices_title);
    setText('prices-sub', SETTINGS.prices_sub);
    setText('contact-address', SETTINGS.address);
    if (SETTINGS.work_hours) setText('contact-hours', 'Ежедневно: ' + SETTINGS.work_hours);

    if (SETTINGS.phone) {
      var tel = 'tel:' + String(SETTINGS.phone).replace(/[^\d+]/g, '');
      ['header-phone', 'contact-phone'].forEach(function (id) {
        var el = $(id); if (!el) return;
        el.setAttribute('href', tel);
        if (el.querySelector('b')) el.querySelector('b').textContent = SETTINGS.phone;
        else el.textContent = SETTINGS.phone;
      });
    }

    renderPrices();
    updateBadge();
  }

  /* прайс из настроек: «Категория | Услуга | Длительность | Цена» */
  function renderPrices() {
    var box = $('price-cols');
    if (!box) return;
    var text = String(SETTINGS.prices_text || '').trim();
    if (!text) return;

    var groups = [], index = {};
    text.split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var p = line.split('|').map(function (x) { return x.trim(); });
      if (p.length < 4 || !p[0]) return;
      if (index[p[0]] === undefined) { index[p[0]] = groups.length; groups.push({ title: p[0], rows: [] }); }
      groups[index[p[0]]].rows.push({ name: p[1], meta: p[2], val: p[3] });
    });
    if (!groups.length) return;

    box.innerHTML = groups.map(function (g) {
      return '<div class="price-group reveal in tilt"><h3>' + esc(g.title) + '</h3>' +
        g.rows.map(function (r) {
          return '<div class="price-row"><span class="name">' + esc(r.name) + '</span>' +
                 '<span class="dots"></span><span class="meta">' + esc(r.meta) + '</span>' +
                 '<span class="val">' + esc(r.val) + '</span></div>';
        }).join('') + '</div>';
    }).join('');
  }

  /* ── 3D-выбор мастера ── */
  function mselOpen() { var w = $('msel'); return w && w.classList.contains('open'); }
  function mselToggle(on) {
    var w = $('msel'), b = $('msel-btn');
    var want = on === undefined ? !mselOpen() : !!on;
    w.classList.toggle('open', want);
    b.setAttribute('aria-expanded', want ? 'true' : 'false');
  }
  function renderMasterButton() {
    var ava = $('msel-ava'), txt = $('msel-text');
    if (!txt) return;
    if (state.masterId) {
      var m = masters.filter(function (x) { return x.id === state.masterId; })[0];
      ava.innerHTML = m ? avaHtml(m) : esc(initial(state.masterName || 'Мастер'));
      txt.textContent = state.masterName || 'Мастер';
    } else {
      ava.innerHTML = 'М';
      txt.textContent = masters.length ? '— выберите мастера —' : 'Мастера недоступны';
    }
  }
  function renderMasterList() {
    var box = $('msel-list');
    if (!box) return;
    if (!masters.length) { box.innerHTML = '<div class="msel-empty">Пока нет активных мастеров</div>'; return; }
    box.innerHTML = masters.map(function (m, i) {
      var sel = m.id === state.masterId;
      return '<button type="button" class="msel-opt" role="option" aria-selected="' + (sel ? 'true' : 'false') + '" data-id="' + esc(m.id) + '">' +
        '<span class="msel-ava" aria-hidden="true">' + avaHtml(m, i) + '</span>' +
        '<span>' + esc(m.name) + '</span>' +
        (sel ? '<span class="msel-check" aria-hidden="true">✓</span>' : '') +
        '</button>';
    }).join('');
  }

  /* ── Топ-мастера недели: узкие карточки, 3 в ряд, лента листается вбок ── */
  function renderTopMasters() {
    var box = $('top-masters');
    if (!box) return;
    if (!masters.length) { box.innerHTML = '<div class="hint">Мастера появятся здесь, как только будут активны</div>'; return; }
    box.innerHTML = masters.map(function (m, i) {
      var photo = photoFor(m, i);
      var letter = esc(initial(m.name));
      var pic = photo
        ? '<img src="' + esc(photo) + '" alt="' + esc(m.name) + '" loading="lazy" onerror="window.__avaFail(this,\'' + letter + '\')">'
        : letter;
      var spec = String(m.specialty || m.spec || 'Стрижки · укладка · уход');
      var role = String(m.role_title || 'Стилист');
      return '<article class="tm-card reveal in">' +
        '<div class="tm-top">' +
          '<div class="tm-photo">' + pic + '</div>' +
          '<div class="tm-info">' +
            '<b class="tm-name">' + esc(m.name || 'Стилист') + '</b>' +
            '<span class="tm-role">' + esc(role) + '</span>' +
            '<span class="tm-spec">' + esc(spec) + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="tm-stars" aria-label="Рейтинг 5 из 5">★★★★★</div>' +
        '<button type="button" class="btn btn-primary tm-book" data-id="' + esc(m.id) + '">Записаться</button>' +
      '</article>';
    }).join('');
    indexProfiles();
  }

  function pickMaster(id, byLogin) {
    mselToggle(false);
    state.masterId = id || '';
    state.masterName = (masters.filter(function (m) { return m.id === id; })[0] || {}).name || '';
    state.date = ''; state.slot = ''; schedule = {}; busy = {};
    showMsg('');
    renderMasterButton();
    renderMasterList();
    renderDays(); renderSlots(); renderSummary(); updateBadge();
    if (!state.masterId) return;
    loadSchedule(byLogin || state.masterId, !!byLogin).catch(function (err) {
      showMsg('Не удалось загрузить расписание: ' + err.message, 'err');
    });
  }

  (function bindMsel() {
    var w = $('msel'), btn = $('msel-btn'), list = $('msel-list');
    if (!w || !btn) return;
    btn.addEventListener('click', function (e) { e.stopPropagation(); mselToggle(); });
    list.addEventListener('click', function (e) {
      var o = e.target.closest('.msel-opt');
      if (!o) return;
      pickMaster(o.dataset.id);
    });
    document.addEventListener('click', function (e) {
      if (mselOpen() && !w.contains(e.target)) mselToggle(false);
    });
    document.addEventListener('keydown', function (e) {
      if (!mselOpen()) return;
      if (e.key === 'Escape') { mselToggle(false); btn.focus(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        var nodes = Array.prototype.slice.call(list.querySelectorAll('.msel-opt'));
        if (!nodes.length) return;
        e.preventDefault();
        var idx = nodes.indexOf(document.activeElement);
        var next = e.key === 'ArrowDown' ? Math.min(nodes.length - 1, idx + 1) : Math.max(0, idx <= 0 ? 0 : idx - 1);
        nodes[next].focus();
      }
    });
  })();

  /* клик «Записаться» в карточке топ-мастера: выбираем мастера и едем к форме */
  (function bindTopMasters() {
    var box = $('top-masters');
    if (!box) return;
    box.addEventListener('click', function (e) {
      var b = e.target.closest('.tm-book');
      if (!b) return;
      pickMaster(b.dataset.id);
      var bk = $('booking');
      if (bk) bk.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  })();

  /* ── мастера ── */
  function loadMasters() {
    return apiGet({ action: 'publicMasters' }).then(function (d) {
      if (!d || !d.ok) throw new Error((d && d.message) || 'список мастеров недоступен');
      masters = d.masters || [];
      indexProfiles();
      renderMasterList();
      renderMasterButton();
      renderTopMasters();
      return masters;
    });
  }

  function loadSchedule(key, byLogin) {
    var p = { action: 'publicSchedule' };
    if (byLogin) p.login = key; else p.admin_id = key;
    return apiGet(p).then(function (d) {
      if (!d || !d.ok) throw new Error((d && d.message) || 'расписание недоступно');
      state.masterId = d.admin.id;
      state.masterName = d.admin.name;
      /* фото, подпись, услуги и работы могли поменяться — подтягиваем в список мастеров */
      var hit = masters.filter(function (x) { return x.id === d.admin.id; })[0];
      if (hit) {
        if (d.admin.photo) hit.photo = d.admin.photo;
        if (d.admin.specialty) hit.specialty = d.admin.specialty;
        if (d.admin.role_title) hit.role_title = d.admin.role_title;
        if (d.admin.services) hit.services = d.admin.services;
        if (d.admin.works) hit.works = d.admin.works;
        indexProfiles();
      }
      schedule = {};
      (d.exceptions || []).forEach(function (x) { schedule[x.date] = { on: !!x.on, slots: normSlots(x.slots) }; });
      busy = {};
      (d.busy || []).forEach(function (b) { busy[b.date + '|' + normSlots([b.time])[0]] = true; });
      if (d.daysAhead) daysAhead = d.daysAhead;
      if (d.time) { var t = Date.parse(String(d.time)); if (!isNaN(t)) serverSkew = t - Date.now(); }
      renderMasterButton();
      renderMasterList();
      renderTopMasters();
      renderDays();
      renderSlots();
      renderSummary();
      updateBadge();
    });
  }

  /* ── дни ── */
  function renderDays() {
    var box = $('date-list');
    if (!state.masterId) { box.innerHTML = '<div class="hint">Сначала выберите мастера</div>'; return; }
    var today = todayIso();
    var days = [];
    for (var i = 0; i <= daysAhead; i++) {
      var iso = addDays(today, i);
      var s = schedule[iso];
      if (!s || !s.on || !s.slots.length) continue;
      days.push(iso);
    }
    if (!days.length) { box.innerHTML = '<div class="hint">Пока нет открытых дней для записи — позвоните нам</div>'; return; }
    box.innerHTML = days.map(function (iso, i) {
      var d = new Date(iso + 'T00:00:00');
      var label = i === 0 ? 'Сегодня' : (i === 1 ? 'Завтра' : d.toLocaleDateString('ru-RU', { weekday: 'short' }));
      return '<button class="date-chip' + (iso === state.date ? ' active' : '') + '" data-iso="' + iso + '"><span>' + label + '</span><b>' + d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + '</b></button>';
    }).join('');
  }
  $('date-list').addEventListener('click', function (e) {
    var b = e.target.closest('[data-iso]'); if (!b) return;
    state.date = b.dataset.iso; state.slot = '';
    renderDays(); renderSlots(); renderSummary();
  });

  /* ── слоты ── */
  function renderSlots() {
    var box = $('slot-list');
    if (!state.masterId) { box.innerHTML = '<div class="hint" style="grid-column:1/-1">Сначала выберите мастера</div>'; return; }
    if (!state.date) { box.innerHTML = '<div class="hint" style="grid-column:1/-1">Сначала выберите день</div>'; return; }
    var s = schedule[state.date];
    if (!s || !s.on || !s.slots.length) { box.innerHTML = '<div class="hint" style="grid-column:1/-1">В этот день мастер не принимает</div>'; return; }
    box.innerHTML = s.slots.map(function (t) {
      var taken = !!busy[state.date + '|' + t];
      return '<button class="slot' + (taken ? ' busy' : '') + (t === state.slot ? ' active' : '') + '" data-t="' + esc(t) + '"' + (taken ? ' disabled' : '') + '>' + esc(t) + '</button>';
    }).join('');
  }
  $('slot-list').addEventListener('click', function (e) {
    var b = e.target.closest('.slot'); if (!b || b.classList.contains('busy')) return;
    state.slot = b.dataset.t;
    renderSlots(); renderSummary();
  });

  /* ── итог и кнопка ── */
  function renderSummary() {
    var el = $('bk-summary'), btn = $('bk-submit');
    if (state.masterId && state.date && state.slot) {
      var d = new Date(state.date + 'T00:00:00');
      el.innerHTML = '<b>' + esc(state.masterName) + '</b> · <b>' + d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) + ', ' + esc(state.slot) + '</b>';
      btn.disabled = sending;
    } else {
      el.textContent = 'Выберите мастера, день и время ↑';
      btn.disabled = true;
    }
  }

  function updateBadge() {
    var el = $('hero-badge-text');
    if (!el) return;
    var today = todayIso(), n = 0;
    for (var i = 0; i < 7; i++) {
      var iso = addDays(today, i), s = schedule[iso];
      if (!s || !s.on) continue;
      s.slots.forEach(function (t) { if (!busy[iso + '|' + t]) n++; });
    }
    el.textContent = n ? 'Свободно ' + n + ' окошек на этой неделе'
                       : (SETTINGS.hero_badge || 'Онлайн-запись открыта');
  }

  /* ── отправка ── */
  $('bk-submit').addEventListener('click', function () {
    if (sending) return;
    showMsg('');
    var name = $('bk-name').value.trim();
    var phone = $('bk-phone').value.trim();
    var comment = $('bk-comment').value.trim();
    var digits = phone.replace(/\D/g, '');

    if (!state.masterId) { showMsg('Выберите мастера', 'err'); return; }
    if (!state.date || !state.slot) { showMsg('Выберите день и время', 'err'); return; }
    if (name.length < 2) { $('bk-name').focus(); showMsg('Укажите имя', 'err'); return; }
    if (digits.length < 10) { $('bk-phone').focus(); showMsg('Укажите телефон', 'err'); return; }

    sending = true;
    var btn = $('bk-submit');
    btn.disabled = true; btn.textContent = 'Отправляем…';

    apiPost({ action: 'publicBook', admin_id: state.masterId, date: state.date, time: state.slot, name: name, contact: phone, comment: comment })
      .then(function (res) {
        sending = false; btn.disabled = false; btn.textContent = 'Записаться';
        if (!res || !res.ok) {
          var msg = (res && res.message) || 'Не удалось записаться';
          showMsg(msg, 'err');
          if (res && (res.error === 'SLOT_BUSY' || res.error === 'TIME_CLOSED' || res.error === 'DAY_CLOSED')) {
            loadSchedule(state.masterId, false).catch(function () {});
            state.slot = '';
          }
          return;
        }
        var d = new Date(res.date + 'T00:00:00');
        $('success-details').innerHTML =
          '<div>Запись №<b>' + esc(res.id) + '</b></div>' +
          '<div>Мастер: <b>' + esc(res.admin ? res.admin.name : state.masterName) + '</b></div>' +
          '<div>' + d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) + ', <b>' + esc(res.time) + '</b></div>';
        $('bk').querySelectorAll('.bk-step, .bk-footer').forEach(function (x) { x.style.display = 'none'; });
        $('bk-success').style.display = 'block';
        $('bk-success').scrollIntoView({ behavior: 'smooth', block: 'center' });
        if (state.masterId) loadSchedule(state.masterId, false).catch(function () {});
      })
      .catch(function (err) {
        sending = false; btn.disabled = false; btn.textContent = 'Записаться';
        showMsg('Нет связи с сервером: ' + err.message + '. Попробуйте ещё раз или позвоните нам.', 'err');
      });
  });

  $('bk-reset').addEventListener('click', function () {
    state.date = ''; state.slot = '';
    $('bk-name').value = ''; $('bk-phone').value = ''; $('bk-comment').value = '';
    showMsg('');
    $('bk').querySelectorAll('.bk-step, .bk-footer').forEach(function (x) { x.style.display = ''; });
    $('bk-success').style.display = 'none';
    renderDays(); renderSlots(); renderSummary();
    $('bk').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  /* ── шапка и анимации ── */
  var header = $('header');
  window.addEventListener('scroll', function () { if (header) header.classList.toggle('scrolled', window.scrollY > 10); }, { passive: true });
  if ($('burger')) $('burger').addEventListener('click', function () { $('menu').classList.toggle('open'); });
  if ($('menu')) $('menu').addEventListener('click', function (e) { if (e.target.tagName === 'A') $('menu').classList.remove('open'); });

  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) { es.forEach(function (x) { if (x.isIntersecting) { x.target.classList.add('in'); io.unobserve(x.target); } }); }, { threshold: 0.12 });
    document.querySelectorAll('.reveal').forEach(function (el) { io.observe(el); });
  } else {
    document.querySelectorAll('.reveal').forEach(function (el) { el.classList.add('in'); });
  }

  /* ── старт ── */
  (function boot() {
    loadSettings();
    var m = new URLSearchParams(location.search).get('m');
    loadMasters().then(function (list) {
      if (!m) return;
      var hit = (list || []).filter(function (x) { return String(x.id) === m || String(x.name).toLowerCase() === m.toLowerCase(); })[0];
      if (hit) return pickMaster(hit.id);
      return loadSchedule(m, true).then(function () {
        renderMasterButton();
        renderMasterList();
        renderTopMasters();
      }).catch(function () { /* мастер не найден — выбор вручную */ });
    }).catch(function (err) {
      masters = [];
      renderMasterList();
      renderMasterButton();
      renderTopMasters();
      showMsg('Не удалось загрузить список мастеров: ' + err.message, 'err');
    });
    renderDays(); renderSlots(); renderSummary();
  })();
})();
