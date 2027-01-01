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
  workHours: '7:00–21:00',

  /* Фото мастеров в блоке «Топ-мастера недели».
     Ключ — id мастера из листа Admins (колонка id), значение — ссылка на фото.
     Пример: 'a1f3c9d2': 'img/masha.jpg' */
  masterPhotos: {},

  /* Запасные фото: если для мастера своё фото не задано, берётся по порядку из этого списка */
  masterPhotoPool: [
    'https://randomuser.me/api/portraits/women/44.jpg',
    'https://randomuser.me/api/portraits/men/32.jpg',
    'https://randomuser.me/api/portraits/women/68.jpg',
    'https://randomuser.me/api/portraits/men/76.jpg',
    'https://randomuser.me/api/portraits/women/12.jpg',
    'https://randomuser.me/api/portraits/men/54.jpg'
  ]
};
