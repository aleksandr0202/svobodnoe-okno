/* Настройки сайта «Свободное Окно».
   Секретов здесь нет и быть не должно.
   Адрес веб-приложения Google Apps Script уже вписан (деплой «Web app → Anyone»).
   Если будете пересоздавать деплой — адрес сменится, замените gasUrl.
   Подробно — в SETUP_GAS.md. */

window.APP_CONFIG = {
  /* Адрес веб-приложения Google Apps Script (скопирован из «Deploy → Manage deployments»).
     Проверка: откройте этот адрес с ?action=ping — должно прийти {"ok":true,"pong":true}. */
  gasUrl: 'https://script.google.com/macros/s/AKfycbxZDXe5wdIK81Eir7BsFUetR3q9PLLdZWD8mNzJtCECdayb2iGgpkgD1ZO7oake0JSz/exec',

  timezone: 'Europe/Moscow',

  /* На сколько дней вперёд показывать даты, если в таблице открыты даты дальше */
  daysAhead: 21,

  phone: '+7 900 123-45-67',
  workHours: '7:00–21:00'
};
