// Имитация Google Apps Script, Drive и Telegram для проверки Code.gs без интернета.
const vm = require('vm'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const MB = 1024 * 1024;

module.exports = function make() {
  const w = { props: {}, files: {}, sheet: null, tg: [], calls: [], triggers: [], cache: {}, sessions: {}, bookings: null, updates: [], tgFail: null, dropChunkReply: 0, chunks: 0 };
  let ids = 0, msg = 100;
  const toBytes = (b) => Array.from(new Int8Array(b.buffer, b.byteOffset, b.length));
  const buf = (x) => Buffer.isBuffer(x) ? x : typeof x === 'string' ? Buffer.from(x) : Buffer.from(Int8Array.from(x).buffer);
  const blob = (data, type, name) => ({ _b: buf(data), getBytes() { return this._b.length > 100000 ? this._b : toBytes(this._b); }, getContentType: () => type, getName: () => name,
    setName(n) { name = n; return this; }, getDataAsString() { return this._b.toString('utf8'); } });
  const reply = (code, body, headers) => ({ getResponseCode: () => code, getContentText: () => typeof body === 'string' ? body : JSON.stringify(body), getHeaders: () => headers || {} });
  const cell = (v) => typeof v === 'string' && v[0] === "'" ? v.slice(1) : typeof v === 'string' && v[0] === '=' ? '#ФОРМУЛА' : v;
  const sheet = () => ({ getDataRange: () => ({ getValues: () => w.sheet.length ? w.sheet.map((r) => r.slice()) : [['']] }), appendRow(r) { w.sheet.push(r.map(cell)); return this; }, getLastRow: () => w.sheet.length,
    setFrozenRows() {}, getSheetId: () => 0, getRange: (r, c) => ({ setValue(v) { w.sheet[r - 1][c - 1] = cell(v); } }) });
  const book = { getId: () => 'BOOK', getUrl: () => 'https://docs.google.com/spreadsheets/d/BOOK/edit', getSheetByName: () => w.sheet && sheet(), insertSheet() { w.sheet = []; return sheet(); } };

  function telegram(method, p) {
    const blobs = Object.values(p).filter((v) => v && v._b), total = blobs.reduce((s, b) => s + b._b.length, 0);
    w.calls.push({ method, total, n: blobs.length });
    if (total > 50 * MB) throw new Error('UrlFetch: больше 50 МБ');
    const bad = (code, d) => reply(code, { ok: false, description: d });
    if (w.tgFail && w.tgFail(method, p)) return bad(...w.tgFail(method, p));
    if (method === 'getUpdates') return reply(200, { ok: true, result: w.updates.filter((u) => u.update_id >= Number(p.offset)).slice(0, Number(p.limit)) });
    if (method === 'sendMediaGroup') {
      const m = JSON.parse(p.media);
      if (m.length < 2 || m.length > 10) return bad(400, 'album size');
      for (const x of m) { const b = p[x.media.slice(9)]; if (x.type === 'photo' && b._b.length > 10 * MB) return bad(400, 'photo too big'); }
      const r = m.map(() => ({ message_id: ++msg })); w.tg.push({ method, media: m.map((x) => x.type), names: blobs.map((b) => b.getName()) }); return reply(200, { ok: true, result: r });
    }
    if (method === 'sendPhoto' && p.photo._b.length > 10 * MB) return bad(400, 'photo too big');
    if (p.text && p.text.replace(/<[^>]+>/g, '').length > 4096) return bad(400, 'message is too long');
    for (const v of Object.values(p)) if (typeof v !== 'string' && typeof v !== 'number' && !v._b) throw new Error('тип поля');
    w.tg.push({ method, ...p }); return reply(200, { ok: true, result: { message_id: ++msg } });
  }

  const sandbox = {
    console: { log: (...a) => w.calls.push({ log: a.join(' ') }), error: (...a) => { w.calls.push({ error: a.join(' ') }); if (process.env.V) console.error(...a); } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => k in w.props ? w.props[k] : null, setProperty: (k, v) => { w.props[k] = String(v); }, getProperties: () => ({ ...w.props }), deleteProperty: (k) => { delete w.props[k]; } }) },
    CacheService: { getScriptCache: () => ({ get: (k) => w.cache[k] || null, put: (k, v) => { if (v.length > 100 * 1024) throw new Error('cache'); w.cache[k] = v; }, getAll: (ks) => Object.fromEntries(ks.filter((k) => w.cache[k]).map((k) => [k, w.cache[k]])),
      putAll: (o) => { for (const k in o) { if (o[k].length > 100 * 1024) throw new Error('cache'); w.cache[k] = o[k]; } } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
    Session: { getScriptTimeZone: () => 'UTC' },
    ContentService: { MimeType: { JSON: 1 }, createTextOutput: (t) => ({ t, setMimeType() { return this; } }) },
    ScriptApp: { getOAuthToken: () => 'T', getProjectTriggers: () => w.triggers.slice(), deleteTrigger: (t) => { w.triggers.splice(w.triggers.indexOf(t), 1); },
      newTrigger: (f) => { const b = { timeBased: () => b, everyMinutes: () => b, everyDays: () => b, atHour: () => b, create: () => { w.triggers.push({ getHandlerFunction: () => f }); } }; return b; } },
    SpreadsheetApp: { create: () => { w.props._created = '1'; return book; }, openById: (id) => { if (id !== 'BOOK') throw new Error('нет таблицы ' + id); return book; }, flush() {} },
    Utilities: {
      computeHmacSha256Signature(v, k) { if (typeof v !== typeof k) throw new Error('типы'); return toBytes(crypto.createHmac('sha256', buf(k)).update(buf(v)).digest()); },
      newBlob: (d, t, n) => blob(d, t, n), getUuid: () => crypto.randomUUID(), base64Decode: (s) => Buffer.from(s, 'base64'), base64Encode: (b) => buf(b).toString('base64'),
      gzip: (b) => blob(require('zlib').gzipSync(b._b)), ungzip: (b) => blob(require('zlib').gunzipSync(b._b)),
      formatDate: (d, tz, f) => { const s = d.toISOString(); return f.replace('yyyy', s.slice(0, 4)).replace('MM', s.slice(5, 7)).replace('dd', s.slice(8, 10)).replace('HH', s.slice(11, 13)).replace('mm', s.slice(14, 16)); }
    },
    DriveApp: {
      createFolder: () => ({ getId: () => 'FOLDER' + ++ids }),
      getFileById: (id) => { const f = w.files[id]; if (!f) throw new Error('нет файла'); return { getBlob: () => blob(f.data, f.mimeType, f.name), setTrashed: () => { f.trashed = true; } }; },
      getFolderById: (fid) => ({ getFiles: () => { const l = Object.values(w.files).filter((f) => f.parents[0] === fid && !f.trashed); return { hasNext: () => l.length > 0, next: () => { const f = l.shift(); return { getDateCreated: () => f.created, setTrashed: () => { f.trashed = true; } }; } }; } })
    },
    Drive: { Files: {
      get: (id) => { const f = w.files[id]; if (!f) throw new Error('API call to drive.files.get failed with error: File not found: ' + id); return { id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, appProperties: f.appProperties, trashed: !!f.trashed, size: String(f.data.length) }; },
      update: (meta, id, _m, opt) => { const f = w.files[id]; Object.assign(f, meta); if (opt.addParents) f.parents = [opt.addParents]; }
    } },
    UrlFetchApp: { fetch(url, o) {
      if (url.startsWith('https://api.telegram.org/')) return telegram(url.split('/').pop(), o.payload);
      if (url.includes('/upload/drive/v3/files')) { const id = 'up' + ++ids; w.sessions[id] = { meta: JSON.parse(o.payload), size: +o.headers['X-Upload-Content-Length'], data: Buffer.alloc(0) }; return reply(200, {}, { Location: 'https://drive/session/' + id }); }
      if (url.startsWith('https://drive/session/')) {
        const s = w.sessions[url.split('/').pop()], m = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(o.headers['Content-Range']);
        if (!m) return reply(400, 'range');
        if (m[1] !== undefined) {
          w.chunks++;
          const from = +m[1], end = +m[2] + 1;
          if (from !== s.data.length || end - from !== o.payload.length) return reply(400, 'offset');
          if (end !== s.size && o.payload.length % (256 * 1024)) return reply(400, 'not multiple of 256K');
          s.data = Buffer.concat([s.data, buf(o.payload)]);
        }
        if (s.data.length === s.size) { if (!s.id) { s.id = 'FILE_' + ++ids; w.files[s.id] = { id: s.id, created: new Date(), data: s.data, ...s.meta }; } return reply(200, { id: s.id }); }
        return reply(308, '', s.data.length ? { Range: 'bytes=0-' + (s.data.length - 1) } : {});
      }
      if (w.bookings) return w.bookings(url, o);
      throw new Error('неизвестный адрес ' + url);
    } }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../apps-script/Code.gs'), 'utf8'), sandbox);
  w.gs = sandbox;
  w.call = (body) => JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(body) } }).t);
  w.initData = (user, opt = {}) => {
    const f = { auth_date: String(Math.floor(Date.now() / 1000) - (opt.age || 0)), chat_type: 'supergroup', signature: 'x-y_z', user: JSON.stringify(user) };
    const secret = crypto.createHmac('sha256', 'WebAppData').update(opt.token || w.props.BOT_TOKEN).digest();
    f.hash = crypto.createHmac('sha256', secret).update(Object.keys(f).sort().map((k) => k + '=' + f[k]).join('\n')).digest('hex');
    return Object.entries(f).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  };
  w.rows = () => w.sheet.slice(1).map((r) => Object.fromEntries(w.sheet[0].map((h, i) => [h, r[i]])));
  return w;
};
