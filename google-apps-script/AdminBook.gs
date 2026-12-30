/**
 * «Свободное Окно» — запись, созданная владельцем из календаря админки.
 *
 * Это отдельный файл Apps Script (Файл → + → Скрипт, имя «AdminBook»).
 * Он использует функции из Code.gs (authError_, readBookings_, getSheet_ и др.).
 *
 * Чтобы он подключился, в doPost файла Code.gs после строки
 *   if (action === 'restoreBooking') return setBookingStatus_(data, STATUS_NEW);
 * добавьте одну строку:
 *   if (action === 'adminBook') return adminBookRequest_(data);
 *
 * Настройки SETTINGS в Code.gs (SPREADSHEET_ID, ADMIN_TOKEN и остальные) не меняются.
 *
 * Запрос: { action:'adminBook', token, date:'ГГГГ-ММ-ДД', time:'ЧЧ:ММ', master, name, phone, service, price, comment }
 * Особенности: имя, телефон, услуга и комментарий необязательны; время владелец задаёт сам
 * (не обязательно из сетки графика); при master = 'any' подбирается первый свободный мастер.
 */

function adminBookRequest_(data) {
  const authErr = authError_(data.token);
  if (authErr) return authFail_(authErr);

  const date = clean_(data.date).slice(0, 10);
  const time = clean_(data.time).slice(0, 5);
  let master = clean_(data.master).slice(0, 40) || MASTER_ANY;
  const name = clean_(data.name).slice(0, 80) || 'Запись администратора';
  const contact = clean_(data.phone || data.contact).slice(0, 60);
  const service = clean_(data.service).slice(0, 120) || 'Запись через админку';
  const comment = clean_(data.comment).slice(0, 300);
  const price = Number(data.price) || 0;

  if (!isValidDateStr_(date)) return out_({ ok: false, error: 'VALIDATION', message: 'Неверная дата' });
  if (!/^\d{2}:\d{2}$/.test(time)) return out_({ ok: false, error: 'VALIDATION', message: 'Укажите время в формате ЧЧ:ММ' });
  if (date < todayStr_()) return out_({ ok: false, error: 'DATE_PAST', message: 'Эта дата уже прошла' });
  if (master !== MASTER_ANY && MASTER_IDS.indexOf(master) === -1) {
    return out_({ ok: false, error: 'VALIDATION', message: 'Неизвестный мастер' });
  }

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(25000);
    if (!locked) {
      return out_({ ok: false, error: 'BUSY', message: 'Сервер занят, попробуйте ещё раз через несколько секунд' });
    }

    const rows = readBookings_();

    function isTaken(m) {
      return rows.some(function (r) {
        return r.status !== STATUS_CANCELLED && r.date === date && r.time === time && r.master === m;
      });
    }

    if (master === MASTER_ANY) {
      const free = MASTER_IDS.filter(function (m) { return !isTaken(m); });
      if (!free.length) {
        return out_({ ok: false, error: 'SLOT_BUSY', message: 'На это время все мастера уже заняты' });
      }
      master = free[0];
    } else if (isTaken(master)) {
      return out_({ ok: false, error: 'SLOT_BUSY', message: 'На это время мастер уже занят — выберите другое время или мастера' });
    }

    const id = 'B-' + Utilities.formatDate(new Date(), prop_('TIMEZONE'), 'yyMMdd') + '-' +
      time.replace(':', '') + '-' + Math.floor(1000 + Math.random() * 9000);

    getSheet_().appendRow([id, new Date(), date, time, master, service, price, name, contact, comment, STATUS_NEW]);

    return out_({ ok: true, id: id, date: date, time: time, master: master, serverTime: nowIso_() });
  } catch (err) {
    return out_({ ok: false, error: 'SERVER', message: String(err && err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}
