/* «Свободное Окно» — фронтенд записи.
   Данные о занятости и графике работы берутся из Google Apps Script Web App (см. config.js и SETUP_GAS.md).
   Все запросы — без секретов: адрес веб-приложения публичный, PIN админки вводит владелец на admin.html. */

/* ────────── Данные сайта ────────── */
const SERVICES = [
  {id:'cut-w', name:'Женская стрижка',   price:1500, dur:60},
  {id:'cut-m', name:'Мужская стрижка',   price:800,  dur:45},
  {id:'color', name:'Окрашивание',       price:3500, dur:120},
  {id:'style', name:'Укладка / сушка',   price:1000, dur:40},
  {id:'shave', name:'Бритьё и борода',   price:700,  dur:30},
  {id:'care',  name:'Уход для волос',    price:1200, dur:30},
];
const MASTERS = [
  {id:'anna',   name:'Анна'},
  {id:'maria',  name:'Мария'},
  {id:'dmitry', name:'Дмитрий'},
  {id:'olga',   name:'Ольга'},
  {id:'any',    name:'Любой мастер'},
];
/* REAL_MASTERS — конкретные мастера (нужны, чтобы понять занятость при выборе «Любой мастер»).
   Список ДОЛЖЕН совпадать с MASTER_IDS в google-apps-script/Code.gs. */
const REAL_MASTERS = MASTERS.filter(m => m.id !== 'any').map(m => m.id);

/* ────────── Конфиг и состояние ────────── */
const CFG = Object.assign({
  gasUrl: 'PASTE_WEB_APP_URL',
  slotList: ['09:00','10:00','10:45','11:30','12:15','13:00','14:00','14:45','15:30','16:15','17:00','18:00','18:45','19:30','20:15'],
  phone: '+7 900 123-45-67',
  daysAhead: 21
}, (window.APP_CONFIG || {}));

const SLOTS = CFG.slotList;                 // расписание по умолчанию, пока график не загружен
const GAS_READY = !!CFG.gasUrl && CFG.gasUrl.indexOf('PASTE_') !== 0;

const state = {service:null, master:null, date:null, slot:null};
const busySet = new Set();     // ключи вида "2025-01-01|10:00|anna"

let week = null;               // недельный график с сервера: {"1":{on:true,slots:["09:00",...]}, ...}
let exceptions = {};           // особые даты: {"2025-01-01":{on:false, slots:[]}}
let daysAhead = Number(CFG.daysAhead) || 21;
let busyLoaded = false;
let busyError = false;
let schedLoaded = false;
let schedError = false;
let sending = false;

const $ = id => document.getElementById(id);
const fmtMoney = n => Number(n).toLocaleString('ru-RU') + ' ₽';
const iso = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const key = (date, time, master) => `${date}|${time}|${master}`;
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nowHm = () => `${String(new Date().getHours()).padStart(2,'0')}:${String(new Date().getMinutes()).padStart(2,'0')}`;

/* ────────── График работы ────────── */

/* 1 = понедельник … 7 = воскресенье */
function dayNum(isoStr) {
  const wd = new Date(isoStr + 'T00:00:00').getDay();   // 0 = воскресенье
  return wd === 0 ? 7 : wd;
}
/* Особая дата (из админки) важнее недельного графика */
function daySched(isoStr) {
  const ex = exceptions[isoStr];
  if (ex) return ex;
  if (!week) return {on: true, slots: SLOTS};
  return week[String(dayNum(isoStr))] || {on: false, slots: []};
}
function isDayOpen(isoStr) {
  const d = daySched(isoStr);
  return !!(d && d.on && d.slots && d.slots.length);
}
function slotsFor(isoStr) {
  const d = daySched(isoStr);
  return (d && d.on && d.slots) ? d.slots.slice() : [];
}

/* ────────── Сообщения пользователю ────────── */
function showMsg(text, kind, html) {
  const box = $('bk-msg');
  if (!box) return;
  box.className = 'msg show ' + (kind || 'info');
  if (html) box.innerHTML = text; else box.textContent = text;
}
function clearMsg() { const b = $('bk-msg'); if (b) b.className = 'msg'; }

/* ────────── Связь с Google Apps Script ────────── */

/* GET к Apps Script. Сначала обычный fetch: сервер отдаёт Access-Control-Allow-Origin: *,
   поэтому чтение разрешено. Если браузер запрос не дал (расширение, блокировщик, старый
   WebView) — запасной путь JSONP через <script>. */
function gasGet(params) {
  const query = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  const url = CFG.gasUrl + (CFG.gasUrl.indexOf('?') === -1 ? '?' : '&') + query;

  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => { finish(null, 'Таймаут соединения'); }, 15000);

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

/* Загрузка занятых окошек с сервера */
function loadBusy(cb) {
  if (!GAS_READY) { busyError = true; busyLoaded = true; cb && cb(); return; }
  gasGet({ action: 'busy' }).then(data => {
    busySet.clear();
    (data.busy || []).forEach(b => busySet.add(key(b.date, b.time, b.master)));
    busyLoaded = true; busyError = false;
    if (cb) cb(); else renderSlots();
    updateBadge();
  }).catch(() => {
    busyError = true; busyLoaded = true;
    if (cb) cb(); else renderSlots();
  });
}

/* Загрузка графика работы и особых дат (их задаёт владелец в админке) */
function loadSchedule(cb) {
  if (!GAS_READY) { schedError = true; schedLoaded = true; cb && cb(); return; }
  gasGet({ action: 'schedule' }).then(data => {
    week = data.week || null;
    exceptions = {};
    (data.exceptions || []).forEach(x => { exceptions[x.date] = {on: !!x.on, slots: x.slots || []}; });
    if (Number(data.daysAhead) > 0) daysAhead = Number(data.daysAhead);
    schedLoaded = true; schedError = false;
    if (cb) cb();
  }).catch(() => {
    schedError = true; schedLoaded = true;
    if (cb) cb();
  });
}

function isBusy(masterId, dateStr, slot) {
  if (!GAS_READY) return false;
  if (masterId === 'any') {
    /* «любой мастер» занят, только если заняты все конкретные мастера */
    return REAL_MASTERS.every(m => busySet.has(key(dateStr, slot, m)));
  }
  return busySet.has(key(dateStr, slot, masterId));
}

/* Бейдж в шапке: сколько окошек реально свободно на ближайшие дни */
function updateBadge() {
  const el = $('hero-badge-text');
  if (!el) return;
  if (!GAS_READY) {
    el.textContent = 'Онлайн-запись работает круглосуточно';
    return;
  }
  if (!busyLoaded || busyError) {
    el.textContent = 'Онлайн-запись работает круглосуточно';
    return;
  }
  let total = 0, days = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(); d.setDate(d.getDate() + i);
    const ds = iso(d);
    if (!isDayOpen(ds)) continue;
    let dayFree = 0;
    slotsFor(ds).forEach(t => { if (!isBusy('any', ds, t)) dayFree++; });
    total += dayFree;
    if (dayFree > 0) days++;
  }
  el.textContent = total > 0
    ? `Свободно ${total} окошек на ближайшие 7 дней`
    : 'Свободных окошек нет — позвоните нам';
}

/* ────────── Рендер шагов ────────── */
function renderServices() {
  $('service-list').innerHTML = SERVICES.map(s =>
    `<button type="button" class="opt" data-id="${s.id}">${esc(s.name)}<small>${fmtMoney(s.price)} · ${s.dur} мин</small></button>`).join('');
}
function renderMasters() {
  $('master-list').innerHTML = MASTERS.map(m =>
    `<button type="button" class="opt" data-id="${m.id}">${esc(m.name)}<small>${m.id === 'any' ? 'подберём свободного' : 'по записи'}</small></button>`).join('');
}

/* Даты: только те дни, которые владелец открыл в графике работы (или особой датой) */
function renderDates() {
  const list = [];
  for (let i = 0; i < daysAhead; i++) {
    const d = new Date(); d.setDate(d.getDate() + i);
    const ds = iso(d);
    if ((week || Object.keys(exceptions).length) && !isDayOpen(ds)) continue;
    list.push({iso: ds, d});
  }
  if (!list.length) {
    $('date-list').innerHTML = '<div class="hint" style="padding:4px 0">Свободных дней для записи нет — позвоните нам</div>';
    return;
  }
  $('date-list').innerHTML = list.map((x, i) => {
    const label = i === 0 ? 'Сегодня' : (x.iso === iso(new Date(Date.now() + 864e5)) ? 'Завтра'
      : x.d.toLocaleDateString('ru-RU', {weekday:'short'}));
    const day = x.d.toLocaleDateString('ru-RU', {day:'numeric', month:'short'});
    return `<button type="button" class="date-chip" data-iso="${x.iso}"><span>${label}</span><b>${day}</b></button>`;
  }).join('');
}

function renderBusyStatus() {
  const el = $('busy-status');
  if (!el) return;
  if (!GAS_READY) { el.innerHTML = 'Онлайн-запись не настроена: укажите адрес веб-приложения в <b>config.js</b>.'; return; }
  if (schedError) { el.innerHTML = 'Не удалось загрузить график — показано расписание по умолчанию.'; return; }
  if (busyError) { el.innerHTML = 'Не удалось загрузить занятость — список может быть неактуален.'; return; }
  if (schedLoaded || busyLoaded) el.innerHTML = 'Расписание и занятость обновлены с сервера.';
}

function renderSlots() {
  const box = $('slot-list');
  if (!state.master || !state.date) {
    box.innerHTML = '<div class="hint" style="grid-column:1/-1">Сначала выберите мастера и дату ↑</div>';
    renderBusyStatus();
    return;
  }
  const list = slotsFor(state.date);
  if (!list.length) {
    box.innerHTML = '<div class="hint" style="grid-column:1/-1">В этот день мы не принимаем — выберите другую дату.</div>';
    renderBusyStatus();
    return;
  }
  const isToday = state.date === iso(new Date());
  const hm = nowHm();
  box.innerHTML = list.map(t => {
    const past = isToday && t <= hm;               // время сегодня уже прошло
    const busy = past || isBusy(state.master.id, state.date, t);
    return `<button type="button" class="slot${busy ? ' busy' : ''}" data-t="${t}" ${busy ? 'disabled' : ''}>${t}</button>`;
  }).join('');
  renderBusyStatus();
}

function renderSummary() {
  const el = $('bk-summary'), btn = $('bk-submit');
  if (state.service && state.master && state.date && state.slot) {
    const d = new Date(state.date + 'T00:00:00');
    el.innerHTML = `<b>${esc(state.service.name)}</b> · ${esc(state.master.name)} · <b>${d.toLocaleDateString('ru-RU',{day:'numeric',month:'long'})}, ${state.slot}</b> · <b>${fmtMoney(state.service.price)}</b>`;
    btn.disabled = sending || !GAS_READY;
  } else {
    el.textContent = 'Выберите услугу, мастера и время ↓';
    btn.disabled = true;
  }
}

/* ────────── Клики ────────── */
function bindList(listId, keyName) {
  $(listId).addEventListener('click', e => {
    const b = e.target.closest('[data-id]'); if (!b) return;
    $(listId).querySelectorAll('.opt').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state[keyName] = keyName === 'service'
      ? SERVICES.find(s => s.id === b.dataset.id)
      : MASTERS.find(m => m.id === b.dataset.id);
    if (keyName === 'service') $('dur-hint').textContent = state.service.dur + ' мин';
    if (keyName === 'master') { state.slot = null; renderSlots(); }
    renderSummary();
    clearMsg();
  });
}

function bindBooking() {
  bindList('service-list', 'service');
  bindList('master-list', 'master');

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

  $('bk-name').addEventListener('input', () => { $('bk-name').classList.remove('bad'); });
  $('bk-phone').addEventListener('input', () => { $('bk-phone').classList.remove('bad'); });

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

  let bad = false;
  if (name.length < 2) { nameEl.classList.add('bad'); bad = true; }
  if (digits.length < 10) { phoneEl.classList.add('bad'); bad = true; }
  if (bad) { showMsg('Укажите имя и телефон — так мы поймём, кого ждать, и сможем предупредить о переносе.', 'err'); return; }

  if (!state.service || !state.master || !state.date || !state.slot) {
    showMsg('Выберите услугу, мастера, дату и свободное окошко.', 'err'); return;
  }

  const payload = {
    name: name,
    phone: phone,
    contact: phone,
    date: state.date,
    time: state.slot,
    master: state.master.id,
    service: state.service.name,
    price: state.service.price,
    comment: comment
  };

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
      /* помечаем окошко занятым и показываем успех */
      const assigned = data.master || state.master.id;
      busySet.add(key(state.date, state.slot, assigned));
      updateBadge();
      showSuccess(data.id, assigned);
    } else if (data && data.error === 'SLOT_BUSY') {
      /* заняли у нас на глазах — обновляем список */
      loadBusy(() => { renderSlots(); renderSummary(); });
      state.slot = null;
      renderSummary();
      showMsg('Это окошко только что заняли. Выберите, пожалуйста, другое время — список обновлён.', 'err');
    } else if (data && (data.error === 'DAY_CLOSED' || data.error === 'TIME_CLOSED')) {
      /* владелец поменял график, пока страница была открыта — перечитываем и перерисовываем */
      loadSchedule(() => { renderDates(); renderSlots(); });
      state.slot = null;
      renderSummary();
      showMsg('Расписание изменилось — список дней и времени обновлён. Выберите, пожалуйста, другое время.', 'err');
    } else if (data && data.error === 'DATE_PAST') {
      loadSchedule(() => { renderDates(); });
      state.date = null; state.slot = null;
      renderSlots(); renderSummary();
      showMsg('Эта дата уже прошла. Выберите, пожалуйста, другую дату.', 'err');
    } else if (data && data.error === 'DATE_FAR') {
      loadSchedule(() => { renderDates(); });
      state.date = null; state.slot = null;
      renderSlots(); renderSummary();
      showMsg('На эту дату запись ещё не открыта. Выберите, пожалуйста, дату поближе.', 'err');
    } else if (data && data.error === 'TIME_PAST') {
      loadBusy(() => { renderSlots(); renderSummary(); });
      state.slot = null;
      renderSummary();
      showMsg('Это время уже прошло. Выберите, пожалуйста, более позднее время.', 'err');
    } else if (data && data.error === 'VALIDATION') {
      showMsg('Проверьте поля: ' + (data.fields || []).join(', ') + '. Заполните их и попробуйте снова.', 'err');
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

function showSuccess(bookingId, assignedMasterId) {
  const d = new Date(state.date + 'T00:00:00');
  /* при выборе «Любой мастер» сервер сам назначает свободного — показываем его */
  let masterName = state.master.name;
  if (assignedMasterId) {
    const found = MASTERS.find(m => m.id === assignedMasterId);
    if (found) masterName = found.name;
  }
  $('success-details').innerHTML =
    `<div>Запись №<b>${esc(bookingId || '—')}</b></div>` +
    `<div><b>${esc(state.service.name)}</b> — ${fmtMoney(state.service.price)}</div>` +
    `<div>${d.toLocaleDateString('ru-RU',{day:'numeric',month:'long'})}, ${esc(state.slot)} · ${esc(masterName)}</div>` +
    `<div>Ждём вас по адресу: г. Москва, ул. Примерная, д. 10</div>`;
  $('bk').querySelectorAll('.bk-step, .bk-footer').forEach(x => x.style.display = 'none');
  const msgBox = $('bk-msg');
  if (msgBox) msgBox.className = 'msg';
  $('bk-success').style.display = 'block';
  $('bk-success').scrollIntoView({behavior:'smooth', block:'center'});
}

function resetForm() {
  state.service = state.master = state.date = state.slot = null;
  $('bk-name').value = ''; $('bk-phone').value = '';
  const c = $('bk-comment'); if (c) c.value = '';
  $('bk-name').classList.remove('bad'); $('bk-phone').classList.remove('bad');
  $('bk').querySelectorAll('.bk-step, .bk-footer').forEach(x => x.style.display = '');
  $('bk-success').style.display = 'none';
  document.querySelectorAll('.opt, .date-chip, .slot').forEach(x => x.classList.remove('active'));
  $('dur-hint').textContent = '—';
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
  if ($('bk')) {
    renderServices(); renderMasters(); renderDates(); renderSlots(); renderSummary();
    bindBooking();
    if (GAS_READY) {
      /* сначала график (от него зависит список дат), затем занятость */
      loadSchedule(() => {
        renderDates();
        /* если выбранная дата стала выходной — сбрасываем её */
        if (state.date && !isDayOpen(state.date)) { state.date = null; state.slot = null; }
        renderSlots(); renderSummary(); updateBadge();
      });
      loadBusy();
    } else {
      busyLoaded = true; busyError = true; schedLoaded = true; schedError = true;
      renderSlots(); updateBadge();
    }
  }
});
