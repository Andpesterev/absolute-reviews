(function () {
  'use strict';
  const MB = 1024 * 1024;
  const MAX_FILE = 30 * MB, MAX_FILES = 10;
  const CHUNK = 3 * MB;       // Google Drive принимает куски, кратные 256 КБ
  const PARALLEL = 2;

  const $ = (id) => document.getElementById(id);
  const tg = window.Telegram && window.Telegram.WebApp;
  const demo = !window.API_URL;

  let bookings = [], sel = null, consent = null, files = [], sending = false, saving = false, requestId = newId(), acceptsLarge = demo, manual = false;

  // ─── Связь с сервером ───

  /** Обрыв связи помечаем network: такие запросы можно повторять. */
  async function api(action, data, signal) {
    const body = { action, initData: tg ? tg.initData : '', ...data };
    let res;
    if (demo) {
      res = await window.demoApi(body);
    } else {
      try {
        // text/plain: иначе браузер шлёт предварительный запрос, на который Apps Script не отвечает
        const r = await fetch(window.API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), signal });
        res = await r.json();
      } catch (e) {
        if (signal && signal.aborted) throw e;
        throw Object.assign(new Error('Нет связи с сервером. Проверьте интернет и попробуйте ещё раз'), { network: true });
      }
    }
    if (res.ok) return res;
    throw Object.assign(new Error(res.error.message), { code: res.error.code, network: res.error.code === 'internal_error' });
  }

  function newId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // ─── Экраны ───

  function show(id) {
    ['notice', 'form', 'done', 'check'].forEach((s) => { $(s).hidden = s !== id; });
    window.scrollTo(0, 0);
  }

  async function load() {
    show('notice');
    $('retry').hidden = true;
    if (!demo && !(tg && tg.initData)) {
      $('noticeText').textContent = 'Откройте форму из Telegram: кнопка «Добавить отзыв» в группе «Absolute Отзывы».';
      return;
    }
    if (checkId) return loadCheck();
    $('noticeText').textContent = 'Загружаю ваши брони…';
    try {
      const r = await api('getMyBookings');
      bookings = r.bookings;
      acceptsLarge = demo || !!r.accepts_large;
      $('rep').textContent = r.rep.name;
      $('toManual').hidden = !r.accepts_manual;
      // Человека нет в базе или у него нет свежих броней: сразу просим заполнить вручную
      if (!bookings.length && !r.accepts_manual) throw new Error('У вас нет броней за последние 10 дней. Если это ошибка, напишите в группу «Absolute Отзывы»');
      manual = !bookings.length;
      renderBooking();
      show('form');
    } catch (e) {
      $('noticeText').textContent = e.message;
      $('retry').hidden = e.code === 'auth_invalid' || e.code === 'auth_expired';
    }
  }

  // ─── Бронь ───

  const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  function dates(b) {
    const [, m1, d1] = b.date_from.split('-').map(Number), [, m2, d2] = b.date_to.split('-').map(Number);
    return d1 + (m1 === m2 ? '' : ' ' + MONTHS[m1 - 1]) + '–' + d2 + ' ' + MONTHS[m2 - 1];
  }
  const place = (b) => [b.hotel, b.destination].filter(Boolean).join(', ');

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  function bookingItem(b, onclick) {
    const item = el('button', 'item');
    item.type = 'button';
    item.disabled = b.has_review;
    item.append(el('b', '', b.client_full_name), el('span', '', '#' + b.book_id + ' · ' + place(b) + ' · ' + dates(b)));
    if (b.has_review) item.append(el('span', 'has', 'Отзыв уже есть'));
    item.onclick = onclick;
    return item;
  }

  function renderBooking() {
    $('picker').hidden = !!sel || manual;
    $('picked').hidden = !sel || manual;
    $('manual').hidden = !manual;
    if (manual) {
      const known = bookings.length > 0;
      $('mNameBox').hidden = known;
      $('toList').hidden = !known;
      $('manualHint').textContent = known
        ? 'Напишите номер брони. Мы проверим её вручную.'
        : 'Мы не нашли ваших броней за последние 10 дней. Напишите, кто вы и какая это бронь, мы проверим вручную.';
      return;
    }
    if (sel) {
      $('pName').textContent = sel.client_full_name;
      $('pNumber').textContent = 'Бронь #' + sel.book_id + ' · ' + dates(sel);
      $('pPlace').textContent = place(sel);
      return;
    }
    const norm = (s) => s.toLowerCase().replace(/ё/g, 'е');
    const q = norm($('q').value.trim());
    const found = bookings.filter((b) => norm(b.book_id + ' ' + (b.booking_number || '') + ' ' + b.client_full_name).includes(q));
    $('list').replaceChildren(...found.map((b) => bookingItem(b, () => { sel = b; touched(); renderBooking(); $('change').focus({ preventScroll: true }); })));
    if (!found.length) $('list').append(el('p', 'hint', 'Ничего не найдено. Проверьте номер брони.'));
  }

  function setManual(on) {
    manual = on;
    touched();
    renderBooking();
    renderLarge();
    $(on ? 'mNumber' : 'q').focus();
  }

  function renderConsent() {
    $('yes').setAttribute('aria-pressed', consent === true);
    $('no').setAttribute('aria-pressed', consent === false);
  }

  /** Пользователь что-то изменил: прячем ошибку, просим Telegram спросить перед закрытием. */
  function touched() {
    $('err').textContent = '';
    if (tg && tg.enableClosingConfirmation) tg.enableClosingConfirmation();
  }

  // ─── Фото и видео ───

  const isVideo = (f) => f.type.startsWith('video/') || /\.(mp4|mov|webm|3gp|mkv)$/i.test(f.name);
  const isMedia = (f) => /^(image|video)\//.test(f.type) || (!f.type && /\.(jpe?g|png|webp|hei[cf]|gif|mp4|mov|webm|3gp|mkv)$/i.test(f.name));
  const mb = (n) => (n / MB < 0.1 ? 0.1 : n / MB).toFixed(1).replace('.', ',') + ' МБ';

  function addFiles(list) {
    const problems = [];
    for (const file of list) {
      if (!isMedia(file)) { problems.push('«' + file.name + '» не фото и не видео.'); continue; }
      if (!file.size) { problems.push('«' + file.name + '» пустой.'); continue; }
      const large = file.size > MAX_FILE;
      if (large && (!acceptsLarge || manual)) { problems.push('«' + file.name + '» весит ' + mb(file.size) + ', а можно до 30 МБ. Обрежьте видео или снизьте качество.'); continue; }
      if (files.length >= MAX_FILES) { problems.push('Больше 10 файлов добавить нельзя.'); break; }
      const item = { file, status: large ? 'large' : 'wait', sent: 0, abort: new AbortController() };
      files.push(item);
      makeTile(item);
      touched();
    }
    $('fileErr').textContent = problems.join(' ');
    $('add').hidden = files.length >= MAX_FILES;
    renderLarge();
    pump();
  }

  function makeTile(item) {
    const video = isVideo(item.file), kind = video ? 'видео' : 'фото';
    item.url = URL.createObjectURL(item.file);
    item.el = el('div', 'tile');
    const pic = el(video ? 'video' : 'img');
    if (video) { pic.muted = true; pic.playsInline = true; pic.preload = 'metadata'; pic.src = item.url + '#t=0.1'; } else { pic.alt = ''; pic.src = item.url; }
    pic.onerror = () => pic.remove();   // браузер не умеет показать (например, HEIC): останется подпись
    const x = el('button', 'x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Удалить ' + kind + ' ' + item.file.name);
    x.onclick = () => { if (!sending) removeFile(item); };
    item.state = el('div');
    item.el.append(pic, el('span', 'tag', kind + ' · ' + mb(item.file.size)), item.state, x);
    $('tiles').insertBefore(item.el, $('add'));
    renderTile(item);
  }

  function renderTile(item) {
    item.state.replaceChildren();
    if (item.status === 'wait' || item.status === 'load') {
      const pct = Math.round(item.sent / item.file.size * 100);
      const box = el('div', 'load', item.status === 'wait' ? 'в очереди' : pct + '%');
      const bar = el('div', 'bar'), fill = el('i');
      fill.style.width = pct + '%';
      bar.append(fill);
      box.append(bar);
      item.state.append(box);
    } else if (item.status === 'large') {
      item.state.append(el('div', 'load', 'Отправите в группу сами'));
    } else if (item.status === 'error') {
      const redo = el('button', 'redo', 'Не загрузилось. Повторить');
      redo.type = 'button';
      redo.onclick = () => { item.status = 'wait'; renderTile(item); pump(); };
      item.state.append(redo);
    }
    renderSubmit();
  }

  const largeFiles = () => files.filter((f) => f.status === 'large');

  function renderLarge() {
    $('large').hidden = manual || !largeFiles().length;
  }

  function removeFile(item) {
    item.abort.abort();
    URL.revokeObjectURL(item.url);
    item.el.remove();
    files = files.filter((f) => f !== item);
    $('add').hidden = false;
    $('fileErr').textContent = '';
    renderLarge();
    pump();
    renderSubmit();
  }

  function pump() {
    while (files.filter((f) => f.status === 'load').length < PARALLEL) {
      const next = files.find((f) => f.status === 'wait');
      if (!next) return;
      next.status = 'load';
      renderTile(next);
      upload(next).then(() => { next.status = 'ok'; }, (e) => {
        next.status = 'error';
        if (!next.abort.signal.aborted) $('fileErr').textContent = e.message;
      }).then(() => { if (files.includes(next)) { renderTile(next); pump(); finishIfWaiting(); } });
    }
  }

  async function upload(item) {
    const { file } = item, signal = item.abort.signal;
    if (!item.uploadId) {
      item.uploadId = (await again(() => api('startUpload', { file_name: file.name, mime_type: file.type, size: file.size }, signal), signal)).upload_id;
      item.sent = 0;
    }
    let ask = item.sent > 0, tries = 0;
    for (;;) {
      let r;
      try {
        // После сбоя сначала спрашиваем, сколько байт дошло, и продолжаем с этого места
        r = await api('uploadChunk', ask ? { upload_id: item.uploadId } : {
          upload_id: item.uploadId, offset: item.sent, data_base64: await base64(file.slice(item.sent, item.sent + CHUNK))
        }, signal);
      } catch (e) {
        if (e.code === 'upload_not_found') item.uploadId = null;
        if (!e.network || ++tries > 4) throw e;
        await pause(1000 * 2 ** tries, signal);
        ask = true;
        continue;
      }
      if (r.done) { item.mediaId = r.media_id; item.sent = file.size; return; }
      if (r.next_offset > item.sent) tries = 0;
      ask = false;
      item.sent = r.next_offset;
      renderTile(item);
    }
  }

  async function again(fn, signal) {
    for (let i = 1; ; i++) {
      try { return await fn(); } catch (e) {
        if (!e.network || i > 3) throw e;
        await pause(1000 * 2 ** i, signal);
      }
    }
  }

  const pause = (ms, signal) => new Promise((ok, no) => {
    setTimeout(() => (signal && signal.aborted ? no(new Error('Отменено')) : ok()), ms);
  });

  const base64 = (blob) => new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1));
    r.onerror = () => no(new Error('Телефон не отдал файл. Добавьте его ещё раз'));
    r.readAsDataURL(blob);
  });

  // ─── Отправка ───

  function problem() {
    if (manual) {
      if (!bookings.length && !$('mName').value.trim()) return 'Напишите, как вас зовут';
      if (!$('mNumber').value.trim()) return 'Напишите номер брони';
      if (largeFiles().length) return 'Для брони не из списка файлы больше 30 МБ не принимаются. Удалите: ' + largeFiles().map((f) => f.file.name).join(', ');
    } else if (!sel) return 'Выберите бронь';
    if (consent === null) return 'Отметьте, разрешил ли клиент публикацию';
    if (!$('text').value.trim()) return 'Добавьте текст отзыва';
    if (files.some((f) => f.status === 'error')) return 'Один из файлов не загрузился. Повторите загрузку или удалите его';
    return '';
  }

  const uploading = () => files.some((f) => f.status === 'wait' || f.status === 'load');

  function renderSubmit() {
    const own = files.filter((f) => f.status !== 'large');
    const total = own.reduce((s, f) => s + f.file.size, 0), sent = own.reduce((s, f) => s + f.sent, 0);
    $('submit').textContent = !sending ? 'Отправить отзыв'
      : uploading() ? 'Догружаю файлы… ' + Math.round(sent / total * 100) + '%' : 'Сохраняю…';
    $('submit').disabled = sending;
  }

  function setSending(on) {
    sending = on;
    document.querySelectorAll('#form main button, #form main input, #form main textarea').forEach((e) => {
      if (!e.classList.contains('item')) e.disabled = on;
    });
    renderSubmit();
  }

  function submit(ev) {
    ev.preventDefault();
    if (sending) return;
    const p = problem();
    $('err').textContent = p;
    if (p) return;
    setSending(true);
    finishIfWaiting();
  }

  /** Срабатывает после нажатия «Отправить» и после каждого догруженного файла. */
  async function finishIfWaiting() {
    if (!sending || saving || uploading()) return;
    const p = problem();
    if (p) { setSending(false); $('err').textContent = p; return; }
    saving = true;
    renderSubmit();
    let r;
    try {
      r = await again(() => api('saveReview', {
        ...(manual ? { manual: { rep_name: $('mName').value.trim(), number: $('mNumber').value.trim() } } : { book_id: sel.book_id }),
        publish_consent: consent, text: $('text').value.trim(),
        media_ids: files.filter((f) => f.status !== 'large').map((f) => f.mediaId),
        large_files: largeFiles().map((f) => ({ name: f.file.name, size: f.file.size })), client_request_id: requestId
      }));
    } catch (e) {
      setSending(false);
      $('err').textContent = e.message;
      return;
    } finally {
      saving = false;
    }
    // Карточку публикует сервер. Ждать не нужно: если не выйдет, он повторит сам.
    api('postCard', { review_id: r.review_id }).catch(() => {});
    if (tg && tg.disableClosingConfirmation) tg.disableClosingConfirmation();
    if (tg && tg.HapticFeedback) { try { tg.HapticFeedback.notificationOccurred('success'); } catch (_) {} }
    const number = manual ? $('mNumber').value.trim().replace(/^[#№]\s*/, '') : sel.book_id;
    $('doneText').textContent = 'Номер записи ' + r.review_id + ', бронь #' + number + (manual ? '. ' : ' (' + sel.client_full_name + '). ')
      + (r.manual ? 'Мы проверим бронь вручную, после этого карточка появится в группе.' : files.length > largeFiles().length ? 'Карточка с фото и видео появится в группе через минуту-другую.' : 'Карточка сейчас появится в группе.');
    $('todo').hidden = !largeFiles().length;
    $('todoFiles').textContent = largeFiles().map((f) => f.file.name + ' (' + mb(f.file.size) + ')').join(', ');
    setSending(false);
    show('done');
    document.querySelector('#done h2').focus();
  }

  function reset() {
    files.slice().forEach(removeFile);
    sel = null; manual = false; consent = null; requestId = newId();
    $('text').value = ''; $('q').value = ''; $('mNumber').value = ''; $('err').textContent = '';
    renderConsent();
    load();
  }

  // ─── Проверка ручного отзыва: открывается кнопкой из личной карточки бота ───

  const startParam = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || new URLSearchParams(location.search).get(demo ? 'check' : 'tgWebAppStartParam') || '';
  const checkId = /^R-\d+$/.test(startParam) ? startParam : '';

  async function loadCheck() {
    $('noticeText').textContent = 'Загружаю отзыв…';
    try {
      const r = await api('getManual', { review_id: checkId });
      if (!r.open) { checked('Этот отзыв уже разобран', 'book_id: ' + r.book_id); return; }
      $('cTitle').textContent = 'Отзыв ' + r.review_id;
      $('cNumber').textContent = r.manual_number;
      $('cName').textContent = r.rep_name + ' · ' + r.created_at;
      $('cInfo').textContent = (r.publish_consent ? 'Публикация разрешена' : 'Публикация не разрешена') + (r.files ? ' · файлов: ' + r.files : '');
      $('cText').textContent = r.text;
      renderChoice(r);
      show('check');
    } catch (e) {
      $('noticeText').textContent = e.message;
      $('retry').hidden = !e.network;
    }
  }

  /** Брони автора отзыва. Если их нет, подсказываем внести его Telegram ID в базу. */
  function renderChoice(r) {
    const list = r.bookings || [];
    $('cList').replaceChildren(...list.map((b) => bookingItem(b, () => { $('cId').value = b.book_id; $('cErr').textContent = ''; markChosen(); })));
    [...$('cList').children].forEach((item, i) => { item.dataset.id = list[i].book_id; });
    $('cHint').textContent = r.bookings_error || (list.length ? 'Брони этого человека за последние 10 дней. Выберите нужную или введите book_id ниже.'
      : r.rep_unknown ? '' : 'Свежих броней у этого оператора нет. Введите book_id ниже.');
    $('cSteps').hidden = list.length > 0 || !r.rep_unknown || !!r.bookings_error;
    $('cTg').textContent = r.rep_telegram_id;
    $('cAgain').hidden = list.length > 0;
    markChosen();
  }

  function markChosen() {
    const value = $('cId').value.trim().replace(/^[#№]\s*/, '');
    [...$('cList').children].forEach((item) => { item.setAttribute('aria-pressed', item.dataset.id === value); });
  }

  async function refreshChoice() {
    $('cAgain').disabled = true;
    $('cAgain').textContent = 'Проверяю…';
    $('cErr').textContent = '';
    try {
      const r = await api('getManual', { review_id: checkId });
      if (!r.open) { checked('Этот отзыв уже разобран', 'book_id: ' + r.book_id); return; }
      renderChoice(r);
      if (!r.bookings.length && !r.bookings_error) $('cErr').textContent = 'Броней пока нет. Проверьте, что Telegram ID сохранён в базе';
    } catch (e) {
      $('cErr').textContent = e.message;
    } finally {
      $('cAgain').disabled = false;
      $('cAgain').textContent = 'Проверить снова';
    }
  }

  async function copyId() {
    try { await navigator.clipboard.writeText($('cTg').textContent); $('cCopy').textContent = 'Скопировано'; } catch (_) {
      getSelection().selectAllChildren($('cTg'));   // копирование запрещено: хотя бы выделим
      $('cCopy').textContent = 'Скопируйте выделенное';
    }
    setTimeout(() => { $('cCopy').textContent = 'Скопировать'; }, 2500);
  }

  async function saveCheck(ev) {
    ev.preventDefault();
    const value = $('cId').value.trim();
    $('cErr').textContent = value ? '' : 'Выберите бронь или введите book_id';
    if (!value) return;
    $('cSave').disabled = $('cId').disabled = true;
    $('cSave').textContent = 'Сохраняю…';
    try {
      const r = await again(() => api('setBookId', { review_id: checkId, book_id: value }));
      if (!r.already) api('postCard', { review_id: checkId }).catch(() => {});   // не дойдёт сейчас, дошлёт триггер
      checked(r.already ? 'Этот отзыв уже разобран' : 'Готово', 'book_id: ' + r.book_id + '. ' + (r.already ? '' : 'Отзыв уходит в группу и в базу, личные сообщения о нём удалены.'));
    } catch (e) {
      $('cErr').textContent = e.message;
    } finally {
      $('cSave').disabled = $('cId').disabled = false;
      $('cSave').textContent = 'Сохранить';
    }
  }

  function checked(title, text) {
    document.querySelector('#done h2').textContent = title;
    $('doneText').textContent = text;
    $('again').hidden = true;
    show('done');
  }

  // ─── Запуск ───

  $('check').onsubmit = saveCheck;
  $('cId').oninput = () => { $('cErr').textContent = ''; markChosen(); };
  $('cAgain').onclick = refreshChoice;
  $('cCopy').onclick = copyId;

  $('q').oninput = renderBooking;
  ['q', 'mName', 'mNumber'].forEach((id) => { $(id).onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); }; });
  $('mName').oninput = $('mNumber').oninput = touched;
  $('toManual').onclick = () => setManual(true);
  $('toList').onclick = () => setManual(false);
  $('change').onclick = () => { sel = null; renderBooking(); };
  $('yes').onclick = () => { consent = true; touched(); renderConsent(); };
  $('no').onclick = () => { consent = false; touched(); renderConsent(); };
  $('text').oninput = touched;
  $('file').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
  $('form').onsubmit = submit;
  $('retry').onclick = load;
  $('again').onclick = reset;
  $('close').onclick = () => tg.close();
  $('close').hidden = !(tg && tg.initData);
  $('demo').hidden = !demo && !window.TEST_FORM;
  if (!demo && window.TEST_FORM) $('demo').textContent = 'Тестовая форма. Настоящие отзывы сюда не отправляйте';

  if (tg && tg.initData) {
    tg.ready();
    tg.expand();
    try { tg.setHeaderColor('#ffffff'); tg.setBackgroundColor('#f1f3f6'); } catch (_) {}
  }
  load();
})();
