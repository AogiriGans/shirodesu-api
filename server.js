/* API otakudesu buatan sendiri untuk ShiroDesu.
   Endpoint: /search/:kata  /episode/:slug  /server/:serverId  /health  /_debug?path=/episode/xxx/
   Format JSON disamakan dengan Sanka supaya app.js tidak perlu banyak berubah. */
const http = require('http');
const cheerio = require('cheerio');

const PORT = Number(process.env.PORT) || 3000;
const BASE = (process.env.BASE_URL || 'https://otakudesu.best').replace(/\/+$/, '');
/* Dua "action" ini ada di JS situs (lihat tab Network saat klik server mirror).
   Kalau server mirror gagal, cek nilainya di situs lalu isi lewat env. */
const ACTION_NONCE = process.env.ACTION_NONCE || 'aa1208d27f29ca340c92c66d1926f13f';
const ACTION_STREAM = process.env.ACTION_STREAM || '2a3505c93b0035d3f455df82bf976b84';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 12; V2236) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  'Accept-Language': 'id-ID,id;q=0.9,en;q=0.5',
  Referer: BASE + '/'
};

/* ---------- util ---------- */
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

const cache = new Map();
const remember = (key, ttlMs, fn) => {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.val);
  return fn().then(val => { cache.set(key, { val, exp: Date.now() + ttlMs }); return val; });
};

let lastHit = 0;
async function politeDelay() {            // jeda kecil antar request ke situs sumber
  const wait = Math.max(0, lastHit + 350 - Date.now());
  lastHit = Date.now() + wait;
  if (wait) await new Promise(r => setTimeout(r, wait));
}

async function request(url, opts = {}) {
  await politeDelay();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { ...opts, headers: { ...HEADERS, ...(opts.headers || {}) }, signal: ctl.signal, redirect: 'follow' });
    const text = await res.text();
    if (/just a moment|cf-browser-verification|attention required/i.test(text.slice(0, 4000)))
      throw new HttpError(502, 'Situs sumber memblokir (Cloudflare). Coba ganti BASE_URL atau jaringan.');
    if (res.status === 404) throw new HttpError(404, 'data tidak ditemukan');
    if (!res.ok) throw new HttpError(502, 'Situs sumber membalas HTTP ' + res.status);
    return text;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, e.name === 'AbortError' ? 'Situs sumber terlalu lama merespons' : 'Tidak bisa menghubungi situs sumber: ' + e.message);
  } finally { clearTimeout(timer); }
}

const slugOf = href => String(href || '').split('?')[0].split('#')[0].replace(/\/+$/, '').split('/').pop() || '';
const abs = u => !u ? '' : u.startsWith('//') ? 'https:' + u : u.startsWith('/') ? BASE + u : u;
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const validSlug = s => /^[A-Za-z0-9._~-]{1,200}$/.test(s);

/* ---------- pencarian ---------- */
function parseSearch(html) {
  const $ = cheerio.load(html);
  const animeList = [];
  $('ul.chivsrc li').each((_, el) => {
    const $el = $(el), a = $el.find('h2 a').first();
    const animeId = slugOf(a.attr('href'));
    if (!animeId) return;
    const sets = {};
    $el.find('.set').each((_, s) => {
      const m = clean($(s).text()).match(/^([^:]+):\s*(.*)$/);
      if (m) sets[m[1].trim().toLowerCase()] = m[2].trim();
    });
    animeList.push({
      title: clean(a.text()),
      poster: abs($el.find('img').first().attr('src')),
      animeId,
      href: '/anime/anime/' + animeId,
      status: sets.status || '',
      score: sets.rating || '',
      genreList: (sets.genres || '').split(',').map(g => g.trim()).filter(Boolean)
        .map(t => ({ title: t, genreId: t.toLowerCase().replace(/\s+/g, '-') }))
    });
  });
  return { animeList };
}

const search = q => remember('s:' + q.toLowerCase(), 10 * 60e3, async () =>
  parseSearch(await request(`${BASE}/?s=${encodeURIComponent(q)}&post_type=anime`)));

/* ---------- episode ---------- */
function decodeMirror(a) {
  try {
    const j = JSON.parse(Buffer.from(a.attr('data-content') || '', 'base64').toString('utf8'));
    return `${j.id}-${j.i}-${j.q}`;
  } catch { return ''; }
}

function parseEpisode(html, slug) {
  const $ = cheerio.load(html);
  const title = clean($('.venutama h1.posttl').first().text() || $('h1').first().text());
  if (!title) throw new HttpError(502, 'Struktur halaman episode tidak dikenali (judul tidak ketemu). Cek /_debug.');

  const defaultStreamingUrl = abs($('#embed_holder iframe, .responsive-embed-stream iframe, .venutama iframe').first().attr('src'));

  /* prev / next / semua episode */
  let prev = '', next = '', animeId = '';
  $('.flir a, .venutama .flir a').each((_, el) => {
    const t = clean($(el).text()), h = $(el).attr('href') || '';
    if (/prev/i.test(t)) prev = slugOf(h);
    else if (/next/i.test(t)) next = slugOf(h);
    else if (/semua|all/i.test(t) && h.includes('/anime/')) animeId = slugOf(h);
  });

  /* server mirror per kualitas */
  const qualities = [];
  $('.mirrorstream ul').each((_, ul) => {
    const cls = $(ul).attr('class') || '';
    const q = (cls.match(/m(\d+p)/) || [])[1] || cls || 'Server';
    const serverList = [];
    $(ul).find('li a[data-content]').each((_, a) => {
      const serverId = decodeMirror($(a));
      if (serverId) serverList.push({ title: clean($(a).text()), serverId, href: '/anime/server/' + serverId });
    });
    if (serverList.length) qualities.push({ title: q, serverList });
  });

  /* download */
  const dl = [];
  $('.download ul li').each((_, li) => {
    const urls = [];
    $(li).find('a').each((_, a) => { const u = $(a).attr('href'); if (u) urls.push({ title: clean($(a).text()), url: u }); });
    if (urls.length) dl.push({ title: clean($(li).find('strong').first().text()) || 'Download', size: clean($(li).find('i').first().text()), urls });
  });

  /* daftar episode lain (dropdown) */
  const episodeList = [];
  $('#selectcog option').each((_, o) => {
    const v = $(o).attr('value');
    if (!v || !/\/episode\//.test(v)) return;
    const text = clean($(o).text());
    const n = (text.match(/episode\s*([\d.]+)/i) || [])[1];
    const id = slugOf(v);
    episodeList.push({ title: text, eps: n ? Number(n) : undefined, episodeId: id, href: '/anime/episode/' + id });
  });

  return {
    title,
    animeId,
    defaultStreamingUrl,
    hasPrevEpisode: !!prev,
    prevEpisode: prev ? { title: 'Sebelumnya', episodeId: prev, href: '/anime/episode/' + prev } : null,
    hasNextEpisode: !!next,
    nextEpisode: next ? { title: 'Berikutnya', episodeId: next, href: '/anime/episode/' + next } : null,
    server: { qualities },
    downloadUrl: { qualities: dl },
    info: { episodeList }
  };
}

const episode = slug => remember('e:' + slug, 5 * 60e3, async () =>
  parseEpisode(await request(`${BASE}/episode/${encodeURIComponent(slug)}/`), slug));

/* ---------- server mirror ---------- */
async function resolveServer(sid) {
  const [id, i, ...rest] = sid.split('-');
  const q = rest.join('-');
  if (!/^\d+$/.test(id) || !/^\d+$/.test(i) || !q) throw new HttpError(400, 'serverId tidak valid');
  const ajax = BASE + '/wp-admin/admin-ajax.php';
  const post = async body => {
    const txt = await request(ajax, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Origin: BASE },
      body: new URLSearchParams(body).toString()
    });
    try { return JSON.parse(txt); } catch { throw new HttpError(502, 'Balasan server mirror bukan JSON (cek ACTION_NONCE / ACTION_STREAM)'); }
  };
  const nonce = (await post({ action: ACTION_NONCE })).data;
  if (!nonce) throw new HttpError(502, 'Nonce kosong (ACTION_NONCE mungkin sudah berubah)');
  const res = await post({ id, i, q, nonce, action: ACTION_STREAM });
  if (!res.data) throw new HttpError(502, 'Server mirror kosong (ACTION_STREAM mungkin sudah berubah)');
  const html = Buffer.from(res.data, 'base64').toString('utf8');
  const $ = cheerio.load(html);
  const url = abs($('iframe').first().attr('src') || $('video source').first().attr('src') || '');
  if (!url) throw new HttpError(502, 'URL stream tidak ditemukan di balasan server');
  return { url };
}

/* ---------- HTTP server ---------- */
const send = (res, code, body, cacheControl = 'no-store') => {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': cacheControl
  });
  res.end(JSON.stringify(body));
};
/* cache di CDN Vercel supaya situs sumber jarang dihubungi (mengurangi risiko diblokir) */
const CDN = 'public, s-maxage=300, stale-while-revalidate=600';
const ok = (res, data, cacheControl) => send(res, 200, { status: 'success', ok: true, statusCode: 200, message: 'ok', data }, cacheControl);
const fail = (res, code, message) => send(res, code, { status: 'error', ok: false, statusCode: code, message, data: null });

const handler = async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
  try {
    const u = new URL(req.url, 'http://localhost');
    const dec = x => { try { return decodeURIComponent(x); } catch { return x; } };
    const raw = u.searchParams.get('__p');             // diisi rewrite Vercel (path asli)
    const parts = (raw !== null ? raw : u.pathname).split('/').filter(Boolean).map(dec);
    if (parts[0] === 'api') parts.shift();
    if (parts[0] === 'index') parts.shift();
    const [name, arg] = parts;

    if (!name) return ok(res, { name: 'ShiroDesu API', endpoints: ['/search/:kata', '/episode/:slug', '/server/:serverId', '/health'], base: BASE });

    if (name === 'health') return ok(res, { base: BASE });
    if (name === 'search') {
      const q = (arg || u.searchParams.get('q') || '').trim();
      if (!q) throw new HttpError(400, 'Kata kunci kosong');
      return ok(res, await search(q), CDN);
    }
    if (name === 'episode') {
      if (!validSlug(arg || '')) throw new HttpError(400, 'Slug episode tidak valid');
      return ok(res, await episode(arg), CDN);
    }
    if (name === 'server') {
      if (!/^[\w.-]{1,80}$/.test(arg || '')) throw new HttpError(400, 'serverId tidak valid');
      return ok(res, await resolveServer(arg));
    }
    if (name === '_debug' && process.env.DEBUG === '1') {                       // lihat HTML mentah untuk menyesuaikan selector
      const path = u.searchParams.get('path') || '/';
      if (!path.startsWith('/') || path.startsWith('//')) throw new HttpError(400, 'path harus diawali /');
      const html = await request(BASE + path);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(html);
    }
    throw new HttpError(404, 'Endpoint tidak ada');
  } catch (e) {
    fail(res, e.code || 500, e.message || 'Kesalahan server');
  }
};

module.exports = handler;   // dipakai Vercel (api/index.js)
if (require.main === module)  // dipakai lokal: node server.js
  http.createServer(handler).listen(PORT, '127.0.0.1', () => console.log(`API siap di http://localhost:${PORT}  (sumber: ${BASE})`));
                           
