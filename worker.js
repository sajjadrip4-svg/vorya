/* VYORA روی Cloudflare Workers (Durable Object) — دیتابیس روی گیت‌هاب. فایل ساخته‌شده؛ */
import { DurableObject } from 'cloudflare:workers';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import INDEX from './index.html';

const ENV = {};
let store, MAX_UPLOAD_MB = 95, lastSaveError = '', pending = false;
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const gitSha = buf => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

class GitHubStore {
  constructor({ token, repo, branch, api, uploads, dbPath, allowPublic }) {
    Object.assign(this, { token, repo, branch, dbPath, allowPublic });
    this.api = api || 'https://api.github.com';
    this.uploads = uploads || 'https://uploads.github.com';
    this.sha = null;
    this.release = null;
    this.urlCache = new Map();
  }
  async req(url, { method = 'GET', headers = {}, body, redirect, duplex } = {}) {
    const r = await fetch(url.startsWith('http') ? url : this.api + url, {
      method, body, redirect, duplex,
      headers: {
        Authorization: 'Bearer ' + this.token, 'User-Agent': 'vyora-server',
        'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json', ...headers,
      },
    });
    return r;
  }
  async fail(r, what) {
    const txt = await r.text().catch(() => '');
    const e = new Error(`GitHub ${what}: HTTP ${r.status} ${txt.slice(0, 200)}`);
    e.status = r.status;
    throw e;
  }
  async init() {
    const r = await this.req(`/repos/${this.repo}`);
    if (!r.ok) await this.fail(r, 'خواندن ریپو (توکن و GITHUB_REPO را بررسی کنید)');
    const info = await r.json();
    if (info.private === false && !this.allowPublic) {
      throw new Error('ریپوی داده باید Private باشد؛ این ریپو عمومی است و ایمیل و رمز کاربران لو می‌رود.');
    }
    this.branch = this.branch || info.default_branch || 'main';
  }
  contentUrl() { return `/repos/${this.repo}/contents/${this.dbPath}`; }
  /* null فقط وقتی فایل واقعاً وجود ندارد؛ هر خطای دیگر پرتاب می‌شود تا دیتابیس خالی روی داده واقعی نوشته نشود */
  async load() {
    const r = await this.req(`${this.contentUrl()}?ref=${encodeURIComponent(this.branch)}`,
      { headers: { Accept: 'application/vnd.github.raw+json' } });
    if (r.status === 404) return null;
    if (!r.ok) await this.fail(r, 'خواندن دیتابیس');
    const buf = Buffer.from(await r.arrayBuffer());
    this.sha = gitSha(buf);
    return buf.toString('utf8');
  }
  async remoteSha() {
    const r = await this.req(`${this.contentUrl()}?ref=${encodeURIComponent(this.branch)}`,
      { headers: { Accept: 'application/vnd.github.object+json' } });
    if (r.status === 404) return null;
    if (!r.ok) await this.fail(r, 'خواندن sha');
    return (await r.json()).sha;
  }
  async save(text) {
    const buf = Buffer.from(text, 'utf8');
    for (let attempt = 0; ; attempt++) {
      const body = { message: 'vyora db', content: buf.toString('base64'), branch: this.branch };
      if (this.sha) body.sha = this.sha;
      const r = await this.req(this.contentUrl(), { method: 'PUT', body: JSON.stringify(body) });
      if (r.ok) { this.sha = gitSha(buf); return; }
      /* فقط یک نمونه سرور باید اجرا شود؛ در تداخل، نسخه حافظه همین سرور نوشته می‌شود */
      if ((r.status === 409 || r.status === 422) && attempt < 2) { this.sha = await this.remoteSha(); continue; }
      await this.fail(r, 'ذخیره دیتابیس');
    }
  }
  async getRelease(forceNew) {
    if (this.release && !forceNew) return this.release;
    const r = await this.req(`/repos/${this.repo}/releases?per_page=100`);
    if (!r.ok) await this.fail(r, 'لیست Release');
    const mine = (await r.json()).filter(x => x.tag_name.startsWith('media-'));
    const nums = mine.map(x => +x.tag_name.slice(6) || 0);
    const last = Math.max(0, ...nums);
    if (last && !forceNew) return (this.release = mine.find(x => x.tag_name === 'media-' + last));
    const c = await this.req(`/repos/${this.repo}/releases`, {
      method: 'POST', body: JSON.stringify({ tag_name: 'media-' + (last + 1), name: 'media-' + (last + 1), target_commitish: this.branch }),
    });
    if (!c.ok) await this.fail(c, 'ساخت Release');
    return (this.release = await c.json());
  }
  async putFile(name, body, size) {
    let rel = await this.getRelease();
    /* Release تقریباً پر: قبل از مصرف استریم، Release تازه بساز */
    if ((rel.count ?? rel.assets?.length ?? 0) >= 950) rel = await this.getRelease(true);
    let data = body;
    if (body instanceof ReadableStream && typeof FixedLengthStream === 'function') data = body.pipeThrough(new FixedLengthStream(size));
    const r = await this.req(`${this.uploads}/repos/${this.repo}/releases/${rel.id}/assets?name=${name}`, {
      method: 'POST', body: data, duplex: 'half',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
    });
    if (!r.ok) { this.release = null; await this.fail(r, 'آپلود فایل'); }
    rel.count = (rel.count ?? rel.assets?.length ?? 0) + 1;
    return String((await r.json()).id);
  }
  async fetchFile(ref, range) {
    const rh = range ? { Range: range } : {};
    let c = this.urlCache.get(ref);
    if (c && c.exp > Date.now()) {
      const r = await fetch(c.url, { headers: rh });
      if (r.ok || r.status === 416) return r;
      this.urlCache.delete(ref);
    }
    const r = await this.req(`/repos/${this.repo}/releases/assets/${ref}`,
      { redirect: 'manual', headers: { Accept: 'application/octet-stream', ...rh } });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      if (this.urlCache.size > 2000) this.urlCache.clear();
      this.urlCache.set(ref, { url: loc, exp: Date.now() + 4 * 60000 });
      return fetch(loc, { headers: rh });
    }
    return r;
  }
  async deleteFile(ref) {
    this.urlCache.delete(ref);
    const r = await this.req(`/repos/${this.repo}/releases/assets/${ref}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) await this.fail(r, 'حذف فایل');
  }
}

/* ---------- ابزار ---------- */
const now = () => Date.now();
const uid = () => crypto.randomUUID();
const hex = n => crypto.randomBytes(n).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const num = (v, min, max) => Math.max(min, Math.min(max, Math.round(+v || 0)));
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };
const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
const validUsername = s => /^[a-z0-9_]{3,20}$/.test(s);
const passOk = s => typeof s === 'string' && s.length >= 8 && s.length <= 200 && /[a-zA-Z]/.test(s) && /\d/.test(s);
const scrypt = (p, salt) => new Promise((res, rej) => crypto.scrypt(p, salt, 32, (e, k) => (e ? rej(e) : res(k))));
const hashPass = async p => { const salt = hex(16); return `s1$${salt}$${(await scrypt(p, salt)).toString('hex')}`; };
async function verifyPass(p, stored) {
  const [, salt, h] = String(stored || '').split('$');
  if (!h || typeof p !== 'string') return false;
  return crypto.timingSafeEqual(await scrypt(p, salt), Buffer.from(h, 'hex'));
}

/* ---------- دیتابیس ---------- */
const DEFAULT_CATS = [['music', 'موسیقی', 'Music'], ['film', 'فیلم و انیمیشن', 'Film & Animation'], ['gaming', 'بازی', 'Gaming'],
  ['tech', 'فناوری', 'Tech'], ['education', 'آموزش', 'Education'], ['sports', 'ورزش', 'Sports'], ['news', 'اخبار', 'News'],
  ['vlog', 'ولاگ', 'Vlog'], ['comedy', 'طنز', 'Comedy'], ['science', 'علم', 'Science'], ['talk', 'گفت‌وگو', 'Talk']]
  .map(([id, fa, en]) => ({ id, fa, en }));
const emptyDb = () => ({
  v: 1,
  settings: {
    name: 'VYORA', registrationOpen: true, maintenance: false, gatewayConnected: false, otpRequired: false, mailWebhook: '',
    paymentInfo: 'اطلاعات پرداخت دستی را مدیر اینجا می‌نویسد.', chatSlow: 3, cats: DEFAULT_CATS,
    limits: { maxUploadUser: MAX_UPLOAD_MB, maxUploadPro: MAX_UPLOAD_MB, maxDurUser: 60, maxDurPro: 180, shortMaxSec: 180, liveMaxMinUser: 60, channelLimit: 3, commentPerMin: 5 },
  },
  users: {}, sessions: {}, channels: {}, videos: {}, comments: {}, social: {}, views: {}, playlists: {}, notifs: {},
  lives: {}, liveMsgs: {}, payments: {}, copyright: {}, reports: {}, audit: {}, files: {},
});
let db;
let rev = 0, dirty = false, ephDirty = false, version = 0;
const serialize = () => {
  const parts = Object.entries(db).map(([k, v]) => {
    if (k === 'v' || k === 'settings') return `${JSON.stringify(k)}:${JSON.stringify(v)}`;
    return `${JSON.stringify(k)}:{\n${Object.entries(v).map(([i, r]) => JSON.stringify(i) + ':' + JSON.stringify(r)).join(',\n')}\n}`;
  });
  return '{\n' + parts.join(',\n') + '\n}\n';
};
function touch(bump = true) { dirty = true; version++; if (bump) rev++; }
const all = c => Object.values(db[c]);
const own = (c, id) => (typeof id === 'string' && Object.prototype.hasOwnProperty.call(db[c], id) ? db[c][id] : null);
const need = (c, id) => own(c, id) || bad('پیدا نشد', 404);

/* ---------- فایل‌ها ---------- */
async function saveFile(body, size, mime, kind, owner) {
  const id = hex(20);
  const ref = await store.putFile(id, body, size);
  db.files[id] = { id, ref, mime, size, kind, owner, ts: now() };
  touch(false);
  return id;
}
function removeFile(id) {
  const f = id && own('files', id);
  if (!f) return;
  delete db.files[id]; touch(false);
  store.deleteFile(f.ref).catch(e => console.error('[delete]', e.message));
}
const mediaId = url => /^\/api\/media\/([a-f0-9]{40})$/.exec(url || '')?.[1];
/* تصویر data: به فایل جدا تبدیل می‌شود؛ هر مقدار دیگری رد می‌شود (جلوگیری از XSS) */
async function image(value, user, old = '') {
  if (value === undefined || value === old) return old;
  if (!value) return '';
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!m) bad('تصویر نامعتبر است');
  const data = Buffer.from(m[2], 'base64');
  if (data.length > 2 * 1048576) bad('تصویر خیلی بزرگ است');
  const id = await saveFile(data, data.length, m[1], 'image', user.id);
  if (mediaId(old)) removeFile(mediaId(old));
  return '/api/media/' + id;
}
function removeVideo(v) {
  v.status = 'removed';
  removeFile(v.fileId); removeFile(v.captionsId); removeFile(mediaId(v.thumb));
  v.fileId = v.captionsId = null; v.playbackUrl = v.captionsUrl = null; v.thumb = '';
}

/* ---------- کاربران و نشست‌ها ---------- */
const guests = new Map();          /* مهمان‌ها فقط در حافظه‌اند */
const guestSessions = new Map();
const getUser = id => own('users', id) || guests.get(id) || null;
const statusOf = u => u.status === 'banned' ? 'banned'
  : u.status === 'suspended' && u.suspension && (!u.suspension.until || u.suspension.until > now()) ? 'suspended' : 'active';
const isAdmin = u => u.role === 'owner' || u.role === 'admin';
const hasPerm = (u, p) => u.role === 'owner' || (u.role === 'admin' && (u.adminPerms || []).includes(p));
const proActive = u => !!u.pro && u.pro.status === 'active' && (u.pro.endsAt == null || u.pro.endsAt > now());
const channelOf = id => all('channels').find(c => c.owner === id && !c.deleted) || null;
const hasOwner = () => all('users').some(u => u.role === 'owner');

function createGuest() {
  if (guests.size >= 2000) { const k = guests.keys().next().value; guests.delete(k); for (const [t, s] of guestSessions) if (s.user === k) guestSessions.delete(t); }
  const u = { id: uid(), username: 'guest_' + hex(3), name: 'مهمان ' + crypto.randomInt(1000, 9999), role: 'guest', guest: true, createdAt: now(), lastSeen: now(), prefs: {}, pro: null, verified: false, status: 'active' };
  guests.set(u.id, u); ephDirty = true;
  return u;
}
function createSession(u, req) {
  const token = hex(32);
  const ua = req.headers['user-agent'] || '';
  const device = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'macOS' : 'Web';
  const s = { id: uid(), user: u.id, device, ts: now() };
  if (u.role === 'guest') { guestSessions.set(sha(token), s); ephDirty = true; }
  else {
    const mine = all('sessions').filter(x => x.user === u.id).sort((a, b) => a.ts - b.ts);
    for (const x of mine.slice(0, Math.max(0, mine.length - 7))) delete db.sessions[x.key];
    s.key = sha(token); db.sessions[s.key] = s; touch(false);
  }
  return token;
}
function endSessions(userId, exceptKey) {
  for (const [k, s] of Object.entries(db.sessions)) if (s.user === userId && k !== exceptKey) delete db.sessions[k];
  for (const [k, s] of guestSessions) if (s.user === userId && k !== exceptKey) guestSessions.delete(k);
  ephDirty = true; touch(false);
}
const online = new Map();          /* userId -> زمان آخرین درخواست */
function authToken(token) {
  if (!token) return null;
  const key = sha(token);
  const s = own('sessions', key) || guestSessions.get(key);
  const u = s && getUser(s.user);
  if (!u) return null;
  online.set(u.id, now());
  return { user: u, key };
}
function selfUser(u, key) {
  const { pass, loginFails, lockedUntil, ...pub } = u;
  pub.pro = u.pro ? { ...u.pro, active: proActive(u) } : null;
  pub.sessions = all('sessions').filter(s => s.user === u.id).map(s => ({ id: s.id, device: s.device, ts: s.ts, lastUsed: s.ts, current: s.key === key }));
  return pub;
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, avatar: u.avatar || '', role: u.role === 'owner' ? 'owner' : 'user', verified: !!u.verified, pro: proActive(u) ? { status: 'active', active: true, endsAt: null } : null, createdAt: u.createdAt, status: 'active', bio: u.bio || '' });
const authReply = (u, req) => { const token = createSession(u, req); return { token, user: selfUser(u, sha(token)), channel: channelOf(u.id), needOwner: !hasOwner() }; };

function notify(userId, type, text, entity) {
  if (!own('users', userId)) return;
  const id = uid();
  db.notifs[id] = { id, user: userId, type, text, entity: entity || null, ts: now(), read: false };
  const mine = all('notifs').filter(n => n.user === userId).sort((a, b) => b.ts - a.ts);
  for (const n of mine.slice(80)) delete db.notifs[n.id];
  touch();
}
function audit(actor, action, entity, details) {
  const id = uid();
  db.audit[id] = { id, at: now(), actor: { id: actor.id, name: actor.name, username: actor.username, role: actor.role }, action, entity: entity || null, details: details || {} };
  const keys = Object.keys(db.audit);
  if (keys.length > 500) delete db.audit[keys[0]];
  touch(false);
}

/* محدودیت نرخ ساده در حافظه */
const hits = new Map();
function rate(key, max, ms) {
  const list = (hits.get(key) || []).filter(t => now() - t < ms);
  if (list.length >= max) bad('درخواست‌ها زیاد است؛ کمی بعد دوباره امتحان کنید', 429);
  list.push(now()); hits.set(key, list);
}
const ipOf = req => req.headers['cf-connecting-ip'] || 'local';

/* ---------- لایو ---------- */
const rooms = new Map();           /* liveId -> Set<{ws,user,last}> */
const viewers = id => new Set([...(rooms.get(id) || [])].map(c => c.user.id)).size;
const broadcast = (id, msg) => { for (const c of rooms.get(id) || []) c.ws.send(JSON.stringify(msg)); };
function endLive(l) {
  if (l.status === 'ended') return;
  l.status = 'ended'; l.endedAt = now(); touch();
  broadcast(l.id, { t: 'state' });
}
const liveView = (l, me) => ({ ...l, viewers: viewers(l.id), streamKey: me && me.id === l.host ? l.streamKey : '' });

/* ---------- دیده‌شدن محتوا ---------- */
const canSee = (v, u) => v.status !== 'removed' && (v.owner === u.id || isAdmin(u) || (v.status === 'ready' && v.privacy !== 'private'));
function sync(u, key) {
  const admin = isAdmin(u);
  const videos = all('videos').filter(v => canSee(v, u));
  const vset = new Set(videos.map(v => v.id));
  const channels = all('channels');
  const lives = all('lives').filter(l => l.status !== 'idle' || l.host === u.id || admin).map(l => liveView(l, u));
  const liveIds = new Set(lives.filter(l => l.status === 'live').map(l => l.id));
  const comments = all('comments').filter(c => vset.has(c.video));
  const social = all('social').filter(s => s.user === u.id);
  const ids = new Set([u.id, ...channels.map(c => c.owner), ...comments.map(c => c.user)]);
  const users = (hasPerm(u, 'usersView')
    ? all('users').map(x => selfUser(x, null))
    : [...ids].map(getUser).filter(Boolean).map(publicUser)).filter(x => x.id !== u.id);
  users.push(selfUser(u, key));
  const settings = { ...db.settings };
  if (u.role !== 'owner') delete settings.mailWebhook;
  return {
    rev, settings, needOwner: !hasOwner(),
    me: { user: selfUser(u, key), channel: channelOf(u.id), unread: all('notifs').filter(n => n.user === u.id && !n.read).length },
    users, channels, videos, comments, social, lives,
    views: all('views').filter(x => x.user === u.id),
    playlists: all('playlists').filter(p => p.owner === u.id),
    notifs: all('notifs').filter(n => n.user === u.id),
    liveMsgs: all('liveMsgs').filter(m => liveIds.has(m.live) && !m.deleted),
    payments: all('payments').filter(p => p.user === u.id || hasPerm(u, 'pro')),
    copyright: all('copyright').filter(r => hasPerm(u, 'copyright') || r.reporter === u.id || own('channels', r.channelId)?.owner === u.id),
    reports: hasPerm(u, 'content') ? all('reports') : [],
    audit: u.role === 'owner' ? all('audit') : [],
  };
}

/* ---------- مسیرها ---------- */
const routes = [];
/* level: none | any (هر نشست، حتی مسدود) | user (فعال) | member (غیرمهمان) */
const on = (method, pattern, level, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([\\w:-]+)') + '$'), level, fn });

on('GET', '/health', 'none', () => ({ vyora: 1, needOwner: !hasOwner(), claimCode: !hasOwner(), storage: store instanceof GitHubStore ? 'github' : 'cloudflare', runtime: 'cloudflare', saved: !pending, error: lastSaveError || null }));
on('POST', '/guest', 'none', ({ req }) => { rate('guest:' + ipOf(req), 60, 3600000); return authReply(createGuest(), req); });
on('GET', '/me', 'any', ({ u, key }) => ({ user: selfUser(u, key), channel: channelOf(u.id), unread: all('notifs').filter(n => n.user === u.id && !n.read).length, needOwner: !hasOwner() }));
on('GET', '/sync', 'user', ({ u, key }) => sync(u, key));
on('POST', '/logout', 'any', ({ key }) => { delete db.sessions[key]; guestSessions.delete(key); ephDirty = true; touch(false); });
on('POST', '/sessions/end', 'member', ({ u, key }) => endSessions(u.id, key));

async function newAccount(b, role) {
  const email = str(b.email, 120).toLowerCase(), username = str(b.username, 20).toLowerCase(), name = str(b.name, 40) || username;
  if (!isEmail(email)) bad('ایمیل نامعتبر است');
  if (!validUsername(username)) bad('نام کاربری: ۳ تا ۲۰ حرف انگلیسی، عدد یا _');
  if (!passOk(b.password)) bad('رمز حداقل ۸ نویسه، شامل حرف و عدد');
  const pass = await hashPass(b.password);
  if (all('users').some(x => x.email === email)) bad('این ایمیل قبلاً ثبت شده');
  if (all('users').some(x => x.username === username)) bad('این نام کاربری گرفته شده');
  const u = { id: uid(), email, username, name, role, pass, verified: role === 'owner', createdAt: now(), lastSeen: now(), prefs: {}, pro: null, status: 'active', bio: '', avatar: '' };
  db.users[u.id] = u; touch();
  return u;
}
/* داده‌های مهمان به حساب جدید منتقل می‌شود */
function adoptGuest(g, u) {
  if (g?.role !== 'guest') return;
  for (const c of ['views']) for (const [k, r] of Object.entries(db[c])) if (r.user === g.id) { delete db[c][k]; r.user = u.id; r.id = u.id + '|' + r.video; db[c][r.id] = r; }
  guests.delete(g.id); ephDirty = true;
}
on('POST', '/register', 'user', async ({ u, body, req }) => {
  if (!db.settings.registrationOpen) bad('ثبت‌نام بسته است', 403);
  rate('reg:' + ipOf(req), 10, 3600000);
  const n = await newAccount(body, 'user');
  adoptGuest(u, n);
  return authReply(n, req);
});
on('POST', '/login', 'none', async ({ body, req }) => {
  const id = str(body.id, 120).toLowerCase();
  rate('login-ip:' + ipOf(req), 30, 900000);
  const u = all('users').find(x => x.username === id || x.email === id);
  if (u?.lockedUntil > now()) bad('حساب موقتاً قفل است؛ چند دقیقه دیگر امتحان کنید', 429);
  if (!u || !await verifyPass(body.password, u.pass)) {
    if (u) { u.loginFails = (u.loginFails || 0) + 1; if (u.loginFails >= 5) { u.lockedUntil = now() + 15 * 60000; u.loginFails = 0; } touch(false); }
    bad('نام کاربری یا رمز اشتباه است');
  }
  u.loginFails = 0; u.lockedUntil = 0;
  return authReply(u, req);
});
/* ورود و بازیابی با ایمیل فقط وقتی MAIL_WEBHOOK تنظیم شده باشد؛ کد هرگز به مرورگر برنمی‌گردد */
const otps = new Map();
on('POST', '/otp', 'none', async ({ body, req }) => {
  if (!ENV.MAIL_WEBHOOK) bad('ارسال ایمیل روی سرور فعال نیست؛ برای بازیابی رمز به مدیر پیام دهید');
  const email = str(body.email, 120).toLowerCase(), purpose = body.purpose === 'reset' ? 'reset' : 'login';
  rate('otp:' + email, 5, 3600000); rate('otp-ip:' + ipOf(req), 10, 3600000);
  if (all('users').some(x => x.email === email)) {
    const code = String(crypto.randomInt(100000, 1000000));
    ephDirty = true; otps.set(purpose + email, { hash: sha(code), exp: now() + 600000, tries: 0 });
    const r = await fetch(ENV.MAIL_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: email, subject: 'کد VYORA', body: 'کد شما: ' + code }) });
    if (!r.ok) bad('ارسال ایمیل ناموفق بود', 502);
  }
  return {};
});
function useOtp(purpose, body) {
  const email = str(body.email, 120).toLowerCase(), o = otps.get(purpose + email);
  if (!o || o.exp < now() || o.tries >= 5) bad('کد منقضی شده است');
  o.tries++; ephDirty = true;
  if (sha(str(body.code, 10)) !== o.hash) bad('کد اشتباه است');
  otps.delete(purpose + email);
  return all('users').find(x => x.email === email) || bad('پیدا نشد', 404);
}
on('POST', '/login/otp', 'none', ({ body, req }) => authReply(useOtp('login', body), req));
on('POST', '/reset', 'none', async ({ body }) => {
  if (!passOk(body.password)) bad('رمز حداقل ۸ نویسه، شامل حرف و عدد');
  const u = useOtp('reset', body);
  u.pass = await hashPass(body.password); endSessions(u.id); touch(false);
});

on('POST', '/owner/claim', 'user', async ({ u, key, body, req }) => {
  if (hasOwner()) bad('مالک قبلاً تعیین شده', 403);
  rate('claim:' + ipOf(req), 8, 3600000);
  if (!ENV.OWNER_CLAIM_CODE) bad('متغیر OWNER_CLAIM_CODE روی سرور تنظیم نشده', 403);
  if (sha(str(body.code, 200)) !== sha(ENV.OWNER_CLAIM_CODE)) bad('کد مالکیت اشتباه است', 403);
  let owner = u;
  if (body.email) owner = await newAccount(body, 'owner');
  else if (u.role === 'guest') bad('اول حساب بسازید');
  if (hasOwner() && owner.role !== 'owner') bad('مالک قبلاً تعیین شده', 403);
  owner.role = 'owner'; owner.verified = true;
  if (!all('channels').some(c => c.isSystem && !c.deleted)) {
    const id = uid();
    db.channels[id] = { id, owner: owner.id, name: 'VYORA', handle: 'vyora', about: 'کانال رسمی', avatar: '', banner: '', subs: 0, verified: true, isSystem: true, createdAt: now(), deleted: false };
  }
  audit(owner, 'owner.claim', owner.id); touch();
  return authReply(owner, req);
});

on('POST', '/profile', 'user', async ({ u, key, body }) => {
  const username = str(body.username, 20).toLowerCase(), name = str(body.name, 40);
  if (u.role === 'guest') bad('اول حساب بسازید', 403);
  if (!name || !validUsername(username)) bad('نام یا نام کاربری نامعتبر');
  const avatar = await image(body.avatar, u, u.avatar);
  if (all('users').some(x => x.id !== u.id && x.username === username)) bad('این نام کاربری گرفته شده');
  Object.assign(u, { name, username, bio: str(body.bio, 200), avatar }); touch();
  return { user: selfUser(u, key), channel: channelOf(u.id) };
});
on('POST', '/prefs', 'user', ({ u, body }) => { u.prefs = { autoplayNext: body.autoplayNext !== false }; if (u.role !== 'guest') touch(false); });
on('POST', '/password', 'member', async ({ u, key, body }) => {
  if (!await verifyPass(body.old, u.pass)) bad('رمز فعلی اشتباه است');
  if (!passOk(body.password)) bad('رمز حداقل ۸ نویسه، شامل حرف و عدد');
  u.pass = await hashPass(body.password); endSessions(u.id, key);
});
function deleteUser(x) {
  for (const c of all('channels')) if (c.owner === x.id) c.deleted = true;
  for (const v of all('videos')) if (v.owner === x.id) removeVideo(v);
  for (const l of all('lives')) if (l.host === x.id) endLive(l);
  endSessions(x.id); removeFile(mediaId(x.avatar));
  delete db.users[x.id]; touch();
}
on('POST', '/account/delete', 'member', ({ u }) => { if (u.role === 'owner') bad('حساب مالک حذف نمی‌شود', 403); deleteUser(u); });
on('POST', '/appeal', 'any', ({ u, body }) => {
  if (statusOf(u) === 'active' || !u.suspension || u.suspension.appeal) bad('امکان اعتراض نیست');
  u.suspension.appeal = { text: str(body.text, 800), ts: now(), status: 'pending' }; touch();
});

/* آپلود: بدنه درخواست مستقیم به Release گیت‌هاب استریم می‌شود */
let uploading = 0;
on('POST', '/upload', 'member', async ({ u, req, query, raw }) => {
  rate('upload:' + u.id, 30, 3600000);
  if (uploading >= 3) bad('سرور مشغول آپلود است؛ کمی بعد امتحان کنید', 429);
  const kind = query.get('kind') === 'caption' ? 'caption' : 'media';
  const size = +req.headers['content-length'] || 0;
  if (!size || !raw.body) bad('آپلود ناقص است');
  if (size > MAX_UPLOAD_MB * 1048576) bad('حجم فایل بیشتر از حد مجاز است', 413);
  uploading++;
  try {
    if (kind === 'caption') {
      if (size > 1048576) bad('زیرنویس خیلی بزرگ است');
      let text = (await raw.text()).replace(/^\uFEFF/, '').replace(/\r/g, '');
      if (!text.startsWith('WEBVTT')) text = 'WEBVTT\n\n' + text.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
      const data = Buffer.from(text);
      return { id: await saveFile(data, data.length, 'text/vtt', kind, u.id) };
    }
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!/^video\/[\w.+-]+$/.test(mime)) bad('فقط فایل ویدیو');
    return { id: await saveFile(raw.body, size, mime, kind, u.id) };
  } finally { uploading--; }
});

/* کانال */
function makeChannel(u, b) {
  const handle = str(b.handle, 20).toLowerCase().replace(/^@/, '') || 'ch' + hex(3);
  if (!/^[a-z0-9_]{2,20}$/.test(handle)) bad('شناسه کانال: فقط حرف انگلیسی، عدد و _');
  if (all('channels').some(c => c.handle === handle && !c.deleted)) bad('این شناسه گرفته شده');
  if (u.role !== 'owner' && all('channels').filter(c => c.owner === u.id && !c.deleted).length >= db.settings.limits.channelLimit) bad('به سقف تعداد کانال رسیده‌اید');
  const id = uid();
  const c = db.channels[id] = { id, owner: u.id, name: str(b.name, 50) || u.name, handle, about: str(b.about, 500), avatar: '', banner: '', subs: 0, verified: false, isSystem: false, createdAt: now(), deleted: false };
  touch();
  return c;
}
on('POST', '/channel', 'member', async ({ u, body }) => {
  let c = body.id ? need('channels', body.id) : null;
  if (c && c.owner !== u.id && u.role !== 'owner') bad('دسترسی ندارید', 403);
  if (!c) c = makeChannel(u, body);
  else {
    const handle = str(body.handle, 20).toLowerCase() || c.handle;
    if (handle !== c.handle && (!/^[a-z0-9_]{2,20}$/.test(handle) || all('channels').some(x => x.handle === handle && !x.deleted))) bad('این شناسه قابل استفاده نیست');
    Object.assign(c, { name: str(body.name, 50) || c.name, handle, about: str(body.about, 500) });
  }
  c.avatar = await image(body.avatar, u, c.avatar); c.banner = await image(body.banner, u, c.banner); touch();
  return { channel: c };
});
function deleteChannel(c) {
  c.deleted = true;
  for (const v of all('videos')) if (v.channelId === c.id) removeVideo(v);
  touch();
}
on('POST', '/channel/delete', 'member', ({ u, body }) => {
  const c = need('channels', body.id);
  if (c.owner !== u.id) bad('دسترسی ندارید', 403);
  deleteChannel(c);
});

/* ویدیو */
const redStrike = chId => all('copyright').some(r => r.channelId === chId && r.strike?.level === 'red' && r.strikeExpires > now());
const tagsOf = t => (Array.isArray(t) ? t : []).map(x => str(x, 40)).filter(Boolean).slice(0, 15);
const catOf = c => db.settings.cats.some(x => x.id === c) ? c : db.settings.cats[0]?.id || 'film';
const privacyOf = p => ['public', 'unlisted', 'private'].includes(p) ? p : 'public';
on('POST', '/video', 'member', async ({ u, body }) => {
  const ch = channelOf(u.id) || makeChannel(u, { name: u.name });
  if (redStrike(ch.id)) bad('آپلود این کانال محدود شده است', 403);
  const file = need('files', body.blobId);
  if (file.owner !== u.id || file.kind !== 'media' || all('videos').some(v => v.fileId === file.id)) bad('فایل نامعتبر');
  const cap = body.captionsId ? own('files', body.captionsId) : null;
  const title = str(body.title, 100);
  if (!title) bad('عنوان لازم است');
  const hash = str(body.hash, 64);
  if (hash && all('videos').some(v => v.channelId === ch.id && v.hash === hash && v.status === 'ready')) { removeFile(file.id); bad('این ویدیو قبلاً آپلود شده'); }
  const thumb = await image(body.thumb, u);
  const id = uid();
  db.videos[id] = {
    id, channelId: ch.id, owner: u.id, type: body.type === 'short' ? 'short' : 'video', title, desc: str(body.desc, 4000), cat: catOf(body.cat),
    tags: tagsOf(body.tags), privacy: privacyOf(body.privacy), kids: !!body.kids, commentsOn: body.commentsOn !== false, status: 'ready',
    thumb, duration: num(body.duration, 0, 86400), size: file.size, hash, views: 0, likes: 0, dislikes: 0, commentCount: 0,
    createdAt: now(), publishedAt: now(), fileId: file.id, playbackUrl: '/api/media/' + file.id,
    captionsId: cap?.owner === u.id && cap.kind === 'caption' ? cap.id : null,
    captionsUrl: cap?.owner === u.id && cap.kind === 'caption' ? '/api/media/' + cap.id : null,
  };
  if (db.videos[id].privacy === 'public')
    for (const s of all('social')) if (s.kind === 'sub' && s.target === ch.id && s.notify && s.user !== u.id) notify(s.user, 'publish', `${ch.name} ویدیوی تازه منتشر کرد`, { video: id, channel: ch.id });
  audit(u, 'video.publish', id, { title }); touch();
  return { id };
});
const myVideo = (u, id) => { const v = need('videos', id); if (v.owner !== u.id && !hasPerm(u, 'content')) bad('دسترسی ندارید', 403); if (v.status === 'removed') bad('حذف شده', 404); return v; };
on('POST', '/video/edit', 'member', async ({ u, body }) => {
  const v = myVideo(u, body.id);
  Object.assign(v, { title: str(body.title, 100) || v.title, desc: str(body.desc, 4000), cat: catOf(body.cat), privacy: privacyOf(body.privacy), tags: tagsOf(body.tags), commentsOn: body.commentsOn !== false });
  v.thumb = await image(body.thumb, u, v.thumb); touch();
});
on('POST', '/video/delete', 'member', ({ u, body }) => { removeVideo(myVideo(u, body.id)); audit(u, 'video.remove', body.id); touch(); });
const seen = new Set();
on('POST', '/view', 'user', ({ u, body }) => {
  const v = need('videos', body.id);
  if (seen.size > 100000) seen.clear();
  if (canSee(v, u) && !seen.has(u.id + v.id)) { seen.add(u.id + v.id); v.views++; touch(false); }
});
on('POST', '/progress', 'user', ({ u, body }) => {
  const v = need('videos', body.video), id = u.id + '|' + v.id;
  if (u.role === 'guest') return;
  const pos = Math.max(0, +body.pos || 0), secs = Math.max(0, +body.secs || 0);
  db.views[id] = { id, user: u.id, video: v.id, pos, secs, ts: now(), done: pos >= Math.max(5, secs * 0.95) }; touch(false);
});
on('POST', '/history/clear', 'member', ({ u }) => { for (const [k, r] of Object.entries(db.views)) if (r.user === u.id) delete db.views[k]; touch(); });

/* تعامل‌ها */
function toggle(kind, u, target, scope) {
  const id = `${kind}:${u.id}:${target}`;
  if (db.social[id]) { delete db.social[id]; return false; }
  db.social[id] = { id, kind, user: u.id, target, scope, ts: now() };
  return true;
}
on('POST', '/social', 'member', ({ u, body }) => {
  const kind = ['like', 'dislike', 'hide'].includes(body.kind) ? body.kind : bad('نوع نامعتبر');
  const v = need('videos', body.target);
  if (!canSee(v, u)) bad('پیدا نشد', 404);
  const added = toggle(kind, u, v.id, 'video');
  if (added && kind !== 'hide') delete db.social[`${kind === 'like' ? 'dislike' : 'like'}:${u.id}:${v.id}`];
  v.likes = all('social').filter(s => s.kind === 'like' && s.target === v.id).length;
  v.dislikes = all('social').filter(s => s.kind === 'dislike' && s.target === v.id).length;
  if (added && kind === 'like' && v.owner !== u.id) notify(v.owner, 'like', `${u.name} ویدیوی شما را پسندید`, { video: v.id });
  touch();
  return { added, likes: v.likes, dislikes: v.dislikes };
});
on('POST', '/sub', 'member', ({ u, body }) => {
  const c = need('channels', body.channel);
  const added = toggle('sub', u, c.id, 'channel');
  if (added) { db.social[`sub:${u.id}:${c.id}`].notify = true; if (c.owner !== u.id) notify(c.owner, 'follower', `${u.name} کانال شما را دنبال کرد`, { channel: c.id }); }
  c.subs = all('social').filter(s => s.kind === 'sub' && s.target === c.id).length; touch();
  return { added };
});
on('POST', '/sub/bell', 'member', ({ u, body }) => {
  const s = need('social', `sub:${u.id}:${body.channel}`);
  s.notify = !s.notify; touch();
});

/* نظرها */
const recount = v => { v.commentCount = all('comments').filter(c => c.video === v.id).length; };
on('POST', '/comment', 'member', ({ u, body }) => {
  const v = need('videos', body.video);
  if (!canSee(v, u) || v.commentsOn === false) bad('نظرها بسته است', 403);
  rate('comment:' + u.id, db.settings.limits.commentPerMin || 5, 60000);
  const text = str(body.text, 1500) || bad('متن خالی است');
  const parent = body.parent ? need('comments', body.parent) : null;
  if (parent && parent.video !== v.id) bad('نامعتبر');
  const id = uid();
  db.comments[id] = { id, video: v.id, user: u.id, name: u.name, parent: parent ? parent.parent || parent.id : null, text, ts: now(), likes: 0 };
  recount(v);
  const to = parent ? parent.user : v.owner;
  if (to !== u.id) notify(to, parent ? 'reply' : 'comment', parent ? `${u.name} به نظر شما پاسخ داد` : `${u.name} نظر داد`, { video: v.id });
  touch();
});
on('POST', '/comment/like', 'member', ({ u, body }) => {
  const c = need('comments', body.id);
  toggle('like', u, c.id, 'comment');
  c.likes = all('social').filter(s => s.kind === 'like' && s.target === c.id).length; touch();
});
on('POST', '/comment/del', 'member', ({ u, body }) => {
  const c = need('comments', body.id), v = own('videos', c.video);
  if (c.user !== u.id && v?.owner !== u.id && !hasPerm(u, 'content')) bad('دسترسی ندارید', 403);
  for (const k of all('comments')) if (k.parent === c.id) delete db.comments[k.id];
  delete db.comments[c.id];
  if (v) recount(v);
  touch();
});
on('POST', '/notifs/read', 'user', ({ u, body }) => { for (const n of all('notifs')) if (n.user === u.id && (!body.id || n.id === body.id)) n.read = true; touch(); });

/* پلی‌لیست */
on('POST', '/playlist', 'member', ({ u, body }) => {
  if (all('playlists').filter(p => p.owner === u.id).length >= 100) bad('تعداد پلی‌لیست زیاد است');
  const id = uid();
  const p = db.playlists[id] = { id, owner: u.id, title: str(body.title, 60) || 'پلی‌لیست', items: [], createdAt: now(), system: false };
  touch();
  return { playlist: p };
});
on('POST', '/playlist/add', 'member', ({ u, body }) => {
  const p = need('playlists', body.id), v = need('videos', body.video);
  if (p.owner !== u.id) bad('دسترسی ندارید', 403);
  if (!p.items.includes(v.id) && p.items.length < 500) p.items.unshift(v.id);
  touch();
});
on('POST', '/playlist/wl', 'member', ({ u, body }) => {
  const v = need('videos', body.video), id = 'wl:' + u.id;
  const p = db.playlists[id] || (db.playlists[id] = { id, owner: u.id, title: 'بعداً تماشا کنم', items: [], createdAt: now(), system: true });
  const added = !p.items.includes(v.id);
  p.items = added ? [v.id, ...p.items].slice(0, 500) : p.items.filter(x => x !== v.id);
  touch();
  return { added };
});

/* گزارش، کپی‌رایت، پرداخت */
on('POST', '/report', 'member', ({ u, body }) => {
  rate('report:' + u.id, 20, 3600000);
  const id = uid();
  db.reports[id] = { id, targetType: str(body.targetType, 20), targetId: str(body.targetId, 80), reason: str(body.reason, 80), detail: str(body.detail, 1000), reporter: u.id, ts: now(), status: 'open' };
  touch();
});
on('POST', '/copyright', 'member', ({ u, body }) => {
  rate('claim-cp:' + u.id, 10, 3600000);
  const v = need('videos', body.video), id = uid();
  db.copyright[id] = { id, video: v.id, channelId: v.channelId, claimant: str(body.claimant, 80), desc: str(body.desc, 1000), evidence: null, reporter: u.id, ts: now(), status: 'open', level: null, decision: null, decidedBy: null, appeal: null };
  notify(v.owner, 'copyright', 'روی ویدیوی شما ادعای کپی‌رایت ثبت شد', { video: v.id }); touch();
});
on('POST', '/copyright/appeal', 'member', ({ u, body }) => {
  const r = need('copyright', body.id);
  if (own('channels', r.channelId)?.owner !== u.id || r.appeal) bad('امکان اعتراض نیست', 403);
  r.appeal = { text: str(body.text, 1000), ts: now(), status: 'pending' }; touch();
});
const PLANS = { m1: [1, 99000], m3: [3, 249000], m6: [6, 449000], m12: [12, 799000] };
on('POST', '/payment', 'member', ({ u, body }) => {
  const plan = PLANS[body.plan] || bad('طرح نامعتبر');
  if (all('payments').some(p => p.user === u.id && p.status === 'pending')) bad('یک درخواست در انتظار دارید');
  const id = uid();
  db.payments[id] = { id, user: u.id, plan: body.plan, amount: plan[1], ref: str(body.ref, 60) || bad('شماره پیگیری لازم است'), ts: now(), status: 'pending' };
  touch();
});
const grantPro = (x, plan, months) => { x.pro = { status: 'active', plan, startsAt: now(), endsAt: months ? now() + months * 30 * 86400000 : null }; notify(x.id, 'pro', 'اشتراک PRO فعال شد'); };

/* لایو */
const myLive = (u, id) => { const l = need('lives', id); if (l.host !== u.id && !hasPerm(u, 'content')) bad('دسترسی ندارید', 403); return l; };
const cleanUrl = s => { const v = str(s, 500); if (v && !/^https?:\/\/[^\s"'<>]+$/.test(v)) bad('نشانی باید با http یا https شروع شود'); return v; };
on('POST', '/live', 'member', async ({ u, body }) => {
  const ch = channelOf(u.id) || makeChannel(u, { name: u.name });
  const title = str(body.title, 100) || bad('عنوان لازم است');
  const cover = await image(body.cover, u);
  const id = uid();
  db.lives[id] = { id, channelId: ch.id, host: u.id, title, desc: str(body.desc, 500), cat: catOf(body.cat), access: body.access === 'unlisted' ? 'unlisted' : 'public', cover, status: 'idle', streamKey: 'vyr_' + hex(16), startedAt: null, endedAt: null, limitMin: proActive(u) || u.role === 'owner' ? null : db.settings.limits.liveMaxMinUser, peak: 0, banned: [], mode: 'source', sourceUrl: '', createdAt: now() };
  touch();
  return { id };
});
on('GET', '/live/:id/messages', 'user', ({ params }) => ({ msgs: all('liveMsgs').filter(m => m.live === params[0] && !m.deleted).sort((a, b) => a.ts - b.ts).slice(-120) }));
on('POST', '/live/:id/start', 'member', ({ u, params }) => {
  const l = myLive(u, params[0]);
  if (l.status === 'live') return;
  if (l.status === 'ended') bad('این لایو تمام شده است');
  l.status = 'live'; l.startedAt = now(); touch(); broadcast(l.id, { t: 'state' });
  const ch = own('channels', l.channelId);
  for (const s of all('social')) if (s.kind === 'sub' && s.target === l.channelId && s.notify && s.user !== u.id) notify(s.user, 'live', `${ch?.name} پخش زنده را شروع کرد`, { channel: l.channelId });
});
on('POST', '/live/:id/end', 'member', ({ u, params }) => endLive(myLive(u, params[0])));
on('POST', '/live/:id/source', 'member', ({ u, params, body }) => { const l = myLive(u, params[0]); l.sourceUrl = cleanUrl(body.url); touch(); broadcast(l.id, { t: 'state' }); });
on('POST', '/live/:id/rotate', 'member', ({ u, params }) => { const l = myLive(u, params[0]); l.streamKey = 'vyr_' + hex(16); touch(); return { key: l.streamKey }; });
on('POST', '/live/:id/moderate', 'member', ({ u, params, body }) => {
  const l = myLive(u, params[0]), m = need('liveMsgs', body.msg);
  if (m.live !== l.id) bad('نامعتبر');
  if (body.ban) { if (!l.banned.includes(m.user)) l.banned.push(m.user); } else m.deleted = true;
  touch(); broadcast(l.id, { t: 'state' });
});

/* پنل مدیریت */
const needPerm = (u, p) => { if (!hasPerm(u, p)) bad('دسترسی ندارید', 403); };
const needOwnerRole = u => { if (u.role !== 'owner') bad('فقط مالک', 403); };
const PERMS = ['usersView', 'usersLimit', 'content', 'copyright', 'badges', 'pro'];
function target(u, id) {
  const x = need('users', id);
  if (x.role === 'owner' || (x.role === 'admin' && u.role !== 'owner')) bad('روی این حساب دسترسی ندارید', 403);
  return x;
}
const ADMIN = {
  stats(u) {
    if (!isAdmin(u)) bad('دسترسی ندارید', 403);
    const day = now() - 86400000, users = all('users');
    return { users: users.length, online: [...online.values()].filter(t => now() - t < 60000).length, newToday: users.filter(x => x.createdAt > day).length, videos: all('videos').filter(v => v.status === 'ready').length, uploadsToday: all('videos').filter(v => v.createdAt > day).length, lives: all('lives').filter(l => l.status === 'live').length, pro: users.filter(proActive).length, openReports: all('reports').filter(r => r.status === 'open').length + all('copyright').filter(r => r.status === 'open').length, comments: all('comments').length };
  },
  'video.block'(u, b) { needPerm(u, 'content'); need('videos', b.id).status = 'blocked'; },
  'video.unblock'(u, b) { needPerm(u, 'content'); const v = need('videos', b.id); if (v.status === 'blocked') v.status = 'ready'; },
  'video.remove'(u, b) { needPerm(u, 'content'); removeVideo(need('videos', b.id)); },
  'channel.verify'(u, b) { needPerm(u, 'badges'); need('channels', b.id).verified = !!b.value; },
  'channel.delete'(u, b) { needPerm(u, 'content'); const c = need('channels', b.id); if (c.isSystem) needOwnerRole(u); deleteChannel(c); },
  'live.end'(u, b) { needPerm(u, 'content'); endLive(need('lives', b.id)); },
  'report.resolve'(u, b) { needPerm(u, 'content'); need('reports', b.id).status = 'resolved'; },
  'report.dismiss'(u, b) { needPerm(u, 'content'); need('reports', b.id).status = 'dismissed'; },
  'copyright.update'(u, b) {
    needPerm(u, 'copyright'); const r = need('copyright', b.id);
    if (['open', 'reviewing', 'resolved'].includes(b.status)) r.status = b.status;
    if (b.decision === 'dismissed') Object.assign(r, { level: null, decision: 'dismissed', decidedBy: u.id });
  },
  'copyright.decide'(u, b) {
    needPerm(u, 'copyright'); const r = need('copyright', b.id);
    const level = ['green', 'yellow', 'red'].includes(b.level) ? b.level : bad('سطح نامعتبر');
    Object.assign(r, { status: 'resolved', level, decision: str(b.decision, 20), decidedBy: u.id, strike: { level, ts: now() }, strikeExpires: now() + 90 * 86400000 });
    const v = own('videos', r.video);
    if (v) { notify(v.owner, 'copyright', 'درباره ادعای کپی‌رایت تصمیم گرفته شد', { video: v.id }); if (b.decision === 'remove') removeVideo(v); }
  },
  'copyright.appeal'(u, b) {
    needPerm(u, 'copyright'); const r = need('copyright', b.id);
    if (!r.appeal) bad('اعتراضی نیست');
    r.appeal.status = b.accept ? 'accepted' : 'rejected';
    if (b.accept) { r.strike = null; r.strikeExpires = null; }
  },
  'user.appeal'(u, b) {
    needPerm(u, 'usersLimit'); const x = target(u, b.id);
    if (!x.suspension?.appeal) bad('اعتراضی نیست');
    if (b.accept) { x.status = 'active'; x.suspension = null; notify(x.id, 'account', 'تعلیق برداشته شد'); }
    else { x.suspension.appeal.status = 'rejected'; }
  },
  'user.lift'(u, b) { needPerm(u, 'usersLimit'); const x = target(u, b.id); x.status = 'active'; x.suspension = null; },
  'user.suspend'(u, b) {
    needPerm(u, 'usersLimit'); const x = target(u, b.id), minutes = num(b.minutes, 0, 5256000);
    x.status = minutes ? 'suspended' : 'banned';
    x.suspension = { until: minutes ? now() + minutes * 60000 : null, reason: str(b.reason, 200), by: u.username, at: now(), appeal: null };
    for (const l of all('lives')) if (l.host === x.id) endLive(l);
  },
  async 'user.resetPass'(u, b) { needOwnerRole(u); const x = target(u, b.id); if (!passOk(b.password)) bad('رمز ضعیف است'); x.pass = await hashPass(b.password); endSessions(x.id); },
  'user.verify'(u, b) { needPerm(u, 'badges'); need('users', b.id).verified = !!b.value; },
  'user.grantPro'(u, b) { needPerm(u, 'pro'); const m = num(b.months, 0, 120); grantPro(need('users', b.id), 'grant', m || null); },
  'user.revokePro'(u, b) { needPerm(u, 'pro'); const x = need('users', b.id); if (x.pro) x.pro.status = 'revoked'; },
  'user.forceLogout'(u, b) { needPerm(u, 'usersLimit'); endSessions(target(u, b.id).id); },
  'user.makeOwner'(u, b) { needOwnerRole(u); const x = need('users', b.id); x.role = 'owner'; x.verified = true; },
  'user.makeAdmin'(u, b) { needOwnerRole(u); const x = target(u, b.id); x.role = 'admin'; x.adminPerms = (Array.isArray(b.perms) ? b.perms : []).filter(p => PERMS.includes(p)); },
  'user.deleteUser'(u, b) { needOwnerRole(u); deleteUser(target(u, b.id)); },
  makeAdmin(u, b) {
    needOwnerRole(u); const who = str(b.who, 120).toLowerCase();
    const x = all('users').find(y => y.username === who || y.email === who) || bad('کاربر پیدا نشد', 404);
    ADMIN['user.makeAdmin'](u, { id: x.id, perms: b.perms });
  },
  revokeAdmin(u, b) { needOwnerRole(u); const x = target(u, b.id); x.role = 'user'; x.adminPerms = []; },
  'payment.approve'(u, b) {
    needPerm(u, 'pro'); const p = need('payments', b.id);
    if (p.status !== 'pending') bad('قبلاً بررسی شده');
    p.status = 'approved'; grantPro(need('users', p.user), p.plan, PLANS[p.plan][0]);
  },
  'payment.reject'(u, b) { needPerm(u, 'pro'); const p = need('payments', b.id); if (p.status === 'pending') { p.status = 'rejected'; notify(p.user, 'account', 'پرداخت رد شد'); } },
  settings(u, b) {
    needOwnerRole(u); const s = db.settings;
    if (b.name !== undefined) s.name = str(b.name, 30) || 'VYORA';
    for (const k of ['registrationOpen', 'maintenance', 'gatewayConnected', 'otpRequired']) if (b[k] !== undefined) s[k] = !!b[k];
    if (b.paymentInfo !== undefined) s.paymentInfo = str(b.paymentInfo, 1000);
    if (b.mailWebhook !== undefined) s.mailWebhook = cleanUrl(b.mailWebhook);
    if (b.chatSlow !== undefined) s.chatSlow = num(b.chatSlow, 0, 60);
    if (Array.isArray(b.cats)) s.cats = b.cats.slice(0, 40).map(c => ({ id: str(c.id, 20).replace(/[^\w-]/g, ''), fa: str(c.fa, 30), en: str(c.en, 30) })).filter(c => c.id);
    if (b.limits) for (const k of Object.keys(s.limits)) if (b.limits[k] !== undefined) s.limits[k] = num(b.limits[k], 0, 100000);
  },
};
on('POST', '/admin', 'member', async ({ u, body }) => {
  if (!Object.prototype.hasOwnProperty.call(ADMIN, body.action)) bad('عملیات نامعتبر');
  if (!isAdmin(u)) bad('دسترسی ندارید', 403);
  const out = await ADMIN[body.action](u, body);
  if (body.action !== 'stats') { audit(u, 'admin.' + body.action, body.id || null); touch(); }
  return out || {};
});

/* ---------- اتصال به Cloudflare ---------- */
const MB = 1048576, CHUNK = 500000;
const json = (status, o, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

async function readJson(raw, limit = 3 * MB) {
  if (+raw.headers.get('content-length') > limit) bad('درخواست بیش از حد بزرگ است', 413);
  const t = await raw.text();
  if (t.length > limit) bad('درخواست بیش از حد بزرگ است', 413);
  if (!t) return {};
  try { const j = JSON.parse(t); return j && typeof j === 'object' ? j : {}; } catch { bad('JSON نامعتبر'); }
}
function corsHeaders(origin) {
  if (!origin || !(ENV.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).includes(origin)) return {};
  return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
}
async function serveMedia(raw, id) {
  const f = own('files', id) || bad('پیدا نشد', 404);
  const range = /^bytes=\d*-\d*$/.test(raw.headers.get('range') || '') ? raw.headers.get('range') : null;
  const up = await store.fetchFile(f.ref, range);
  if (![200, 206, 416].includes(up.status)) bad('فایل در دسترس نیست', 502);
  const h = { 'Content-Type': f.mime, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=86400', 'Content-Security-Policy': "default-src 'none'; sandbox" };
  for (const k of ['content-length', 'content-range']) if (up.headers.get(k)) h[k] = up.headers.get(k);
  return new Response(raw.method === 'HEAD' ? null : up.body, { status: up.status, headers: h });
}
async function api(raw, url) {
  const p = url.pathname.slice(4);
  const media = /^\/media\/([a-f0-9]{40})$/.exec(p);
  if (media && (raw.method === 'GET' || raw.method === 'HEAD')) return serveMedia(raw, media[1]);
  let params;
  const route = routes.find(r => r.method === raw.method && (params = r.re.exec(p)));
  if (!route) bad('مسیر پیدا نشد', 404);
  const req = { headers: Object.fromEntries(raw.headers) };
  const ctx = { req, raw, query: url.searchParams, params: params.slice(1) };
  if (route.level !== 'none') {
    const a = authToken(/^Bearer (\w+)$/.exec(req.headers.authorization || '')?.[1]) || bad('وارد شوید', 401);
    ctx.u = a.user; ctx.key = a.key;
    if (route.level !== 'any' && statusOf(a.user) !== 'active') bad('حساب شما محدود شده است', 403);
    if (route.level === 'member' && a.user.role === 'guest') bad('برای این کار باید حساب بسازید', 403);
    if (route.level !== 'any' && db.settings.maintenance && !isAdmin(a.user) && raw.method === 'POST' && p !== '/owner/claim') bad('سایت در حال تعمیر است', 503);
  }
  if (raw.method === 'POST' && p !== '/upload') ctx.body = await readJson(raw);
  return json(200, await route.fn(ctx) || { ok: true });
}
function tick() {
  for (const l of all('lives')) if (l.status === 'live' && l.limitMin && now() > l.startedAt + l.limitMin * 60000) endLive(l);
  for (const x of all('users')) if (x.pro?.status === 'active' && x.pro.endsAt && x.pro.endsAt < now()) { x.pro.status = 'expired'; notify(x.id, 'pro', 'اشتراک PRO تمام شد'); }
  const used = new Set(all('videos').flatMap(v => [v.fileId, v.captionsId]));
  for (const f of all('files')) if (f.kind !== 'image' && !used.has(f.id) && now() - f.ts > 3600000) removeFile(f.id);
  for (const [k, v] of hits) if (now() - v[v.length - 1] > 3600000) hits.delete(k);
}

/* ذخیره‌سازی داخل خود Cloudflare؛ پیش‌فرض وقتی توکن گیت‌هاب تنظیم نشده */
class CloudStore {
  constructor(sql) { this.sql = sql; sql.exec('CREATE TABLE IF NOT EXISTS blobs (id TEXT, i INTEGER, b BLOB, PRIMARY KEY (id, i))'); }
  async init() {}
  async load() { return null; }
  async save() {}
  async putFile(name, body) {
    const ref = 'cf:' + name;
    let i = 0, buf = Buffer.alloc(0);
    const put = d => this.sql.exec('INSERT INTO blobs (id, i, b) VALUES (?, ?, ?)', ref, i++, new Uint8Array(d));
    try {
      for await (const c of body instanceof Uint8Array ? [body] : body) {
        buf = Buffer.concat([buf, c]);
        while (buf.length >= MB) { put(buf.subarray(0, MB)); buf = buf.subarray(MB); }
      }
      if (buf.length) put(buf);
    } catch (e) { await this.deleteFile(ref); throw e; }
    return ref;
  }
  async fetchFile(ref, range) {
    const one = (q, ...a) => this.sql.exec(q, ...a).toArray();
    const rows = one('SELECT i, length(b) AS n FROM blobs WHERE id = ? ORDER BY i', ref);
    if (!rows.length) return new Response(null, { status: 404 });
    const size = rows.reduce((s, r) => s + r.n, 0);
    let start = 0, end = size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(range || '');
    if (m && (m[1] || m[2])) {
      start = m[1] ? +m[1] : Math.max(0, size - +m[2]);
      if (m[1] && m[2]) end = Math.min(+m[2], size - 1);
      if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      status = 206;
    }
    let i = Math.floor(start / MB), pos = i * MB;
    const body = new ReadableStream({
      pull: c => {
        const r = one('SELECT b FROM blobs WHERE id = ? AND i = ?', ref, i++)[0];
        if (!r) return c.close();
        const d = new Uint8Array(r.b);
        c.enqueue(d.slice(Math.max(0, start - pos), Math.min(d.length, end + 1 - pos)));
        pos += d.length;
        if (pos > end) c.close();
      },
    });
    const headers = { 'content-length': String(end - start + 1) };
    if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(body, { status, headers });
  }
  async deleteFile(ref) { this.sql.exec('DELETE FROM blobs WHERE id = ?', ref); }
}

export class Vyora extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS snap (name TEXT, i INTEGER, v TEXT, PRIMARY KEY (name, i))');
    for (const k of ['GITHUB_TOKEN', 'GITHUB_REPO', 'GITHUB_BRANCH', 'DB_PATH', 'GITHUB_API', 'GITHUB_UPLOADS', 'ALLOW_PUBLIC_REPO', 'OWNER_CLAIM_CODE', 'MAIL_WEBHOOK', 'ALLOWED_ORIGINS', 'MAX_UPLOAD_MB', 'SAVE_MS']) ENV[k] = env[k];
    MAX_UPLOAD_MB = Math.min(95, +env.MAX_UPLOAD_MB || 95); /* سقف بدنه درخواست در طرح رایگان ۱۰۰ مگابایت است */
    this.ready = null;
    this.lastTick = 0;
  }
  read(name) {
    const rows = this.sql.exec('SELECT v FROM snap WHERE name = ? ORDER BY i', name).toArray();
    return rows.length ? rows.map(r => r.v).join('') : null;
  }
  write(name, text) {
    this.sql.exec('DELETE FROM snap WHERE name = ?', name);
    for (let i = 0, n = 0; i < text.length; i += CHUNK, n++) this.sql.exec('INSERT INTO snap (name, i, v) VALUES (?, ?, ?)', name, n, text.slice(i, i + CHUNK));
  }
  async init() {
    const cloud = new CloudStore(this.sql);
    if (ENV.GITHUB_TOKEN && ENV.GITHUB_REPO) {
      const gh = new GitHubStore({
        token: ENV.GITHUB_TOKEN, repo: ENV.GITHUB_REPO, branch: ENV.GITHUB_BRANCH, dbPath: ENV.DB_PATH || 'data/db.json',
        api: ENV.GITHUB_API, uploads: ENV.GITHUB_UPLOADS, allowPublic: ENV.ALLOW_PUBLIC_REPO === '1',
      });
      /* فایل‌هایی که قبل از وصل کردن گیت‌هاب آپلود شده‌اند همچنان از Cloudflare خوانده می‌شوند */
      const fetchGh = gh.fetchFile.bind(gh), delGh = gh.deleteFile.bind(gh);
      gh.fetchFile = (ref, range) => (ref.startsWith('cf:') ? cloud.fetchFile(ref, range) : fetchGh(ref, range));
      gh.deleteFile = ref => (ref.startsWith('cf:') ? cloud.deleteFile(ref) : delGh(ref));
      await gh.init();
      store = gh;
    } else store = cloud;
    let text = this.read('db'), fresh = false;
    if (!text) { text = await store.load(); fresh = !text; }
    db = emptyDb();
    if (text) {
      const saved = JSON.parse(text);
      for (const k of Object.keys(db)) if (saved[k] !== undefined) db[k] = k === 'settings' ? { ...db.settings, ...saved.settings, limits: { ...db.settings.limits, ...saved.settings.limits } } : saved[k];
    }
    db.settings.limits.maxUploadUser = Math.min(db.settings.limits.maxUploadUser, MAX_UPLOAD_MB);
    db.settings.limits.maxUploadPro = Math.min(db.settings.limits.maxUploadPro, MAX_UPLOAD_MB);
    const eph = JSON.parse(this.read('eph') || '{}');
    guests.clear(); guestSessions.clear(); otps.clear();
    for (const [m, list] of [[guests, eph.guests], [guestSessions, eph.guestSessions], [otps, eph.otps]]) for (const [k, v] of list || []) m.set(k, v);
    rev = eph.rev || Date.now();
    pending = !!(await this.ctx.storage.get('pending'));
    if (fresh) { await store.save(serialize()); this.write('db', serialize()); }
  }
  /* نوشتن محلی هم‌زمان است؛ پاسخ کاربر تا ثبت آن ارسال نمی‌شود */
  async persist() {
    if (ephDirty) {
      ephDirty = false;
      this.write('eph', JSON.stringify({ rev, guests: [...guests], guestSessions: [...guestSessions], otps: [...otps] }));
    }
    if (!dirty) return;
    dirty = false; pending = true;
    this.write('db', serialize());
    this.write('eph', JSON.stringify({ rev, guests: [...guests], guestSessions: [...guestSessions], otps: [...otps] }));
    await this.ctx.storage.put('pending', true);
    if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + (+ENV.SAVE_MS || 15000));
  }
  async load() {
    this.ready ||= this.init().catch(e => { this.ready = null; db = undefined; throw e; });
    await this.ready;
  }
  /* ارسال نسخه آخر به گیت‌هاب */
  async alarm() {
    await this.load();
    await this.persist();
    if (!pending) return;
    const v = version;
    try {
      await store.save(serialize());
      lastSaveError = '';
      if (v === version) { pending = false; await this.ctx.storage.delete('pending'); }
      else await this.ctx.storage.setAlarm(Date.now() + 15000);
    } catch (e) {
      lastSaveError = 'save-failed';
      console.error('[save]', e.message);
      await this.ctx.storage.setAlarm(Date.now() + 60000);
    }
  }
  async fetch(raw) {
    const url = new URL(raw.url);
    const cors = corsHeaders(raw.headers.get('origin'));
    if (raw.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      await this.load();
      if (now() - this.lastTick > 30000) { this.lastTick = now(); tick(); }
      const ws = /^\/api\/live\/([\w-]+)\/ws$/.exec(url.pathname);
      const res = ws ? this.socket(raw, url, ws[1]) : await api(raw, url);
      await this.persist();
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const known = e instanceof HttpError;
      if (!known) console.error('[error]', raw.method, url.pathname, e.message);
      if (db) await this.persist();
      return json(known ? e.status : 500, { error: known ? e.message : db ? 'خطای سرور' : 'راه‌اندازی ناموفق: ' + e.message }, cors);
    }
  }
  socket(raw, url, id) {
    const a = authToken(url.searchParams.get('token'));
    const l = own('lives', id);
    if (raw.headers.get('upgrade') !== 'websocket' || !a || !l || statusOf(a.user) !== 'active') bad('اتصال رد شد', 403);
    if ((rooms.get(l.id)?.size || 0) >= 1000) bad('اتاق پر است', 429);
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    const c = { ws, user: a.user, last: 0 };
    if (!rooms.has(l.id)) rooms.set(l.id, new Set());
    rooms.get(l.id).add(c);
    const count = () => { const n = viewers(l.id); l.peak = Math.max(l.peak || 0, n); broadcast(l.id, { t: 'viewers', n }); };
    const leave = () => { if (!rooms.get(l.id)?.delete(c)) return; if (!rooms.get(l.id).size) rooms.delete(l.id); else count(); };
    ws.addEventListener('close', leave);
    ws.addEventListener('error', leave);
    ws.addEventListener('message', async ev => {
      let d; try { d = JSON.parse(ev.data); } catch { return; }
      const u = c.user, live = own('lives', id);
      if (d?.t !== 'chat' || !live || u.role === 'guest' || statusOf(u) !== 'active' || live.status !== 'live' || live.banned.includes(u.id)) return;
      const text = str(d.text, 300);
      if (!text || now() - c.last < Math.max(1, db.settings.chatSlow) * 1000) return;
      c.last = now();
      const mid = uid();
      const msg = db.liveMsgs[mid] = { id: mid, live: id, user: u.id, name: u.name, text, ts: now() };
      const mine = all('liveMsgs').filter(x => x.live === id);
      for (const x of mine.slice(0, Math.max(0, mine.length - 120))) delete db.liveMsgs[x.id];
      touch(false);
      broadcast(id, { t: 'chat', msg });
      await this.persist();
    });
    count();
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return env.VYORA.get(env.VYORA.idFromName('main')).fetch(request);
    if (url.pathname !== '/' && url.pathname !== '/index.html') return new Response('Not found', { status: 404 });
    return new Response(INDEX, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' } });
  },
};
