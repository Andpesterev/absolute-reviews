const test = require('node:test'), assert = require('node:assert/strict'), make = require('./fake-google');
const MB = 1024 * 1024, ME = { id: 5123456789, first_name: 'Мария', last_name: 'К+ & ё' };
function world() { const w = make(); w.props.BOT_TOKEN = '1:abc'; w.props.GROUP_CHAT_ID = '-100'; w.gs.setup(); w.me = w.initData(ME); return w; }
function upload(w, size, mime, name, init = w.me) {
  const s = w.call({ action: 'startUpload', initData: init, size, mime_type: mime, file_name: name });
  if (!s.ok) return s;
  let off = 0, r;
  do { const n = Math.min(3 * MB, size - off); r = w.call({ action: 'uploadChunk', initData: init, upload_id: s.upload_id, offset: off, data_base64: Buffer.alloc(n, 7).toString('base64') }); assert.ok(r.ok, JSON.stringify(r)); off = r.next_offset; } while (!r.done);
  return r;
}
const review = (w, o) => ({ action: 'saveReview', initData: w.me, book_id: 90001, publish_consent: true, text: 'Отлично', media_ids: [], client_request_id: 'req-00000001', ...o });
const code = (r) => r.error && r.error.code;

test('подпись Telegram: верная, чужая, старая, пустая', () => {
  const w = world();
  assert.equal(w.call({ action: 'getMyBookings', initData: w.me }).ok, true);
  assert.equal(code(w.call({ action: 'getMyBookings', initData: w.initData(ME, { token: 'чужой' }) })), 'auth_invalid');
  assert.equal(code(w.call({ action: 'getMyBookings', initData: w.me.replace('5123456789', '5123456780') })), 'auth_invalid');
  assert.equal(code(w.call({ action: 'getMyBookings', initData: w.initData(ME, { age: 90000 }) })), 'auth_expired');
  assert.equal(code(w.call({ action: 'getMyBookings' })), 'auth_invalid');
  assert.equal(code(w.call({ action: 'toString', initData: w.me })), 'validation_error');
});

test('оператор видит только свои брони, лишних полей нет', () => {
  const w = world(), r = w.call({ action: 'getMyBookings', initData: w.me });
  assert.deepEqual(r.bookings.map((b) => b.book_id), [90001, 90002, 90003]);
  assert.ok(!('rep_telegram_id' in r.bookings[0]));
});

test('список Юры: большой список, кэш, сбой', () => {
  const w = world(); let hits = 0, code200 = true;
  w.props.BOOKINGS_URL = 'https://yura/bookings'; w.props.BOOKINGS_KEY = 'K';
  const items = Array.from({ length: 4000 }, (_, i) => ({ booking_id: i, extra: require('crypto').randomBytes(40).toString('hex'), client_full_name: 'Ёж ' + i, destination: 'Х', hotel: null, date_from: '2026-12-12', date_to: '2026-12-19', rep_name: 'М', rep_telegram_id: i === 7 ? '5123456789' : '9' + i, has_review: false }));
  w.bookings = (u, o) => { hits++; assert.equal(u, 'https://yura/bookings?X-API-Key=K'); return { getResponseCode: () => code200 ? 200 : 500, getContentText: () => JSON.stringify({ items }) }; };
  for (let i = 0; i < 2; i++) { const r = w.call({ action: 'getMyBookings', initData: w.me }); assert.equal(r.bookings.length, 1); assert.equal(r.bookings[0].client_full_name, 'Ёж 7'); }
  assert.equal(hits, 1);
  assert.deepEqual(w.call({ action: 'getMyBookings', initData: w.initData({ id: 3 }) }), { rep: { name: '' }, accepts_large: true, accepts_manual: true, bookings: [], ok: true });
  w.cache = {}; code200 = false;
  assert.equal(code(w.call({ action: 'getMyBookings', initData: w.me })), 'upstream_error');
});

test('полный путь: файлы, строка, карточка', () => {
  const w = world();
  const a = upload(w, 2 * MB, 'image/jpeg', 'a.JPG'), b = upload(w, 29 * MB, 'video/quicktime', 'b.MOV'), c = upload(w, 1000, 'image/heic', 'c.heic');
  assert.equal(b.type, 'video');
  const r = w.call(review(w, { media_ids: [a.media_id, b.media_id, c.media_id], text: '=1+1 <b>&', publish_consent: false }));
  assert.equal(r.review_id, 'R-1001');
  assert.equal(w.call(review(w)).review_id, 'R-1001');           // повтор с тем же client_request_id
  assert.equal(code(w.call(review(w, { client_request_id: 'req-00000002' }))), 'review_exists');
  const row = w.rows()[0], d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  assert.equal(w.rows().length, 1);
  assert.equal(row.photo_files, `90001_${d}_1.jpg, 90001_${d}_3.heic`); assert.equal(row.video_files, `90001_${d}_2.mov`);
  assert.equal(row.text, '=1+1 <b>&'); assert.equal(row.publish_consent, 'Нет'); assert.equal(row.rep_telegram_id, '5123456789'); assert.equal(row.status, 'new');
  assert.equal(w.files[a.media_id].parents[0], w.props.MEDIA_FOLDER_ID);
  assert.equal(w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' }).posted, true);
  assert.equal(w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' }).posted, true);
  w.gs.retryCards();
  assert.deepEqual(w.tg.map((t) => t.method), ['sendDocument', 'sendMediaGroup', 'sendMessage']);
  const card = w.tg[2];
  assert.match(card.text, /Публикация не разрешена/); assert.match(card.text, /=1\+1 &lt;b&gt;&amp;/); assert.ok(!card.reply_markup); assert.ok(JSON.parse(card.reply_parameters).message_id);
  assert.ok(w.rows()[0].group_message_id > 0);
  assert.equal(code(w.call({ action: 'postCard', initData: w.initData({ id: 9 }), review_id: 'R-1001' })), 'validation_error');
});

test('10 файлов по 30 МБ уходят частями меньше 50 МБ', () => {
  const w = world(), ids = Array.from({ length: 10 }, (_, i) => upload(w, 30 * MB, 'video/mp4', i + '.mp4').media_id);
  w.call(review(w, { media_ids: ids }));
  assert.equal(w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' }).posted, true);
  assert.equal(w.tg.length, 11);
  assert.equal(code(w.call(review(w, { book_id: 90002, client_request_id: 'req-00000003', media_ids: [...ids, 'x'] }))), 'validation_error');
});

test('сбой Telegram: продолжает с места остановки, дублей нет; брак уходит документом', () => {
  const w = world(), ids = [1, 2].map((i) => upload(w, 30 * MB, 'video/mp4', i + '.mp4').media_id);
  w.call(review(w, { media_ids: ids, text: 'я'.repeat(9000) }));
  let n = 0; w.tgFail = (m) => m === 'sendVideo' && ++n > 1 ? [500, 'down'] : null;
  assert.equal(code(w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' })), 'internal_error');
  assert.equal(w.rows()[0].group_message_id, '');
  w.tgFail = (m) => m === 'sendVideo' ? [400, 'wrong file'] : null;
  w.gs.retryCards();
  assert.equal(w.tg.filter((t) => t.method !== 'sendMessage').length, 2);
  assert.ok(w.rows()[0].group_message_id > 0);
  assert.equal(Object.keys(w.props).some((k) => k.startsWith('post_')), false);
});

test('проверки saveReview и файлов', () => {
  const w = world(), v = (o) => code(w.call(review(w, o)));
  assert.equal(v({ publish_consent: undefined }), 'validation_error');
  assert.equal(v({ text: '  ' }), 'validation_error');
  assert.equal(v({ book_id: 90004 }), 'booking_not_owned');
  assert.equal(v({ book_id: 90003 }), 'review_exists');
  assert.equal(v({ media_ids: ['нет'] }), 'media_not_found');
  const foreign = upload(w, 10, 'image/png', 'x.png', w.initData({ id: 77, first_name: 'Х' }));
  assert.equal(v({ media_ids: [foreign.media_id] }), 'media_not_found');
  assert.equal(code(upload(w, 30 * MB + 1, 'video/mp4', 'a.mp4')), 'file_too_large');
  assert.equal(code(upload(w, 5, 'text/html', 'a.html')), 'validation_error');
  assert.equal(w.rows().length, 0);
});

test('обрыв посреди файла: сервер говорит, сколько принято', () => {
  const w = world(), s = w.call({ action: 'startUpload', initData: w.me, size: 4 * MB, mime_type: '', file_name: 'a.mov' });
  const ask = () => w.call({ action: 'uploadChunk', initData: w.me, upload_id: s.upload_id });
  assert.equal(ask().next_offset, 0);
  w.call({ action: 'uploadChunk', initData: w.me, upload_id: s.upload_id, offset: 0, data_base64: Buffer.alloc(3 * MB).toString('base64') });
  assert.equal(ask().next_offset, 3 * MB);
  assert.equal(code(w.call({ action: 'uploadChunk', initData: w.initData({ id: 2 }), upload_id: s.upload_id })), 'upload_not_found');
});

test('Юра: ключ, забор, файлы удаляются, бронь снова свободна', () => {
  const w = world(), y = w.props.YURA_KEY, m = upload(w, 100, 'video/mp4', 'a.mp4').media_id, p = upload(w, 50, 'image/png', 'b.png').media_id;
  w.call(review(w, { media_ids: [m, p] }));
  assert.equal(code(w.call({ action: 'listNew' })), 'auth_invalid');
  const [r] = w.call({ action: 'listNew', yura_key: y }).reviews;
  assert.deepEqual(r.files.map((f) => [f.file_id, f.type]), [[m, 'video'], [p, 'photo']]); assert.match(r.files[0].name, /_1\.mp4$/); assert.equal(r.publish_consent, true);
  assert.equal(Buffer.from(w.call({ action: 'getFile', yura_key: y, file_id: m }).data_base64, 'base64').length, 100);
  assert.equal(code(w.call({ action: 'getFile', yura_key: y, file_id: 'BOOK' })), 'media_not_found');
  for (let i = 0; i < 2; i++) assert.deepEqual(w.call({ action: 'markImported', yura_key: y, review_ids: ['R-1001', 'R-9'] }).imported, ['R-1001']);
  assert.ok(w.files[m].trashed && w.files[p].trashed); assert.equal(w.rows()[0].status, 'imported');
  assert.equal(w.call({ action: 'listNew', yura_key: y }).reviews.length, 0);
});

test('setup: своя таблица по ссылке, повторный запуск, группа, кнопка, чистка', () => {
  const w = make(); w.props.BOT_TOKEN = 't'; w.props.SHEET_ID = 'https://docs.google.com/spreadsheets/d/BOOK/edit?gid=0#gid=0';
  w.props.MEDIA_FOLDER_ID = 'https://drive.google.com/drive/folders/AbC_1-2?usp=sharing'; w.gs.setup(); const key = w.props.YURA_KEY; w.gs.setup();
  assert.equal(w.props.SHEET_ID, 'BOOK'); assert.equal(w.props.MEDIA_FOLDER_ID, 'AbC_1-2'); assert.ok(!w.props._created); assert.equal(w.props.YURA_KEY, key); assert.equal(w.triggers.length, 3); assert.equal(w.sheet.length, 1);
  w.updates = [{ update_id: 1, my_chat_member: { chat: { id: -1005, type: 'supergroup', title: 'Тест' } } }];
  w.gs.findGroup(); assert.equal(w.props.GROUP_CHAT_ID, '-1005');
  w.props.FORM_LINK = 'https://t.me/b/a'; w.gs.sendFormButton(); assert.match(w.tg[0].reply_markup, /t\.me\/b\/a/);
  w.me = w.initData(ME); const m = upload(w, 5, 'image/png', 'b.png').media_id; w.gs.cleanTemp(); assert.ok(!w.files[m].trashed);
  w.files[m].created = new Date(0); w.gs.cleanTemp(); assert.ok(w.files[m].trashed);
  w.sheet[0][0] = 'другое'; assert.throws(() => w.gs.setup(), /другие заголовки/);
});

test('тяжёлый файл: карточка просит ответ, бот пересылает его лично', () => {
  const w = world();
  w.props.NOTIFY_IDS = '11, 22';
  assert.equal(w.call({ action: 'getMyBookings', initData: w.me }).accepts_large, true);
  const small = upload(w, 100, 'image/png', 'a.png').media_id, large_files = [{ name: 'море, <1>.MOV', size: 84 * MB }];
  assert.equal(code(w.call(review(w, { large_files: Array(11).fill(large_files[0]) }))), 'validation_error');
  assert.ok(w.call(review(w, { media_ids: [small], large_files })).ok);
  w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' });
  const card = w.tg.at(-1), id = w.rows()[0].group_message_id;
  assert.match(card.text, /tg:\/\/user\?id=5123456789/); assert.match(card.text, /море &lt;1&gt;\.MOV \(84 МБ\)/); assert.equal(JSON.parse(card.reply_markup).force_reply, true);
  assert.deepEqual(w.call({ action: 'listNew', yura_key: w.props.YURA_KEY }).reviews[0].large_files, ['море <1>.MOV (84 МБ)']);

  const msg = (update_id, message_id, o) => ({ update_id, message: { message_id, chat: { id: -100, type: 'group', title: 'Т' }, from: { first_name: 'Мария' }, ...o } });
  w.tg = [];
  w.updates = [
    msg(5, 501, { video: {}, reply_to_message: { message_id: id, from: { is_bot: true } } }),
    msg(6, 502, { text: 'спасибо', reply_to_message: { message_id: id } }),
    msg(7, 503, { video: {}, reply_to_message: { message_id: 3, from: { is_bot: true } } }),
    msg(8, 504, { video: {}, chat: { id: -999, type: 'group', title: 'Чужая' }, reply_to_message: { message_id: id } })
  ];
  w.tgFail = (m, p) => String(p.chat_id) === '22' ? [403, "bot can't initiate conversation with a user"] : null;   // не нажат Start
  w.gs.checkGroup(); w.gs.checkGroup();
  assert.deepEqual(w.tg.map((t) => [t.method, String(t.chat_id)]), [['setMessageReaction', '-100'], ['sendMessage', '-100'], ['sendMessage', '11'], ['forwardMessage', '11']]);
  assert.match(w.tg[1].text, /к какой брони/); assert.match(w.tg[2].text, /#90001/); assert.ok(!/базе/.test(w.tg[2].text)); assert.equal(w.tg[3].message_id, '501');
  assert.equal(w.rows()[0].large_files_messages, '501');
  w.tgFail = null; w.tg = []; w.gs.checkGroup();                       // нажал Start: сообщение дошло
  assert.deepEqual(w.tg.map((t) => String(t.chat_id)), ['22', '22']);
  assert.equal(Object.keys(w.props).filter((k) => k.startsWith('note_')).length, 0);

  w.updates.push(msg(9, 505, { document: {}, reply_to_message: { message_id: id } }));
  w.tgFail = (m) => m === 'forwardMessage' ? [400, "message can't be forwarded"] : null; w.tg = []; w.gs.checkGroup();
  assert.equal(w.rows()[0].large_files_messages, '501, 505'); assert.equal(w.tg.filter((t) => /остался в группе/.test(t.text)).length, 2);
});

test('обновление с прошлой версии: новые колонки справа, группа и люди, смена номера группы', () => {
  const w = world(); w.sheet[0] = w.sheet[0].slice(0, 19); w.sheet.push(Array(19).fill('x')); w.gs.setup();
  assert.equal(w.sheet[0].length, 21); assert.equal(w.sheet[1].length, 19); assert.equal(w.sheet[0][20], 'large_files_messages');
  w.updates = [{ update_id: 1, message: { chat: { id: 11, type: 'private', first_name: 'Андрей' }, text: '/start' } }, { update_id: 2, message: { chat: { id: -100, type: 'group', title: 'Т' }, migrate_to_chat_id: -1007 } }];
  w.gs.checkGroup(); w.calls = []; w.gs.findPeople(); assert.ok(w.calls.some((c) => c.log === 'Андрей → 11'));
  assert.equal(w.props.GROUP_CHAT_ID, '-1007');
  w.props.NOTIFY_IDS = '11'; w.tg = []; w.gs.testNotify(); assert.equal(w.tg[0].chat_id, '11');
});

test('неизвестный человек: ручной отзыв, личные карточки с файлами, в группу и Юре только после проверки', () => {
  const w = world(), items = [{ booking_id: 5, client_full_name: 'К', destination: 'Х', date_from: '2026-12-12', date_to: '2026-12-19', rep_name: 'М', rep_telegram_id: '8', has_review: false }];
  w.props.BOOKINGS_URL = 'https://yura/b'; w.props.BOOKINGS_KEY = 'K'; w.bookings = () => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ items }) });
  w.props.NOTIFY_IDS = '11,22'; w.props.FORM_LINK = 'https://t.me/b/a'; w.me = w.initData({ ...ME, username: 'masha' });
  const f = upload(w, 100, 'image/png', 'a.png').media_id;
  const send = (manual, o) => w.call(review(w, { book_id: undefined, manual, ...o }));
  assert.equal(code(send({ number: 'AV 77/1' })), 'validation_error');
  assert.equal(code(send({ rep_name: 'Маша <К>', number: ' # ' })), 'validation_error');
  assert.equal(code(send({ rep_name: 'Маша', number: '1' }, { large_files: [{ name: 'a', size: 40 * MB }] })), 'file_too_large');
  const r = send({ rep_name: 'Маша <К>', number: '# AV 77/1' }, { media_ids: [f] });
  assert.equal(r.manual, true); assert.equal(send({ rep_name: 'x', number: 'y' }).review_id, r.review_id);
  assert.equal(code(send({ rep_name: 'Маша', number: 'av77/1' }, { client_request_id: 'req-00000009' })), 'review_exists');
  const row = w.rows()[0];
  assert.equal(row.status, 'не опознан'); assert.equal(row.book_id, ''); assert.equal(row.rep_telegram_id, '5123456789'); assert.match(row.photo_files, /^AV-77-1_\d{8}_1\.png$/);

  w.tgFail = (m, p) => String(p.chat_id) === '22' ? [403, 'no start'] : null;
  assert.equal(w.call({ action: 'postCard', initData: w.me, review_id: r.review_id }).posted, false);
  assert.deepEqual(w.tg.map((t) => [t.method, t.chat_id]), [['sendMessage', '11'], ['sendPhoto', '11']]);
  assert.match(w.tg[0].text, /Назвался: Маша &lt;К&gt;/); assert.match(w.tg[0].text, /@masha/); assert.match(w.tg[0].text, /<code>5123456789<\/code>/);
  w.tgFail = null; w.tg = []; w.gs.retryCards(); w.gs.retryCards();
  assert.deepEqual(w.tg.map((t) => [t.method, t.chat_id]), [['sendMessage', '22'], ['sendPhoto', '22']]);
  assert.match(w.tg[0].reply_markup, /startapp=R-1001/);
  const list = () => w.call({ action: 'listNew', yura_key: w.props.YURA_KEY }).reviews;
  assert.equal(list().length, 0);
  const head = w.sheet[0], col = (n) => head.indexOf(n), unknown = w.sheet[1][col('status')];
  w.tg = []; w.sheet[1][col('status')] = 'new'; w.gs.retryCards();        // статус без book_id ничего не отпускает
  assert.equal(w.tg.length, 0); assert.equal(list().length, 0);
  w.sheet[1][col('status')] = unknown; w.sheet[1][col('book_id')] = 77; w.gs.retryCards();
  assert.equal(w.rows()[0].status, 'new');
  assert.deepEqual(w.tg.map((t) => [t.method, t.chat_id]), [['sendPhoto', '-100'], ['sendMessage', '-100'], ['deleteMessage', '11'], ['deleteMessage', '11'], ['deleteMessage', '22'], ['deleteMessage', '22']]);
  assert.equal(Object.keys(w.props).filter((k) => k.startsWith('manual_')).length, 0);
  assert.ok(!/Клиент:/.test(w.tg[1].text)); assert.equal(list()[0].book_id, 77); assert.equal(list()[0].files.length, 1);
});

test('известный оператор: брони нет в списке; номер из списка узнаём сами', () => {
  const w = world(); w.props.NOTIFY_IDS = '11'; w.props.FORM_LINK = 'https://t.me/b/a';
  const send = (number, id) => w.call(review(w, { book_id: undefined, manual: { rep_name: 'Другое имя', number }, client_request_id: 'req-0000000' + id }));
  assert.equal(send('OLD-1', 1).manual, true);
  assert.equal(w.rows()[0].status, 'бронь не из списка'); assert.equal(w.rows()[0].rep_name, 'Мария К+ & ё');
  w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' });
  assert.match(w.tg[0].text, /не нашёл эту бронь/); assert.ok(w.tg.every((t) => t.chat_id === '11'));
  assert.equal(send('# 90001', 2).manual, false); assert.equal(w.rows()[1].book_id, 90001); assert.equal(w.rows()[1].status, 'new');
  assert.equal(code(send('90003', 3)), 'review_exists');
  for (let i = 0; i < 29; i++) assert.ok(w.call(review(w, { manual: { number: 'X' + i }, client_request_id: 'many-0000' + i })).ok);
  assert.equal(code(send('X99', 4)), 'validation_error');
});

test('кнопка в личной карточке: book_id сохраняется, сообщения удаляются у всех, отзыв уходит дальше', () => {
  const w = world(); w.props.NOTIFY_IDS = '11,22'; w.props.FORM_LINK = 'https://t.me/b/a';
  const ids = [1, 2].map((i) => upload(w, 100, 'image/png', i + '.png').media_id), boss = w.initData({ id: 11, first_name: 'А' });
  w.call(review(w, { book_id: undefined, manual: { number: 'PRL-1' }, media_ids: ids, client_request_id: 'req-manual1' }));
  w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' });
  const set = (book_id, init = boss, review_id = 'R-1001') => w.call({ action: 'setBookId', initData: init, review_id, book_id });
  assert.equal(code(set('90002', w.me)), 'forbidden'); assert.equal(code(w.call({ action: 'getManual', initData: w.me, review_id: 'R-1001' })), 'forbidden');
  const g = w.call({ action: 'getManual', initData: boss, review_id: 'R-1001' });
  assert.equal(g.open, true); assert.equal(g.manual_number, 'PRL-1'); assert.equal(g.files, 2);
  assert.equal(code(set('9 0')), 'validation_error'); assert.equal(code(set('')), 'validation_error'); assert.equal(code(set('1', boss, 'R-9')), 'validation_error');
  w.call(review(w, { client_request_id: 'req-other01' })); assert.equal(code(set('90001')), 'review_exists');
  w.tg = []; assert.equal(set('#90002').already, false);
  assert.deepEqual(w.tg.map((t) => [t.method, t.chat_id]), [...Array(3).fill(['deleteMessage', '11']), ...Array(3).fill(['deleteMessage', '22'])]);
  const row = w.rows()[0];
  assert.equal(row.book_id, 90002); assert.equal(row.manual_number, 'PRL-1'); assert.equal(row.status, 'new'); assert.equal(row.client_full_name, 'Примерова Анна Сергеевна');
  assert.match(row.photo_files, /^90002_\d{8}_1\.png, 90002_\d{8}_2\.png$/); assert.match(w.files[ids[1]].name, /^90002_\d{8}_2\.png$/);
  assert.deepEqual(set('5'), { already: true, book_id: '90002', ok: true });
  w.tg = []; assert.equal(w.call({ action: 'postCard', initData: boss, review_id: 'R-1001' }).posted, true);
  assert.equal(w.tg.at(-1).chat_id, '-100'); assert.match(w.tg.at(-1).text, /#90002/);
});

test('карточку старше 48 часов бот заменяет отметкой; сбой удаления повторит триггер; повторная рассылка', () => {
  const w = world(); w.props.NOTIFY_IDS = '11'; w.props.FORM_LINK = 'https://t.me/b/a';
  w.call(review(w, { book_id: undefined, manual: { number: '7' } })); w.gs.retryCards();
  w.props.NOTIFY_IDS = '11,22'; w.tg = []; w.gs.resendManual(); assert.deepEqual(w.tg.map((t) => t.chat_id), ['22']);
  w.tgFail = (m) => m === 'deleteMessage' ? [500, 'down'] : null;
  assert.equal(w.call({ action: 'setBookId', initData: w.initData({ id: 22 }), review_id: 'R-1001', book_id: 'A-7' }).ok, true);
  w.tgFail = (m) => m === 'deleteMessage' ? [400, "message can't be deleted"] : null; w.tg = []; w.gs.retryCards();
  const edits = w.tg.filter((t) => t.method === 'editMessageText');
  assert.equal(edits.length, 2); assert.match(edits[0].text, /R-1001 разобран, book_id A-7/);
  assert.equal(Object.keys(w.props).filter((k) => k.startsWith('manual_')).length, 0);
});

test('setup переименовывает старые колонки', () => {
  const w = world(); w.sheet[0][2] = 'booking_id'; w.sheet[0][3] = 'booking_number'; w.gs.setup();
  assert.equal(w.sheet[0].slice(2, 4).join(), 'book_id,manual_number');
});

test('новый оператор: ID внесли в базу, окно сразу показывает его брони мимо кэша', () => {
  const w = world(); w.props.NOTIFY_IDS = '11'; w.props.FORM_LINK = 'https://t.me/b/a'; w.props.BOOKINGS_URL = 'https://yura/b'; w.props.BOOKINGS_KEY = 'K';
  const b = (book_id, rep_telegram_id, has_review) => ({ book_id, client_full_name: 'К' + book_id, destination: 'Х', date_from: '2026-12-12', date_to: '2026-12-19', rep_name: 'Мария Иванова', rep_telegram_id, has_review });
  let items = [b(5, '', false), b(6, '', true), b(7, '8', false)], up = true;
  w.bookings = () => ({ getResponseCode: () => up ? 200 : 500, getContentText: () => JSON.stringify({ items }) });
  w.call(review(w, { book_id: undefined, manual: { rep_name: 'Маша', number: '5' } })); w.gs.retryCards();
  assert.match(w.tg[0].text, /Внесите этот Telegram ID в базу/); assert.match(w.tg[0].reply_markup, /Выбрать бронь/);
  const boss = w.initData({ id: 11 }), get = () => w.call({ action: 'getManual', initData: boss, review_id: 'R-1001' });
  let g = get(); assert.equal(g.rep_unknown, true); assert.equal(g.rep_telegram_id, '5123456789'); assert.equal(g.bookings.length, 0);
  items = [b(5, 5123456789, false), b(6, '5123456789', true), b(7, '8', false)];
  g = get(); assert.deepEqual(g.bookings.map((x) => [x.book_id, x.has_review]), [['5', false], ['6', true]]); assert.ok(!('rep_telegram_id' in g.bookings[0]));
  up = false; g = get(); assert.equal(g.ok, true); assert.match(g.bookings_error, /не загрузился/); up = true;
  assert.equal(w.call({ action: 'setBookId', initData: boss, review_id: 'R-1001', book_id: 5 }).ok, true);
  const row = w.rows()[0]; assert.equal(row.book_id, 5); assert.equal(row.rep_name, 'Мария Иванова'); assert.equal(row.client_full_name, 'К5'); assert.equal(row.manual_number, '5');
});

test('TEST_NEW_REPS: человек неизвестен на тестовых бронях, пока его ID в списке', () => {
  const w = world(); w.props.TEST_NEW_REPS = '1, 5123456789';
  const n = () => w.call({ action: 'getMyBookings', initData: w.me }).bookings.length;
  assert.equal(n(), 0); w.props.TEST_NEW_REPS = '1'; assert.equal(n(), 3);
});

test('checkBookings: формат виден, данные клиентов и ключ в журнал не попадают', () => {
  const w = world(); w.props.BOOKINGS_URL = 'https://yura/b?x=1'; w.props.BOOKINGS_KEY = ' s+ecret\n';
  let body = [{ book_id: 77123, client_full_name: 'Иванов Пётр', date_from: '2026-12-01', rep_telegram_id: '5123456789' }];
  w.bookings = (u) => { assert.equal(u, 'https://yura/b?x=1&X-API-Key=s%2Becret'); if (!body) throw new Error('Address unavailable: ' + u); return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) }; };
  const log = () => { w.calls = []; w.gs.checkBookings(); return w.calls.map((c) => c.log || c.error).join('\n'); };
  let t = log(); assert.match(t, /Броней: 1/); assert.match(t, /date_from: "9999-99-99"/); assert.match(t, /Не хватает полей: destination, date_to, rep_name, has_review/); assert.ok(!/Иванов|77123|5123/.test(t));
  body = { error: 'x' }; assert.match(log(), /Поля ответа: error/);
  body = null; t = log(); assert.match(t, /Address unavailable/); assert.ok(!/ecret/.test(t));
  w.calls = []; w.call({ action: 'getMyBookings', initData: w.me }); assert.ok(!w.calls.some((c) => /ecret/.test(c.error || '')));
});

test('формат базы: всё текстом, has_review «0», даты со временем, номер PRL', () => {
  const w = world(); w.props.BOOKINGS_URL = 'https://yura/b'; w.props.BOOKINGS_KEY = 'K'; w.props.NOTIFY_IDS = '11'; w.props.FORM_LINK = 'https://t.me/b/a';
  const b = (booking_id, has_review) => ({ booking_id, booking_number: 'PRL-' + booking_id, client_full_name: 'К', destination: 'Phuket', hotel: 'H & R', date_from: '2026-12-05 00:00:00.000', date_to: '2026-12-18 00:00:00.000', rep_name: 'М', rep_telegram_id: '5123456789', has_review });
  w.bookings = () => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ items: [b('44721218', '0'), b('44721219', '1'), b('44721220', '0')] }) });
  const r = w.call({ action: 'getMyBookings', initData: w.me });
  assert.deepEqual(r.bookings.map((x) => [x.book_id, x.has_review, x.date_from]), [['44721218', false, '2026-12-05'], ['44721219', true, '2026-12-05'], ['44721220', false, '2026-12-05']]);
  assert.equal(w.call(review(w, { book_id: '44721218' })).ok, true); assert.equal(w.rows()[0].dates, '5–18 дек');
  assert.equal(w.call(review(w, { book_id: undefined, manual: { number: 'prl-44721220' }, client_request_id: 'req-prl00001' })).manual, false);
  assert.equal(w.rows()[1].book_id, '44721220');
  w.call(review(w, { book_id: undefined, manual: { number: 'OLD' }, client_request_id: 'req-prl00002' }));
  const set = (book_id) => w.call({ action: 'setBookId', initData: w.initData({ id: 11 }), review_id: 'R-1003', book_id });
  assert.equal(code(set('PRL-44721218')), 'review_exists');
  w.sheet.splice(1, 1); assert.equal(set('PRL-44721218').book_id, '44721218');
  w.call(review(w, { book_id: undefined, manual: { number: 'PH-111' }, client_request_id: 'req-prl00003' }));
  assert.equal(w.call({ action: 'setBookId', initData: w.initData({ id: 11 }), review_id: 'R-1004', book_id: 'ph-40000111' }).book_id, '40000111');
  w.calls = []; w.gs.checkBookings(); assert.ok(w.calls.some((c) => /совпадают с book_id: 3 из 3/.test(c.log || '')));
});

test('ссылка на отзыв в базе: подставляет номера, неверный адрес не мешает доставке', () => {
  const w = world(); w.props.NOTIFY_IDS = '11';
  w.call(review(w)); w.call({ action: 'postCard', initData: w.me, review_id: 'R-1001' });
  const id = w.rows()[0].group_message_id; let n = 0;
  const send = (url) => {
    w.props.REVIEW_PAGE_URL = url; w.tg = []; n++;
    w.updates = [{ update_id: n, message: { message_id: 500 + n, chat: { id: -100, type: 'group' }, video: {}, reply_to_message: { message_id: id } } }];
    w.gs.checkGroup();
    assert.equal(w.tg.at(-1).method, 'forwardMessage');
    return w.tg.find((t) => t.method === 'sendMessage');
  };
  const m = send(' https://base.example/book/{book_id}?r={review_id} ');
  assert.match(m.text, /https:\/\/base\.example\/book\/90001\?r=R-1001$/); assert.match(m.link_preview_options, /true/);
  for (const bad of ['', 'base.example/{book_id}', 'https://base.example/book']) assert.ok(!/базе/.test(send(bad).text));
  w.props.REVIEW_PAGE_URL = 'https://base.example/{book_id}'; w.tg = []; w.gs.testNotify(); assert.match(w.tg[0].text, /R-1001:[^]*example\/90001$/);
});

test('незнакомый ID: открыл форму или вступил в группу, сообщение одно', () => {
  const w = world(); w.props.NOTIFY_IDS = '11, 22'; w.props.BOOKINGS_URL = 'https://yura/bookings'; w.props.BOOKINGS_KEY = 'K';
  let up = true;
  const items = [{ book_id: 1, booking_number: '1', client_full_name: 'К', destination: 'Х', hotel: '', date_from: '2026-12-12', date_to: '2026-12-19', rep_name: 'М', rep_telegram_id: '5123456789', has_review: '0' }];
  w.bookings = () => ({ getResponseCode: () => up ? 200 : 500, getContentText: () => JSON.stringify({ items }) });
  const open = (u) => w.call({ action: 'getMyBookings', initData: w.initData(u) });
  const texts = () => w.tg.filter((t) => t.method === 'sendMessage');

  assert.ok(open(ME).ok); assert.ok(open({ id: 11, first_name: 'Лиля' }).ok); assert.equal(texts().length, 0);   // свой реп и получатель
  const stranger = { id: 77, first_name: '<Иван>', username: 'ivan_x' };
  assert.ok(open(stranger).ok); open(stranger); w.gs.checkGroup();
  assert.deepEqual(texts().map((t) => t.chat_id), ['11', '22']);
  assert.match(texts()[0].text, /&lt;Иван&gt;[^]*@ivan_x[^]*<code>77<\/code>[^]*открытие формы/); assert.equal(texts()[0].parse_mode, 'HTML');
  assert.equal(w.tg.filter((t) => t.method === 'forwardMessage').length, 0);

  const join = (update_id, chat, ...who) => ({ update_id, message: { message_id: update_id, chat: { id: chat, type: 'group' }, new_chat_members: who } });
  w.tg = []; w.cache = {}; up = false;                                 // база не отвечает: не теряем и не врём
  w.updates = [join(1, -100, stranger, ME, { id: 88, first_name: 'Пётр' }, { id: 99, is_bot: true, first_name: 'бот' }), join(2, -555, { id: 89, first_name: 'Чужая группа' })];
  w.gs.checkGroup(); assert.equal(texts().length, 0);
  up = true; w.gs.checkGroup(); w.gs.checkGroup();
  assert.equal(texts().length, 2); assert.match(texts()[0].text, /Пётр[^]*<code>88<\/code>[^]*вступление в группу/);
  open({ id: 88, first_name: 'Пётр' }); assert.equal(texts().length, 2);

  w.tg = []; w.tgFail = () => [500, 'down']; assert.ok(open({ id: 90, first_name: 'А' }).ok); w.tgFail = null; w.gs.checkGroup(); assert.equal(texts().length, 2);
  w.tg = []; for (let i = 0; i < 30; i++) assert.ok(open({ id: 1000 + i, first_name: 'Спам' }).ok);
  assert.equal(texts().length, 17 * 2);                                // 20 в день, трое уже были
});

test('без сервиса Drive: понятная ошибка в журнале, а не «файл не найден»', () => {
  const w = world(), f = upload(w, 1000, 'image/jpeg', 'a.jpg');
  delete w.gs.Drive;
  assert.equal(code(w.call(review(w, { media_ids: [f.media_id] }))), 'internal_error');
  assert.ok(w.calls.some((c) => /Drive is not defined/.test(c.error)));
  assert.throws(() => w.gs.setup(), /Не подключён сервис Drive/);
});
