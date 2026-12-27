/**
 * Отзывы Absolute: серверная часть Mini App (Google Apps Script).
 *
 * Секретов в этом файле нет. Они лежат в «Настройки проекта → Свойства скрипта»:
 *   BOT_TOKEN      токен бота из BotFather (обязательно)
 *   GROUP_CHAT_ID  ID группы; заполнит функция findGroup
 *   FORM_LINK      ссылка вида https://t.me/<бот>/<app>
 *   NOTIFY_IDS     Telegram ID через запятую: кому бот пишет лично о тяжёлых файлах, отзывах, заполненных вручную, и незнакомых людях; подскажет findPeople
 *   REVIEW_PAGE_URL  адрес страницы отзыва в базе с {book_id} или {review_id} на месте номера; пусто — сообщения о тяжёлых файлах без ссылки
 *   BOOKINGS_URL   адрес метода Юры без ключа; пока пусто, работает вымышленный список броней
 *   BOOKINGS_KEY   ключ API Юры
 *   TEST_NEW_REPS  только для тестовых броней: Telegram ID через запятую, которых будто бы ещё нет в базе
 *   SHEET_ID       ссылка на готовую таблицу; если пусто, setup создаст новую
 *   MEDIA_FOLDER_ID  ссылка на папку Reviews media; если пусто, setup создаст новую
 * Остальные свойства (временную папку, YURA_KEY) создаёт функция setup.
 */

const MB = 1024 * 1024;
const MAX_FILE_BYTES = 30 * MB;
const MAX_FILES = 10;
const MAX_TEXT = 20000;
const AUTH_MAX_AGE_SEC = 24 * 3600;
const BOOKINGS_CACHE_SEC = 300;
const CHUNK_MAX_BYTES = 8 * MB;         // кусок файла в одном запросе от формы
const TG_PHOTO_MAX = 10 * MB;           // лимит Telegram на фото; больше — шлём документом
const TG_REQUEST_MAX = 45 * MB;         // UrlFetch пропускает до 50 МБ за запрос, берём с запасом
const TG_CARD_TEXT_MAX = 3000;          // лимит сообщения 4096 вместе с шапкой карточки
const POST_TIME_BUDGET_MS = 4 * 60 * 1000;
const POST_CLAIM_MS = 7 * 60 * 1000;    // дольше 6 минут скрипт не живёт
const POST_MAX_ATTEMPTS = 12;
const STRANGERS_PER_DAY = 20;           // форму может открыть любой со ссылкой: не заваливаем личные сообщения
const NOTE_LIFETIME_MS = 3 * 86400000;  // сколько пытаемся доставить личное сообщение
const MANUAL_MAX_OPEN = 30;             // неразобранных ручных отзывов от одного человека

// Отзыв, заполненный вручную, ждёт проверки. Когда в таблице заполнят book_id, он уйдёт в группу и Юре.
const STATUS_UNKNOWN_REP = 'не опознан';
const STATUS_UNKNOWN_BOOKING = 'бронь не из списка';

const SHEET_NAME = 'Reviews';
const COLUMNS = [
  'review_id', 'created_at', 'book_id', 'manual_number', 'client_full_name', 'destination',
  'rep_name', 'rep_telegram_id', 'publish_consent', 'text', 'photo_files', 'video_files',
  'group_message_id', 'status', 'imported_at', 'client_request_id', 'file_ids', 'hotel', 'dates',
  'large_files', 'large_files_messages'
];

// ───────────────────────── Вход: все запросы приходят сюда ─────────────────────────

const FORM_ACTIONS = {
  getMyBookings: getMyBookings_, startUpload: startUpload_, uploadChunk: uploadChunk_,
  saveReview: saveReview_, postCard: postCard_,
  getManual: getManual_, setBookId: setBookId_
};
const YURA_ACTIONS = { listNew: listNew_, getFile: getFile_, markImported: markImported_ };

function doPost(e) {
  let result;
  try {
    let req;
    try { req = JSON.parse(e.postData.contents); } catch (_) { throw fail_('validation_error', 'Запрос не в формате JSON'); }
    if (Object.prototype.hasOwnProperty.call(FORM_ACTIONS, req.action)) {
      result = FORM_ACTIONS[req.action](req, checkInitData_(req.initData));
    } else if (Object.prototype.hasOwnProperty.call(YURA_ACTIONS, req.action)) {
      const key = prop_('YURA_KEY');
      if (!key || req.yura_key !== key) throw fail_('auth_invalid', 'Неверный ключ');
      result = YURA_ACTIONS[req.action](req);
    } else {
      throw fail_('validation_error', 'Неизвестный action');
    }
    result.ok = true;
  } catch (err) {
    const known = typeof err.code === 'string';
    if (!known) console.error(err && err.stack || err);
    result = { ok: false, error: known
      ? { code: err.code, message: err.message }
      : { code: 'internal_error', message: 'Внутренняя ошибка. Попробуйте ещё раз' } };
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

/** Если открыть адрес …/exec в браузере, видно, что сервер жив. */
function doGet() {
  return ContentService.createTextOutput('Сервер отзывов работает. Брони: ' + (prop_('BOOKINGS_URL') ? 'из базы' : 'тестовые'));
}

// ───────────────────────── Подпись Telegram ─────────────────────────

function checkInitData_(initData) {
  const token = prop_('BOT_TOKEN');
  if (!token) throw new Error('Не заполнено свойство BOT_TOKEN');
  const fields = {};
  String(initData || '').split('&').forEach(function (pair) {
    const i = pair.indexOf('=');
    if (i > 0) {
      try { fields[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, '%20')); } catch (_) {}
    }
  });
  const hash = fields.hash;
  delete fields.hash;
  const checkString = Object.keys(fields).sort().map(function (k) { return k + '=' + fields[k]; }).join('\n');
  const secret = Utilities.computeHmacSha256Signature(token, 'WebAppData');
  const signature = Utilities.computeHmacSha256Signature(Utilities.newBlob(checkString).getBytes(), secret);
  if (!hash || hex_(signature) !== hash) throw fail_('auth_invalid', 'Подпись Telegram не сошлась. Откройте форму заново из группы');
  if (Date.now() / 1000 - Number(fields.auth_date || 0) > AUTH_MAX_AGE_SEC) {
    throw fail_('auth_expired', 'Форма открыта слишком давно. Закройте её и откройте заново');
  }
  let user = null;
  try { user = JSON.parse(fields.user); } catch (_) {}
  if (!user || !user.id) throw fail_('auth_invalid', 'Telegram не передал пользователя');
  return { id: String(user.id), name: [user.first_name, user.last_name].filter(Boolean).join(' '), username: String(user.username || '') };
}

// ───────────────────────── Брони ─────────────────────────

function getMyBookings_(req, user) {
  const mine = bookingsOf_(user);
  if (!mine.length) {
    // Сообщение о незнакомце не должно мешать ему открыть форму.
    try { if (reportStranger_(user, 'открытие формы')) deliverNotes_(); } catch (err) { console.error('О незнакомом ID не сообщили: ' + err); }
  }
  const pending = pendingBookingIds_(readRows_());
  return {
    rep: { name: mine.length ? mine[0].rep_name : '' },   // пусто: человека нет в базе или у него нет свежих броней
    accepts_large: true,   // форма понимает, что сервер умеет принимать тяжёлые файлы через группу
    accepts_manual: true,  // и отзывы на бронь, которой нет в списке
    bookings: publicBookings_(mine, pending)
  };
}

/** То, что можно показать в форме: без лишних полей. */
function publicBookings_(list, pending) {
  return list.map(function (b) {
    return {
      book_id: b.book_id, booking_number: b.booking_number || '', client_full_name: b.client_full_name,
      destination: b.destination, hotel: b.hotel || '', date_from: b.date_from, date_to: b.date_to,
      has_review: !!b.has_review || !!pending[String(b.book_id)]
    };
  });
}

function bookingsOf_(user, fresh) {
  return allBookings_(user, fresh).filter(function (b) { return String(b.rep_telegram_id) === user.id; });
}

function allBookings_(user, fresh) {
  return prop_('BOOKINGS_URL') ? loadBookings_(fresh) : testBookings_(user);
}

/** Список Юры, кэш 5 минут; fresh читает мимо кэша. Кэш Google хранит до 100 КБ в ячейке, поэтому сжимаем и режем. */
function loadBookings_(fresh) {
  const cache = CacheService.getScriptCache();
  const count = fresh ? 0 : Number(cache.get('bookings_n') || 0);
  if (count) {
    const keys = [];
    for (let i = 0; i < count; i++) keys.push('bookings_' + i);
    const parts = cache.getAll(keys);
    if (keys.every(function (k) { return parts[k]; })) {
      const zipped = Utilities.newBlob(Utilities.base64Decode(keys.map(function (k) { return parts[k]; }).join('')), 'application/x-gzip');
      try { return JSON.parse(Utilities.ungzip(zipped).getDataAsString('UTF-8')); } catch (_) {}
    }
  }
  let items;
  try {
    items = fetchBookings_();
  } catch (err) {
    console.error('Список броней не получен: ' + hideKey_(err));
    throw fail_('upstream_error', 'Не удалось получить список броней. Попробуйте ещё раз через минуту');
  }
  const packed = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(items), 'application/json')).getBytes());
  const values = {};
  let n = 0;
  for (let i = 0; i < packed.length; i += 90000) values['bookings_' + n++] = packed.slice(i, i + 90000);
  values.bookings_n = String(n);
  cache.putAll(values, BOOKINGS_CACHE_SEC);
  return items;
}

/** Метод Юры ждёт ключ в адресе: …/bookings4telegram.pl?X-API-Key=ключ */
function fetchBookings_(raw) {
  const url = need_('BOOKINGS_URL').trim();
  const res = UrlFetchApp.fetch(url + (url.indexOf('?') < 0 ? '?' : '&') + 'X-API-Key=' + encodeURIComponent(need_('BOOKINGS_KEY').trim()), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
  const body = JSON.parse(res.getContentText('UTF-8'));
  const items = Array.isArray(body) ? body : body && body.items;
  if (!Array.isArray(items)) throw new Error('В ответе нет списка items. Поля ответа: ' + Object.keys(body || {}).join(', '));
  return raw ? items : items.map(normalBooking_);
}

/** База отдаёт всё текстом: has_review «0» или «1», даты вместе со временем. Приводим к одному виду. */
function normalBooking_(b) {
  const text = function (v) { return v === null || v === undefined ? '' : String(v).trim(); };
  return {
    book_id: text(b.book_id === undefined ? b.booking_id : b.book_id), booking_number: text(b.booking_number),
    client_full_name: text(b.client_full_name), destination: text(b.destination), hotel: text(b.hotel),
    date_from: text(b.date_from).slice(0, 10), date_to: text(b.date_to).slice(0, 10),
    rep_name: text(b.rep_name), rep_telegram_id: text(b.rep_telegram_id), has_review: /^(1|true|yes|y)$/i.test(text(b.has_review))
  };
}

/** Google пишет в ошибку полный адрес запроса: ключу в журнале не место. */
function hideKey_(err) {
  const key = (prop_('BOOKINGS_KEY') || '').trim();
  let text = String(err);
  if (key) [key, encodeURIComponent(key)].forEach(function (k) { text = text.split(k).join('***'); });
  return text;
}

/** Вымышленные брони в формате GET /bookings. Первые три достаются тому, кто открыл форму. */
function testBookings_(user) {
  const day = function (shift) { return Utilities.formatDate(new Date(Date.now() + shift * 86400000), tz_(), 'yyyy-MM-dd'); };
  const row = function (id, client, dest, hotel, from, to, has, rep, repId) {
    return { book_id: id, client_full_name: client, destination: dest, hotel: hotel,
      date_from: day(from), date_to: day(to), rep_name: rep, rep_telegram_id: repId, has_review: has };
  };
  const me = user.name || 'Тестовый оператор';
  if (split_(prop_('TEST_NEW_REPS')).indexOf(user.id) >= 0) return [];
  return [
    row(90001, 'Тестов Игорь Петрович', 'Хургада', 'Sunrise Resort', -12, -5, false, me, user.id),
    row(90002, 'Примерова Анна Сергеевна', 'Анталья', 'Rixos Premium', -6, 1, false, me, user.id),
    row(90003, 'Образцов Дмитрий Андреевич', 'Мальдивы', '', -14, -4, true, me, user.id),
    row(90004, 'Чужой Клиент Другого Оператора', 'Дубай', 'Atlantis', -9, -2, false, 'Другой оператор', '1')
  ];
}

// ───────────────────────── Загрузка файлов по кускам ─────────────────────────
// Файл идёт кусками по несколько мегабайт: так видны проценты, а обрыв связи не заставляет начинать сначала.

function startUpload_(req, user) {
  const size = Number(req.size);
  if (!(size > 0)) throw fail_('validation_error', 'Пустой файл');
  if (size > MAX_FILE_BYTES) throw fail_('file_too_large', 'Файл больше 30 МБ');
  const mime = mediaMime_(req.mime_type, req.file_name);
  if (!mime) throw fail_('validation_error', 'Можно добавить только фото или видео');
  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'post', contentType: 'application/json; charset=UTF-8', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size) },
    payload: JSON.stringify({
      name: 'tmp_' + Utilities.getUuid() + '.' + extension_(req.file_name, mime), mimeType: mime,
      parents: [need_('TEMP_FOLDER_ID')], appProperties: { tg_user: user.id }
    })
  });
  const uri = header_(res, 'location');
  if (res.getResponseCode() !== 200 || !uri) throw new Error('Drive не начал загрузку: ' + res.getResponseCode() + ' ' + res.getContentText());
  const uploadId = Utilities.getUuid();
  CacheService.getScriptCache().put('up_' + uploadId, JSON.stringify({ uri: uri, size: size, mime: mime, user: user.id }), 21600);
  return { upload_id: uploadId };
}

/** С data_base64 дописывает кусок, без него отвечает, сколько байт уже принято (после обрыва связи). */
function uploadChunk_(req, user) {
  const cache = CacheService.getScriptCache();
  const key = 'up_' + req.upload_id;
  const saved = cache.get(key);
  const up = saved && JSON.parse(saved);
  if (!up || up.user !== user.id) throw fail_('upload_not_found', 'Загрузка устарела, добавьте файл ещё раз');
  if (up.media_id) return { done: true, media_id: up.media_id, type: up.mime.split('/')[0] };

  const options = { method: 'put', muteHttpExceptions: true, followRedirects: false, headers: {} };
  if (req.data_base64) {
    const offset = Number(req.offset);
    const bytes = Utilities.base64Decode(req.data_base64);
    if (!(offset >= 0) || bytes.length > CHUNK_MAX_BYTES || offset + bytes.length > up.size) throw fail_('validation_error', 'Неверный кусок файла');
    options.headers['Content-Range'] = 'bytes ' + offset + '-' + (offset + bytes.length - 1) + '/' + up.size;
    options.contentType = up.mime;
    options.payload = bytes;
  } else {
    options.headers['Content-Range'] = 'bytes */' + up.size;
  }
  const res = UrlFetchApp.fetch(up.uri, options);
  const code = res.getResponseCode();
  if (code === 200 || code === 201) {
    up.media_id = JSON.parse(res.getContentText()).id;
    cache.put(key, JSON.stringify(up), 21600);
    return { done: true, media_id: up.media_id, type: up.mime.split('/')[0] };
  }
  if (code === 308) {
    const range = /-(\d+)$/.exec(header_(res, 'range') || '');
    return { done: false, next_offset: range ? Number(range[1]) + 1 : 0 };
  }
  if (code === 404 || code === 410) throw fail_('upload_not_found', 'Загрузка устарела, добавьте файл ещё раз');
  throw new Error('Drive: ' + code + ' ' + res.getContentText());
}

// ───────────────────────── Сохранение отзыва ─────────────────────────

function saveReview_(req, user) {
  const text = String(req.text || '').trim();
  const ids = req.media_ids || [];
  if (typeof req.publish_consent !== 'boolean') throw fail_('validation_error', 'Отметьте, разрешил ли клиент публикацию');
  if (!text) throw fail_('validation_error', 'Добавьте текст отзыва');
  if (text.length > MAX_TEXT) throw fail_('validation_error', 'Текст длиннее ' + MAX_TEXT + ' символов');
  if (!Array.isArray(ids) || ids.length > MAX_FILES) throw fail_('validation_error', 'Не больше ' + MAX_FILES + ' файлов');
  if (new Set(ids).size !== ids.length) throw fail_('validation_error', 'Один файл добавлен дважды');
  const large = largeFiles_(req.large_files);
  if (ids.length + large.length > MAX_FILES) throw fail_('validation_error', 'Не больше ' + MAX_FILES + ' файлов');
  if (!/^[\w-]{8,64}$/.test(req.client_request_id || '')) throw fail_('validation_error', 'Нет client_request_id');

  const manual = req.manual ? manualFields_(req.manual) : null;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(45000)) throw fail_('busy', 'Сервер занят, нажмите «Отправить» ещё раз');
  try {
    const rows = readRows_();
    const twin = rows.find(function (r) { return r.client_request_id === req.client_request_id && String(r.rep_telegram_id) === user.id; });
    if (twin) return { review_id: twin.review_id, manual: isManual_(twin) };

    const mine = bookingsOf_(user);
    let booking = manual
      ? mine.find(function (b) { return isBooking_(b, manual.number); })   // бронь всё-таки есть в списке
      : mine.find(function (b) { return String(b.book_id) === String(req.book_id); });
    let status = 'new';
    if (!booking && manual) {
      booking = manualBooking_(manual, mine, rows, user);
      status = mine.length ? STATUS_UNKNOWN_BOOKING : STATUS_UNKNOWN_REP;
      if (large.length) throw fail_('file_too_large', 'Для брони не из списка файлы больше 30 МБ не принимаются. Обрежьте видео или снизьте качество');
    }
    if (!booking) throw fail_('booking_not_owned', 'Эта бронь не ваша или уже выпала из списка');
    if (booking.has_review || pendingBookingIds_(rows)[String(booking.book_id)]) throw fail_('review_exists', 'По этой брони отзыв уже есть');

    const now = new Date();
    const prefix = (booking.book_id || fileSafe_(booking.manual_number)) + '_' + Utilities.formatDate(now, tz_(), 'yyyyMMdd') + '_';
    const files = checkMedia_(ids, user, rows).map(function (f, i) {
      return { id: f.id, parents: f.parents, type: f.mimeType.split('/')[0], name: prefix + (i + 1) + '.' + extension_(f.name, f.mimeType) };
    });
    const folder = need_('MEDIA_FOLDER_ID');
    files.forEach(function (f) {
      const move = f.parents.indexOf(folder) < 0 ? { addParents: folder, removeParents: f.parents.join(',') } : {};
      Drive.Files.update({ name: f.name }, f.id, null, move);
    });

    const number = Number(prop_('LAST_REVIEW_NO') || 1000) + 1;
    PropertiesService.getScriptProperties().setProperty('LAST_REVIEW_NO', String(number));
    const names = function (type) { return files.filter(function (f) { return f.type === type; }).map(function (f) { return f.name; }).join(', '); };
    const row = {
      review_id: 'R-' + number, created_at: Utilities.formatDate(now, tz_(), 'yyyy-MM-dd HH:mm'),
      book_id: booking.book_id, manual_number: booking.manual_number || '', client_full_name: booking.client_full_name,
      destination: booking.destination, rep_name: booking.rep_name, rep_telegram_id: user.id,
      publish_consent: req.publish_consent ? 'Да' : 'Нет', text: text, photo_files: names('image'), video_files: names('video'),
      status: status, client_request_id: req.client_request_id, file_ids: files.map(function (f) { return f.id; }).join(', '),
      hotel: booking.hotel || '', dates: booking.date_from ? datesText_(booking.date_from, booking.date_to) : '',
      large_files: large.join(', ')
    };
    if (isManual_(row)) queueManual_(row.review_id, user);
    sheet_().appendRow(COLUMNS.map(function (c) { return asText_(row[c]); }));
    SpreadsheetApp.flush();
    return { review_id: row.review_id, manual: isManual_(row) };
  } finally {
    lock.releaseLock();
  }
}

function manualFields_(m) {
  const clean = function (v) { return String(v || '').replace(/\s+/g, ' ').trim(); };
  const out = { rep_name: clean(m.rep_name).slice(0, 100), number: clean(m.number).replace(/^[#№]\s*/, '').slice(0, 60) };
  if (!out.number) throw fail_('validation_error', 'Напишите номер брони');
  return out;
}

/** Бронь из того, что человек написал сам. Имя известного оператора берём из базы. */
function manualBooking_(manual, mine, rows, user) {
  const name = mine.length ? mine[0].rep_name : manual.rep_name;
  if (!name) throw fail_('validation_error', 'Напишите, как вас зовут');
  const open = rows.filter(function (r) { return isManual_(r) && String(r.rep_telegram_id) === user.id; });
  if (open.some(function (r) { return sameNumber_(r.manual_number, manual.number); })) throw fail_('review_exists', 'По этой брони вы уже отправили отзыв, мы его проверяем');
  if (open.length >= MANUAL_MAX_OPEN) throw fail_('validation_error', 'Слишком много отзывов ждут проверки. Напишите в группу «Absolute Отзывы»');
  return { book_id: '', manual_number: manual.number, client_full_name: '', destination: '', rep_name: name };
}

/** Отзыв ждёт проверки: пока нет book_id, он не разобран, даже если статус поменяли руками. */
function isManual_(row) { return !hasBookingId_(row) || row.status === STATUS_UNKNOWN_REP || row.status === STATUS_UNKNOWN_BOOKING; }
function hasBookingId_(row) { return String(row.book_id || '').trim() !== ''; }
/** Без book_id отзыв не уходит ни в группу, ни Юре, какой бы ни был статус. */
function isReady_(row) { return !!row.review_id && row.status === 'new' && hasBookingId_(row); }
/** Люди пишут и book_id, и номер вида PRL-44721218. */
function isBooking_(b, number) { return sameNumber_(b.book_id, number) || (!!b.booking_number && sameNumber_(b.booking_number, number)); }
function sameNumber_(a, b) {
  const norm = function (v) { return String(v).toLowerCase().replace(/[\s#№]/g, ''); };
  return norm(a) === norm(b);
}
function fileSafe_(s) { return String(s).replace(/[^\wа-яё-]+/gi, '-').slice(0, 40); }

/** Имена и размеры файлов, которые оператор отправит в группу сам. */
function largeFiles_(list) {
  if (!list) return [];
  if (!Array.isArray(list)) throw fail_('validation_error', 'Неверный список тяжёлых файлов');
  return list.map(function (f) {
    return String(f && f.name || 'файл').replace(/[,\s]+/g, ' ').slice(0, 80) + ' (' + Math.round(Number(f && f.size || 0) / MB) + ' МБ)';
  });
}

/** Файл должен быть загружен этим же оператором и не принадлежать другому отзыву. */
function checkMedia_(ids, user, rows) {
  const used = {};
  rows.forEach(function (r) { split_(r.file_ids).forEach(function (id) { used[id] = true; }); });
  const folders = [need_('TEMP_FOLDER_ID'), need_('MEDIA_FOLDER_ID')];
  return ids.map(function (id) {
    let f = null;
    try {
      f = Drive.Files.get(String(id), { fields: 'id,name,mimeType,parents,appProperties,trashed' });
    } catch (err) {
      if (!/not found/i.test(String(err))) throw err;   // сбой Drive, а не пропавший файл: причина нужна в журнале
    }
    const ok = f && !f.trashed && !used[f.id] && (f.appProperties || {}).tg_user === user.id &&
      (f.parents || []).some(function (p) { return folders.indexOf(p) >= 0; });
    if (!ok) throw fail_('media_not_found', 'Один из файлов не найден. Удалите его и добавьте снова');
    return f;
  });
}

// ───────────────────────── Карточка в группе ─────────────────────────

/** Форма вызывает сразу после сохранения, чтобы оператор не ждал отправки видео. */
function postCard_(req, user) {
  const row = readRows_().find(function (r) { return r.review_id === req.review_id; });
  if (!row || (String(row.rep_telegram_id) !== user.id && !isChecker_(user))) throw fail_('validation_error', 'Отзыв не найден');
  return { posted: isManual_(row) ? deliverManual_('manual_' + row.review_id + '_') : publishRow_(row.review_id) };
}

/** Триггер раз в 10 минут: досылает карточки, которые не ушли сразу. */
function retryCards() {
  const started = Date.now();
  releaseChecked_();
  readRows_().filter(function (r) { return !r.group_message_id && isReady_(r); }).forEach(function (r) {
    if (Date.now() - started < 60000) {
      try { publishRow_(r.review_id); } catch (err) { console.error(r.review_id + ': ' + err); }
    }
  });
  if (Date.now() - started < 60000) deliverManual_('manual_');
}

/** book_id заполнили: значит, бронь проверена, дальше отзыв идёт обычным путём. */
function releaseChecked_() {
  readRows_().filter(function (r) { return isManual_(r) && hasBookingId_(r); }).forEach(releaseRow_);
}

/** Дописывает данные брони, если она есть в списке, и ставит book_id в имена файлов. Статус меняем последним. */
function releaseRow_(row) {
  const id = row.review_id;
  try {
    const known = allBookings_({ id: String(row.rep_telegram_id), name: String(row.rep_name) }).find(function (b) { return sameNumber_(b.book_id, row.book_id); });
    if (known) {
      const from = { client_full_name: known.client_full_name, destination: known.destination, hotel: known.hotel, dates: datesText_(known.date_from, known.date_to) };
      // Новый оператор назвал себя сам. Теперь он есть в базе, берём имя оттуда.
      if (String(known.rep_telegram_id) === String(row.rep_telegram_id) && known.rep_name) setCell_(id, 'rep_name', known.rep_name);
      Object.keys(from).forEach(function (c) { if (!row[c] && from[c]) setCell_(id, c, from[c]); });
    }
  } catch (err) { console.error(id + ': данные брони не дописаны: ' + err); }
  try {
    const rename = function (name) { return String(name).replace(/^.*(_\d{8}_\d+\.[^.]+)$/, fileSafe_(row.book_id) + '$1'); };
    split_(row.file_ids).forEach(function (f) { Drive.Files.update({ name: rename(Drive.Files.get(f, { fields: 'id,name' }).name) }, f, null, {}); });
    ['photo_files', 'video_files'].forEach(function (c) { if (row[c]) setCell_(id, c, split_(row[c]).map(rename).join(', ')); });
  } catch (err) { console.error(id + ': файлы не переименованы: ' + err); }
  setCell_(id, 'status', 'new');
}

function publishRow_(reviewId) {
  const props = PropertiesService.getScriptProperties();
  const key = 'post_' + reviewId;
  const started = Date.now();
  let state;
  // «Бронируем» отправку, чтобы форма и триггер не послали одну карточку дважды.
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let row;
  try {
    row = readRows_().find(function (r) { return r.review_id === reviewId; });
    if (!row || row.group_message_id) return !!row;
    state = JSON.parse(props.getProperty(key) || '{"sent":[],"failed":0,"first":0,"attempts":0,"busy":0}');
    if (state.busy > started || state.attempts >= POST_MAX_ATTEMPTS) return false;
    state.busy = started + POST_CLAIM_MS;
    state.attempts++;
    props.setProperty(key, JSON.stringify(state));
  } finally {
    lock.releaseLock();
  }

  const save = function () { props.setProperty(key, JSON.stringify(state)); };
  try {
    const done = function (batch, messageId, lost) {
      batch.forEach(function (f) { state.sent.push(f.id); });
      if (messageId && !state.first) state.first = messageId;
      if (lost) state.failed++;
      save();
    };
    sendFiles_(need_('GROUP_CHAT_ID'), row, state, started, done);
    const card = telegram_('sendMessage', cardMessage_(row, state));
    setCell_(reviewId, 'group_message_id', card.message_id);
    props.deleteProperty(key);
    return true;
  } catch (err) {
    state.busy = 0;
    save();
    throw err;
  }
}

/** Шлёт в чат те файлы отзыва, которые ещё не ушли. */
function sendFiles_(chat, row, state, started, done) {
  const files = split_(row.file_ids).filter(function (id) { return state.sent.indexOf(id) < 0; }).map(function (id) {
    const f = Drive.Files.get(id, { fields: 'id,name,mimeType,size' });
    return { id: f.id, name: f.name, size: Number(f.size), kind: telegramKind_(f) };
  });
  batches_(files).forEach(function (batch) {
    if (Date.now() - started > POST_TIME_BUDGET_MS) throw new Error('Не хватило времени, продолжит триггер');
    sendBatch_(chat, batch, done);
  });
}

function telegramKind_(f) {
  if (f.mimeType.indexOf('video/') === 0) return 'video';
  return /^image\/(jpeg|png|webp)$/.test(f.mimeType) && Number(f.size) <= TG_PHOTO_MAX ? 'photo' : 'document';
}

/** Фото и видео собираем в альбомы до 10 штук и до 45 МБ, документы шлём по одному. */
function batches_(files) {
  const out = [];
  let album = [], size = 0;
  files.forEach(function (f) {
    if (f.kind === 'document') { out.push([f]); return; }
    if (album.length === 10 || (album.length && size + f.size > TG_REQUEST_MAX)) { out.push(album); album = []; size = 0; }
    album.push(f);
    size += f.size;
  });
  if (album.length) out.push(album);
  return out;
}

function sendBatch_(chat, batch, done) {
  const blob = function (f) { return DriveApp.getFileById(f.id).getBlob().setName(f.name); };
  try {
    let result;   // список отправленных сообщений
    if (batch.length > 1) {
      const payload = { chat_id: chat, media: JSON.stringify(batch.map(function (f, i) { return { type: f.kind, media: 'attach://file' + i }; })) };
      batch.forEach(function (f, i) { payload['file' + i] = blob(f); });
      result = telegram_('sendMediaGroup', payload);
    } else {
      const kind = batch[0].kind;
      const payload = { chat_id: chat };
      payload[kind] = blob(batch[0]);
      result = [telegram_('send' + kind.charAt(0).toUpperCase() + kind.slice(1), payload)];
    }
    done(batch, result[0].message_id, false, result.map(function (m) { return m.message_id; }));
  } catch (err) {
    if (err.telegram !== 400 && err.telegram !== 413) throw err;
    // Telegram не принял файл как фото или видео: пробуем обычным документом.
    if (batch.length > 1 || batch[0].kind !== 'document') {
      batch.forEach(function (f) { sendBatch_(chat, [{ id: f.id, name: f.name, size: f.size, kind: 'document' }], done); });
    } else {
      console.error('Файл ' + batch[0].name + ' не ушёл в Telegram: ' + err);
      done(batch, 0, true);
    }
  }
}

function cardMessage_(row, state) {
  const text = cardText_(row);
  const place = [row.hotel, row.destination].filter(Boolean).join(', ');
  const lines = [
    '<b>Новый отзыв · #' + html_(row.book_id) + '</b>',
    row.client_full_name && 'Клиент: ' + html_(row.client_full_name),
    html_([place, row.dates].filter(Boolean).join(' · ')),
    consentLine_(row),
    '<blockquote>' + html_(text) + '</blockquote>'
  ].filter(Boolean);
  if (state.failed) lines.push('Не удалось показать здесь файлов: ' + state.failed + '. Они сохранены на Drive.');
  lines.push('Добавлено: ' + html_(row.rep_name) + ' · в таблице как ' + row.review_id);
  if (row.large_files) {
    lines.push('', '📎 <a href="tg://user?id=' + row.rep_telegram_id + '">' + html_(row.rep_name) + '</a>, отправьте <b>ответом на это сообщение</b>: ' + html_(row.large_files));
  }
  const payload = { chat_id: need_('GROUP_CHAT_ID'), parse_mode: 'HTML', text: lines.join('\n') };
  // У автора отзыва Telegram сам откроет поле ответа на карточку.
  if (row.large_files) payload.reply_markup = JSON.stringify({ force_reply: true, selective: true, input_field_placeholder: 'Прикрепите видео' });
  if (state.first) payload.reply_parameters = JSON.stringify({ message_id: state.first, allow_sending_without_reply: true });
  return payload;
}

function cardText_(row) {
  const text = String(row.text);
  return text.length > TG_CARD_TEXT_MAX ? text.slice(0, TG_CARD_TEXT_MAX) + '… (текст сокращён)' : text;
}
function consentLine_(row) { return row.publish_consent === 'Да' ? '✅ Публикация разрешена' : '⛔ Публикация не разрешена'; }

function telegram_(method, payload) {
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + need_('BOT_TOKEN') + '/' + method, { method: 'post', payload: payload || {}, muteHttpExceptions: true });
  let body = {};
  try { body = JSON.parse(res.getContentText()); } catch (_) {}
  if (body.ok) return body.result;
  const err = new Error('Telegram ' + method + ': ' + res.getResponseCode() + ' ' + (body.description || ''));
  err.telegram = res.getResponseCode();
  throw err;
}

// ───────────────────────── Отзывы, заполненные вручную: лично людям из NOTIFY_IDS ─────────────────────────
// В группу такой отзыв не идёт, пока его не проверят: форму может открыть любой, у кого есть ссылка.

/** Проверяющие: те, кому бот пишет лично. Только они видят чужой отзыв и вводят book_id. */
function isChecker_(user) { return split_(prop_('NOTIFY_IDS')).indexOf(user.id) >= 0; }

function checkedRow_(req, user) {
  if (!isChecker_(user)) throw fail_('forbidden', 'Вводить book_id могут только проверяющие');
  const row = readRows_().find(function (r) { return r.review_id === req.review_id; });
  if (!row) throw fail_('validation_error', 'Отзыв не найден. Возможно, его удалили из таблицы');
  return row;
}

function getManual_(req, user) {
  const r = checkedRow_(req, user);
  const open = isManual_(r);
  // Брони автора отзыва, всегда свежие: проверяющий мог только что внести его Telegram ID в базу.
  let bookings = [], bookingsError = '';
  if (open) {
    try {
      bookings = publicBookings_(bookingsOf_({ id: String(r.rep_telegram_id), name: String(r.rep_name) }, true), pendingBookingIds_(readRows_()));
    } catch (err) {
      if (!err.code) console.error(err);
      bookingsError = 'Список броней сейчас не загрузился. Проверьте снова или введите book_id вручную';
    }
  }
  return {
    bookings: bookings, bookings_error: bookingsError, rep_telegram_id: String(r.rep_telegram_id), rep_unknown: r.status === STATUS_UNKNOWN_REP,
    review_id: r.review_id, open: open, book_id: String(r.book_id || ''), manual_number: String(r.manual_number), rep_name: String(r.rep_name),
    created_at: String(r.created_at), publish_consent: r.publish_consent === 'Да', text: String(r.text), files: split_(r.file_ids).length
  };
}

/** Кнопка в личной карточке: сохраняет book_id и убирает карточку у всех получателей. */
function setBookId_(req, user) {
  let value = String(req.book_id || '').trim().replace(/^[#№]\s*/, '');
  if (!/^[\w-]{1,40}$/.test(value)) throw fail_('validation_error', 'В book_id могут быть только цифры, латинские буквы и дефис');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw fail_('busy', 'Сервер занят, нажмите ещё раз');
  try {
    const row = checkedRow_(req, user);
    if (!isManual_(row)) return { already: true, book_id: String(row.book_id) };
    value = value.replace(/^[a-z]{2,4}-(\d+)$/i, '$1');   // PRL-44721218: цифры номера и есть book_id
    const twin = readRows_().find(function (r) { return r.status === 'new' && sameNumber_(r.book_id, value); });
    if (twin) throw fail_('review_exists', 'По этой брони уже есть отзыв ' + twin.review_id);
    row.book_id = /^[1-9]\d{0,14}$/.test(value) ? Number(value) : value;
    setCell_(row.review_id, 'book_id', row.book_id);
    releaseRow_(row);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  deliverManual_('manual_' + req.review_id + '_');
  return { already: false, book_id: value };
}

/** У каждого получателя своя запись: сбой у одного не мешает другому. Она хранит номера сообщений, чтобы потом их удалить. */
function queueManual_(reviewId, user) {
  const to = split_(prop_('NOTIFY_IDS'));
  if (!to.length) console.error(reviewId + ': некому писать лично, заполните NOTIFY_IDS');
  to.forEach(function (id) {
    const key = 'manual_' + reviewId + '_' + id;
    const old = JSON.parse(prop_(key) || '{}');
    if (!(old.messages || []).length) PropertiesService.getScriptProperties().setProperty(key, JSON.stringify({
      review: reviewId, to: id, name: user.name.slice(0, 130), username: user.username, at: Date.now(), done: false, messages: [], sent: [], failed: 0, busy: 0
    }));
  });
}

function deliverManual_(prefix) {
  const started = Date.now();
  let all = true;
  const saved = PropertiesService.getScriptProperties().getProperties();
  const open = {};
  readRows_().forEach(function (r) { if (isManual_(r)) open[r.review_id] = true; });
  Object.keys(saved).filter(function (k) { return k.indexOf(prefix) === 0; }).sort().forEach(function (key) {
    const state = JSON.parse(saved[key]);
    if (state.done && open[state.review]) return;   // доставлено, ждёт book_id
    if (Date.now() - started > 60000) { all = false; return; }   // остальное дошлёт триггер
    try { if (!deliverManualOne_(key)) all = false; } catch (err) {
      all = false;
      console.error('Карточка ' + key + ' не доставлена. Человек нажал Start в чате с ботом? ' + err);
    }
  });
  return all;
}

function deliverManualOne_(key) {
  const props = PropertiesService.getScriptProperties();
  const started = Date.now();
  let row, state;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    state = JSON.parse(props.getProperty(key) || 'null');
    if (!state) return true;
    if (state.busy > started) return false;
    row = readRows_().find(function (r) { return r.review_id === state.review; });
    state.messages = state.messages || [];
    if (row && isManual_(row) && started - state.at > NOTE_LIFETIME_MS) {   // три дня не доходит: больше не пробуем
      state.done = true;
      props.setProperty(key, JSON.stringify(state));
      return false;
    }
    state.busy = started + POST_CLAIM_MS;
    props.setProperty(key, JSON.stringify(state));
  } finally {
    lock.releaseLock();
  }
  const save = function () { props.setProperty(key, JSON.stringify(state)); };
  try {
    if (!row || !isManual_(row)) {   // отзыв уже разобран
      removeMessages_(state, row);
      props.deleteProperty(key);
      return true;
    }
    // Сначала текст: если человек не нажал Start, узнаем об этом до отправки тяжёлых файлов.
    if (!state.messages.length) {
      state.messages.push(telegram_('sendMessage', {
        chat_id: state.to, parse_mode: 'HTML', text: manualCard_(row, state),
        reply_markup: JSON.stringify({ inline_keyboard: [[{ text: row.status === STATUS_UNKNOWN_BOOKING ? 'Указать бронь' : 'Выбрать бронь', url: need_('FORM_LINK') + '?startapp=' + row.review_id }]] })
      }).message_id);
      save();
    }
    sendFiles_(state.to, row, state, started, function (batch, messageId, lost, all) {
      batch.forEach(function (f) { state.sent.push(f.id); });
      state.messages = state.messages.concat(all || []);
      if (lost) state.failed++;
      save();
    });
    if (state.failed) state.messages.push(telegram_('sendMessage', { chat_id: state.to, text: row.review_id + ': не удалось показать файлов: ' + state.failed + '. Они сохранены на Drive.' }).message_id);
    state.done = true;
    state.busy = 0;
    save();
    return true;
  } catch (err) {
    state.busy = 0;
    save();
    throw err;
  }
}

/** Свои сообщения бот может удалить в течение 48 часов. Более старую карточку заменяет короткой отметкой. */
function removeMessages_(state, row) {
  state.messages.forEach(function (id, i) {
    try {
      telegram_('deleteMessage', { chat_id: state.to, message_id: String(id) });
    } catch (err) {
      if (err.telegram !== 400 && err.telegram !== 403) throw err;
      if (i) return;
      try {
        telegram_('editMessageText', { chat_id: state.to, message_id: String(id), text: '✅ ' + state.review + ' разобран' + (row ? ', book_id ' + row.book_id : '') });
      } catch (_) {}   // человек уже удалил сообщение сам
    }
  });
}

function manualCard_(row, state) {
  const id = String(row.rep_telegram_id);
  return [
    '<b>Отзыв вручную · ' + html_(row.manual_number) + '</b>',
    row.status === STATUS_UNKNOWN_BOOKING ? '❓ Оператор не нашёл эту бронь в своём списке' : '❓ Человека нет в базе или у него нет свежих броней',
    (row.status === STATUS_UNKNOWN_BOOKING ? 'Оператор: ' : 'Назвался: ') + html_(row.rep_name),
    'В Telegram: <a href="tg://user?id=' + id + '">' + html_(state.name || 'без имени') + '</a>' + (state.username ? ' · @' + html_(state.username) : ''),
    'Telegram ID: <code>' + id + '</code>',
    consentLine_(row),
    '<blockquote>' + html_(cardText_(row)) + '</blockquote>',
    row.status === STATUS_UNKNOWN_BOOKING
      ? 'Нажмите кнопку и введите book_id.'
      : '<b>Что сделать:</b>\n1. Внесите этот Telegram ID в базу.\n2. Нажмите кнопку: появятся брони этого человека. Если их нет, введите book_id вручную.',
    'После этого отзыв ' + row.review_id + ' уйдёт в группу и в базу, а это сообщение удалится у всех.'
  ].join('\n');
}

// ───────────────────────── Тяжёлые файлы: ответы на карточку и личные сообщения ─────────────────────────
// Бот не может скачать файл больше 20 МБ, но может переслать сообщение с ним. Поэтому файл остаётся в Telegram,
// а получатели из NOTIFY_IDS видят его в личных сообщениях вместе с номером брони.

/** Триггер раз в 5 минут: читает новые ответы боту и доставляет личные сообщения. */
function checkGroup() {
  pullUpdates_();
  checkJoined_();
  deliverNotes_();
}

/** Telegram отдаёт каждое сообщение один раз, поэтому все функции читают их только здесь. */
function pullUpdates_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    let updates;
    do {
      updates = telegram_('getUpdates', { offset: prop_('TG_OFFSET') || '0', limit: '100', allowed_updates: JSON.stringify(['message', 'my_chat_member']) });
      updates.forEach(function (u) {
        try { handleUpdate_(u); } catch (err) { console.error('Сообщение ' + u.update_id + ' не обработано: ' + err); }
        props.setProperty('TG_OFFSET', String(u.update_id + 1));
      });
    } while (updates.length === 100);
  } finally {
    lock.releaseLock();
  }
}

function handleUpdate_(u) {
  const m = u.message || u.my_chat_member;
  if (!m || !m.chat) return;
  if (/group/.test(m.chat.type)) remember_('SEEN_GROUPS', m.chat.id, m.chat.title);
  if (m.chat.type === 'private') remember_('SEEN_PEOPLE', m.chat.id, [m.chat.first_name, m.chat.last_name].filter(Boolean).join(' '));
  if (String(m.chat.id) !== prop_('GROUP_CHAT_ID') || !u.message) return;
  if (m.migrate_to_chat_id) {   // Telegram превратил группу в супергруппу, у неё новый номер
    PropertiesService.getScriptProperties().setProperty('GROUP_CHAT_ID', String(m.migrate_to_chat_id));
    return;
  }
  // Сверим с бронями после чтения сообщений: если база сейчас не отвечает, попробуем через 5 минут.
  (m.new_chat_members || []).filter(function (p) { return !p.is_bot; }).forEach(function (p) {
    PropertiesService.getScriptProperties().setProperty('joined_' + p.id, JSON.stringify(
      { id: String(p.id), name: [p.first_name, p.last_name].filter(Boolean).join(' '), username: String(p.username || '') }));
  });
  if (m.reply_to_message && (m.video || m.document || m.photo || m.animation || m.video_note)) receiveLarge_(m);
}

/** Кто вступил в группу, но среди броней не найден. Список тех, кто уже в группе, Telegram ботам не отдаёт. */
function checkJoined_() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  Object.keys(all).filter(function (k) { return k.indexOf('joined_') === 0; }).forEach(function (key) {
    try {
      const person = JSON.parse(all[key]);
      if (!bookingsOf_(person).length) reportStranger_(person, 'вступление в группу');
      props.deleteProperty(key);
    } catch (err) { console.error('Новый участник пока не сверен с бронями: ' + err); }
  });
}

/** Ставит в очередь личное сообщение о человеке, которого нет среди броней. Об одном ID сообщает один раз. */
function reportStranger_(person, how) {
  const to = split_(prop_('NOTIFY_IDS'));
  const told = function () { return split_(prop_('TOLD_STRANGERS')); };
  if (!to.length || to.indexOf(person.id) >= 0 || told().indexOf(person.id) >= 0) return false;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('сервер занят, сообщим в следующий раз');
  try {
    const list = told();
    if (list.indexOf(person.id) >= 0) return false;
    const props = PropertiesService.getScriptProperties();
    const today = Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd');
    const saved = String(prop_('STRANGERS_TODAY') || '').split(' ');
    const count = saved[0] === today ? Number(saved[1]) : 0;
    if (count >= STRANGERS_PER_DAY) throw new Error('за день уже ' + count + ' сообщений, ID ' + person.id);
    const text = '<b>Незнакомый Telegram ID</b>\nИмя в Telegram: ' + html_(person.name.slice(0, 130) || 'не указано') +
      (person.username ? '\nНик: @' + html_(person.username) : '') + '\nID: <code>' + html_(person.id) + '</code>\nОткуда: ' + how +
      '\n\nСреди свежих броней этого ID нет. Либо его не внесли в базу, либо у человека сейчас нет броней.';
    to.forEach(function (id) {
      props.setProperty('note_new' + person.id + '_' + id, JSON.stringify({ to: id, text: text, html: true, at: Date.now() }));
    });
    props.setProperty('TOLD_STRANGERS', list.concat(person.id).slice(-600).join(','));   // свойство вмещает 9 КБ
    props.setProperty('STRANGERS_TODAY', today + ' ' + (count + 1));
    return true;
  } finally {
    lock.releaseLock();
  }
}

function receiveLarge_(m) {
  // Ищем с конца: после смены группы номера старых сообщений могут повториться.
  const row = readRows_().reverse().find(function (r) { return String(r.group_message_id) === String(m.reply_to_message.message_id); });
  if (!row) {
    if ((m.reply_to_message.from || {}).is_bot) {
      telegram_('sendMessage', { chat_id: m.chat.id, text: 'Не понимаю, к какой брони этот файл. Отправьте его ответом на карточку «Новый отзыв».',
        reply_parameters: JSON.stringify({ message_id: m.message_id, allow_sending_without_reply: true }) });
    }
    return;
  }
  const got = split_(row.large_files_messages);
  if (got.indexOf(String(m.message_id)) >= 0) return;
  const from = m.from ? [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') : '';
  const text = 'Файл к отзыву ' + row.review_id + '\nБронь: #' + row.book_id + '\nКлиент: ' + row.client_full_name + (from ? '\nПрислано: ' + from : '') + pageLine_(row);
  split_(prop_('NOTIFY_IDS')).forEach(function (to) {
    PropertiesService.getScriptProperties().setProperty('note_' + m.message_id + '_' + to,
      JSON.stringify({ to: to, text: text, chat: String(m.chat.id), message: m.message_id, at: Date.now() }));
  });
  setCell_(row.review_id, 'large_files_messages', got.concat(m.message_id).join(', '));
  try {
    telegram_('setMessageReaction', { chat_id: m.chat.id, message_id: String(m.message_id), reaction: JSON.stringify([{ type: 'emoji', emoji: '👍' }]) });
  } catch (err) { console.log('Не удалось поставить 👍: ' + err); }
}

/** Строка со ссылкой на отзыв в базе. Без верного адреса в REVIEW_PAGE_URL пустая: видео важнее ссылки. */
function pageLine_(row) {
  const template = (prop_('REVIEW_PAGE_URL') || '').trim();
  if (!template) return '';
  if (!/^https?:\/\/\S+$/.test(template) || !/\{(book_id|review_id)\}/.test(template)) {
    console.error('REVIEW_PAGE_URL должен начинаться с https:// и содержать {book_id} или {review_id}');
    return '';
  }
  return '\n\nПрикрепить файл в базе: ' + template.replace(/\{(book_id|review_id)\}/g, function (_, name) { return encodeURIComponent(row[name]); });
}

/** Сообщение лежит в свойствах, пока не дойдёт: например, пока получатель не нажал Start. */
function deliverNotes_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties();
    Object.keys(all).filter(function (k) { return k.indexOf('note_') === 0; }).sort().forEach(function (key) {
      const note = JSON.parse(all[key]);
      try {
        if (!note.told) {
          // Без предпросмотра: иначе Telegram сам открывал бы страницу базы.
          const message = { chat_id: note.to, text: note.text, link_preview_options: JSON.stringify({ is_disabled: true }) };
          if (note.html) message.parse_mode = 'HTML';
          telegram_('sendMessage', message);
          note.told = true;
          props.setProperty(key, JSON.stringify(note));
        }
        if (note.message) try {
          telegram_('forwardMessage', { chat_id: note.to, from_chat_id: note.chat, message_id: String(note.message) });
        } catch (err) {
          if (err.telegram !== 400) throw err;
          telegram_('sendMessage', { chat_id: note.to, text: 'Переслать файл не получилось, он остался в группе.' });
        }
        props.deleteProperty(key);
      } catch (err) {
        console.error('Личное сообщение для ' + note.to + ' не доставлено. Человек нажал Start в чате с ботом? ' + err);
        if (Date.now() - note.at > NOTE_LIFETIME_MS) props.deleteProperty(key);
      }
    });
  } finally {
    lock.releaseLock();
  }
}

/** Запоминает последние 30 групп или людей, которых видел бот. */
function remember_(property, id, name) {
  const seen = JSON.parse(prop_(property) || '[]').filter(function (x) { return x.id !== String(id); });
  seen.push({ id: String(id), name: name || '' });
  PropertiesService.getScriptProperties().setProperty(property, JSON.stringify(seen.slice(-30)));
}

// ───────────────────────── Методы для Юры ─────────────────────────

function listNew_() {
  return {
    reviews: readRows_().filter(isReady_).map(function (r) {
      const videos = split_(r.video_files);
      const names = split_(r.photo_files).concat(videos);
      const number = function (n) { return Number(/_(\d+)\.[^.]*$/.exec(n)[1]); };
      names.sort(function (a, b) { return number(a) - number(b); });
      const ids = split_(r.file_ids);
      return {
        review_id: r.review_id, created_at: r.created_at, book_id: r.book_id,
        client_full_name: r.client_full_name, destination: r.destination, rep_name: r.rep_name,
        rep_telegram_id: String(r.rep_telegram_id), publish_consent: r.publish_consent === 'Да', text: String(r.text),
        large_files: split_(r.large_files),   // эти файлы остались в Telegram, методом getFile их не получить
        files: ids.map(function (id, i) { return { file_id: id, name: names[i], type: videos.indexOf(names[i]) >= 0 ? 'video' : 'photo' }; })
      };
    })
  };
}

function getFile_(req) {
  const known = readRows_().some(function (r) { return r.status === 'new' && split_(r.file_ids).indexOf(String(req.file_id)) >= 0; });
  if (!known) throw fail_('media_not_found', 'Файл не найден');
  const blob = DriveApp.getFileById(req.file_id).getBlob();
  return { name: blob.getName(), mime_type: blob.getContentType(), data_base64: Utilities.base64Encode(blob.getBytes()) };
}

function markImported_(req) {
  if (!Array.isArray(req.review_ids)) throw fail_('validation_error', 'Нужен список review_ids');
  const wanted = req.review_ids.map(String);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const done = [];
    readRows_().forEach(function (r) {
      if (wanted.indexOf(r.review_id) < 0) return;
      if (r.status === 'new') {
        // Сначала статус, потом файлы: сбой посередине оставит лишний файл, но не потеряет отзыв.
        setCell_(r.review_id, 'status', 'imported');
        setCell_(r.review_id, 'imported_at', Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm'));
        PropertiesService.getScriptProperties().deleteProperty('post_' + r.review_id);
        split_(r.file_ids).forEach(function (id) {
          try { DriveApp.getFileById(id).setTrashed(true); } catch (err) { console.error('Не удалён ' + id + ': ' + err); }
        });
      }
      done.push(r.review_id);
    });
    return { imported: done };
  } finally {
    lock.releaseLock();
  }
}

// ───────────────────────── Запускать вручную из редактора ─────────────────────────

/** Шаг 1. Готовит таблицу, папки, ключ для Юры и расписание. Повторный запуск безопасен. */
function setup() {
  if (typeof Drive === 'undefined') throw new Error('Не подключён сервис Drive. Замените содержимое appsscript.json на файл из репозитория и запустите setup ещё раз');
  const props = PropertiesService.getScriptProperties();
  // SHEET_ID можно заполнить заранее ссылкой на свою таблицу, иначе создастся новая.
  const link = prop_('SHEET_ID');
  const book = link ? SpreadsheetApp.openById((/\/d\/([\w-]+)/.exec(link) || [0, link.trim()])[1]) : SpreadsheetApp.create('Absolute Отзывы');
  props.setProperty('SHEET_ID', book.getId());
  const sheet = book.getSheetByName(SHEET_NAME) || book.insertSheet(SHEET_NAME);
  if (!sheet.getLastRow()) {
    sheet.appendRow(COLUMNS);
    sheet.setFrozenRows(1);
  } else {
    // Колонки добавляем только справа, чтобы не сдвинуть уже сохранённые отзывы.
    const head = sheet.getDataRange().getValues()[0].filter(Boolean);
    const renamed = { booking_id: 'book_id', booking_number: 'manual_number' };
    head.forEach(function (name, i) {
      if (renamed[name]) { head[i] = renamed[name]; sheet.getRange(1, i + 1).setValue(head[i]); }
    });
    if (head.join() !== COLUMNS.slice(0, head.length).join()) throw new Error('На листе Reviews другие заголовки. Переименуйте этот лист и запустите setup ещё раз: нужный лист создастся сам');
    COLUMNS.slice(head.length).forEach(function (name, i) { sheet.getRange(1, head.length + i + 1).setValue(name); });
  }
  const folder = prop_('MEDIA_FOLDER_ID');
  props.setProperty('MEDIA_FOLDER_ID', folder ? (/folders\/([\w-]+)/.exec(folder) || [0, folder.trim()])[1] : DriveApp.createFolder('Reviews media').getId());
  if (!prop_('TEMP_FOLDER_ID')) props.setProperty('TEMP_FOLDER_ID', DriveApp.createFolder('Reviews media (временные)').getId());
  if (!prop_('YURA_KEY')) props.setProperty('YURA_KEY', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['retryCards', 'cleanTemp', 'checkGroup'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('retryCards').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('checkGroup').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('cleanTemp').timeBased().everyDays(1).atHour(4).create();
  console.log('Готово. Таблица: ' + SpreadsheetApp.openById(prop_('SHEET_ID')).getUrl());
}

/** Шаг 2. Находит группу, куда добавили бота, и запоминает её. */
function findGroup() {
  pullUpdates_();
  const groups = JSON.parse(prop_('SEEN_GROUPS') || '[]');
  groups.forEach(function (g) { console.log(g.name + ' → ' + g.id); });
  if (groups.length === 1) {
    PropertiesService.getScriptProperties().setProperty('GROUP_CHAT_ID', groups[0].id);
    console.log('Группа сохранена в GROUP_CHAT_ID');
  } else {
    console.log(groups.length ? 'Групп несколько: впишите нужный номер в свойство GROUP_CHAT_ID' : 'Группа не найдена: напишите в ней /start@имя_бота и запустите ещё раз');
  }
}

/** Проверяет метод Юры: сколько броней пришло и как выглядят поля. Буквы и цифры скрыты, чтобы данные клиентов не попали в журнал. */
function checkBookings() {
  let items;
  try { items = fetchBookings_(true); } catch (err) { console.log('Не получилось: ' + hideKey_(err)); return; }
  console.log('Броней: ' + items.length);
  if (!items.length) return;
  const mask = function (v) { return typeof v === 'string' ? '"' + v.slice(0, 40).replace(/[A-Za-zА-Яа-яЁё]/g, 'x').replace(/\d/g, '9') + '"' : v === null || typeof v === 'boolean' ? String(v) : typeof v; };
  const names = {};
  items.forEach(function (b) { Object.keys(b).forEach(function (k) { names[k] = names[k] || {}; if (Object.keys(names[k]).length < 4) names[k][mask(b[k])] = true; }); });
  Object.keys(names).forEach(function (k) { console.log(k + ': ' + Object.keys(names[k]).join(' | ')); });
  const need = ['client_full_name', 'destination', 'date_from', 'date_to', 'rep_name', 'rep_telegram_id', 'has_review'].filter(function (k) { return !names[k]; });
  if (!names.book_id && !names.booking_id) need.unshift('book_id');
  console.log(need.length ? 'Не хватает полей: ' + need.join(', ') : 'Все нужные поля есть');
  const all = items.map(normalBooking_);
  const count = function (f) { return all.filter(f).length; };
  const days = all.map(function (b) { return b.date_from; }).concat(all.map(function (b) { return b.date_to; })).sort();
  console.log('С Telegram ID репа: ' + count(function (b) { return /^[1-9]\d{4,}$/.test(b.rep_telegram_id); }) + ', разных репов: ' + new Set(all.map(function (b) { return b.rep_telegram_id; })).size);
  console.log('Отзыв уже есть: ' + count(function (b) { return b.has_review; }) + '. Даты: с ' + days[0] + ' по ' + days[days.length - 1]);
  // На этом совпадении держится ввод номера вида PRL-44721218 в setBookId_.
  console.log('Цифры booking_number совпадают с book_id: ' + count(function (b) { return b.booking_number.replace(/\D/g, '') === b.book_id; }) + ' из ' + all.length + '. Повторов book_id: ' + (all.length - new Set(all.map(function (b) { return b.book_id; })).size));
  split_(prop_('NOTIFY_IDS')).forEach(function (id) { console.log('Броней у проверяющего ' + id + ': ' + count(function (b) { return b.rep_telegram_id === id; })); });
}

/** Показывает Telegram ID тех, кто нажал Start в личном чате с ботом. Нужные впишите в NOTIFY_IDS через запятую. */
function findPeople() {
  pullUpdates_();
  const people = JSON.parse(prop_('SEEN_PEOPLE') || '[]');
  people.forEach(function (p) { console.log(p.name + ' → ' + p.id); });
  if (!people.length) console.log('Пока никто не нажал Start в чате с ботом');
}

/** Проверяет личные сообщения: каждый из NOTIFY_IDS должен получить короткий текст. */
function testNotify() {
  const ids = split_(prop_('NOTIFY_IDS'));
  if (!ids.length) console.log('Свойство NOTIFY_IDS пустое');
  const last = readRows_().filter(function (r) { return r.review_id && hasBookingId_(r); }).pop();
  const link = last ? pageLine_(last) : '';
  ids.forEach(function (id) {
    try {
      telegram_('sendMessage', { chat_id: id, text: 'Проверка: сюда бот будет присылать отзывы, заполненные вручную, и тяжёлые файлы.' + (link && '\n\nПример ссылки, отзыв ' + last.review_id + ':' + link),
        link_preview_options: JSON.stringify({ is_disabled: true }) });
      console.log(id + ': дошло');
    } catch (err) { console.log(id + ': не дошло, человеку нужно нажать Start в чате с ботом. ' + err); }
  });
}

/** Заново шлёт личные карточки по неразобранным отзывам тем, у кого их нет. Например, после добавления человека в NOTIFY_IDS. */
function resendManual() {
  const rows = readRows_().filter(isManual_);
  rows.forEach(function (r) { queueManual_(r.review_id, { name: String(r.rep_name), username: '' }); });
  deliverManual_('manual_');
  console.log('Неразобранных отзывов: ' + rows.length);
}

/** Шаг 3. Сообщение с кнопкой «Добавить отзыв». Его нужно закрепить в группе. */
function sendFormButton() {
  telegram_('sendMessage', {
    chat_id: need_('GROUP_CHAT_ID'),
    text: 'Коллеги, отзывы теперь добавляем через форму: бронь и ФИО подставятся сами, фото и видео загружаются прямо с телефона.',
    reply_markup: JSON.stringify({ inline_keyboard: [[{ text: 'Добавить отзыв', url: need_('FORM_LINK') }]] })
  });
}

/** Ночной триггер: убирает файлы, отзыв с которыми так и не отправили. */
function cleanTemp() {
  const files = DriveApp.getFolderById(need_('TEMP_FOLDER_ID')).getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (Date.now() - f.getDateCreated().getTime() > 86400000) f.setTrashed(true);
  }
}

// ───────────────────────── Мелкие помощники ─────────────────────────

function fail_(code, message) { const e = new Error(message); e.code = code; return e; }
function prop_(name) { return PropertiesService.getScriptProperties().getProperty(name); }
function need_(name) { const v = prop_(name); if (!v) throw new Error('Не заполнено свойство ' + name); return v; }
function tz_() { return Session.getScriptTimeZone(); }
function hex_(bytes) { return bytes.map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join(''); }
function html_(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function split_(s) { return String(s || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean); }
/** Апостроф говорит таблице «это текст»: отзыв, начатый со знака «=», не станет формулой. */
function asText_(v) { return typeof v === 'number' ? v : v ? "'" + v : ''; }

function header_(res, name) {
  const headers = res.getHeaders();
  const key = Object.keys(headers).find(function (k) { return k.toLowerCase() === name; });
  return key && String(headers[key]);
}

function sheet_() { return SpreadsheetApp.openById(need_('SHEET_ID')).getSheetByName(SHEET_NAME); }

function readRows_() {
  const values = sheet_().getDataRange().getValues();
  const head = values[0];
  return values.slice(1).map(function (v, i) {
    const row = { _row: i + 2 };
    head.forEach(function (name, c) { row[name] = v[c]; });
    return row;
  });
}

function setCell_(reviewId, column, value) {
  const row = readRows_().find(function (r) { return r.review_id === reviewId; });
  if (row) sheet_().getRange(row._row, COLUMNS.indexOf(column) + 1).setValue(asText_(value));
}

function pendingBookingIds_(rows) {
  const out = {};
  rows.forEach(function (r) { if (r.status === 'new') out[String(r.book_id)] = true; });
  return out;
}

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp', 'video/x-matroska': 'mkv'
};

function mediaMime_(mime, name) {
  const clean = String(mime || '').toLowerCase().split(';')[0];
  if (/^(image|video)\/[\w.+-]+$/.test(clean)) return clean === 'image/svg+xml' ? null : clean;
  const ext = (/\.(\w+)$/.exec(String(name || '').toLowerCase()) || [])[1];
  if (ext === 'jpeg') return 'image/jpeg';
  return !clean && Object.keys(EXT_BY_MIME).find(function (m) { return EXT_BY_MIME[m] === ext; }) || null;
}

function extension_(name, mime) {
  const ext = (/\.([a-z0-9]{2,5})$/.exec(String(name || '').toLowerCase()) || [])[1];
  return EXT_BY_MIME[mime] || ext || 'bin';
}

function datesText_(from, to) {
  const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const a = String(from).split('-').map(Number), b = String(to).split('-').map(Number);
  return a[2] + (a[1] === b[1] ? '' : ' ' + months[a[1] - 1]) + '–' + b[2] + ' ' + months[b[1] - 1];
}
