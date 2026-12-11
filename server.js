// Proxy Mod lease server: makes sure two devices (or game instances) never use the same proxy
// or the same real IP at once. Keeps everything in memory; devices claim their proxies again
// within seconds after a restart. Set the SECRET environment variable; every request must send it.
'use strict';
const http = require('http');
const crypto = require('crypto');

const SECRET = process.env.SECRET || '';
const PORT = Number(process.env.PORT) || 10000;
const EXPIRE_MS = 90 * 1000; // a device that stops checking in frees its proxies after this

/** device -> { keys: Map<key, ip|null>, seen: ms } */
const devices = new Map();

function hostOf(key) {
  const p = String(key).split('|');
  return (p.length > 1 ? p[1] : String(key)).toLowerCase();
}

function expire() {
  const now = Date.now();
  for (const [d, v] of devices) if (now - v.seen > EXPIRE_MS) devices.delete(d);
}

/** Device holding the same proxy, the same proxy address, or the same real IP; else null. */
function conflict(device, key, ip) {
  const host = hostOf(key);
  for (const [d, v] of devices) {
    if (d === device) continue;
    for (const [k, kip] of v.keys) {
      const kHost = hostOf(k);
      if (k === key || kHost === host) return d;
      if (ip && (kip === ip || kHost === ip)) return d;
      if (kip && kip === host) return d;
    }
  }
  return null;
}

function others(device) {
  const out = [];
  for (const [d, v] of devices) {
    if (d === device) continue;
    for (const [k, ip] of v.keys) out.push({ k, ip, device: d });
  }
  return out;
}

function touch(device) {
  let v = devices.get(device);
  if (!v) devices.set(device, (v = { keys: new Map(), seen: 0 }));
  v.seen = Date.now();
  return v;
}

function cleanIp(ip) {
  return typeof ip === 'string' && ip ? ip.toLowerCase() : null;
}

const routes = {
  // Replaces this device's list; keys another device already holds are refused (not stored).
  '/sync'(b) {
    const v = touch(b.device);
    const keys = new Map();
    const rejected = [];
    for (const e of Array.isArray(b.keys) ? b.keys : []) {
      if (!e || typeof e.k !== 'string') continue;
      const ip = cleanIp(e.ip);
      if (conflict(b.device, e.k, ip)) rejected.push(e.k);
      else keys.set(e.k, ip);
    }
    v.keys = keys;
    return { others: others(b.device), rejected };
  },
  // Claims one proxy for this device if no other device has it (or its IP).
  '/claim'(b) {
    if (typeof b.k !== 'string') return { ok: false, by: 'bad request' };
    const ip = cleanIp(b.ip);
    const by = conflict(b.device, b.k, ip);
    if (by) return { ok: false, by };
    touch(b.device).keys.set(b.k, ip);
    return { ok: true };
  },
  // Gives up one proxy.
  '/release'(b) {
    const v = devices.get(b.device);
    if (v && typeof b.k === 'string') v.keys.delete(b.k);
    return { ok: true };
  },
};

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function keyOk(given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

http.createServer((req, res) => {
  if (req.method === 'GET') {
    // health check (Render pings this); shows nothing about the leases
    return send(res, 200, { ok: true, service: 'proxymod-lease-server' });
  }
  const route = Object.prototype.hasOwnProperty.call(routes, req.url) ? routes[req.url] : null;
  if (req.method !== 'POST' || !route) return send(res, 404, { error: 'not found' });
  if (!SECRET) return send(res, 503, { error: 'SECRET is not set on the server' });
  if (!keyOk(req.headers['x-proxymod-key'])) return send(res, 401, { error: 'wrong key' });
  let data = '';
  req.on('data', (c) => {
    data += c;
    if (data.length > 256 * 1024) req.destroy();
  });
  req.on('end', () => {
    let b;
    try {
      b = JSON.parse(data || '{}');
    } catch {
      return send(res, 400, { error: 'bad json' });
    }
    if (!b || typeof b.device !== 'string' || !b.device) return send(res, 400, { error: 'device missing' });
    expire();
    send(res, 200, route(b));
  });
}).listen(PORT, () => console.log(`proxymod lease server on port ${PORT}`));
