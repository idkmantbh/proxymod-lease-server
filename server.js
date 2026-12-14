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

// Shard checks across devices: one device asks, every device's bots answer on their next sync.
const SHARDS_ASK_MS = 60 * 1000; // a request is offered to devices for this long
/** id -> { at, by, kind, name, min, answers: Map<device, bots[]> } (only the last few) */
const shardRequests = new Map();

/** The newest request still on offer, as devices see it: { id, kind, name, min } or null. */
function latestShardsRequest() {
  let last = null;
  for (const [id, r] of shardRequests) {
    if (Date.now() - r.at < SHARDS_ASK_MS) last = { id, kind: r.kind, name: r.name, min: r.min, cmd: r.cmd };
  }
  return last;
}

function hostOf(key) {
  const p = String(key).split('|');
  return (p.length > 1 ? p[1] : String(key)).toLowerCase();
}

function expire() {
  const now = Date.now();
  for (const [d, v] of devices) if (now - v.seen > EXPIRE_MS) devices.delete(d);
}

/**
 * Device holding the same proxy or the same real IP; else null. When both real IPs are known
 * they decide (sessions on one residential gateway exit on different IPs); otherwise the same
 * proxy address counts as the same IP.
 */
function conflict(device, key, ip) {
  const host = hostOf(key);
  for (const [d, v] of devices) {
    if (d === device) continue;
    for (const [k, kip] of v.keys) {
      const kHost = hostOf(k);
      if (k === key) return d;
      if (ip && kip) {
        if (ip === kip) return d;
        continue;
      }
      if (kHost === host) return d;
      if (ip && kHost === ip) return d;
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
    return { others: others(b.device), rejected, shardsRequest: latestShardsRequest() };
  },
  // A device asks every device for its bots' shards (kind "check"), or to pay them all to
  // a player (kind "pay": name, min).
  '/shards/request'(b) {
    // check / pay = shards, blocks / sellblocks = claim blocks, bal / paybal = money, cmd = any command
    const KINDS = ['check', 'pay', 'blocks', 'sellblocks', 'bal', 'paybal', 'cmd'];
    const kind = KINDS.includes(b.kind) ? b.kind : 'check';
    const name = typeof b.name === 'string' ? b.name.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) : '';
    if ((kind === 'pay' || kind === 'paybal') && !name) return { error: 'player name missing' };
    const cmd = typeof b.cmd === 'string' ? b.cmd.replace(/^\/+/, '').replace(/[\r\n]/g, ' ').slice(0, 256) : '';
    if (kind === 'cmd' && !cmd) return { error: 'command missing' };
    const min = Number.isInteger(b.min) && b.min > 0 ? b.min : 10;
    // random, so ids from before a restart never look like new ones
    let id;
    do id = crypto.randomInt(1, 2 ** 31 - 1); while (shardRequests.has(id));
    shardRequests.set(id, { at: Date.now(), by: b.device, kind, name, min, cmd, answers: new Map() });
    while (shardRequests.size > 10) shardRequests.delete(shardRequests.keys().next().value);
    touch(b.device);
    return { id };
  },
  // A device's answer: bots = [{ n: name, s: shards or -1 }]
  '/shards/report'(b) {
    const r = shardRequests.get(Number(b.id));
    if (!r) return { ok: false };
    const bots = [];
    for (const e of Array.isArray(b.bots) ? b.bots.slice(0, 500) : []) {
      if (e && typeof e.n === 'string') bots.push({ n: e.n.slice(0, 32), s: Number.isFinite(e.s) ? e.s : -1 });
    }
    r.answers.set(b.device, bots);
    return { ok: true };
  },
  // Answers so far, and the devices that are online but haven't answered.
  '/shards/results'(b) {
    const r = shardRequests.get(Number(b.id));
    if (!r) return { answers: {}, waiting: [] };
    const answers = {};
    for (const [d, bots] of r.answers) answers[d] = bots;
    const waiting = [];
    for (const d of devices.keys()) if (!r.answers.has(d)) waiting.push(d);
    return { answers, waiting };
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
