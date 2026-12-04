// Coordinator HTTP server. Zero external dependencies -- Node built-ins only.
//
//   GET  /api/job                                       -> blinded target + walk params
//   POST /api/register  { payoutAddress, kind, dpBits }         -> { workerId, token, dpBits, name }
//   POST /api/submit    { workerId, token, dps:[{x,d,t}] }      -> { solved, dead, credited, rejected, receipt }
//   GET  /api/stats                                     -> live pool stats + payout preview
//   GET  /api/leaderboard                               -> credited work per worker
//   GET  /*                                             -> static site (web/) and /src modules
//
// Public ledger (coordinator/ledger.js, checked by tools/audit.js):
//   GET  /api/ledger          rules, signed head of the point log, signing key, the payout once solved;
//                             after the payout also the key, the blinding secret c and the txids
//   GET  /api/ledger/credits  every contributor: public name, address fingerprint (the address itself
//                             after the payout), DP level, points, work
//
// Privacy: the pool takes no name and nothing about the machine but its kind (cpu, gpu, browser).
// Contributors appear under a name made from their random worker id (src/names.js), and payout
// addresses stay private until the payout transaction makes them public anyway.
//   GET  /api/ledger/log      the whole point log, once the prize is paid (Range requests work).
//                             Not before: tame points are plain multiples of G, so anyone searching
//                             #140 with the same jump rules could use them against the real key.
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
//   PAYOUT_TXIDS        once the payout transaction(s) are broadcast: their txids, comma-separated.
//                       Releases the key, c and the point log. Known test keys release at once.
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
import { PRIZE_SATS, MIN_PAYOUT_SATS, SPLIT, payoutJSON, addressId } from './payout.js';
import { publicName, KINDS } from '../src/names.js';
import { headMessage, receiptMessage, newSigningKey, signer } from './ledger.js';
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
meta.signKey ||= newSigningKey();
Object.assign(meta, { protocol: PROTOCOL, puzzle: PUZZLE, bits, blindBits: BLIND_BITS, c: pool.c.toString(16) });
if (meta.solved) pool.solved = meta.solved;
store.saveJSON('pool.json', meta);
const signing = signer(meta.signKey);
const TARGET = pool.job().targetX;

// The key, c and the point log stay private until the prize is paid: published early, the key
// could be swept by anyone, and the points would help outside searchers. Test keys are public.
const KNOWN_KEY = !!TEST_BITS || getPuzzle(PUZZLE).key != null;
const PAYOUT_TXIDS = String(process.env.PAYOUT_TXIDS || '').split(/[\s,]+/).filter((t) => /^[0-9a-f]{64}$/i.test(t));
const released = () => !!pool.solved && (KNOWN_KEY || PAYOUT_TXIDS.length > 0);

// ---- workers (persisted, token hashes only) ----
const workers = new Map(Object.entries(store.loadJSON('workers.json') || {}));
for (const w of workers.values()) w.created ||= Date.now();
// Older versions kept a name (often the computer's) and a hardware string; keep only the kind.
const kindOf = (kind, device = '', label = '') => (KINDS[kind] ? kind
  : /gpu/i.test(device) ? 'gpu' : /^browser-/.test(label) ? 'browser' : 'cpu');
let scrubbed = 0;
for (const w of workers.values()) {
  if (!('label' in w) && !('device' in w)) continue;
  w.kind = kindOf(w.kind, w.device, w.label);
  delete w.label; delete w.device;
  scrubbed++;
}
if (scrubbed) {
  store.saveJSON('workers.json', Object.fromEntries(workers));
  console.log(`removed names and machine details from ${scrubbed} worker record(s)`);
}
const hashTok = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
let dirty = false;

// ---- the point log is the ledger ----
const entries = store.load((id) => (workers.get(id) || {}).dpBits);
pool.rehydrate(entries);
pool.onCredit = (xHex, d, type, worker, dp) => store.add(xHex, d, type, worker, dp);
if (entries.length) console.log(`rehydrated ${entries.length} points from ${pool.ledger.size} contributors; log sha256 ${store.head().sha256}`);

const addressOf = (id) => (workers.get(id) || {}).payoutAddress || '';
let payoutCache = null, payoutAt = 0;
function currentPayout() {   // recomputed at most every 10 s, and at once after a solve
  if (!payoutCache || Date.now() - payoutAt > 10000 || (pool.solved && !payoutCache.crackers.length)) {
    payoutCache = pool.payout(addressOf);
    payoutAt = Date.now();
  }
  return payoutCache;
}

// the payout with address fingerprints in place of addresses, for before the release
function fingerprinted(p) {
  const j = payoutJSON(p);
  for (const o of j.outputs) { o.address = addressId(o.address); o.script = o.address; }
  for (const b of j.belowMinimum) b.address = addressId(b.address);
  for (const u of j.unpayable) u.address = '';
  return j;
}

function signedHead() {
  const h = { puzzle: String(PUZZLE), target: TARGET, ...store.head() };
  return { ...h, sig: signing.sign(headMessage(h)) };
}

// what the pool has durably credited to this worker, signed: proof for the worker if the
// published log ever says otherwise
function receiptFor(id) {
  const h = store.head(), t = store.tally(id);
  const r = { puzzle: String(PUZZLE), target: TARGET, bytes: h.bytes, lines: h.lines, sha256: h.sha256, at: h.at,
    worker: id, dps: t.dps, work: t.work.toString() };
  return { ...r, signKey: signing.publicKey, sig: signing.sign(receiptMessage(r)) };
}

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
    // any name or machine description an older client sends is not kept, only its kind
    const w = {
      id: workerId, tokenHash: hashTok(token),
      payoutAddress: String(body.payoutAddress || '').trim().slice(0, 96),
      kind: kindOf(body.kind, String(body.device || ''), String(body.label || '')),
      dpBits: pool.clampDP(body.dpBits), spot: 0, strikes: 0, lastSeen: Date.now(), created: Date.now(),
    };
    workers.set(workerId, w);
    dirty = true;
    return send(res, 200, { workerId, token, dpBits: w.dpBits, name: publicName(workerId) });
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
      dead: r.dead, credited: r.credited, rejected: r.rejected, receipt: receiptFor(w.id),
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
    const st = pool.stats();
    if (st.solved && released()) st.solved.key = pool.solved.key;
    const p = currentPayout();
    return send(res, 200, {
      ...st, puzzle: PUZZLE, activeWorkers: active, registeredWorkers: workers.size,
      dpBits: DP_BITS, minDpBits: MIN_DP_BITS, uptimeSec: Math.round((Date.now() - pool.startedAt) / 1000),
      released: released(), payoutTxids: released() ? PAYOUT_TXIDS : [],
      ledgerHead: (({ lines, sha256 }) => ({ lines, sha256 }))(store.head()),
      payout: { prizeSats: Number(p.prizeSats), minSats: Number(p.minSats), crackerSats: Number(p.crackerPot),
        poolSats: Number(p.poolPot), operatorSats: Number(p.operatorSats), paidAddresses: p.outputs.length,
        belowMinimum: p.belowMinimum.length, unpayable: p.unpayable.length, preview: !pool.solved },
      bank: bank.stats(),
    });
  }

  if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
    // each worker's part of its address's payout if the key were found now (4/14 pot only)
    const pay = new Map();
    const p = currentPayout();
    for (const o of p.outputs) for (const id of o.workers) {
      const work = BigInt((pool.ledger.get(id) || { work: 0 }).work);
      pay.set(id, { status: 'paid', sats: o.work ? Number(o.poolSats * work / o.work) : 0 });
    }
    for (const b of p.belowMinimum) for (const id of b.workers) pay.set(id, { status: 'below-minimum', sats: 0 });
    for (const u of p.unpayable) pay.set(u.worker, { status: 'no-address', sats: 0 });
    const rows = [...pool.ledger.entries()].map(([id, e]) => {
      const w = workers.get(id) || {};
      const py = pay.get(id) || { status: 'paid', sats: 0 };
      return { id, name: publicName(id), kind: KINDS[w.kind] || '-', shares: e.work, dps: e.dps,
        pct: pool.totalWork ? (100 * e.work / pool.totalWork) : 0, active: isActive(w),
        payoutSats: py.sats, payStatus: py.status };
    }).sort((a, b) => b.shares - a.shares).slice(0, 200);
    return send(res, 200, { workers: rows, totalWork: pool.totalWork, totalDPs: pool.totalDPs,
      minPayoutSats: Number(MIN_PAYOUT_SATS) });
  }

  if (url.pathname === '/api/ledger' && req.method === 'GET') {
    const open = released();
    return send(res, 200, {
      puzzle: PUZZLE, protocol: PROTOCOL, bits, range, blindBits: BLIND_BITS, pub, targetX: TARGET,
      targetPub: pool.job().targetPub, signKey: signing.publicKey, head: signedHead(),
      rules: { prizeSats: Number(PRIZE_SATS), minPayoutSats: Number(MIN_PAYOUT_SATS),
        split: Object.fromEntries(Object.entries(SPLIT).map(([k, v]) => [k, Number(v)])),
        fee: 'paid out of the operator share' },
      solved: pool.stats().solved,
      payout: pool.solved ? (open ? payoutJSON(currentPayout()) : fingerprinted(currentPayout())) : null,
      released: open,
      payoutTxids: open ? PAYOUT_TXIDS : [],
      secret: open ? { c: pool.c.toString(16), key: pool.solved.key } : null,
      log: open ? '/api/ledger/log' : null,
    });
  }

  if (url.pathname === '/api/ledger/credits' && req.method === 'GET') {
    const open = released();
    const rows = [...pool.ledger.entries()].map(([id, e]) => {
      const w = workers.get(id) || {};
      return { id, name: publicName(id), addressId: addressId(w.payoutAddress), ...(open ? { address: w.payoutAddress || '' } : {}),
        dpBits: w.dpBits, dps: e.dps, work: BigInt(e.work).toString() };
    });
    return send(res, 200, { head: signedHead(), workers: rows });
  }

  if (url.pathname === '/api/ledger/log' && req.method === 'GET') {
    if (!released()) {
      return send(res, 403, { error: 'the point log is published once the prize is paid; '
        + 'before that its tame points would help anyone searching the real key' });
    }
    const end = store.head().bytes;   // nothing is appended after a solve
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const from = m ? Number(m[1]) : 0, to = m && m[2] ? Math.min(Number(m[2]) + 1, end) : end;
    if (from > to || from > end) return send(res, 416, { error: 'bad range' });
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'text/plain', 'Content-Length': to - from,
      'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*',
      ...(m ? { 'Content-Range': `bytes ${from}-${to - 1}/${end}` } : {}) });
    if (to === from) return res.end();
    return fs.createReadStream(path.join(DATA_DIR, 'dps.log'), { start: from, end: to - 1 }).pipe(res);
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
