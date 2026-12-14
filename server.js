/* API otakudesu lengkap untuk ShiroDesu (scraper). Jalan di Vercel (api/index.js) atau lokal (node server.js).
   Endpoint (format JSON disamakan dengan Sanka):
   /home  /ongoing-anime?page=  /complete-anime?page=  /schedule  /genre  /genre/:id?page=
   /anime/:id  /batch/:id  /unlimited  /search/:kata  /episode/:slug  /server/:serverId  /health */
const http = require('http');
const cheerio = require('cheerio');

const PORT = Number(process.env.PORT) || 3000;
const BASE = (process.env.BASE_URL || 'https://otakudesu.best').replace(/\/+$/, '');
/* Dua "action" ini ada di JS situs (DevTools > Network saat klik server mirror). Isi lewat env kalau berubah. */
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
const remember = (key, ttlSec, fn) => {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.val);
  return fn().then(val => {
    if (cache.size > 300) cache.clear();
    cache.set(key, { val, exp: Date.now() + ttlSec * 1000 });
    return val;
  });
};

let lastHit = 0;
async function politeDelay() {            // jeda kecil antar request ke situs sumber
  const wait = Math.max(0, lastHit + 300 - Date.now());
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

const load = async path => cheerio.load(await request(BASE + path));
const slugOf = href => String(href || '').split('?')[0].split('#')[0].replace(/\/+$/, '').split('/').pop() || '';
const abs = u => !u ? '' : u.startsWith('//') ? 'https:' + u : u.startsWith('/') ? BASE + u : u;
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const validSlug = s => /^[A-Za-z0-9._~-]{1,200}$/.test(s || '');
const pageNum = v => Math.max(1, parseInt(v, 10) || 1);
const num = s => { const m = String(s || '').match(/\d+(?:\.\d+)?/); return m ? Number(m[0]) : undefined; };
const animeRef = id => '/anime/anime/' + id;
const empty1 = (items, page, what) => { if (!items.length && page === 1) throw new HttpError(502, `Struktur halaman ${what} tidak dikenali (selector perlu disesuaikan).`); };

function pagination($, page) {
  const nums = $('.pagination .page-numbers').map((_, e) => parseInt($(e).text().replace(/\D/g, ''), 10)).get().filter(Number.isFinite);
  const total = nums.length ? Math.max(page, ...nums) : page;
  const hasNext = $('.pagination a.next').length > 0 || page < total;
  return {
    currentPage: page, hasPrevPage: page > 1, prevPage: page > 1 ? page - 1 : null,
    hasNextPage: hasNext, nextPage: hasNext ? page + 1 : null, totalPages: total
  };
}

/* ---------- kartu anime (beranda, sedang tayang, tamat) ---------- */
function parseVenz($, root, kind) {
  const out = [];
  $(root).find('.detpost').each((_, el) => {
    const $el = $(el);
    const animeId = slugOf($el.find('.thumb a').first().attr('href'));
    if (!animeId) return;
    const epz = clean($el.find('.epz').text()), tipe = clean($el.find('.epztipe').text()), date = clean($el.find('.newnime').text());
    const o = {
      title: clean($el.find('.jdlflm').text()),
      poster: abs($el.find('img').first().attr('src')),
      animeId, href: animeRef(animeId),
      episodes: num(epz) ?? epz
    };
    if (kind === 'ongoing') { o.releaseDay = tipe; o.latestReleaseDate = date; }
    else { o.score = tipe; o.lastReleaseDate = date; }
    out.push(o);
  });
  return out;
}

async function getHome() {
  const $ = await load('/');
  const sec = { ongoing: null, completed: null };
  $('.rseries').each((_, el) => {
    const kind = /complete|tamat/i.test(clean($(el).find('h1').first().text())) ? 'completed' : 'ongoing';
    if (!sec[kind]) sec[kind] = parseVenz($, el, kind === 'completed' ? 'complete' : 'ongoing');
  });
  if (!sec.ongoing && !sec.completed) {
    const v = $('.venz');
    sec.ongoing = parseVenz($, v.eq(0), 'ongoing');
    sec.completed = parseVenz($, v.eq(1), 'complete');
  }
  if (!(sec.ongoing || []).length && !(sec.completed || []).length) throw new HttpError(502, 'Struktur beranda tidak dikenali (selector perlu disesuaikan).');
  return { data: { ongoing: { animeList: sec.ongoing || [] }, completed: { animeList: sec.completed || [] } } };
}

async function getList(kind, page) {
  const path = (kind === 'ongoing' ? '/ongoing-anime/' : '/complete-anime/') + (page > 1 ? `page/${page}/` : '');
  const $ = await load(path);
  const animeList = parseVenz($, $.root(), kind);
  empty1(animeList, page, kind === 'ongoing' ? 'sedang tayang' : 'tamat');
  return { data: { animeList }, pagination: pagination($, page) };
}

/* ---------- genre ---------- */
async function getGenres() {
  const $ = await load('/genre-list/');
  const genreList = [];
  $('ul.genres li a').each((_, a) => {
    const genreId = slugOf($(a).attr('href'));
    if (genreId) genreList.push({ title: clean($(a).text()), genreId, href: '/anime/genre/' + genreId });
  });
  if (!genreList.length) throw new HttpError(502, 'Struktur daftar genre tidak dikenali (selector perlu disesuaikan).');
  return { data: { genreList } };
}

async function getGenre(id, page) {
  const $ = await load(`/genres/${encodeURIComponent(id)}/` + (page > 1 ? `page/${page}/` : ''));
  const animeList = [];
  $('.col-anime-con .col-anime').each((_, el) => {
    const $el = $(el), a = $el.find('.col-anime-title a').first();
    const animeId = slugOf(a.attr('href'));
    if (!animeId) return;
    animeList.push({
      title: clean(a.text()),
      poster: abs($el.find('.col-anime-cover img').first().attr('src')),
      animeId, href: animeRef(animeId),
      episodes: num($el.find('.col-anime-eps').text()),
      score: clean($el.find('.col-anime-rating').text()),
      studios: clean($el.find('.col-anime-studio').text()),
      genreList: $el.find('.col-anime-genre a').map((_, g) => ({ title: clean($(g).text()), genreId: slugOf($(g).attr('href')) })).get()
    });
  });
  empty1(animeList, page, 'genre');
  return { data: { animeList }, pagination: pagination($, page) };
}

/* ---------- jadwal ---------- */
async function getSchedule() {
  const $ = await load('/jadwal-rilis/');
  const days = [];
  $('.kglist321').each((_, el) => {
    const anime_list = [];
    $(el).find('ul li a').each((_, a) => {
      const slug = slugOf($(a).attr('href'));
      if (slug) anime_list.push({ title: clean($(a).text()), slug, href: animeRef(slug), poster: '' });
    });
    if (anime_list.length) days.push({ day: clean($(el).find('h2').first().text()), anime_list });
  });
  if (!days.length) throw new HttpError(502, 'Struktur jadwal tidak dikenali (selector perlu disesuaikan).');
  return { data: days };
}

/* ---------- semua anime (A-Z) ---------- */
async function getUnlimited() {
  const $ = await load('/anime-list/');
  const list = [];
  $('.bariskelom').each((_, el) => {
    const animeList = [];
    $(el).find('.jdlbar li a').each((_, a) => {
      const animeId = slugOf($(a).attr('href'));
      if (animeId) animeList.push({ title: clean($(a).text()), animeId, href: animeRef(animeId) });
    });
    if (animeList.length) list.push({ startWith: clean($(el).find('.barispenz').first().text()) || '#', animeList });
  });
  if (!list.length) throw new HttpError(502, 'Struktur daftar anime tidak dikenali (selector perlu disesuaikan).');
  return { data: { list } };
}

/* ---------- pencarian ---------- */
async function getSearch(q) {
  const $ = await load(`/?s=${encodeURIComponent(q)}&post_type=anime`);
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
      animeId, href: animeRef(animeId),
      status: sets.status || '',
      score: sets.rating || '',
      genreList: (sets.genres || '').split(',').map(g => g.trim()).filter(Boolean)
        .map(t => ({ title: t, genreId: t.toLowerCase().replace(/\s+/g, '-') }))
    });
  });
  return { data: { animeList } };
}

/* ---------- detail anime ---------- */
async function getAnime(id) {
  const $ = await load(`/anime/${encodeURIComponent(id)}/`);
  const info = {};
  let genreList = [];
  $('.infozingle p').each((_, p) => {
    const m = clean($(p).text()).match(/^([^:]+):\s*(.*)$/);
    if (!m) return;
    const key = m[1].trim().toLowerCase();
    info[key] = m[2].trim();
    if (key === 'genre') genreList = $(p).find('a').map((_, a) => ({ title: clean($(a).text()), genreId: slugOf($(a).attr('href')), href: '/anime/genre/' + slugOf($(a).attr('href')) })).get();
  });
  const title = clean($('.jdlrx h1').first().text()) || info.judul || '';
  if (!title) throw new HttpError(502, 'Struktur detail anime tidak dikenali (judul tidak ketemu).');

  const episodeList = [], seen = new Set();
  let batch = null;
  $('.episodelist ul li').each((_, li) => {
    const a = $(li).find('a').first(), href = a.attr('href') || '', slug = slugOf(href);
    if (!slug) return;
    if (href.includes('/batch/')) { batch = batch || { batchId: slug, href: '/anime/batch/' + slug }; return; }
    if (!href.includes('/episode/') || seen.has(slug)) return;
    seen.add(slug);
    const t = clean(a.text());
    episodeList.push({ title: t, eps: num((t.match(/episode\s*([\d.]+)/i) || [])[1]), date: clean($(li).find('.zeebr').text()), episodeId: slug, href: '/anime/episode/' + slug });
  });

  const recommendedAnimeList = [];
  $('.isi-recommend-anime-series .isi-anime').each((_, el) => {
    const a = $(el).find('a').first(), animeId = slugOf(a.attr('href'));
    if (animeId) recommendedAnimeList.push({ title: clean($(el).find('.judul-anime').text()) || clean(a.text()), poster: abs($(el).find('img').first().attr('src')), animeId, href: animeRef(animeId) });
  });

  return {
    data: {
      title, animeId: id,
      poster: abs($('.fotoanime img').first().attr('src')),
      japanese: info.japanese || '', score: info.skor || '', producers: info.produser || '', type: info.tipe || '',
      status: info.status || '', episodes: info['total episode'] || '', duration: info.durasi || '',
      aired: info['tanggal rilis'] || '', studios: info.studio || '',
      genreList,
      synopsis: { paragraphs: $('.sinopc p').map((_, p) => clean($(p).text())).get().filter(Boolean) },
      batch, episodeList, recommendedAnimeList
    }
  };
}

/* ---------- batch ---------- */
async function getBatch(id) {
  const $ = await load(`/batch/${encodeURIComponent(id)}/`);
  const title = clean($('.jdlrx h1').first().text() || $('h1').first().text());
  const qualities = [];
  $('.batchlink ul li').each((_, li) => {
    const urls = $(li).find('a').map((_, a) => ({ title: clean($(a).text()), url: $(a).attr('href') })).get().filter(u => u.url);
    if (urls.length) qualities.push({ title: clean($(li).find('strong').first().text()) || 'Download', size: clean($(li).find('i').first().text()), urls });
  });
  if (!title && !qualities.length) throw new HttpError(502, 'Struktur halaman batch tidak dikenali.');
  const animeHref = $('a[href*="/anime/"]').filter((_, a) => !/batch/.test($(a).attr('href') || '')).first().attr('href');
  return {
    data: {
      title, animeId: animeHref ? slugOf(animeHref) : '',
      poster: abs($('.fotoanime img').first().attr('src')),
      genreList: [], downloadUrl: { formats: [{ title: 'Download', qualities }] }
    }
  };
}

/* ---------- episode ---------- */
function decodeMirror(a) {
  try {
    const j = JSON.parse(Buffer.from(a.attr('data-content') || '', 'base64').toString('utf8'));
    return `${j.id}-${j.i}-${j.q}`;
  } catch { return ''; }
}

async function getEpisode(slug) {
  const $ = await load(`/episode/${encodeURIComponent(slug)}/`);
  const title = clean($('.venutama h1.posttl').first().text() || $('h1').first().text());
  if (!title) throw new HttpError(502, 'Struktur halaman episode tidak dikenali (judul tidak ketemu).');

  const defaultStreamingUrl = abs($('#embed_holder iframe, .responsive-embed-stream iframe, .venutama iframe').first().attr('src'));

  let prev = '', next = '', animeId = '';
  $('.flir a').each((_, el) => {
    const t = clean($(el).text()), h = $(el).attr('href') || '';
    if (/prev/i.test(t)) prev = slugOf(h);
    else if (/next/i.test(t)) next = slugOf(h);
    else if (/semua|all/i.test(t) && h.includes('/anime/')) animeId = slugOf(h);
  });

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

  const dl = [];
  $('.download ul li').each((_, li) => {
    const urls = $(li).find('a').map((_, a) => ({ title: clean($(a).text()), url: $(a).attr('href') })).get().filter(u => u.url);
    if (urls.length) dl.push({ title: clean($(li).find('strong').first().text()) || 'Download', size: clean($(li).find('i').first().text()), urls });
  });

  const episodeList = [];
  $('#selectcog option').each((_, o) => {
    const v = $(o).attr('value');
    if (!v || !/\/episode\//.test(v)) return;
    const text = clean($(o).text()), id = slugOf(v);
    episodeList.push({ title: text, eps: num((text.match(/episode\s*([\d.]+)/i) || [])[1]), episodeId: id, href: '/anime/episode/' + id });
  });

  return {
    data: {
      title, animeId, defaultStreamingUrl,
      hasPrevEpisode: !!prev, prevEpisode: prev ? { title: 'Sebelumnya', episodeId: prev, href: '/anime/episode/' + prev } : null,
      hasNextEpisode: !!next, nextEpisode: next ? { title: 'Berikutnya', episodeId: next, href: '/anime/episode/' + next } : null,
      server: { qualities }, downloadUrl: { qualities: dl }, info: { episodeList }
    }
  };
}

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
  const $ = cheerio.load(Buffer.from(res.data, 'base64').toString('utf8'));
  const url = abs($('iframe').first().attr('src') || $('video source').first().attr('src') || '');
  if (!url) throw new HttpError(502, 'URL stream tidak ditemukan di balasan server');
  return { data: { url } };
}

/* ---------- HTTP ---------- */
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
const cdn = sec => sec ? `public, s-maxage=${sec}, stale-while-revalidate=${sec * 2}` : 'no-store';

const send = (res, code, body, cacheControl = 'no-store') => {
  res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl });
  res.end(JSON.stringify(body));
};
const ok = (res, r, ttl = 0) => send(res, 200, { status: 'success', ok: true, statusCode: 200, message: 'ok', data: r.data, pagination: r.pagination || null }, cdn(ttl));
const fail = (res, code, message) => send(res, code, { status: 'error', ok: false, statusCode: code, message, data: null, pagination: null });

/* [fungsi, ttl cache detik] */
const handler = async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  try {
    const u = new URL(req.url, 'http://localhost');
    const dec = x => { try { return decodeURIComponent(x); } catch { return x; } };
    const raw = u.searchParams.get('__p');             // diisi rewrite Vercel (path asli)
    const parts = (raw !== null ? raw : u.pathname).split('/').filter(Boolean).map(dec);
    if (parts[0] === 'api') parts.shift();
    if (parts[0] === 'index') parts.shift();
    const [name, arg] = parts;
    const page = pageNum(u.searchParams.get('page'));
    const run = (key, ttl, fn) => remember(key, ttl, fn).then(r => ok(res, r, ttl));

    switch (name) {
      case undefined: return ok(res, { data: { name: 'ShiroDesu API', base: BASE, endpoints: ['/home', '/ongoing-anime?page=', '/complete-anime?page=', '/schedule', '/genre', '/genre/:id?page=', '/anime/:id', '/batch/:id', '/unlimited', '/search/:kata', '/episode/:slug', '/server/:serverId'] } });
      case 'health': return ok(res, { data: { base: BASE } });
      case 'home': return await run('home', 300, getHome);
      case 'ongoing-anime': return await run('on:' + page, 300, () => getList('ongoing', page));
      case 'complete-anime': return await run('co:' + page, 900, () => getList('complete', page));
      case 'schedule': return await run('sch', 3600, getSchedule);
      case 'unlimited': return await run('unl', 21600, getUnlimited);
      case 'genre':
        if (!arg) return await run('genres', 86400, getGenres);
        if (!validSlug(arg)) throw new HttpError(400, 'Genre tidak valid');
        return await run(`g:${arg}:${page}`, 900, () => getGenre(arg, page));
      case 'anime':
        if (!validSlug(arg)) throw new HttpError(400, 'ID anime tidak valid');
        return await run('a:' + arg, 1800, () => getAnime(arg));
      case 'batch':
        if (!validSlug(arg)) throw new HttpError(400, 'ID batch tidak valid');
        return await run('b:' + arg, 1800, () => getBatch(arg));
      case 'search': {
        const q = (arg || u.searchParams.get('q') || '').trim();
        if (!q) throw new HttpError(400, 'Kata kunci kosong');
        return await run('s:' + q.toLowerCase(), 600, () => getSearch(q));
      }
      case 'episode':
        if (!validSlug(arg)) throw new HttpError(400, 'Slug episode tidak valid');
        return await run('e:' + arg, 300, () => getEpisode(arg));
      case 'server':
        if (!/^[\w.-]{1,80}$/.test(arg || '')) throw new HttpError(400, 'serverId tidak valid');
        return ok(res, await resolveServer(arg));        // jangan di-cache
      case '_debug': {                                   // butuh env DEBUG=1: HTML mentah untuk cek selector
        if (process.env.DEBUG !== '1') break;
        const path = u.searchParams.get('path') || '/';
        if (!path.startsWith('/') || path.startsWith('//')) throw new HttpError(400, 'path harus diawali /');
        const html = await request(BASE + path);
        res.writeHead(200, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(html);
      }
    }
    throw new HttpError(404, 'Endpoint tidak ada');
  } catch (e) {
    fail(res, e.code || 500, e.message || 'Kesalahan server');
  }
};

module.exports = handler;   // dipakai Vercel (api/index.js)
if (require.main === module)  // dipakai lokal: node server.js
  http.createServer(handler).listen(PORT, '127.0.0.1', () => console.log(`API siap di http://localhost:${PORT}  (sumber: ${BASE})`));
