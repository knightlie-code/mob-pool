// Coordinator HTTP server. Zero external dependencies -- Node built-ins only.
//
//   GET  /api/job                                       -> blinded target + walk params + newest client version
//   GET  /api/map?since=<seq>                           -> cells (top 11 bits of x) and types of the last points
//   POST /api/register  { payoutAddress, kind, hardware, dpBits } -> { workerId, token, dpBits, name }
//   POST /api/submit    { workerId, token, dps:[{x,d,t}], hardware? } -> { solved, dead, credited, rejected, receipt }
//   GET  /api/stats                                     -> live pool stats + payout preview
//   GET  /api/leaderboard                               -> credited work and rate per contributor (one row
//                                                          per payout address, however many worker ids)
//   POST /api/address   { address }                     -> that address's total over all its worker ids
//   GET  /api/history                                   -> credited work every 5 minutes, last 30 days
//   GET  /api/origin                                    -> { origin }: the address other devices reach this pool at
//   GET  /install.sh, /install.ps1                      -> one-line installers (install/), pointed at this pool
//   GET  /client.tar.gz                                 -> the CPU worker they run (coordinator/bundle.js)
//   GET  /compose.yaml                                  -> compose.yaml with SERVER defaulting to this pool
//   GET  /*                                             -> static site (web/) and /src modules
//
// Public ledger (coordinator/ledger.js, checked by tools/audit.js):
//   GET  /api/ledger          rules, signed head of the point log, signing key, the payout once solved;
//                             after the payout also the key, the blinding secret c and the txids
//   GET  /api/ledger/credits  every contributor: public name, address fingerprint (the address itself
//                             after the payout), DP level, points, work
//
// Privacy: the pool takes no name and no computer name. About the machine it keeps the kind (cpu,
// gpu, browser) and a hardware label rebuilt from known model patterns (src/hardware.js), like
// "Apple M4", "RTX 4080" or "Mac" for a browser; any other text a client sends is dropped.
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
//   BTC_PRICE_URL       where the front page's BTC price comes from, hourly: comma-separated, tried in
//                       order (default mempool.space, then Coinbase); "off" for none, and then the page
//                       shows no dollar figures
//   POOL_URL            this pool's public address, for the installers it serves (default: the
//                       scheme and host each request came in on, X-Forwarded-* behind a proxy)
//
// Herd bank (coordinator/bank.js), all authenticated with workerId + token:
//   POST /api/bank/take  { herd, tame, wild }  -> packed walks (octet-stream)
//   POST /api/bank/sync  one JSON line { workerId, token, herd, release } + packed walks
//   POST /api/bank/check { herds: [...] }      -> { held: { name: count } }

import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { Pool } from './pool.js';
import { DPStore } from './store.js';
import { PRIZE_SATS, MIN_PAYOUT_SATS, SPLIT, payoutJSON, addressId, addressInfo } from './payout.js';
import { publicName, KINDS } from '../src/names.js';
import { hardwareLabel } from '../src/hardware.js';
import { CLIENT_VERSION } from '../src/version.js';
import { History } from './history.js';
import { clientFiles, tarGz } from './bundle.js';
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
// Older versions kept a name (often the computer's) and a free-text device string, which for
// GPUs held the computer's name too. Keep the kind and only the model the device string names.
const kindOf = (kind, device = '', label = '') => (KINDS[kind] ? kind
  : /gpu/i.test(device) ? 'gpu' : /^browser-/.test(label) ? 'browser' : 'cpu');
let scrubbed = 0;
for (const w of workers.values()) {
  if (!('label' in w) && !('device' in w)) continue;
  w.kind = kindOf(w.kind, w.device, w.label);
  w.hardware = hardwareLabel(w.kind, w.device);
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

// The front page's point map: the cells of the last points accepted. A cell is the top 11 bits
// of a point's x (1/2048 of x-space) and its type, nothing else: too little to use a point, and
// nothing about who sent it.
const MAP_KEEP = 600;
const mapRecent = [];          // [seq, cell, type]
let mapSeq = Date.now() * 1000;   // keeps rising across restarts, so a page's ?since never points into a new run
const mapAdd = (xHex, type) => {
  mapRecent.push([++mapSeq, parseInt(xHex.slice(0, 3), 16) >> 1, Number(type) ? 1 : 0]);
  if (mapRecent.length > MAP_KEEP) mapRecent.shift();
};
for (const e of entries.slice(-MAP_KEEP)) mapAdd(e.xHex, e.type);

pool.onCredit = (xHex, d, type, worker, dp) => { store.add(xHex, d, type, worker, dp); mapAdd(xHex, type); };

// ---- measured rates: credited work sampled every minute (coordinator/history.js) ----
const history = new History(DATA_DIR, { sampleMs: Number(process.env.HISTORY_SAMPLE_SEC || 60) * 1000 });
const activeCount = () => [...workers.values()].filter(isActive).length;
// Most workers active at once, kept across restarts. A pool without peak.json starts from the
// busiest sample in history.log.
let peak = store.loadJSON('peak.json') || history.long.reduce((b, [t, , a]) => (a > b.active ? { active: a, at: t } : b), { active: 0, at: 0 });
const notePeak = (active) => {
  if (active > peak.active) { peak = { active, at: Date.now() }; store.saveJSON('peak.json', peak); }
  return active;
};
const takeSample = () => history.sample(pool.totalWork, notePeak(activeCount()), pool.ledger);
setInterval(takeSample, history.sampleMs).unref();

// ---- BTC price for the dollar figures on the front page ----
// sources in order; each answers {"USD": n} (mempool.space) or {"data": {"amount": "n"}} (Coinbase)
const PRICE_URLS = (process.env.BTC_PRICE_URL || (TEST_BITS ? 'off'
  : 'https://mempool.space/api/v1/prices,https://api.coinbase.com/v2/prices/BTC-USD/spot')).split(',').filter((u) => u && u !== 'off');
let btcUsd = null;
async function fetchPrice() {
  if (!PRICE_URLS.length) return;
  let got = false;
  for (const u of PRICE_URLS) {
    try {
      const j = await (await fetch(u, { signal: AbortSignal.timeout(15000) })).json();
      const usd = Number(j.USD ?? j.data?.amount);
      if (usd > 0 && usd < 1e8) { btcUsd = Math.round(usd); got = true; break; }
    } catch { /* next source */ }
  }
  setTimeout(fetchPrice, got ? 3600e3 : 300e3).unref();   // failed: try again in 5 minutes
}
fetchPrice();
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

// Contributors as people see them. A browser that comes back with a new worker id (Safari cleared
// it, another browser, another device) is still the same person if it pays to the same address,
// and the payout already adds work up per address: so the leaderboard and "your total" do too.
// Each group is named after its first worker id. Workers without a usable address stand alone.
let groupCache = null, groupAt = 0;
function contributorGroups() {
  if (groupCache && Date.now() - groupAt < 5000) return groupCache;
  const p = currentPayout(), pay = new Map();
  for (const o of p.outputs) for (const id of o.workers) pay.set(id, { status: 'paid', sats: Number(o.poolSats) });
  for (const b of p.belowMinimum) for (const id of b.workers) pay.set(id, { status: 'below-minimum', sats: 0 });
  for (const u of p.unpayable) pay.set(u.worker, { status: 'no-address', sats: 0 });
  const created = (id) => (workers.get(id) || {}).created ?? Infinity;
  const groups = new Map();
  for (const [id, e] of pool.ledger.entries()) {
    const w = workers.get(id) || {};
    const info = addressInfo(w.payoutAddress || '');
    const key = info ? info.script : 'id:' + id;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { script: info ? info.script : null, ids: [], first: id, work: 0, dps: 0,
      rate: null, active: false, lastSeen: 0, machines: new Set() });
    g.ids.push(id);
    g.work += Number(e.work);
    g.dps += e.dps;
    const r = history.workerRate(id, e.work);
    if (r != null) g.rate = (g.rate || 0) + r;
    g.active ||= isActive(w);
    g.lastSeen = Math.max(g.lastSeen, w.lastSeen || 0);
    if (created(id) < created(g.first)) g.first = id;
    g.machines.add((KINDS[w.kind] || 'Unknown') + (w.hardware ? ' · ' + w.hardware : ''));
  }
  groupCache = [...groups.values()].map((g) => {
    const w = workers.get(g.first) || {};
    const py = pay.get(g.first) || { status: 'paid', sats: 0 };
    return { script: g.script, id: g.first, name: publicName(g.first), count: g.ids.length,
      kind: KINDS[w.kind] || '-', hardware: w.hardware || '', machines: [...g.machines],
      shares: g.work, dps: g.dps, pct: pool.totalWork ? 100 * g.work / pool.totalWork : 0,
      active: g.active, rate: g.rate, idleMin: g.lastSeen ? Math.floor((Date.now() - g.lastSeen) / 60000) : null,
      payoutSats: py.sats, payStatus: py.status };
  }).sort((a, b) => b.shares - a.shares);
  groupAt = Date.now();
  return groupCache;
}
const publicRow = ({ script, ...row }) => row;   // the address itself stays private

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
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json' };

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

// ---- installers: what the Download page's one-line commands fetch ----
// The pool's address as the visitor reached it; POOL_URL overrides. Only a plain scheme and host
// pass, since the answer is written into a script the visitor runs.
const POOL_URL = (process.env.POOL_URL || '').replace(/\/$/, '');
// A pool run on a home machine is reached as localhost there, but other devices on the network
// need the machine's own address, so for a localhost visitor it stands in.
function originOf(req) {
  if (POOL_URL) return POOL_URL;
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = first(req.headers['x-forwarded-proto']) || (req.socket.encrypted ? 'https' : 'http');
  const host = first(req.headers['x-forwarded-host']) || first(req.headers.host);
  const m = /^(\[::1\]|[a-z0-9.-]+)(:\d{1,5})?$/i.exec(host);
  if (!/^https?$/.test(proto) || !m) return null;
  const lan = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(m[1]) && lanAddresses()[0];
  return `${proto}://${lan || m[1]}${m[2] || ''}`;
}

// this machine's IPv4 addresses on a private network, Wi-Fi and Ethernet first; VPN tunnels and
// virtual machines' or containers' networks are not where the other devices are
function lanAddresses() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/^(utun|tun|tap|ppp|ipsec|wg|tailscale|zt|docker|br-|veth|vmnet|vboxnet|bridge|awdl|llw)/i.test(name)) continue;
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal &&
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) found.push({ name, address: a.address });
    }
  }
  const rank = (n) => (/^(en|eth|wl|wi-?fi|ethernet)/i.test(n) ? 0 : 1);
  return found.sort((x, y) => rank(x.name) - rank(y.name)).map((a) => a.address);
}
const INSTALL_FILES = { '/install.sh': 'install/install.sh', '/install.ps1': 'install/install.ps1', '/compose.yaml': 'compose.yaml' };
let clientTgz = null;   // built once: the files cannot change while this process runs
takeSample();   // the first sample, now that workers are known

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return send(res, 204, '');

  if (url.pathname === '/api/job' && req.method === 'GET') {
    return send(res, 200, { puzzle: PUZZLE, ...pool.job(), solved: !!pool.solved, client: CLIENT_VERSION });
  }

  if (url.pathname === '/api/register' && req.method === 'POST') {
    const body = await readBody(req, 4096);
    const workerId = 'w_' + crypto.randomBytes(6).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    // a name an older client sends is not kept; of its device string, only a known model
    const kind = kindOf(body.kind, String(body.device || ''), String(body.label || ''));
    const w = {
      id: workerId, tokenHash: hashTok(token),
      payoutAddress: String(body.payoutAddress || '').trim().slice(0, 96),
      kind, hardware: hardwareLabel(kind, body.hardware ?? body.device),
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
    // clients restate their hardware on their first submit of a run (a GPU rig learns its card names then)
    if (body.hardware !== undefined) w.hardware = hardwareLabel(w.kind, body.hardware);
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
      dead: r.dead, credited: r.credited, rejected: r.rejected, receipt: receiptFor(w.id), client: CLIENT_VERSION,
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

  // ?since=<seq>: only newer points. A since the pool doesn't know (it restarted) gets them all.
  if (url.pathname === '/api/map' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since')) || 0;
    const first = mapRecent.length ? mapRecent[0][0] : mapSeq + 1;
    const full = !(since >= first - 1 && since <= mapSeq);   // a fresh page, or a since from before a restart
    const pts = full ? mapRecent : mapRecent.filter((p) => p[0] > since);
    return send(res, 200, { seq: mapSeq, full, cells: pts.map((p) => p[1]), types: pts.map((p) => p[2]) });
  }

  if (url.pathname === '/api/history' && req.method === 'GET') {
    // work is cumulative, so every k-th sample still gives exact averages between them
    const all = history.series(pool.totalWork, activeCount()), k = Math.ceil(all.length / 720);
    const ss = all.filter((x, i) => i % k === 0 || i === all.length - 1);
    return send(res, 200, { t: ss.map((x) => x[0]), work: ss.map((x) => x[1]), active: ss.map((x) => x[2]) });
  }

  if (url.pathname === '/api/stats' && req.method === 'GET') {
    const activeByKind = {};
    for (const w of workers.values()) if (isActive(w)) activeByKind[w.kind || 'cpu'] = (activeByKind[w.kind || 'cpu'] || 0) + 1;
    const active = notePeak(Object.values(activeByKind).reduce((a, b) => a + b, 0));
    const st = pool.stats();
    if (st.solved && released()) st.solved.key = pool.solved.key;
    const p = currentPayout();
    return send(res, 200, {
      ...st, puzzle: PUZZLE, activeWorkers: active, registeredWorkers: workers.size, activeByKind,
      peakWorkers: peak.active, peakAt: peak.at,
      rate: history.rate(pool.totalWork), btcUsd,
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
    // one row per contributor; payoutSats is its address's part of the 30% pool share if the key were found now
    const rows = contributorGroups().slice(0, 200).map(publicRow);
    return send(res, 200, { workers: rows, totalWork: pool.totalWork, totalDPs: pool.totalDPs,
      minPayoutSats: Number(MIN_PAYOUT_SATS), split: Object.fromEntries(Object.entries(SPLIT).map(([k, v]) => [k, Number(v)])) });
  }

  // "your total": everything credited to one payout address, from every browser, machine and visit.
  // POST, so the address stays out of URLs and logs; anyone could add it up from the published
  // credits list anyway, since that names each worker's address fingerprint.
  if (url.pathname === '/api/address' && req.method === 'POST') {
    const body = await readBody(req, 1024);
    const info = addressInfo(String(body.address || ''));
    if (!info) return send(res, 400, { error: 'not a Bitcoin address' });
    const g = contributorGroups().find((c) => c.script === info.script);
    return send(res, 200, g ? publicRow(g)
      : { name: null, count: 0, shares: 0, dps: 0, pct: 0, active: false, rate: null, idleMin: null, payoutSats: 0, payStatus: 'paid' });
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

  if (url.pathname === '/api/origin' && req.method === 'GET') return send(res, 200, { origin: originOf(req) });
  if (INSTALL_FILES[url.pathname] && req.method === 'GET') {
    const origin = originOf(req);
    if (!origin) return send(res, 400, { error: 'unexpected Host header' });
    let text;
    try { text = fs.readFileSync(path.join(ROOT, INSTALL_FILES[url.pathname]), 'utf8'); } catch { return send(res, 404, { error: 'not found' }); }
    text = url.pathname === '/compose.yaml'
      ? text.replaceAll('${SERVER:?set SERVER in .env}', `\${SERVER:-${origin}}`)
      : text.replaceAll('__POOL__', origin);
    return send(res, 200, text, 'text/plain; charset=utf-8');
  }
  if (url.pathname === '/client.tar.gz' && req.method === 'GET') {
    try { clientTgz ??= tarGz(clientFiles(ROOT)); } catch { return send(res, 404, { error: 'not found' }); }
    return send(res, 200, clientTgz, 'application/gzip');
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
  for (const a of lanAddresses()) console.log(`other devices on this network: http://${a}:${PORT}`);
});
