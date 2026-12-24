// Демо-сервер: отвечает как Apps Script, но прямо в браузере и без сохранения.
window.demoApi = (function () {
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const bookings = [
    { book_id: 90001, client_full_name: 'Тестов Игорь Петрович', destination: 'Хургада', hotel: 'Sunrise Resort', date_from: day(-12), date_to: day(-5), has_review: false },
    { book_id: 90002, client_full_name: 'Примерова Анна Сергеевна', destination: 'Анталья', hotel: 'Rixos Premium', date_from: day(-6), date_to: day(1), has_review: false },
    { book_id: 90003, client_full_name: 'Образцов Дмитрий Андреевич', destination: 'Мальдивы', hotel: '', date_from: day(-14), date_to: day(-4), has_review: true }
  ];
  const uploads = {};
  let n = 1000, asked = 0;   // asked: со второй проверки человек «появляется» в базе
  return async function (req) {
    await new Promise((r) => setTimeout(r, 350));
    switch (req.action) {
      case 'getMyBookings': return { ok: true, rep: { name: 'Мария Тестова' }, accepts_manual: true, bookings: bookings.map((b) => ({ ...b })) };
      case 'startUpload': { const id = 'u' + ++n; uploads[id] = req; return { ok: true, upload_id: id }; }
      case 'uploadChunk': {
        const up = uploads[req.upload_id];
        const next = req.offset + atob(req.data_base64 || '').length;
        return next >= up.size ? { ok: true, done: true, media_id: req.upload_id } : { ok: true, done: false, next_offset: next };
      }
      case 'saveReview':
        if (req.manual) return { ok: true, review_id: 'R-' + ++n, manual: true };
        bookings.find((b) => b.book_id === req.book_id).has_review = true;
        return { ok: true, review_id: 'R-' + ++n };
      case 'getManual': return { ok: true, review_id: req.review_id, open: true, book_id: '', manual_number: '1111', rep_name: 'Мария Тестова', created_at: '2026-12-24 16:55', rep_telegram_id: '5123456789', rep_unknown: true, bookings_error: '', bookings: ++asked > 1 ? bookings.map((b) => ({ ...b })) : [], publish_consent: true, text: 'Отличная поездка, спасибо!', files: 1 };
      case 'setBookId': return { ok: true, already: false, book_id: req.book_id };
      default: return { ok: true };
    }
  };
})();
