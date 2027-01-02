/* ══════════════════════════════════════════════════════════════
   «Свободное Окно» — профиль мастера (модальное окно).
   Клик по фото/карточке в «Топ-мастерах» открывает стеклянное
   3D-окно: профиль, услуги и цены, работы, кнопка «Записаться к …».
   Данные берутся из window.__SO_PROFILES (их кладёт app.js из
   publicMasters: role_title, services, works). Если услуг нет —
   показывается общий прайс со страницы. Кнопка «Записаться» в
   карточке не меняется — модалка лишь нажимает её сама.
   ══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var POOL = CFG.masterPhotoPool || [];

  var root = null;
  var lastCard = null;
  var lastFocus = null;

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function hashStr(s) {
    var h = 0, str = String(s || '');
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return Math.abs(h);
  }
  function txt(el, sel) {
    var n = el && el.querySelector(sel);
    return n ? String(n.textContent || '').trim() : '';
  }
  function profile(id) {
    var m = window.__SO_PROFILES || {};
    return m[id] || null;
  }

  /* услуги и цены: сначала список мастера (с сервера), потом общий прайс со страницы */
  function readPrices(p) {
    var out = [], seen = {};
    if (p && p.services && p.services.length) {
      p.services.forEach(function (s) {
        if (!s || !s.name || seen[s.name]) return;
        seen[s.name] = 1;
        out.push({ name: s.name, meta: s.dur || '', val: s.price || '' });
      });
    }
    if (!out.length) {
      var rows = document.querySelectorAll('#price-cols .price-row');
      for (var i = 0; i < rows.length && out.length < 6; i++) {
        var n = rows[i].querySelector('.name');
        var v = rows[i].querySelector('.val');
        var m = rows[i].querySelector('.meta');
        if (!n || !v) continue;
        var name = String(n.textContent || '').trim();
        if (!name || seen[name]) continue;
        seen[name] = 1;
        out.push({ name: name, meta: m ? String(m.textContent || '').trim() : '', val: String(v.textContent || '').trim() });
      }
    }
    if (!out.length) {
      out = [
        { name: 'Женская стрижка', meta: '60 мин', val: '1 500 ₽' },
        { name: 'Мужская стрижка', meta: '45 мин', val: '800 ₽' },
        { name: 'Окрашивание в один тон', meta: '120 мин', val: '3 500 ₽' },
        { name: 'Укладка / сушка', meta: '40 мин', val: '1 000 ₽' }
      ];
    }
    return out;
  }

  /* работы мастера: из таблицы (works), иначе — его фото + портреты из пула по хешу id */
  function readWorks(p, id, ownPhoto) {
    if (p && p.works && p.works.length) return p.works.slice(0, 8);
    var out = [], n = POOL.length;
    if (ownPhoto && String(ownPhoto).indexOf('data:') !== 0) out.push(ownPhoto);
    if (n) {
      var start = hashStr(id) % n;
      for (var i = 0; i < n && out.length < 4; i++) {
        var src = POOL[(start + i) % n];
        if (out.indexOf(src) === -1) out.push(src);
      }
    }
    return out.slice(0, 4);
  }

  function modalHtml(p, id, name, spec, ownPhoto) {
    var letter = (name || 'М').charAt(0).toUpperCase();
    var pic = ownPhoto
      ? '<img src="' + esc(ownPhoto) + '" alt="' + esc(name) + '" onerror="this.style.display=\'none\'">'
      : '<span>' + esc(letter) + '</span>';
    var role = (p && p.role_title) || 'Стилист';

    var rows = readPrices(p).map(function (s) {
      return '<div class="mm-row"><span class="mm-nm">' + esc(s.name) + '</span>' +
             (s.meta ? '<span class="mm-mt">' + esc(s.meta) + '</span>' : '') +
             (s.val ? '<b class="mm-vl">' + esc(s.val) + '</b>' : '') + '</div>';
    }).join('');

    var gal = readWorks(p, id, ownPhoto).map(function (u) {
      return '<button type="button" class="mm-work" data-big="' + esc(u) + '"><img src="' + esc(u) + '" alt="" loading="lazy"></button>';
    }).join('');

    return '' +
      '<button type="button" class="mm-x" aria-label="Закрыть">\u2715</button>' +
      '<div class="mm-head">' +
        '<div class="mm-photo">' + pic + '</div>' +
        '<div class="mm-id">' +
          '<h3 class="mm-name" id="mm-name">' + esc(name) + '</h3>' +
          '<span class="mm-role">' + esc(role) + '</span>' +
          '<span class="mm-spec">' + esc(spec) + '</span>' +
          '<div class="mm-stars" aria-label="Рейтинг 5 из 5">\u2605\u2605\u2605\u2605\u2605</div>' +
        '</div>' +
      '</div>' +
      '<div class="mm-sec"><h4>Услуги и цены</h4><div class="mm-list">' + rows + '</div></div>' +
      (gal ? '<div class="mm-sec"><h4>Работы</h4><div class="mm-works">' + gal + '</div></div>' : '') +
      '<button type="button" class="btn btn-primary mm-book">Записаться к ' + esc(name) + '</button>';
  }

  function ensure() {
    if (root) return root;
    root = document.createElement('div');
    root.className = 'mm';
    root.id = 'mm';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = '<div class="mm-back" data-close="1"></div>' +
      '<div class="mm-card" role="dialog" aria-modal="true" aria-labelledby="mm-name"></div>';
    document.body.appendChild(root);

    root.addEventListener('click', function (e) {
      if (e.target.closest('[data-close]') || e.target.closest('.mm-x')) { close(); return; }
      /* лайтбокс: увеличение работы */
      var w = e.target.closest('.mm-work');
      if (w) { big(w.getAttribute('data-big') || ''); }
    });
    return root;
  }

  /* увеличенная картинка поверх окна */
  function big(src) {
    if (!src) return;
    var lb = document.getElementById('mm-lb');
    if (!lb) {
      lb = document.createElement('div');
      lb.id = 'mm-lb';
      lb.className = 'mm-lb';
      lb.addEventListener('click', function () { lb.parentNode.removeChild(lb); });
      document.body.appendChild(lb);
    }
    lb.innerHTML = '<img src="' + esc(src) + '" alt="">';
    lb.classList.add('open');
  }

  function close() {
    if (!root || !root.classList.contains('open')) return;
    root.classList.remove('open');
    root.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    var lb = document.getElementById('mm-lb');
    if (lb && lb.parentNode) lb.parentNode.removeChild(lb);
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} }
    lastCard = null;
  }

  function open(card) {
    if (!card) return;
    ensure();

    var book = card.querySelector('.tm-book');
    var id = (book && book.dataset.id) ? String(book.dataset.id) : '';
    var name = txt(card, '.tm-name') || 'Стилист';
    var spec = txt(card, '.tm-spec') || 'Стрижки · укладка · уход';
    var img = card.querySelector('.tm-photo img');
    var ownPhoto = img ? String(img.getAttribute('src') || '') : '';
    var p = profile(id);

    root.querySelector('.mm-card').innerHTML = modalHtml(p, id, name, spec, ownPhoto);
    root.classList.add('open');
    root.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';

    lastCard = card;
    lastFocus = document.activeElement;

    var mk = root.querySelector('.mm-book');
    if (mk) {
      mk.addEventListener('click', function () {
        var b = lastCard ? lastCard.querySelector('.tm-book') : null;
        close();
        if (b) b.click();
      });
    }
    var x = root.querySelector('.mm-x');
    if (x && x.focus) { try { x.focus({ preventScroll: true }); } catch (e) {} }
  }

  /* ── клик по фото или по карточке (кроме кнопки «Записаться») ── */
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('.tm-book')) return;                       /* кнопка «Записаться» — своя логика */
    var ph = t.closest('#top-masters .tm-photo');
    var card = ph ? ph.closest('.tm-card') : t.closest('#top-masters .tm-card');
    if (card) { e.preventDefault(); open(card); }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' || e.key === 'Esc') {
      var lb = document.getElementById('mm-lb');
      if (lb && lb.parentNode) { lb.parentNode.removeChild(lb); return; }
      close(); return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var a = document.activeElement;
    if (a && a.classList && (a.classList.contains('tm-photo') || a.classList.contains('tm-card'))) {
      var card = a.closest('.tm-card');
      if (card) { e.preventDefault(); open(card); }
    }
  });

  /* ── доступность: карточки появляются динамически ── */
  function decorate() {
    var cards = document.querySelectorAll('#top-masters .tm-card');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (card.getAttribute('data-mm') === '1') continue;
      card.setAttribute('data-mm', '1');
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      var nm = txt(card, '.tm-name');
      card.setAttribute('aria-label', 'Профиль мастера' + (nm ? ': ' + nm : ''));
      var ph = card.querySelector('.tm-photo');
      if (ph) ph.setAttribute('aria-hidden', 'true');
    }
  }

  var box = document.getElementById('top-masters');
  if (box && window.MutationObserver) {
    try { new MutationObserver(decorate).observe(box, { childList: true, subtree: true }); } catch (e) {}
  }
  decorate();
})();
