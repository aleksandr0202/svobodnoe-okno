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

  /* Запасные портреты: если у мастера своё фото не задано, ему достаётся
     одно из этих — по хешу id, чтобы у разных мастеров были разные фото,
     а при перезагрузке страницы фото не «прыгало». 24 портрета. */
  masterPhotoPool: [
    'https://randomuser.me/api/portraits/women/44.jpg',
    'https://randomuser.me/api/portraits/men/32.jpg',
    'https://randomuser.me/api/portraits/women/68.jpg',
    'https://randomuser.me/api/portraits/men/76.jpg',
    'https://randomuser.me/api/portraits/women/12.jpg',
    'https://randomuser.me/api/portraits/men/54.jpg',
    'https://randomuser.me/api/portraits/women/65.jpg',
    'https://randomuser.me/api/portraits/men/11.jpg',
    'https://randomuser.me/api/portraits/women/21.jpg',
    'https://randomuser.me/api/portraits/men/22.jpg',
    'https://randomuser.me/api/portraits/women/33.jpg',
    'https://randomuser.me/api/portraits/men/41.jpg',
    'https://randomuser.me/api/portraits/women/47.jpg',
    'https://randomuser.me/api/portraits/men/63.jpg',
    'https://randomuser.me/api/portraits/women/52.jpg',
    'https://randomuser.me/api/portraits/men/85.jpg',
    'https://randomuser.me/api/portraits/women/90.jpg',
    'https://randomuser.me/api/portraits/men/29.jpg',
    'https://randomuser.me/api/portraits/women/16.jpg',
    'https://randomuser.me/api/portraits/men/60.jpg',
    'https://randomuser.me/api/portraits/women/25.jpg',
    'https://randomuser.me/api/portraits/men/15.jpg',
    'https://randomuser.me/api/portraits/women/38.jpg',
    'https://randomuser.me/api/portraits/men/48.jpg'
  ]
};
