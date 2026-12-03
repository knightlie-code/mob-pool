// Coordinator HTTP server. Zero external dependencies -- Node built-ins only.
//
//   GET  /api/job                                       -> blinded target + walk params
//   POST /api/register  { payoutAddress, label, device, dpBits } -> { workerId, token, dpBits }
//   POST /api/submit    { workerId, token, dps:[{x,d,t}] }      -> { solved, dead, credited, rejected }
//   GET  /api/stats                                     -> live pool stats + payout preview
//   GET  /api/leaderboard                               -> credited work per worker
//   GET  /*                                             -> static site (web/) and /src modules
//
// Environment:
//   PUZZLE=140          puzzle number from src/puzzles.js (default 40)
//   TEST_BITS=72        instead of PUZZLE: a random key of that size (GPU self-test)
//   DP_BITS=37          top DP level; GPUs filter their 32-bit DPs up to this
//   MIN_DP_BITS=14      lowest level a slow device may register with
//   BLIND_BITS          default range-8 (see coordinator/pool.js)
//   VERIFY_FRAC=1       fraction of points re-derived from their distance (1 = all)
//   BANK_MAX_MB=4096    herd bank size cap; the least-walked free walks go first
//   BANK_LEASE_HOURS=12 a client unseen this long gives its walks back to the bank
//   DATA_DIR, PORT
//
// Herd bank (coordinator/bank.js), all authenticated with workerId + token:
//   POST /api/bank/take  { herd, tame, wild }  -> packed walks (octet-stream)
//   POST /api/bank/sync  one JSON line { workerId, token, herd, release } + packed walks
//   POST /api/bank/check { herds: [...] }      -> { held: { name: count } }

import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { Pool } from './pool.js';
import { DPStore } from './store.js';
import { Bank } from './bank.js';
import { getPuzzle } from '../src/puzzles.js';
import { mulGFast, toAffine, compress } from '../src/secp.js';
import { PROTOCOL, bankBounds } from '../src/rck.js';

// Base58Check P2PKH address of a compressed pubkey (hex).
function p2pkhAddress(pubHex) {
  const sha = (b) => crypto.createHash('sha256').update(b).digest();
  const v = Buffer.concat([Buffer.from([0]), crypto.createHash('ripemd160').update(sha(Buffer.from(pubHex, 'hex'))).digest()]);
  const buf = Buffer.concat([v, sha(sha(v)).subarray(0, 4)]);
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + buf.toString('hex')), out = '';
  while (n > 0n) { out = A[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b) break; out = '1' + out; }
  return out;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'web');

const PORT = Number(process.env.PORT || 8140);
const TEST_BITS = Number(process.env.TEST_BITS || 0);
const PUZZLE = TEST_BITS ? `test${TEST_BITS}` : Number(process.env.PUZZLE || 40);
// On Railway the container's own disk is wiped by every redeploy, which would throw away
// the blinding secret and every point. Only a volume survives, so require one.
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const DATA_DIR = path.resolve(process.env.DATA_DIR
  || (VOLUME ? path.join(VOLUME, `${PROTOCOL}-puzzle-${PUZZLE}`) : path.join(ROOT, 'data', `${PROTOCOL}-puzzle-${PUZZLE}`)));
if (process.env.RAILWAY_SERVICE_ID) {
  const inVolume = VOLUME && (DATA_DIR + path.sep).startsWith(path.resolve(VOLUME) + path.sep);
  if (!inVolume) {
    console.error(VOLUME
      ? `DATA_DIR ${DATA_DIR} is not on the volume (${VOLUME}); it would be wiped by the next redeploy. Refusing to start.`
      : 'No volume attached: the pool secret and every point would be wiped by the next redeploy. Refusing to start.\n'
        + 'Attach one (railway volume add --mount-path /data) and redeploy.');
    process.exit(1);
  }
}
const store = new DPStore(DATA_DIR);
const meta = store.loadJSON('pool.json') || {};

// ---- target ----
let bits, pub;
if (TEST_BITS) {
  if (!meta.testKey) {
    const k = (1n << BigInt(TEST_BITS - 1)) | BigInt('0x' + crypto.randomBytes(Math.ceil(TEST_BITS / 8)).toString('hex'))
      & ((1n << BigInt(TEST_BITS - 1)) - 1n);
    meta.testKey = k.toString(16);
  }
  bits = TEST_BITS;
  pub = compress(toAffine(mulGFast(BigInt('0x' + meta.testKey))));
} else {
  const pz = getPuzzle(PUZZLE);
  ({ bits, pub } = pz);
  // never search a mistyped key: the pubkey must hash to the puzzle address
  if (pz.address && p2pkhAddress(pub) !== pz.address) {
    console.error(`puzzle ${PUZZLE}: pubkey ${pub} does not hash to ${pz.address}; refusing to start`);
    process.exit(1);
  }
}
const range = bits - 1;
const DP_BITS = Number(process.env.DP_BITS || process.env.STORE_BITS || Math.max(4, Math.min(37, Math.floor(range / 2) - 10)));
const MIN_DP_BITS = Number(process.env.MIN_DP_BITS || Math.max(1, DP_BITS - 23));
const BLIND_BITS = Number(process.env.BLIND_BITS ?? meta.blindBits ?? Math.max(0, range - 8));
const VERIFY_FRAC = Number(process.env.VERIFY_FRAC ?? 1);

const pool = new Pool({ pub, bits, blindBits: BLIND_BITS, dpBits: DP_BITS, minDpBits: MIN_DP_BITS,
  c: meta.c ? BigInt('0x' + meta.c) : null });
Object.assign(meta, { protocol: PROTOCOL, puzzle: PUZZLE, bits, blindBits: BLIND_BITS, c: pool.c.toString(16) });
if (meta.solved) pool.solved = meta.solved;
store.saveJSON('pool.json', meta);

let n = 0;
const entries = [];
for (const e of store.entries()) { entries.push(e); n++; }
pool.rehydrate(entries);
pool.restoreLedger(store.loadJSON('ledger.json'));
pool.onInsert = (xHex, d, type, worker) => store.add(xHex, d, type, worker);
if (n) console.log(`rehydrated ${n} DPs, ${pool.ledger.size} ledger entries`);

// ---- workers (persisted, token hashes only) ----
const workers = new Map(Object.entries(store.loadJSON('workers.json') || {}));
for (const w of workers.values()) w.created ||= Date.now();
const hashTok = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
let dirty = false;

// ---- herd bank ----
// A worker may hold walks in proportion to the speed it has proven with credited
// work (1 walk per 2,000 jumps/s, plus 1,024 to start): a 4090 can take a full
// herd, a phone a few dozen, and nobody can drain the bank without doing work.
const rateOf = (id) => {
  const w = workers.get(id), e = pool.ledger.get(id);
  if (!w || !e) return 0;
  return e.work / Math.max(600, (Date.now() - w.created) / 1000);
};
// Default cap: 4 GB, but never more than 40% of the data disk, so on a small volume
// (Railway Hobby starts at 5 GB) the bank cannot crowd out the point log.
const diskBytes = (() => { try { const s = fs.statfsSync(DATA_DIR); return s.blocks * s.bsize; } catch { return Infinity; } })();
const bankMaxBytes = process.env.BANK_MAX_MB ? Number(process.env.BANK_MAX_MB) * 2 ** 20
  : Math.min(4096 * 2 ** 20, Math.floor(0.4 * diskBytes));
const bank = new Bank(path.join(DATA_DIR, 'bank'), {
  bounds: bankBounds(pool.ctx),
  maxBytes: bankMaxBytes,
  leaseIdleMs: Number(process.env.BANK_LEASE_HOURS || 12) * 3600e3,
  allowance: (id) => Number(process.env.BANK_MIN_ALLOWANCE || 1024) + Math.floor(rateOf(id) / 2000),
  workOf: (id) => (pool.ledger.get(id) || {}).work || 0,
});
setInterval(() => {
  const n = bank.expire((id) => (workers.get(id) || {}).lastSeen);
  if (n) console.log(`bank: ${n} herd(s) of idle workers returned to the free pool`);
}, 60000).unref();

// A failed save (usually a full disk) must not take the pool down: unsaved points stay
// queued in memory and go out on the next try, e.g. once the volume has been grown.
let lastSaveError = 0;
function persist() {
  try {
    store.flush();
    bank.save();
    if (!dirty) return;
    store.saveJSON('workers.json', Object.fromEntries(workers));
    store.saveJSON('ledger.json', Object.fromEntries(pool.ledger));
    dirty = false;
  } catch (e) {
    if (Date.now() - lastSaveError > 600e3) {
      console.error(`could not save pool state (${e.code || e.message}); ${store.pending.length} points waiting in memory. `
        + 'If the disk is full, grow it: nothing is lost while this process keeps running.');
      lastSaveError = Date.now();
    }
  }
}
setInterval(persist, 10000).unref();
setInterval(() => {
  try {
    const s = fs.statfsSync(DATA_DIR);
    if (s.bavail / s.blocks < 0.1) console.warn(`data disk ${Math.round(100 * (1 - s.bavail / s.blocks))}% full (${DATA_DIR}); grow it before it fills`);
  } catch { /* statfs unsupported */ }
}, 3600e3).unref();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { persist(); process.exit(0); });

// ---- http ----
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function send(res, code, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type' });
  res.end(data);
}

function readRaw(req, limit) {
  return new Promise((resolve) => {
    const parts = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { req.destroy(); resolve(null); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
}

function auth(body) {
  const w = workers.get(body.workerId);
  if (!w || w.tokenHash !== hashTok(body.token)) return null;
  w.lastSeen = Date.now();
  return w;
}

function readBody(req, limit = 4e6) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > limit) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

const isActive = (w) => w.lastSeen && Date.now() - w.lastSeen < 90000;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return send(res, 204, '');

  if (url.pathname === '/api/job' && req.method === 'GET') {
    return send(res, 200, { puzzle: PUZZLE, ...pool.job(), solved: !!pool.solved });
  }

  if (url.pathname === '/api/register' && req.method === 'POST') {
    const body = await readBody(req, 4096);
    const workerId = 'w_' + crypto.randomBytes(6).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    const w = {
      id: workerId, tokenHash: hashTok(token),
      payoutAddress: String(body.payoutAddress || '').slice(0, 96),
      label: String(body.label || workerId).slice(0, 40),
      device: String(body.device || 'unknown').slice(0, 40),
      dpBits: pool.clampDP(body.dpBits), spot: 0, strikes: 0, lastSeen: Date.now(), created: Date.now(),
    };
    workers.set(workerId, w);
    dirty = true;
    return send(res, 200, { workerId, token, dpBits: w.dpBits });
  }

  if (url.pathname === '/api/submit' && req.method === 'POST') {
    const body = await readBody(req);
    const w = workers.get(body.workerId);
    if (!w || w.tokenHash !== hashTok(body.token)) return send(res, 401, { error: 'unknown worker' });
    if (w.strikes >= 3) return send(res, 403, { error: 'worker disabled after invalid submissions' });
    w.lastSeen = Date.now();
    const dps = Array.isArray(body.dps) ? body.dps.slice(0, 5000) : [];
    const r = pool.submit(w, dps, { verifyFrac: VERIFY_FRAC });
    dirty = true;
    if (r.fraud) {
      w.strikes++;
      console.warn(`worker ${body.workerId} sent a point that does not match its distance (strike ${w.strikes})`);
      return send(res, 422, { error: 'a submitted point does not match its distance; batch rejected', strikes: w.strikes });
    }
    if (r.solved && !meta.solved) {
      meta.solved = r.solved;
      store.saveJSON('pool.json', meta);
      persist();
      console.log(`\n*** SOLVED by ${r.solved.byWorker} x ${r.solved.otherWorker} ***`);
      console.log(`*** key = ${r.solved.key} ***\n`);
    }
    return send(res, 200, {
      solved: r.solved ? { by: r.solved.byWorker, other: r.solved.otherWorker } : null,
      dead: r.dead, credited: r.credited, rejected: r.rejected,
    });
  }

  if (url.pathname === '/api/bank/take' && req.method === 'POST') {
    const body = await readBody(req, 4096);
    const w = auth(body);
    if (!w) return send(res, 401, { error: 'unknown worker' });
    if (pool.solved) return send(res, 200, Buffer.alloc(0), 'application/octet-stream');
    try {
      const out = bank.take(w.id, String(body.herd || 'main'), Number(body.tame) || 0, Number(body.wild) || 0,
        { slowFirst: rateOf(w.id) < 1e8 });   // below ~1% of a 4090: give it the least-walked walks
      return send(res, 200, out, 'application/octet-stream');
    } catch (e) { return send(res, 400, { error: e.message }); }
  }

  if (url.pathname === '/api/bank/sync' && req.method === 'POST') {
    const raw = await readRaw(req, 64 * 2 ** 20);
    if (!raw) return send(res, 413, { error: 'herd too large for one request' });
    const nl = raw.indexOf(10);
    let head = {};
    try { head = JSON.parse(raw.subarray(0, nl < 0 ? raw.length : nl).toString('utf8')); } catch { /* 401 below */ }
    const w = auth(head);
    if (!w) return send(res, 401, { error: 'unknown worker' });
    try {
      const r = bank.sync(w.id, String(head.herd || 'main'), nl < 0 ? Buffer.alloc(0) : raw.subarray(nl + 1),
        { release: !!head.release });
      return send(res, 200, r);
    } catch (e) { return send(res, 400, { error: e.message }); }
  }

  if (url.pathname === '/api/bank/check' && req.method === 'POST') {
    const body = await readBody(req, 4096);
    const w = auth(body);
    if (!w) return send(res, 401, { error: 'unknown worker' });
    return send(res, 200, { held: bank.check(w.id, Array.isArray(body.herds) ? body.herds.slice(0, 64).map(String) : []) });
  }

  if (url.pathname === '/api/stats' && req.method === 'GET') {
    const active = [...workers.values()].filter(isActive).length;
    return send(res, 200, {
      ...pool.stats(), puzzle: PUZZLE, activeWorkers: active, registeredWorkers: workers.size,
      dpBits: DP_BITS, minDpBits: MIN_DP_BITS, uptimeSec: Math.round((Date.now() - pool.startedAt) / 1000),
      payout: pool.payout(), bank: bank.stats(),
    });
  }

  if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
    const rows = [...pool.ledger.entries()].map(([id, e]) => {
      const w = workers.get(id) || {};
      return { id, label: w.label || id, device: w.device || '-', shares: e.work, dps: e.dps,
        pct: pool.totalWork ? (100 * e.work / pool.totalWork) : 0, active: isActive(w) };
    }).sort((a, b) => b.shares - a.shares).slice(0, 200);
    return send(res, 200, { workers: rows, totalWork: pool.totalWork, totalDPs: pool.totalDPs });
  }

  // shared ES modules, so the browser worker runs the exact same engine
  if (url.pathname.startsWith('/src/')) {
    const f = path.join(ROOT, path.normalize(url.pathname));
    if (f.startsWith(path.join(ROOT, 'src') + path.sep) && fs.existsSync(f)) return send(res, 200, fs.readFileSync(f), 'text/javascript');
  }

  const p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.join(WEB, path.normalize(p));
  if (file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  }
  return send(res, 404, { error: 'not found' });
});

// Clients reuse connections between submits; a server that closes idle ones
// sooner than they expect makes the next request fail with ECONNRESET.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, () => {
  console.log(`coordinator: puzzle ${PUZZLE} (${bits} bits), protocol ${PROTOCOL}, DP ${MIN_DP_BITS}..${DP_BITS}, blind ${BLIND_BITS} bits`);
  console.log(`listening on http://localhost:${PORT}  data: ${DATA_DIR}  bank cap: ${Math.round(bankMaxBytes / 2 ** 20)} MB`);
});
