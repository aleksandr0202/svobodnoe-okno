/* «Свободное Окно» — фронтенд записи.
   Владелец открывает дни и время в админке (admin.html); сайт показывает только их.
   Общение с сервером — Google Apps Script Web App (адрес в config.js). */

const CFG = Object.assign({
  gasUrl: 'PASTE_WEB_APP_URL',
  phone: '+7 900 123-45-67',
  daysAhead: 21
}, (window.APP_CONFIG || {}));

const GAS_READY = !!CFG.gasUrl && CFG.gasUrl.indexOf('PASTE_') !== 0;

/* Состояние */
const state = {date: null, slot: null};
const busySet = new Set();       // "2026-01-05|10:00" — занятые окошки
let openDays = {};               // {"2026-01-05": ["09:00","10:00"]}
let daysAhead = Number(CFG.daysAhead) || 21;
let busyLoaded = false, busyError = false;
let schedLoaded = false, schedError = false;
let sending = false;

const $ = id => document.getElementById(id);
const iso = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nowHm = () => `${String(new Date().getHours()).padStart(2,'0')}:${String(new Date().getMinutes()).padStart(2,'0')}`;
const todayIso = () => iso(new Date());

/* ────────── Сообщения пользователю ────────── */
function showMsg(text, kind, html) {
  const box = $('bk-msg');
  if (!box) return;
  box.className = 'msg show ' + (kind || 'info');
  if (html) box.innerHTML = text; else box.textContent = text;
}
function clearMsg() { const b = $('bk-msg'); if (b) b.className = 'msg'; }

/* ────────── Связь с Google Apps Script ────────── */
/* GET: сначала fetch (сервер отдаёт Access-Control-Allow-Origin: *), если браузер
   запрос не дал — запасной путь JSONP через <script>. */
function gasGet(params) {
  const query = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  const url = CFG.gasUrl + (CFG.gasUrl.indexOf('?') === -1 ? '?' : '&') + query;

  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => finish(null, 'Таймаут соединения'), 15000);

    function finish(data, err) {
      if (done) return; done = true;
      clearTimeout(timer);
      if (data && data.ok) resolve(data);
      else reject(new Error(err || (data && data.message) || 'Сервер вернул ошибку'));
    }

    fetch(url, {method: 'GET', cache: 'no-store', redirect: 'follow'})
      .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.text(); })
      .then(text => finish(JSON.parse(text)))
      .catch(() => startJsonp());

    function startJsonp() {
      if (done) return;
      const cbName = '__gasCb_' + Math.random().toString(36).slice(2);
      window[cbName] = data => {
        try { delete window[cbName]; } catch (e) {}
        const el = document.getElementById(cbName + '_s');
        if (el) el.remove();
        finish(data);
      };
      const s = document.createElement('script');
      s.id = cbName + '_s';
      s.src = url + '&callback=' + cbName;
      s.onerror = () => finish(null, 'Не удалось связаться с сервером записи. Проверьте интернет и обновите страницу.');
      document.body.appendChild(s);
    }
  });
}

/* Открытые дни и время (их задаёт владелец в админке) */
function loadSchedule(cb) {
  if (!GAS_READY) { schedError = true; schedLoaded = true; cb && cb(); return; }
  gasGet({action: 'schedule'}).then(data => {
    openDays = {};
    (data.exceptions || []).forEach(x => {
      if (x.on && x.slots && x.slots.length) openDays[x.date] = x.slots.slice();
    });
    if (Number(data.daysAhead) > 0) daysAhead = Number(data.daysAhead);
    schedLoaded = true; schedError = false;
    if (cb) cb();
  }).catch(() => {
    schedError = true; schedLoaded = true;
    if (cb) cb();
  });
}

/* Занятые окошки */
function loadBusy(cb) {
  if (!GAS_READY) { busyError = true; busyLoaded = true; cb && cb(); return; }
  gasGet({action: 'busy'}).then(data => {
    busySet.clear();
    (data.busy || []).forEach(b => busySet.add(b.date + '|' + b.time));
    busyLoaded = true; busyError = false;
    if (cb) cb(); else renderSlots();
    updateBadge();
  }).catch(() => {
    busyError = true; busyLoaded = true;
    if (cb) cb(); else renderSlots();
  });
}

/* Список открытых дат в пределах горизонта */
function openDateList() {
  const out = [];
  const today = todayIso();
  Object.keys(openDays).sort().forEach(ds => {
    if (ds < today) return;
    const diff = Math.round((new Date(ds + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
    if (diff >= daysAhead) return;
    out.push(ds);
  });
  return out;
}

function isBusy(dateStr, time) {
  if (!GAS_READY) return false;
  return busySet.has(dateStr + '|' + time);
}

/* Бейдж: сколько окошек свободно в ближайшие 7 дней */
function updateBadge() {
  const el = $('hero-badge-text');
  if (!el) return;
  if (!GAS_READY || !busyLoaded || busyError || schedError) {
    el.textContent = 'Онлайн-запись работает круглосуточно';
    return;
  }
  const today = todayIso();
  const hm = nowHm();
  let total = 0;
  openDateList().forEach(ds => {
    const diff = Math.round((new Date(ds + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
    if (diff > 6) return;
    openDays[ds].forEach(t => {
      if (ds === today && t <= hm) return;
      if (!isBusy(ds, t)) total++;
    });
  });
  el.textContent = total > 0
    ? `Свободно ${total} ${plural(total, 'окошко', 'окошка', 'окошек')} на ближайшие 7 дней`
    : 'Свободных окошек нет — позвоните нам';
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/* ────────── Рендер ────────── */
function renderDates() {
  const box = $('date-list');
  const list = openDateList();
  if (!list.length) {
    box.innerHTML = '<div class="hint" style="padding:4px 0">' +
      (schedError ? 'Не удалось загрузить расписание — обновите страницу.' : 'Пока нет открытых дней для записи — позвоните нам.') +
      '</div>';
    return;
  }
  const today = todayIso();
  const tomorrow = iso(new Date(Date.now() + 864e5));
  box.innerHTML = list.map(ds => {
    const d = new Date(ds + 'T00:00:00');
    const label = ds === today ? 'Сегодня' : (ds === tomorrow ? 'Завтра'
      : d.toLocaleDateString('ru-RU', {weekday:'short'}));
    const day = d.toLocaleDateString('ru-RU', {day:'numeric', month:'short'});
    const active = state.date === ds ? ' active' : '';
    return `<button type="button" class="date-chip${active}" data-iso="${ds}"><span>${label}</span><b>${day}</b></button>`;
  }).join('');
}

function renderBusyStatus() {
  const el = $('busy-status');
  if (!el) return;
  if (!GAS_READY) { el.innerHTML = 'Онлайн-запись не настроена: укажите адрес веб-приложения в <b>config.js</b>.'; return; }
  if (schedError) { el.innerHTML = 'Не удалось загрузить расписание — обновите страницу.'; return; }
  if (busyError) { el.innerHTML = 'Не удалось загрузить занятость — список может быть неактуален.'; return; }
  if (schedLoaded || busyLoaded) el.innerHTML = 'Расписание и занятость обновлены с сервера.';
}

function renderSlots() {
  const box = $('slot-list');
  if (!state.date) {
    box.innerHTML = '<div class="hint" style="grid-column:1/-1">Сначала выберите дату ↑</div>';
    renderBusyStatus();
    return;
  }
  const list = openDays[state.date] || [];
  if (!list.length) {
    box.innerHTML = '<div class="hint" style="grid-column:1/-1">В этот день мы не принимаем — выберите другую дату.</div>';
    renderBusyStatus();
    return;
  }
  const isToday = state.date === todayIso();
  const hm = nowHm();
  box.innerHTML = list.map(t => {
    const past = isToday && t <= hm;
    const busy = past || isBusy(state.date, t);
    const active = state.slot === t && !busy ? ' active' : '';
    return `<button type="button" class="slot${busy ? ' busy' : ''}${active}" data-t="${t}" ${busy ? 'disabled' : ''}>${t}</button>`;
  }).join('');
  renderBusyStatus();
}

function renderSummary() {
  const el = $('bk-summary'), btn = $('bk-submit');
  if (state.date && state.slot) {
    const d = new Date(state.date + 'T00:00:00');
    el.innerHTML = `<b>${d.toLocaleDateString('ru-RU', {weekday:'long', day:'numeric', month:'long'})}, ${esc(state.slot)}</b>`;
    btn.disabled = sending || !GAS_READY;
  } else if (state.date) {
    el.textContent = 'Выберите время ↓';
    btn.disabled = true;
  } else {
    el.textContent = 'Выберите день и время ↓';
    btn.disabled = true;
  }
}

/* ────────── События ────────── */
function bindBooking() {
  $('date-list').addEventListener('click', e => {
    const b = e.target.closest('[data-iso]'); if (!b) return;
    $('date-list').querySelectorAll('.date-chip').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state.date = b.dataset.iso;
    state.slot = null;
    renderSlots(); renderSummary(); clearMsg();
  });

  $('slot-list').addEventListener('click', e => {
    const b = e.target.closest('.slot'); if (!b || b.classList.contains('busy')) return;
    $('slot-list').querySelectorAll('.slot').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state.slot = b.dataset.t;
    renderSummary(); clearMsg();
  });

  $('bk-name').addEventListener('input', () => $('bk-name').classList.remove('bad'));
  $('bk-phone').addEventListener('input', () => $('bk-phone').classList.remove('bad'));
  const em = $('bk-email');
  if (em) em.addEventListener('input', () => em.classList.remove('bad'));

  $('bk-submit').addEventListener('click', onSubmit);
  $('bk-reset').addEventListener('click', resetForm);
}

/* ────────── Отправка записи ────────── */
async function onSubmit() {
  if (sending) return;
  clearMsg();

  if (!GAS_READY) {
    showMsg('Онлайн-запись пока недоступна. Позвоните, пожалуйста: ' + CFG.phone, 'err');
    return;
  }

  const nameEl = $('bk-name'), phoneEl = $('bk-phone');
  const name = nameEl.value.trim();
  const phone = phoneEl.value.trim();
  const digits = phone.replace(/\D/g, '');
  const commentEl = $('bk-comment');
  const comment = commentEl && commentEl.value ? commentEl.value.trim() : '';
  const emailEl = $('bk-email');
  const email = emailEl && emailEl.value ? emailEl.value.trim() : '';

  let bad = false;
  if (name.length < 2) { nameEl.classList.add('bad'); bad = true; }
  if (digits.length < 10) { phoneEl.classList.add('bad'); bad = true; }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { emailEl.classList.add('bad'); bad = true; }
  if (bad) { showMsg('Проверьте имя, телефон и email — по ним мы найдём запись и предупредим, если что-то изменится.', 'err'); return; }

  if (!state.date || !state.slot) {
    showMsg('Выберите день и свободное окошко.', 'err'); return;
  }

  const payload = {name: name, phone: phone, contact: phone, email: email, date: state.date, time: state.slot, comment: comment};

  sending = true;
  const btn = $('bk-submit');
  const oldBtn = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Отправляем…';
  showMsg('Отправляем заявку…', 'info');

  try {
    /* text/plain — чтобы браузер не делал CORS-preflight к Apps Script */
    const res = await fetch(CFG.gasUrl, {
      method: 'POST',
      headers: {'Content-Type': 'text/plain;charset=utf-8'},
      body: JSON.stringify(payload),
      redirect: 'follow'
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }

    if (data && data.ok) {
      busySet.add(state.date + '|' + state.slot);
      updateBadge();
      showSuccess(data.id, data.emailSent, email);
    } else if (data && data.error === 'SLOT_BUSY') {
      loadBusy(() => { state.slot = null; renderSlots(); renderSummary(); });
      showMsg('Это окошко только что заняли. Выберите, пожалуйста, другое время — список обновлён.', 'err');
    } else if (data && (data.error === 'DAY_CLOSED' || data.error === 'TIME_CLOSED')) {
      loadSchedule(() => {
        state.slot = null;
        if (state.date && !openDays[state.date]) state.date = null;
        renderDates(); renderSlots(); renderSummary();
      });
      showMsg('Расписание изменилось — список дней и времени обновлён. Выберите, пожалуйста, другое время.', 'err');
    } else if (data && data.error === 'DATE_PAST') {
      loadSchedule(() => { state.date = null; state.slot = null; renderDates(); renderSlots(); renderSummary(); });
      showMsg('Эта дата уже прошла. Выберите, пожалуйста, другую дату.', 'err');
    } else if (data && data.error === 'DATE_FAR') {
      loadSchedule(() => { state.date = null; state.slot = null; renderDates(); renderSlots(); renderSummary(); });
      showMsg('На эту дату запись ещё не открыта. Выберите, пожалуйста, дату поближе.', 'err');
    } else if (data && data.error === 'TIME_PAST') {
      state.slot = null;
      renderSlots(); renderSummary();
      showMsg('Это время уже прошло. Выберите, пожалуйста, более позднее время.', 'err');
    } else if (data && data.error === 'VALIDATION') {
      showMsg('Проверьте поля: ' + (data.fields || []).join(', ') + '. Заполните их и попробуйте снова.', 'err');
    } else if (data && data.error === 'BUSY') {
      showMsg('Сервер занят — попробуйте, пожалуйста, ещё раз через несколько секунд.', 'err');
    } else {
      showMsg('Не получилось записаться: ' + ((data && data.message) || 'сервер не ответил корректно') +
              '. Попробуйте ещё раз или позвоните: ' + CFG.phone, 'err');
    }
  } catch (err) {
    showMsg('Нет связи с сервером. Заявка не отправлена — проверьте интернет и попробуйте ещё раз или позвоните: ' + CFG.phone, 'err');
  } finally {
    sending = false;
    btn.textContent = oldBtn;
    renderSummary();
  }
}

function showSuccess(bookingId, emailSent, email) {
  const d = new Date(state.date + 'T00:00:00');
  $('success-details').innerHTML =
    `<div>Запись №<b>${esc(bookingId || '—')}</b></div>` +
    `<div>${d.toLocaleDateString('ru-RU', {weekday:'long', day:'numeric', month:'long'})}, <b>${esc(state.slot)}</b></div>` +
    `<div>Ждём вас по адресу: г. Москва, ул. Примерная, д. 10</div>`;

  const link = $('bk-manage-link');
  if (link) link.href = 'manage.html' + (bookingId ? '?id=' + encodeURIComponent(bookingId) : '');

  const note = $('success-note');
  if (note) {
    if (emailSent) {
      note.innerHTML = 'Письмо с кодом и ссылкой на управление записью отправлено на <b>' + esc(email) + '</b>. ' +
        'Перенести или отменить запись можно на странице <a href="manage.html" style="text-decoration:underline">«Моя запись»</a>.';
    } else if (email) {
      note.innerHTML = 'Письмо отправить не удалось (сервер не подтвердил отправку). Запишите код: его достаточно, чтобы управлять записью на странице <a href="manage.html" style="text-decoration:underline">«Моя запись»</a>.';
    } else {
      note.innerHTML = 'Запись сохранена. Сохраните код записи — по нему и телефону можно перенести или отменить запись на странице <a href="manage.html" style="text-decoration:underline">«Моя запись»</a>.';
    }
  }

  $('bk').querySelectorAll('.bk-step, .bk-footer').forEach(x => x.style.display = 'none');
  const msgBox = $('bk-msg');
  if (msgBox) msgBox.className = 'msg';
  $('bk-success').style.display = 'block';
  $('bk-success').scrollIntoView({behavior:'smooth', block:'center'});
}

function resetForm() {
  state.date = null; state.slot = null;
  $('bk-name').value = ''; $('bk-phone').value = '';
  const c = $('bk-comment'); if (c) c.value = '';
  const e = $('bk-email'); if (e) { e.value = ''; e.classList.remove('bad'); }
  $('bk-name').classList.remove('bad'); $('bk-phone').classList.remove('bad');
  $('bk').querySelectorAll('.bk-step, .bk-footer').forEach(x => x.style.display = '');
  $('bk-success').style.display = 'none';
  document.querySelectorAll('.date-chip, .slot').forEach(x => x.classList.remove('active'));
  clearMsg();
  loadBusy(() => { renderSlots(); renderSummary(); });
  $('bk').scrollIntoView({behavior:'smooth', block:'start'});
}

/* ────────── Шапка, меню, анимации ────────── */
function initChrome() {
  const header = $('header');
  if (header) addEventListener('scroll', () => header.classList.toggle('scrolled', scrollY > 10), {passive:true});
  const burger = $('burger'), menu = $('menu');
  if (burger && menu) {
    burger.addEventListener('click', () => menu.classList.toggle('open'));
    menu.addEventListener('click', e => { if (e.target.tagName === 'A') menu.classList.remove('open'); });
  }
  const io = new IntersectionObserver(es => es.forEach(x => {
    if (x.isIntersecting) { x.target.classList.add('in'); io.unobserve(x.target); }
  }), {threshold:.12});
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));
}

/* ────────── Старт ────────── */
document.addEventListener('DOMContentLoaded', () => {
  initChrome();
  if (!$('bk')) return;

  renderDates(); renderSlots(); renderSummary();
  bindBooking();

  if (!GAS_READY) {
    busyLoaded = busyError = schedLoaded = schedError = true;
    renderSlots(); updateBadge();
    return;
  }

  loadSchedule(() => {
    /* если выбранная дата перестала быть открытой — сбрасываем */
    if (state.date && !openDays[state.date]) { state.date = null; state.slot = null; }
    renderDates(); renderSlots(); renderSummary(); updateBadge();
  });
  loadBusy();
});
