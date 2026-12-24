// Демо-сервер: отвечает как Apps Script, но прямо в браузере и без сохранения.
window.demoApi = (function () {
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const bookings = [
    { booking_id: 90001, booking_number: 'TEST-10482', client_full_name: 'Тестов Игорь Петрович', destination: 'Хургада', hotel: 'Sunrise Resort', date_from: day(-12), date_to: day(-5), has_review: false },
    { booking_id: 90002, booking_number: 'TEST-10471', client_full_name: 'Примерова Анна Сергеевна', destination: 'Анталья', hotel: 'Rixos Premium', date_from: day(-6), date_to: day(1), has_review: false },
    { booking_id: 90003, booking_number: 'TEST-10455', client_full_name: 'Образцов Дмитрий Андреевич', destination: 'Мальдивы', hotel: '', date_from: day(-14), date_to: day(-4), has_review: true }
  ];
  const uploads = {};
  let n = 1000;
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
        bookings.find((b) => b.booking_id === req.booking_id).has_review = true;
        return { ok: true, review_id: 'R-' + ++n };
      default: return { ok: true };
    }
  };
})();
