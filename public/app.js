'use strict';
// MyDrop client. Signaling via /ws (Hub Durable Object); files/text go over a WebRTC DataChannel.

const $ = (id) => document.getElementById(id);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }]; // no TURN on purpose
const ASK_SECONDS = 30;
const CODE_TIMEOUT = 20;
const MIN_CHUNK = 16 * 1024;
const MAX_CHUNK = 256 * 1024;
const READ_SLICE = 4 * 1024 * 1024;
const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1 * 1024 * 1024;
const SPOOL_MIN = 64 * 1024 * 1024; // bigger incoming files go to disk (OPFS) instead of RAM
const KEY = { name: 'mydrop.name', code: 'mydrop.code', pairs: 'mydrop.pairs', set: 'mydrop.settings', guide: 'mydrop.guided' };

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const randHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)));
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, n);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const ICON_PHONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>';
const ICON_LAPTOP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4.5" width="16" height="11" rx="1.5"/><path d="M2 19.5h20"/></svg>';

// ---------------------------------------------------------------- identity
function guessName() {
  const ua = navigator.userAgent;
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const os = /iPhone/.test(ua) ? 'iPhone' : ipad ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/.test(ua) ? 'Linux' : 'อุปกรณ์';
  const br = /Edg/.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return br ? `${os} · ${br}` : os;
}
const myType = /Android|iPhone|iPad|Mobile/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ? 'mobile' : 'desktop';
const myId = randHex(12); // per page load: two tabs are two devices
let myName = clean(localStorage.getItem(KEY.name), 40) || guessName();
let myCode = load(KEY.code, null);
if (!/^[A-Z2-9]{6}$/.test(myCode || '')) myCode = newCode();
let pairs = load(KEY.pairs, []); // [{key, room, name, at}]
const settings = Object.assign({ save: 'download', autoOpen: false, autoCopy: false, sound: true, notify: false }, load(KEY.set, {}));

function newCode() {
  const r = crypto.getRandomValues(new Uint8Array(6));
  const c = [...r].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  save(KEY.code, c);
  return c;
}

// ---------------------------------------------------------------- Cloudflare free-plan quota
// Worker over its daily limit → Cloudflare answers 429 / error 1027; Durable Object over its limit →
// our worker answers 429 {limit:true}. Static files are still served, so the page itself loads.
async function probeLimit() {
  try {
    const r = await fetch('/health', { cache: 'no-store' });
    if (r.status === 429) return true;
    if (r.ok) return false;
    return /\b1027\b|exceeded|daily (request )?limit/i.test(await r.text());
  } catch { return false; }
}
// Free quotas reset at 00:00 UTC (07:00 in Thailand).
function limitText() {
  const reset = new Date();
  reset.setUTCHours(24, 0, 0, 0);
  const at = reset.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
  const today = reset.toDateString() === new Date().toDateString();
  return `ใช้โควต้าฟรีของ Cloudflare วันนี้หมดแล้ว (ติด limit) · ${today ? `รอถึง ${at} น. วันนี้` : `รอพรุ่งนี้ ${at} น.`} แล้วจะกลับมาใช้ได้เอง`;
}

// ---------------------------------------------------------------- signaling hub
const hub = {
  ws: null, up: false, retry: 0, stopped: false, peers: [], early: new Map(), waits: [], h: {},
  on(e, f) { (this.h[e] ||= []).push(f); },
  emit(e, ...a) { for (const f of this.h[e] || []) { try { f(...a); } catch (err) { console.error(err); } } },
  open() {
    clearTimeout(this.timer);
    try { this.ws?.close(); } catch {}
    const ws = this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?id=${myId}`);
    ws.onopen = () => {
      this.retry = 0;
      this.send({ t: 'hello', name: myName, type: myType, code: myCode, rooms: pairs.map((p) => p.room) });
      clearInterval(this.ping);
      this.ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this.handle(m);
    };
    ws.onclose = async (e) => {
      if (ws !== this.ws) return;
      clearInterval(this.ping);
      this.up = false;
      this.peers = [];
      this.emit('peers');
      this.emit('down');
      if (e.code === 4000) this.stopped = true;
      if (this.stopped) return;
      // A WebSocket failure hides the HTTP status: ask /health whether the free daily quota ran out.
      const limited = navigator.onLine && await probeLimit();
      if (ws !== this.ws || this.stopped) return;
      if (limited !== this.limited) { this.limited = limited; this.emit('limit'); }
      const delay = limited ? 5 * 60 * 1000 : Math.min(15000, 1000 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.open(), delay);
    };
  },
  send(o) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o)); },
  signal(to, data) { this.send({ t: 'signal', to, data }); },
  update(patch) { this.send({ t: 'update', ...patch }); },
  lookup(code) {
    return new Promise((resolve) => {
      const w = { code, resolve };
      w.timer = setTimeout(() => { this.waits = this.waits.filter((x) => x !== w); resolve({ id: null, timeout: true }); }, 8000);
      this.waits.push(w);
      this.send({ t: 'lookup', code });
    });
  },
  handle(m) {
    if (m.t === 'welcome') {
      this.up = true;
      if (this.limited) { this.limited = false; this.emit('limit'); }
      this.emit('up');
    }
    else if (m.t === 'peers') { this.peers = Array.isArray(m.peers) ? m.peers : []; this.emit('peers'); }
    else if (m.t === 'code-taken') this.emit('code-taken', m.code);
    else if (m.t === 'lookup') {
      const i = this.waits.findIndex((w) => w.code === m.code);
      if (i >= 0) { const [w] = this.waits.splice(i, 1); clearTimeout(w.timer); w.resolve(m); }
    } else if (m.t === 'gone') links.get(m.id)?.fail('gone');
    else if (m.t === 'signal') {
      const d = m.data || {};
      const from = m.from;
      if (d.sdp?.type === 'offer') {
        links.get(from)?.close(); // the other side started over
        this.early.set(from, []);
        this.emit('offer', { from, name: clean(m.name, 40), type: m.type, meta: d.meta || {}, sdp: d.sdp });
        return;
      }
      const link = links.get(from);
      if (link) return link.handle(d);
      if (d.ice) { const q = this.early.get(from); if (q && q.length < 60) q.push(d.ice); }
      else if (d.cancel) { this.early.delete(from); this.emit('cancel', from); }
    }
  },
};

// ---------------------------------------------------------------- one peer connection
const links = new Map(); // peerId -> Link

class Link {
  constructor(peer, initiator, info = {}) {
    this.peer = peer;
    this.initiator = initiator;
    this.name = info.name || 'อุปกรณ์';
    this.type = info.type || 'desktop';
    this.open = false;
    this.closed = false;
    this.pendingIce = [];
    this.h = {};
    this.sig = Promise.resolve();
    this.rxChain = Promise.resolve();
    this.txChain = Promise.resolve();
    this.rx = { file: null, skip: new Set() };
    this.acks = new Map();
    this.out = new Map(); // id -> outgoing item (for cancel from the receiver)
  }
  on(e, f) { (this.h[e] ||= []).push(f); return this; }
  emit(e, ...a) { for (const f of this.h[e] || []) { try { f(...a); } catch (err) { console.error(err); } } }

  start(offerSdp, meta) {
    this.sig = this.sig.then(async () => {
      const pc = this.pc = new RTCPeerConnection({ iceServers: ICE });
      pc.onicecandidate = (e) => { if (e.candidate) hub.signal(this.peer, { ice: e.candidate }); };
      pc.onconnectionstatechange = () => {
        const s = pc.connectionState;
        if (s === 'failed') this.fail('failed');
        else if (s === 'closed') this.close();
        else if (s === 'disconnected') {
          clearTimeout(this.dropTimer);
          this.dropTimer = setTimeout(() => pc.connectionState === 'disconnected' && this.close(), 8000);
        }
      };
      if (this.initiator) {
        this.bind(pc.createDataChannel('mydrop', { ordered: true }));
        await pc.setLocalDescription(await pc.createOffer());
        hub.signal(this.peer, { sdp: pc.localDescription, meta });
      } else {
        pc.ondatachannel = (e) => this.bind(e.channel);
        await pc.setRemoteDescription(offerSdp);
        await this.flushIce();
        await pc.setLocalDescription(await pc.createAnswer());
        hub.signal(this.peer, { sdp: pc.localDescription });
      }
    }).catch((err) => this.fail('negotiation', err.message));
  }

  handle(d) {
    this.sig = this.sig.then(async () => {
      if (this.closed || !this.pc) return;
      if (d.reject) return this.fail('rejected', d.reject);
      if (d.bye || d.cancel) return this.close();
      if (d.sdp) { await this.pc.setRemoteDescription(d.sdp); await this.flushIce(); }
      else if (d.ice) {
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(d.ice).catch(() => {});
        else this.pendingIce.push(d.ice);
      }
    }).catch((err) => console.warn('signal', err));
  }

  async flushIce() {
    const list = this.pendingIce;
    this.pendingIce = [];
    for (const c of list) await this.pc.addIceCandidate(c).catch(() => {});
  }

  bind(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onopen = () => { this.open = true; this.emit('open'); };
    dc.onmessage = (e) => this.emit('data', e.data);
    dc.onclose = () => this.close();
  }

  send(data) {
    if (!this.open || this.dc?.readyState !== 'open') throw new Error('การเชื่อมต่อหลุด');
    this.dc.send(data);
  }
  json(obj) { this.send(JSON.stringify(obj)); }

  fail(type, message) {
    if (this.closed) return;
    this.emit('error', { type, message });
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    clearTimeout(this.dropTimer);
    try { this.dc?.close(); } catch {}
    try { this.pc?.close(); } catch {}
    if (links.get(this.peer) === this) links.delete(this.peer);
    this.emit('close');
  }
}

// ---------------------------------------------------------------- UI helpers
let toastTimer;
function toast(text, kind = '') {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

function formatSize(n) {
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
}
const formatRate = (bps) => formatSize(Math.max(0, bps)) + '/s';
function formatDuration(s) {
  s = Math.max(0, Math.round(s));
  return s < 60 ? `${s} วิ` : `${Math.floor(s / 60)} นาที ${s % 60} วิ`;
}

function setStatus() {
  const pill = $('status');
  const open = [...links.values()].filter((l) => l.open);
  let text, cls;
  if (!hub.up && !open.length && hub.limited) { text = 'ติด limit วันนี้ · รอพรุ่งนี้'; cls = 'off'; }
  else if (!hub.up && !open.length) { text = navigator.onLine ? 'กำลังเชื่อมต่อ…' : 'ออฟไลน์'; cls = navigator.onLine ? 'busy' : 'off'; }
  else if (open.length) { text = `เชื่อมต่อกับ ${open.map((l) => l.name).join(', ')}`; cls = 'on'; }
  else { text = mode === 'receive' ? 'พร้อมรับไฟล์' : 'พร้อมส่ง'; cls = 'on'; }
  pill.className = 'pill ' + cls;
  $('status-text').textContent = text;
}

function countdown(el, seconds, onEnd) {
  let left = seconds;
  el.textContent = left;
  const t = setInterval(() => {
    left--;
    el.textContent = left;
    if (left <= 0) { clearInterval(t); onEnd(); }
  }, 1000);
  return () => clearInterval(t);
}

let audioCtx;
function chime() {
  if (!settings.sound) return;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    [880, 1318.5].forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + i * 0.12);
      g.gain.exponentialRampToValueAtTime(0.18, now + i * 0.12 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.35);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.12);
      o.stop(now + i * 0.12 + 0.4);
    });
  } catch {}
}
// Browsers only allow sound after a user gesture.
addEventListener('pointerdown', () => { try { audioCtx ||= new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {} }, { once: true });

function notify(title, body) {
  if (!settings.notify || !document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body, tag: 'mydrop' });
    n.onclick = () => { focus(); n.close(); };
  } catch {}
}

// Keep the screen on while something is moving (phones sleep and kill the transfer).
let active = 0, wakeLock = null;
async function busy(delta) {
  active = Math.max(0, active + delta);
  try {
    if (active && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!active && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && active && !wakeLock) busy(0); });
addEventListener('beforeunload', (e) => { if (active) { e.preventDefault(); e.returnValue = ''; } });

// ---------------------------------------------------------------- modes
let mode = 'receive';
function setMode(m) {
  mode = m;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.mode === m);
  $('receive').classList.toggle('hidden', m !== 'receive');
  $('send').classList.toggle('hidden', m !== 'send');
  if (m === 'send' && !sendLink?.open) {
    const open = [...links.values()].find((l) => l.open);
    if (open) useLink(open); // linked already (they sent to us): send back over the same link
  }
  renderSend();
  setStatus();
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => setMode(b.dataset.mode));

// ---------------------------------------------------------------- receive panel
function shareUrl() { return `${location.origin}/?c=${myCode}`; }

function drawQr() {
  const canvas = $('qr');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (typeof qrcode !== 'function') return;
  const qr = qrcode(0, 'M');
  qr.addData(shareUrl());
  qr.make();
  const n = qr.getModuleCount();
  const cell = Math.floor(canvas.width / n);
  const off = Math.floor((canvas.width - cell * n) / 2);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
}

function renderPairCard() {
  $('my-code').textContent = myCode;
  $('host').textContent = location.host;
  $('my-name-hint').textContent = myName;
  drawQr();
  const open = [...links.values()].filter((l) => l.open);
  $('rx-linked').classList.toggle('hidden', !open.length);
  $('rx-linked-name').textContent = open.map((l) => l.name).join(', ');
}

$('copy-link').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(shareUrl()); toast('คัดลอกลิงก์แล้ว', 'good'); }
  catch { prompt('คัดลอกลิงก์นี้', shareUrl()); }
});
$('new-code').addEventListener('click', () => {
  myCode = newCode();
  hub.update({ code: myCode });
  renderPairCard();
  toast('เปลี่ยนรหัสแล้ว');
});
hub.on('code-taken', () => { myCode = newCode(); hub.update({ code: myCode }); renderPairCard(); });
$('rx-send-back').addEventListener('click', () => {
  const open = [...links.values()].find((l) => l.open);
  if (open) useLink(open);
  setMode('send');
});
$('rx-disconnect').addEventListener('click', () => {
  for (const l of [...links.values()]) { hub.signal(l.peer, { bye: true }); l.close(); }
});

// ---------------------------------------------------------------- pairing (remembered devices)
async function roomOf(key) { return toHex(await crypto.subtle.digest('SHA-256', enc.encode('mydrop-room:' + key))).slice(0, 32); }
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', fromHex(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function savePairs() {
  save(KEY.pairs, pairs);
  hub.update({ rooms: pairs.map((p) => p.room) });
  renderPaired();
  renderNearby();
}
async function addPair(key, name) {
  const room = await roomOf(key);
  pairs = pairs.filter((p) => p.room !== room);
  pairs.push({ key, room, name, at: Date.now() });
  savePairs();
}
const pairOf = (peer) => pairs.find((p) => peer?.rooms?.includes(p.room));
// Proof that the sender holds our shared key, bound to both per-page ids (no replay).
async function verifyPair(meta, from) {
  const p = pairs.find((x) => x.room === meta.room);
  return !!p && typeof meta.proof === 'string' && meta.proof === await hmac(p.key, `${myId}|${from}`);
}
function offerPairing(link) {
  link.pairKey = randHex(32);
  try { link.json({ t: 'pair', key: link.pairKey }); } catch {}
}
async function onPairMsg(link, m) {
  if (m.t === 'pair' && /^[0-9a-f]{64}$/.test(m.key || '')) {
    await addPair(m.key, link.name);
    try { link.json({ t: 'paired' }); } catch {}
    toast(`จำ ${link.name} แล้ว ครั้งหน้าเชื่อมได้ทันที`, 'good');
  } else if (m.t === 'paired' && link.pairKey) {
    await addPair(link.pairKey, link.name);
    link.pairKey = null;
    toast(`จำ ${link.name} แล้ว ครั้งหน้าไม่ต้องกดรับ`, 'good');
  }
}

let rememberFor = null;
function askRemember(link) {
  rememberFor = link;
  $('remember-name').textContent = link.name;
  $('remember-bar').classList.remove('hidden');
}
$('remember-yes').addEventListener('click', () => {
  if (rememberFor?.open) offerPairing(rememberFor);
  rememberFor = null;
  $('remember-bar').classList.add('hidden');
});
$('remember-no').addEventListener('click', () => { rememberFor = null; $('remember-bar').classList.add('hidden'); });

// ---------------------------------------------------------------- incoming connection requests
let asking = null;
function askAccept(o) {
  if (asking) return Promise.resolve({ ok: false, reason: 'busy' });
  return new Promise((resolve) => {
    const dlg = $('ask');
    $('ask-name').textContent = o.name || 'อุปกรณ์';
    $('ask-icon').innerHTML = o.type === 'mobile' ? ICON_PHONE : ICON_LAPTOP;
    $('ask-remember').checked = true;
    let stop = () => {};
    const done = (ok, reason) => {
      if (!asking) return;
      stop();
      asking = null;
      if (dlg.open) dlg.close();
      resolve({ ok, remember: ok && $('ask-remember').checked, reason });
    };
    asking = done;
    asking.from = o.from;
    stop = countdown($('ask-count'), ASK_SECONDS, () => done(false, 'timeout'));
    $('ask-yes').onclick = () => done(true);
    $('ask-no').onclick = () => done(false, 'declined');
    dlg.oncancel = (e) => { e.preventDefault(); done(false, 'declined'); };
    dlg.showModal();
    chime();
    notify('MyDrop · มีเครื่องอยากส่งมาให้', `${o.name} · กดเพื่อตอบ`);
  });
}
hub.on('cancel', (from) => {
  if (asking?.from === from) { asking(false, 'cancelled'); toast('อีกเครื่องยกเลิกแล้ว'); }
});

hub.on('offer', async (o) => {
  const meta = o.meta || {};
  let ok = false, remember = false, reason;
  if (meta.via === 'code' && meta.code === myCode) ok = true;
  else if (meta.via === 'pair' && await verifyPair(meta, o.from)) ok = true;
  else ({ ok, remember, reason } = await askAccept(o));
  if (!ok) {
    hub.early.delete(o.from);
    if (reason !== 'cancelled') hub.signal(o.from, { reject: reason || 'declined' });
    return;
  }
  const link = new Link(o.from, false, o);
  link.pendingIce = hub.early.get(o.from) || [];
  hub.early.delete(o.from);
  link.via = meta.via;
  link.wantRemember = remember;
  links.set(o.from, link);
  wire(link);
  link.start(o.sdp);
});

// ---------------------------------------------------------------- link lifecycle
function wire(link) {
  link.on('open', () => {
    try { link.json({ t: 'hello', name: myName, type: myType }); } catch {}
    if (!link.initiator) {
      const known = pairOf(hub.peers.find((p) => p.id === link.peer));
      if (link.wantRemember) offerPairing(link);
      else if (link.via === 'code' && !known) link.askRememberAfterHello = true;
      chime();
    }
    renderAll();
  });
  link.on('data', (d) => onData(link, d));
  link.on('close', () => {
    failRx(link, 'การเชื่อมต่อหลุด');
    for (const a of link.acks.values()) a.reject(new Error('การเชื่อมต่อหลุด'));
    link.acks.clear();
    failPendingOut(link);
    if (sendLink === link) sendLink = null;
    if (rememberFor === link) { rememberFor = null; $('remember-bar').classList.add('hidden'); }
    if (link.open !== undefined && link.wasOpen) toast(`${link.name} ตัดการเชื่อมต่อแล้ว`);
    renderAll();
  });
  link.on('open', () => { link.wasOpen = true; });
}

function onData(link, d) {
  // Keep strict order: file header → chunks → end, even when writes to disk are slow.
  link.rxChain = link.rxChain.then(() => handleData(link, d)).catch((err) => {
    console.error(err);
    failRx(link, err.message || 'รับไม่สำเร็จ');
  });
}

async function handleData(link, d) {
  if (typeof d !== 'string') return onChunk(link, d);
  let m;
  try { m = JSON.parse(d); } catch { return; }
  switch (m.t) {
    case 'hello':
      link.name = clean(m.name, 40) || 'อุปกรณ์';
      link.type = m.type === 'mobile' ? 'mobile' : 'desktop';
      if (link.askRememberAfterHello) { link.askRememberAfterHello = false; askRemember(link); }
      renderAll();
      break;
    case 'text': receiveText(link, m); break;
    case 'file': await beginRx(link, m); break;
    case 'end': await endRx(link, m); break;
    case 'cancel': await onCancel(link, m); break;
    case 'ok':
    case 'err': {
      const a = link.acks.get(m.id);
      link.acks.delete(m.id);
      if (a) m.t === 'ok' ? a.resolve() : a.reject(new Error(m.error || 'อีกเครื่องรับไม่สำเร็จ'));
      break;
    }
    case 'pair':
    case 'paired': await onPairMsg(link, m); break;
  }
}

// ---------------------------------------------------------------- receiving
let rxDir = null, rxDirOk = false; // chosen folder (File System Access API)

function kindOf(mime, name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (/^image\//.test(mime) || /^(png|jpe?g|gif|webp|avif|bmp|svg|heic)$/.test(ext)) return 'image';
  if (/^video\//.test(mime) || /^(mp4|webm|mov|m4v|ogv)$/.test(ext)) return 'video';
  if (/^audio\//.test(mime) || /^(mp3|wav|ogg|m4a|aac|flac|opus)$/.test(ext)) return 'audio';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  return '';
}
const ICON_FOR = { image: '🖼️', video: '🎬', audio: '🎵', pdf: '📕', text: '💬', '': '📄' };

function safeName(raw) {
  let name = String(raw || '').split(/[\\/]/).pop();
  name = name.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/[. ]+$/, '').trim();
  if (!name || name === '.' || name === '..') name = 'file-' + Date.now();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) name = '_' + name;
  if (name.length > 180) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name;
}

async function uniqueName(dir, name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 0; i < 500; i++) {
    const cand = i ? `${base} (${i})${ext}` : name;
    try { await dir.getFileHandle(cand); } catch (e) { if (e.name === 'NotFoundError') return cand; }
  }
  return `${base} (${Date.now()})${ext}`;
}

function makeRow(list, { icon, name, meta, cancel }) {
  const li = document.createElement('li');
  li.innerHTML = '<div class="thumb"></div><div class="item-main"><div class="fname"></div><div class="fmeta"></div><div class="bar"><i></i></div></div><div class="item-actions"></div>';
  li.querySelector('.thumb').textContent = icon;
  li.querySelector('.fname').textContent = name;
  li.querySelector('.fmeta').textContent = meta;
  if (cancel) addBtn(li, 'ยกเลิก', cancel, 'ghost cancel');
  list.prepend(li);
  renderEmpty();
  return li;
}
function addBtn(li, label, fn, cls = 'ghost') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', fn);
  li.querySelector('.item-actions').append(b);
  return b;
}
const setMeta = (li, text) => { li.querySelector('.fmeta').textContent = text; };
const setBar = (li, f) => { li.querySelector('.bar i').style.width = (Math.min(1, f) * 100).toFixed(1) + '%'; };
function finishRow(li, ok, text) {
  li.classList.add(ok ? 'done' : 'failed');
  li.querySelector('.cancel')?.remove();
  setMeta(li, text);
}

function renderEmpty() {
  $('inbox-empty').classList.toggle('hidden', !!$('inbox').children.length);
  $('clear-inbox').classList.toggle('hidden', !$('inbox').children.length);
  $('outbox-empty').classList.toggle('hidden', !!$('outbox').children.length);
}
$('clear-inbox').addEventListener('click', () => {
  for (const li of [...$('inbox').children]) {
    if (li.classList.contains('done') || li.classList.contains('failed')) { if (li._url) URL.revokeObjectURL(li._url); li.remove(); }
  }
  renderEmpty();
});

function linkify(el, text) {
  const re = /\bhttps?:\/\/[^\s<>"']+/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    el.append(text.slice(last, m.index));
    const a = document.createElement('a');
    a.href = m[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = m[0];
    el.append(a);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
}

let pendingCopy = null;
async function copyText(text, quiet) {
  try { await navigator.clipboard.writeText(text); if (!quiet) toast('คัดลอกแล้ว', 'good'); return true; }
  catch { return false; }
}
function receiveText(link, m) {
  const text = String(m.text ?? '').slice(0, 1_000_000);
  const li = makeRow($('inbox'), { icon: ICON_FOR.text, name: '', meta: `ข้อความจาก ${link.name} · ${new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}` });
  const nameEl = li.querySelector('.fname');
  nameEl.className = 'ftext';
  linkify(nameEl, text);
  li.classList.add('done');
  addBtn(li, 'คัดลอก', () => copyText(text));
  try { link.json({ t: 'ok', id: m.id }); } catch {}
  chime();
  notify(`MyDrop · ข้อความจาก ${link.name}`, text.slice(0, 120));
  if (settings.autoCopy) {
    if (document.hasFocus()) copyText(text, true).then((ok) => ok && toast('คัดลอกข้อความที่ได้รับแล้ว', 'good'));
    else pendingCopy = text;
  }
  if (mode !== 'receive') toast(`ได้รับข้อความจาก ${link.name}`, 'good');
}
function flushCopy() {
  if (!pendingCopy || document.hidden) return;
  const t = pendingCopy;
  pendingCopy = null;
  setTimeout(() => copyText(t, true).then((ok) => ok && toast('คัดลอกข้อความที่ได้รับแล้ว', 'good')), 150);
}
addEventListener('focus', flushCopy);
document.addEventListener('visibilitychange', flushCopy);

async function opfsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('incoming', { create: true });
}
// Remove spooled files left by an earlier visit.
(async () => {
  try { const root = await navigator.storage.getDirectory(); await root.removeEntry('incoming', { recursive: true }); } catch {}
})();

async function beginRx(link, m) {
  const rx = link.rx;
  if (rx.file) failRx(link, 'ไฟล์ถูกตัดกลางทาง');
  const id = String(m.id || '');
  const size = Number(m.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('ข้อมูลไฟล์ไม่ถูกต้อง');
  const f = rx.file = {
    id, size, name: safeName(m.name), mime: String(m.mime || '').slice(0, 100),
    got: 0, parts: [], start: performance.now(), shown: 0, discard: rx.skip.has(id),
  };
  if (f.discard) return;
  f.li = makeRow($('inbox'), { icon: ICON_FOR[kindOf(f.mime, f.name)], name: f.name, meta: `จาก ${link.name} · ${formatSize(size)} · กำลังรับ`, cancel: () => cancelIn(link, id) });
  busy(1);
  f.busy = true;
  try {
    if (settings.save === 'folder' && rxDir && rxDirOk) {
      f.name = await uniqueName(rxDir, f.name);
      f.li.querySelector('.fname').textContent = f.name;
      f.handle = await rxDir.getFileHandle(f.name, { create: true });
      f.writer = await f.handle.createWritable();
      f.where = 'folder';
    } else if (size >= SPOOL_MIN && navigator.storage?.getDirectory) {
      try {
        const dir = await opfsDir();
        f.spoolName = `${Date.now()}-${id.replace(/[^\w-]/g, '')}`;
        f.handle = await dir.getFileHandle(f.spoolName, { create: true });
        f.writer = await f.handle.createWritable();
        f.where = 'spool';
      } catch { f.handle = null; f.writer = null; } // no OPFS writable here: fall back to RAM
    }
  } catch (err) {
    failRx(link, 'บันทึกลงโฟลเดอร์ไม่ได้: ' + err.message);
    try { link.json({ t: 'cancel', id }); } catch {}
  }
}

async function onChunk(link, buf) {
  const f = link.rx.file;
  if (!f || f.discard || f.failed) return;
  if (f.writer) await f.writer.write(buf);
  else f.parts.push(buf);
  f.got += buf.byteLength;
  const now = performance.now();
  if (now - f.shown > 200) {
    f.shown = now;
    const rate = f.got / ((now - f.start) / 1000);
    setBar(f.li, f.size ? f.got / f.size : 1);
    setMeta(f.li, `จาก ${link.name} · ${formatSize(f.got)} / ${formatSize(f.size)} · ${formatRate(rate)}`);
  }
}

async function endRx(link, m) {
  const f = link.rx.file;
  if (!f || f.id !== String(m.id)) return;
  link.rx.file = null;
  if (f.discard || f.failed) return;
  if (f.got !== f.size) {
    f.failed = true;
    await f.writer?.abort?.().catch(() => {});
    finishRow(f.li, false, `ไฟล์ไม่ครบ (${formatSize(f.got)} / ${formatSize(f.size)})`);
    try { link.json({ t: 'err', id: f.id, error: 'ไฟล์ไม่ครบ' }); } catch {}
    if (f.busy) busy(-1);
    return;
  }
  let blob;
  if (f.writer) { await f.writer.close(); blob = await f.handle.getFile(); }
  else blob = new Blob(f.parts, { type: f.mime || 'application/octet-stream' });
  f.parts = [];
  if (blob.type !== f.mime && f.mime) blob = blob.slice(0, blob.size, f.mime);
  const secs = (performance.now() - f.start) / 1000;
  finishRow(f.li, true, `จาก ${link.name} · ${formatSize(f.size)} · ${formatDuration(secs)}${f.where === 'folder' ? ' · บันทึกลงโฟลเดอร์แล้ว' : ''}`);
  try { link.json({ t: 'ok', id: f.id }); } catch {}
  if (f.busy) busy(-1);
  showReceived(f, blob, link);
}

function showReceived(f, blob, link) {
  const url = f.li._url = URL.createObjectURL(blob);
  const kind = kindOf(f.mime, f.name);
  if (kind === 'image') {
    const img = document.createElement('img');
    img.alt = '';
    img.src = url;
    img.onerror = () => { img.remove(); };
    const th = f.li.querySelector('.thumb');
    th.textContent = '';
    th.append(img);
  }
  if (kind) addBtn(f.li, 'เปิดดู', () => showViewer(url, f.name, kind));
  addBtn(f.li, f.where === 'folder' ? 'บันทึกอีกที่' : 'บันทึก', () => download(url, f.name), '');
  if (f.where !== 'folder') download(url, f.name);
  chime();
  notify(`MyDrop · ได้รับไฟล์จาก ${link.name}`, f.name);
  if (settings.autoOpen && kind) showViewer(url, f.name, kind);
  else if (mode !== 'receive') toast(`ได้รับ ${f.name}`, 'good');
}

function download(url, name) {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
}

function failRx(link, why) {
  const f = link.rx.file;
  if (!f) return;
  link.rx.file = null;
  if (f.discard || f.failed) return;
  f.failed = true;
  f.parts = [];
  f.writer?.abort?.().catch(() => {});
  if (f.where === 'folder' && f.handle) rxDir?.removeEntry(f.name).catch(() => {});
  if (f.li) finishRow(f.li, false, why);
  if (f.busy) busy(-1);
}

function cancelIn(link, id) {
  link.rx.skip.add(id);
  const f = link.rx.file;
  if (f?.id === id) {
    failRx(link, 'ยกเลิกแล้ว');
    f.discard = true;
    link.rx.file = f; // keep swallowing its remaining chunks until "end"/"cancel"
  }
  try { link.json({ t: 'cancel', id }); } catch {}
}

async function onCancel(link, m) {
  const id = String(m.id || '');
  // They stopped sending us this file.
  const f = link.rx.file;
  if (f?.id === id) {
    if (!f.discard && !f.failed) failRx(link, `${link.name} ยกเลิกแล้ว`);
    link.rx.file = null;
  }
  // Or they cancelled what we're sending them.
  const item = link.out.get(id);
  if (item) item.abort ||= new Error(`${link.name} ยกเลิกแล้ว`);
  const a = link.acks.get(id);
  if (a) { link.acks.delete(id); a.reject(new Error(`${link.name} ยกเลิกแล้ว`)); }
}

// ---------------------------------------------------------------- viewer
function showViewer(url, name, kind) {
  const body = $('viewer-body');
  body.textContent = '';
  let el;
  if (kind === 'image') { el = document.createElement('img'); el.alt = name; }
  else if (kind === 'video') { el = document.createElement('video'); el.controls = true; el.autoplay = true; el.playsInline = true; }
  else if (kind === 'audio') { el = document.createElement('audio'); el.controls = true; el.autoplay = true; }
  else { el = document.createElement('iframe'); el.title = name; }
  el.src = url;
  body.append(el);
  $('viewer-name').textContent = name;
  $('viewer-save').href = url;
  $('viewer-save').download = name;
  $('viewer').showModal();
}
$('viewer').addEventListener('close', () => { $('viewer-body').textContent = ''; });

// ---------------------------------------------------------------- send panel: pick a target
let sendLink = null; // the open link we send to
let connecting = null; // { peer, link, stop }

function useLink(link) {
  sendLink = link;
  renderSend();
  flushPending();
}

function renderSend() {
  const ok = !!sendLink?.open;
  $('target').classList.toggle('hidden', !ok);
  $('picker').classList.toggle('hidden', ok);
  $('compose').classList.toggle('dim', !ok);
  if (ok) {
    $('target-name').textContent = sendLink.name;
    $('target-icon').innerHTML = sendLink.type === 'mobile' ? ICON_PHONE : ICON_LAPTOP;
  }
  renderNearby();
}
$('change-target').addEventListener('click', () => { sendLink = null; renderSend(); });

function renderNearby() {
  const list = $('nearby-list');
  list.textContent = '';
  const peers = hub.peers;
  for (const p of peers) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'device';
    btn.innerHTML = '<span class="dev-icon"></span><span class="dev-name"></span><span class="dev-tag"></span>';
    btn.querySelector('.dev-icon').innerHTML = p.type === 'mobile' ? ICON_PHONE : ICON_LAPTOP;
    btn.querySelector('.dev-name').textContent = p.name;
    btn.querySelector('.dev-tag').textContent = pairOf(p) ? 'จำไว้แล้ว' : p.lan ? 'Wi-Fi เดียวกัน' : '';
    if (links.get(p.id)?.open) btn.classList.add('current');
    btn.addEventListener('click', () => pickPeer(p));
    list.append(btn);
  }
  $('nearby').classList.toggle('hidden', !peers.length);
  $('nearby-count').textContent = peers.length ? `(${peers.length})` : '';
  $('code-title').textContent = peers.length ? 'หรือใส่รหัส 6 ตัวของเครื่องนั้น' : 'ใส่รหัส 6 ตัวที่แสดงบนเครื่องนั้น หรือสแกน QR ด้วยกล้องมือถือ';
}

async function pickPeer(p) {
  $('code-error').textContent = '';
  const existing = links.get(p.id);
  if (existing?.open) return useLink(existing);
  const pair = pairOf(p);
  const meta = pair ? { via: 'pair', room: pair.room, proof: await hmac(pair.key, `${p.id}|${myId}`) } : { via: 'nearby' };
  connectTo({ id: p.id, name: p.name, type: p.type }, meta);
}

function connectTo(peer, meta) {
  cancelConnect(false);
  links.get(peer.id)?.close();
  const link = new Link(peer.id, true, peer);
  links.set(peer.id, link);
  wire(link);
  const asks = meta.via === 'nearby';
  $('wait-title').textContent = asks ? `รอ ${peer.name} กดรับ` : `กำลังเชื่อมต่อกับ ${peer.name}`;
  $('wait-text').textContent = asks ? 'ให้คนที่ถือเครื่องนั้นกด "รับ" บนหน้าจอ' : 'กำลังเปิดการเชื่อมต่อตรงระหว่างสองเครื่อง…';
  const stop = countdown($('wait-count'), asks ? ASK_SECONDS + 3 : CODE_TIMEOUT, () => {
    if (!link.open) { hub.signal(peer.id, { cancel: true }); link.fail('timeout'); }
  });
  if (!asks) $('wait-count').textContent = '';
  connecting = { peer, link, stop };
  $('wait').showModal();
  link.on('open', () => { closeWait(); useLink(link); toast(`เชื่อมต่อกับ ${link.name} แล้ว`, 'good'); });
  link.on('error', (e) => {
    closeWait();
    const why = {
      rejected: e.message === 'busy' ? 'อีกเครื่องกำลังตอบคำขออื่นอยู่ ลองใหม่อีกครั้ง' : e.message === 'timeout' ? 'อีกเครื่องไม่ได้กดรับ' : 'อีกเครื่องไม่รับ',
      timeout: 'หมดเวลา เชื่อมต่อไม่สำเร็จ',
      failed: 'ต่อตรงระหว่างสองเครื่องไม่ได้ (เครือข่ายไม่รองรับ) ลองใช้ Wi-Fi วงเดียวกัน',
      gone: 'อีกเครื่องออฟไลน์แล้ว',
      negotiation: 'เปิดการเชื่อมต่อไม่สำเร็จ',
    }[e.type] || 'เชื่อมต่อไม่สำเร็จ';
    $('code-error').textContent = why;
    toast(why, 'bad');
  });
  link.start(null, meta);
}

function closeWait() {
  connecting?.stop();
  connecting = null;
  if ($('wait').open) $('wait').close();
}
function cancelConnect(tell = true) {
  if (!connecting) return;
  const { peer, link } = connecting;
  closeWait();
  if (tell && !link.open) { hub.signal(peer.id, { cancel: true }); link.close(); }
}
$('wait-cancel').addEventListener('click', () => cancelConnect(true));
$('wait').addEventListener('cancel', (e) => { e.preventDefault(); cancelConnect(true); });

// 6-character code boxes
const boxes = [];
for (let i = 0; i < 6; i++) {
  const inp = document.createElement('input');
  inp.maxLength = 1;
  inp.autocomplete = 'off';
  inp.autocapitalize = 'characters';
  inp.spellcheck = false;
  inp.setAttribute('aria-label', `รหัสตัวที่ ${i + 1}`);
  inp.addEventListener('input', () => {
    const v = normCode(inp.value);
    if (v.length > 1) return fillCode(v);
    inp.value = v;
    if (v && i < 5) boxes[i + 1].focus();
    checkCode();
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !inp.value && i > 0) { boxes[i - 1].focus(); boxes[i - 1].value = ''; e.preventDefault(); }
    else if (e.key === 'ArrowLeft' && i > 0) boxes[i - 1].focus();
    else if (e.key === 'ArrowRight' && i < 5) boxes[i + 1].focus();
  });
  inp.addEventListener('paste', (e) => {
    e.preventDefault();
    e.stopPropagation();
    fillCode(normCode(e.clipboardData.getData('text')));
  });
  boxes.push(inp);
  $('code-boxes').append(inp);
}
function normCode(s) { return String(s || '').toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, ''); }
function fillCode(v) {
  v = v.slice(0, 6);
  boxes.forEach((b, i) => { b.value = v[i] || ''; });
  boxes[Math.min(v.length, 5)].focus();
  checkCode();
}
let lookingUp = false;
async function checkCode() {
  const code = boxes.map((b) => b.value).join('');
  $('code-error').textContent = '';
  if (code.length < 6 || lookingUp) return;
  if (code === myCode) { $('code-error').textContent = 'นี่คือรหัสของเครื่องนี้เอง ใส่รหัสของอีกเครื่อง'; return; }
  if (!hub.up) { $('code-error').textContent = hub.limited ? limitText() : 'ยังเชื่อมต่อเซิร์ฟเวอร์ไม่ได้ รอสักครู่'; return; }
  lookingUp = true;
  const r = await hub.lookup(code);
  lookingUp = false;
  if (!r.id) {
    $('code-error').textContent = r.timeout ? 'เซิร์ฟเวอร์ไม่ตอบ ลองใหม่อีกครั้ง' : 'ไม่พบเครื่องที่ใช้รหัสนี้ (ให้อีกเครื่องเปิด MyDrop ค้างไว้)';
    return;
  }
  boxes.forEach((b) => { b.value = ''; });
  const existing = links.get(r.id);
  if (existing?.open) return useLink(existing);
  connectTo({ id: r.id, name: clean(r.name, 40), type: r.type }, { via: 'code', code });
}

// ---------------------------------------------------------------- send panel: files & text
const pending = []; // picked before a target was chosen
let uid = 0;
const newId = () => `${Date.now().toString(36)}-${(uid++).toString(36)}-${randHex(3)}`;

function enqueueFiles(files) {
  files = [...files].filter((f) => f && typeof f.size === 'number');
  if (!files.length) return;
  for (const file of files) enqueue({ kind: 'file', file });
}
function enqueue(item) {
  item.id = newId();
  const isFile = item.kind === 'file';
  item.li = makeRow($('outbox'), {
    icon: isFile ? ICON_FOR[kindOf(item.file.type, item.file.name)] : ICON_FOR.text,
    name: isFile ? item.file.name : '',
    meta: sendLink?.open ? 'รอคิว' : 'รอเลือกเครื่องปลายทาง',
    cancel: () => cancelOut(item),
  });
  if (!isFile) {
    const el = item.li.querySelector('.fname');
    el.className = 'ftext';
    linkify(el, item.text);
  }
  if (sendLink?.open) dispatch(sendLink, item);
  else {
    pending.push(item);
    if (mode === 'send') toast('เลือกเครื่องปลายทางก่อน แล้วจะส่งให้อัตโนมัติ');
  }
}
function flushPending() {
  if (!sendLink?.open) return;
  while (pending.length) {
    const item = pending.shift();
    if (!item.abort) { setMeta(item.li, 'รอคิว'); dispatch(sendLink, item); }
  }
}
function failPendingOut(link) {
  for (const item of link.out.values()) item.abort ||= new Error('การเชื่อมต่อหลุด');
}

function dispatch(link, item) {
  item.link = link;
  link.out.set(item.id, item);
  link.txChain = link.txChain.then(async () => {
    if (item.abort) throw item.abort;
    item.started = true;
    busy(1);
    try {
      if (item.kind === 'text') await sendTextNow(link, item);
      else await sendFileNow(link, item);
    } finally { busy(-1); }
  }).then(
    () => finishRow(item.li, true, item.kind === 'text' ? `ส่งถึง ${link.name} แล้ว ✓` : `ส่งถึง ${link.name} แล้ว ✓ · ${formatSize(item.file.size)} · ${formatDuration(item.secs || 0)}`),
    (err) => finishRow(item.li, false, err?.message || 'ส่งไม่สำเร็จ'),
  ).finally(() => link.out.delete(item.id));
}

function waitAck(link, id) {
  return new Promise((resolve, reject) => link.acks.set(id, { resolve, reject }));
}
function drained(link) {
  return new Promise((resolve) => {
    const dc = link.dc;
    const done = () => { dc.removeEventListener('bufferedamountlow', done); clearInterval(t); resolve(); };
    dc.addEventListener('bufferedamountlow', done);
    const t = setInterval(() => { if (!link.open || dc.bufferedAmount <= LOW_WATER) done(); }, 250);
  });
}

async function sendTextNow(link, item) {
  const ack = waitAck(link, item.id);
  ack.catch(() => {});
  link.json({ t: 'text', id: item.id, text: item.text });
  setMeta(item.li, `กำลังส่งถึง ${link.name}…`);
  await ack;
}

async function sendFileNow(link, item) {
  const { file, id, li } = item;
  const ack = waitAck(link, id);
  ack.catch((e) => { item.abort ||= e; });
  link.json({ t: 'file', id, name: file.name, size: file.size, mime: file.type });
  const max = link.pc?.sctp?.maxMessageSize || MIN_CHUNK;
  const chunk = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, max));
  const start = performance.now();
  let sent = 0, shown = 0;
  const read = (at) => { const p = file.slice(at, at + READ_SLICE).arrayBuffer(); p.catch(() => {}); return p; };
  let next = file.size ? read(0) : null;
  while (sent < file.size) {
    const buf = await next;
    if (sent + buf.byteLength < file.size) next = read(sent + buf.byteLength);
    for (let p = 0; p < buf.byteLength; p += chunk) {
      while (link.open && !item.abort && link.dc.bufferedAmount > HIGH_WATER) await drained(link);
      if (item.abort) { try { link.json({ t: 'cancel', id }); } catch {} throw item.abort; }
      link.send(buf.slice(p, Math.min(p + chunk, buf.byteLength)));
      sent += Math.min(chunk, buf.byteLength - p);
      const now = performance.now();
      if (now - shown > 200) {
        shown = now;
        setBar(li, sent / file.size);
        setMeta(li, `${formatSize(sent)} / ${formatSize(file.size)} · ${formatRate(sent / ((now - start) / 1000))}`);
      }
    }
  }
  link.json({ t: 'end', id });
  setBar(li, 1);
  setMeta(li, `รอ ${link.name} ยืนยัน…`);
  await ack;
  item.secs = (performance.now() - start) / 1000;
}

function cancelOut(item) {
  item.abort ||= new Error('ยกเลิกแล้ว');
  const i = pending.indexOf(item);
  if (i >= 0) { pending.splice(i, 1); finishRow(item.li, false, 'ยกเลิกแล้ว'); return; }
  if (!item.started) return; // its turn in the queue will see the abort
  const link = item.link;
  const a = link?.acks.get(item.id);
  if (a) { link.acks.delete(item.id); a.reject(item.abort); }
  try { link?.json({ t: 'cancel', id: item.id }); } catch {}
}

function sendText() {
  const text = $('text-input').value;
  if (!text.trim()) return;
  enqueue({ kind: 'text', text });
  $('text-input').value = '';
}
$('send-text').addEventListener('click', sendText);
$('text-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendText(); }
});

$('file-input').addEventListener('change', (e) => { enqueueFiles(e.target.files); e.target.value = ''; });
const drop = $('drop');
for (const ev of ['dragenter', 'dragover']) {
  document.addEventListener(ev, (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    if (mode !== 'send') setMode('send');
    drop.classList.add('over');
  });
}
for (const ev of ['dragleave', 'drop']) document.addEventListener(ev, () => drop.classList.remove('over'));
document.addEventListener('drop', (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  enqueueFiles(e.dataTransfer.files);
});

// Ctrl/⌘+V anywhere in send mode: files go straight out, text lands in the box.
document.addEventListener('paste', (e) => {
  if (mode !== 'send') return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); enqueueFiles(files); return; }
  if (document.activeElement === $('text-input')) return;
  const text = e.clipboardData?.getData('text');
  if (text) { e.preventDefault(); $('text-input').value = text; $('text-input').focus(); }
});
$('paste-btn').addEventListener('click', async () => {
  try {
    if (navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      const files = [];
      for (const it of items) {
        const type = it.types.find((t) => !t.startsWith('text/'));
        if (type) {
          const blob = await it.getType(type);
          const ext = (type.split('/')[1] || 'bin').replace(/[^\w]/g, '');
          files.push(new File([blob], `clipboard-${Date.now()}.${ext}`, { type }));
        }
      }
      if (files.length) return enqueueFiles(files);
    }
    const text = await navigator.clipboard.readText();
    if (text) { $('text-input').value = text; $('text-input').focus(); }
    else toast('คลิปบอร์ดว่าง');
  } catch {
    toast('เบราว์เซอร์ไม่ให้อ่านคลิปบอร์ด ลองกด Ctrl/⌘+V แทน', 'bad');
  }
});

// ---------------------------------------------------------------- settings
function renderPaired() {
  const ul = $('paired-list');
  ul.textContent = '';
  for (const p of pairs) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = p.name;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost';
    b.textContent = 'ลืม';
    b.addEventListener('click', () => { pairs = pairs.filter((x) => x !== p); savePairs(); });
    li.append(name, b);
    ul.append(li);
  }
  $('paired-empty').classList.toggle('hidden', !!pairs.length);
}

function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('mydrop', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kv(op, key, val) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', op === 'get' ? 'readonly' : 'readwrite');
    const st = tx.objectStore('kv');
    const req = op === 'get' ? st.get(key) : op === 'del' ? st.delete(key) : st.put(val, key);
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
  });
}

const canPickFolder = 'showDirectoryPicker' in window;
async function initFolder() {
  if (!canPickFolder) { settings.save = 'download'; return renderFolder(); }
  try {
    rxDir = await kv('get', 'dir');
    rxDirOk = rxDir ? (await rxDir.queryPermission({ mode: 'readwrite' })) === 'granted' : false;
  } catch { rxDir = null; }
  renderFolder();
}
function renderFolder() {
  $('save-folder-row').classList.toggle('hidden', !canPickFolder);
  $('folder-btns').classList.toggle('hidden', !canPickFolder);
  $('folder-unsupported').classList.toggle('hidden', canPickFolder);
  $('folder-name').textContent = rxDir ? `(${rxDir.name})` : '';
  $('grant-folder').classList.toggle('hidden', !(rxDir && !rxDirOk && settings.save === 'folder'));
  for (const r of document.querySelectorAll('input[name=save]')) r.checked = r.value === settings.save;
}
$('pick-folder').addEventListener('click', async () => {
  try {
    rxDir = await showDirectoryPicker({ mode: 'readwrite', id: 'mydrop' });
    rxDirOk = true;
    settings.save = 'folder';
    save(KEY.set, settings);
    await kv('put', 'dir', rxDir);
  } catch {}
  renderFolder();
});
$('grant-folder').addEventListener('click', async () => {
  try { rxDirOk = (await rxDir.requestPermission({ mode: 'readwrite' })) === 'granted'; } catch {}
  renderFolder();
});
for (const r of document.querySelectorAll('input[name=save]')) {
  r.addEventListener('change', async () => {
    settings.save = r.value;
    if (r.value === 'folder' && !rxDir) $('pick-folder').click();
    else if (r.value === 'folder' && !rxDirOk) { try { rxDirOk = (await rxDir.requestPermission({ mode: 'readwrite' })) === 'granted'; } catch {} }
    save(KEY.set, settings);
    renderFolder();
  });
}

function bindToggle(id, key, onChange) {
  const el = $(id);
  el.checked = !!settings[key];
  el.addEventListener('change', async () => {
    settings[key] = el.checked;
    if (onChange) await onChange(el);
    save(KEY.set, settings);
  });
}
bindToggle('set-autoopen', 'autoOpen');
bindToggle('set-autocopy', 'autoCopy');
bindToggle('set-sound', 'sound', (el) => { if (el.checked) chime(); });
bindToggle('set-notify', 'notify', async (el) => {
  if (!el.checked) return;
  if (!('Notification' in window)) { el.checked = settings.notify = false; return toast('เบราว์เซอร์นี้ไม่รองรับการแจ้งเตือน', 'bad'); }
  const p = await Notification.requestPermission();
  if (p !== 'granted') { el.checked = settings.notify = false; toast('ไม่ได้รับอนุญาตให้แจ้งเตือน', 'bad'); }
});

$('set-name').value = myName;
$('set-name').addEventListener('change', () => {
  myName = clean($('set-name').value.trim(), 40) || guessName();
  $('set-name').value = myName;
  localStorage.setItem(KEY.name, myName);
  hub.update({ name: myName });
  for (const l of links.values()) if (l.open) { try { l.json({ t: 'hello', name: myName, type: myType }); } catch {} }
  renderPairCard();
});

$('open-settings').addEventListener('click', () => { renderPaired(); renderFolder(); $('settings').showModal(); });
$('open-guide').addEventListener('click', () => $('guide').showModal());
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());
for (const d of document.querySelectorAll('dialog')) {
  d.addEventListener('click', (e) => { if (e.target === d && !['ask', 'wait'].includes(d.id)) d.close(); });
}
$('guide').addEventListener('close', () => localStorage.setItem(KEY.guide, '1'));

// ---------------------------------------------------------------- boot
function renderAll() { renderPairCard(); renderSend(); setStatus(); }

hub.on('up', () => { setStatus(); if (startCode) { const c = startCode; startCode = null; fillCode(c); } });
hub.on('down', setStatus);
hub.on('limit', () => {
  $('limit-card').classList.toggle('hidden', !hub.limited);
  $('limit-text').textContent = limitText();
  setStatus();
  renderNearby();
});
hub.on('peers', () => { renderNearby(); });
addEventListener('online', () => { if (!hub.up && !hub.stopped) hub.open(); });
addEventListener('offline', setStatus);
addEventListener('pagehide', () => {
  for (const l of links.values()) hub.signal(l.peer, { bye: true });
  hub.send({ t: 'bye' });
});
addEventListener('pageshow', (e) => { if (e.persisted && !hub.up) hub.open(); });

// /?c=CODE (QR / copied link) or legacy /?join=CODE → go straight to sending to that device.
const qs = new URLSearchParams(location.search);
let startCode = normCode(qs.get('c') || qs.get('join') || '');
if (startCode.length !== 6) startCode = null;
if (qs.has('c') || qs.has('join')) history.replaceState(null, '', '/');

renderAll();
renderEmpty();
initFolder();
if (startCode) setMode('send');
else if (!localStorage.getItem(KEY.guide)) $('guide').showModal();
hub.open();
