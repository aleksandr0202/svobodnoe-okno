/* ══════════════════════════════════════════════════════════════
   «Свободное Окно» — профиль мастера.
   Клик по фото в блоке «Топ-мастера недели» открывает стеклянное
   3D-окно: профиль, услуги и цены, работы. Кнопка «Записаться» в
   карточке остаётся как есть — модалка лишь нажимает её сама.
   Отдельный файл: app.js не тронут, логика записи не меняется.
   ══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var POOL = CFG.masterPhotoPool || [];

  var root = null;      // DOM модалки
  var lastCard = null;  // карточка, из которой открыли
  var lastFocus = null; // куда вернуть фокус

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

  /* услуги и цены — с сайта (готовый прайс на странице), запасной список — если пусто */
  function readPrices() {
    var out = [], seen = {};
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

  /* работы мастера: его фото + портреты из пула по хешу id (стабильно) */
  function readWorks(id, ownPhoto) {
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

  function modalHtml(card, id, name, spec, ownPhoto) {
    var letter = (name || 'М').charAt(0).toUpperCase();
    var pic = ownPhoto
      ? '<img src="' + esc(ownPhoto) + '" alt="' + esc(name) + '" onerror="this.style.display=\'none\'">'
      : '<span>' + esc(letter) + '</span>';

    var rows = readPrices().map(function (s) {
      return '<div class="mm-row"><span class="mm-nm">' + esc(s.name) + '</span>' +
             (s.meta ? '<span class="mm-mt">' + esc(s.meta) + '</span>' : '') +
             '<b class="mm-vl">' + esc(s.val) + '</b></div>';
    }).join('');

    var gal = readWorks(id, ownPhoto).map(function (u) {
      return '<span class="mm-work"><img src="' + esc(u) + '" alt="" loading="lazy"></span>';
    }).join('');

    return '' +
      '<button type="button" class="mm-x" aria-label="Закрыть">\u2715</button>' +
      '<div class="mm-head">' +
        '<div class="mm-photo">' + pic + '</div>' +
        '<div class="mm-id">' +
          '<h3 class="mm-name" id="mm-name">' + esc(name) + '</h3>' +
          '<span class="mm-role">Стилист</span>' +
          '<span class="mm-spec">' + esc(spec) + '</span>' +
          '<div class="mm-stars" aria-label="Рейтинг 5 из 5">\u2605\u2605\u2605\u2605\u2605</div>' +
        '</div>' +
      '</div>' +
      '<div class="mm-sec"><h4>Услуги и цены</h4><div class="mm-list">' + rows + '</div></div>' +
      '<div class="mm-sec"><h4>Работы</h4><div class="mm-works">' + gal + '</div></div>' +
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
      if (e.target.closest('[data-close]') || e.target.closest('.mm-x')) close();
    });
    return root;
  }

  function close() {
    if (!root || !root.classList.contains('open')) return;
    root.classList.remove('open');
    root.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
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

    root.querySelector('.mm-card').innerHTML = modalHtml(card, id, name, spec, ownPhoto);
    root.classList.add('open');
    root.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';

    lastCard = card;
    lastFocus = document.activeElement;

    /* кнопка в модалке: закрыть окно и нажать «Записаться» в карточке —
       то есть сработает та же логика выбора мастера, что и раньше */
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

  /* ── клик и клавиатура ── */
  document.addEventListener('click', function (e) {
    var ph = e.target.closest ? e.target.closest('#top-masters .tm-photo') : null;
    if (ph) {
      var card = ph.closest('.tm-card');
      if (card) { e.preventDefault(); open(card); }
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' || e.key === 'Esc') { close(); return; }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var a = document.activeElement;
    if (a && a.classList && a.classList.contains('tm-photo')) {
      var card = a.closest('.tm-card');
      if (card) { e.preventDefault(); open(card); }
    }
  });

  /* ── доступность: появление карточек происходит динамически ── */
  function decorate() {
    var photos = document.querySelectorAll('#top-masters .tm-photo');
    for (var i = 0; i < photos.length; i++) {
      var ph = photos[i];
      if (ph.getAttribute('role') === 'button') continue;
      var card = ph.closest('.tm-card');
      var nm = card ? txt(card, '.tm-name') : '';
      ph.setAttribute('role', 'button');
      ph.setAttribute('tabindex', '0');
      ph.setAttribute('aria-label', 'Профиль мастера' + (nm ? ': ' + nm : ''));
    }
  }

  var box = document.getElementById('top-masters');
  if (box && window.MutationObserver) {
    try { new MutationObserver(decorate).observe(box, { childList: true, subtree: true }); } catch (e) {}
  }
  decorate();
})();
