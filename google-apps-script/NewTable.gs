/**
 * «Свободное Окно» — вспомогательные действия с таблицей.
 * Необязательный файл: основной код в Code.gs.
 *
 * Если старая таблица почему-то недоступна скрипту — запустите createFreshTable()
 * в редакторе Apps Script (кнопка Run): скрипт создаст новую пустую таблицу
 * «Свободное окно — записи», пропишет её ID в Script properties (SPREADSHEET_ID)
 * и выведет ссылку в лог. Старые записи останутся в старой таблице —
 * перенесите их копированием листа Bookings, если нужно.
 *
 * Внимание: при первом запуске Google попросит разрешить доступ к Google Диску —
 * это нужно, чтобы скрипт мог создавать файл и искать таблицу по имени.
 */

/** Создаёт новую таблицу и делает её рабочей (ID — в Script properties). */
function createFreshTable() {
  const ss = SpreadsheetApp.create('Свободное окно — записи');
  PropertiesService.getScriptProperties().setProperty('SPREADSHEET_ID', ss.getId());

  /* сразу создаём листы с шапками, чтобы скрипт был готов к работе */
  const bookings = ss.getSheets()[0];
  bookings.setName(prop_('BOOKINGS_SHEET') || 'Bookings');
  bookings.appendRow(HEADER);
  bookings.setFrozenRows(1);
  bookings.getRange(1, 1, 1, HEADER.length).setFontWeight('bold');

  const exc = ss.insertSheet(prop_('EXCEPTIONS_SHEET') || 'Exceptions');
  exc.appendRow(EXC_HEADER);
  exc.setFrozenRows(1);
  exc.getRange(1, 1, 1, EXC_HEADER.length).setFontWeight('bold');

  Logger.log('Создана новая таблица: ' + ss.getUrl());
  Logger.log('ID сохранён в Script properties: ' + ss.getId());
  Logger.log('Проверьте: ' + ss.getUrl() + ' — и откройте админку на сайте.');
}

/** Показывает, какая таблица сейчас рабочая и куда скрипт ходит. */
function showTable() {
  const ss = getSpreadsheet();
  Logger.log('Таблица: «' + ss.getName() + '»');
  Logger.log('ID: ' + ss.getId());
  Logger.log('Ссылка: ' + ss.getUrl());
  Logger.log('Листы: ' + ss.getSheets().map(function (s) { return s.getName(); }).join(', '));
}
