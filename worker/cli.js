// Background CPU worker. Registers once (identity is saved), pulls the blinded
// target, walks RCKangaroo-compatible herds on as many cores as its mode gives it,
// streams distinguished points, and checkpoints the herds and unsent points so a
// crash loses nothing.
//
//   node worker/cli.js --server https://pool --address bc1q... --mode hopper --label my-pc
//
// Modes (src/modes.js):
//   joey     a quarter of the cores, half of the time, lowest priority: you won't notice it
//   hopper   half of the cores, full time, below-normal priority (the default)
//   bigred   every core, full time
// --cores N and --intensity 0.05..1 (share of each core's time) fine-tune a mode.
//
// Herd bank: each core's herd continues walks other contributors handed back,
// syncs to the pool every 10 minutes, and goes back on Ctrl-C, so its walks keep
// going after it leaves. --no-bank keeps the herds on this machine only.
//
// Started by a one-line installer (install/, MOBPOOL_AUTOUPDATE=1), it exits with code 75 once
// the pool serves a newer client, after handing its walks back; the installer then fetches the
// new client and starts it again.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
import { makeContext, Herd, cryptoRandomBig, dHex, xKey, PROTOCOL, TAME, WILD } from '../src/rck.js';
import { bankTake, bankSync, bankCheck } from '../src/bank-client.js';
import { MODES, modeKey, priorityWords } from '../src/modes.js';
import { publicName } from '../src/names.js';
import { hardwareLabel } from '../src/hardware.js';
import { CLIENT_VERSION, updateSteps } from '../src/version.js';
// ~/.mobpool, or the old ~/.kangaroo-pool folder if this machine already has one (it holds the identity and credit)
const DATA_ROOT = (fs.existsSync(path.join(os.homedir(), '.kangaroo-pool')) && !fs.existsSync(path.join(os.homedir(), '.mobpool')) ? '.kangaroo-pool' : '.mobpool');

const SLOT = 200;   // ms: each core walks for SLOT * intensity, then rests for the remainder
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let exitForUpdate = false;
if (isMainThread) main().then(() => { if (exitForUpdate) process.exit(75); },
  (e) => { console.error('worker error:', e.message); process.exit(1); });
else walker();

// ---- one core: walks its herd and reports points; the main thread does all networking ----
async function walker() {
  const { snap, targetX, targetY, range, dpBits, intensity, priority } = workerData;
  lowerPriority(priority);
  const ctx = makeContext([BigInt('0x' + targetX), BigInt('0x' + targetY)], range);
  const herd = Herd.restore(ctx, snap);
  let stop = false;
  parentPort.on('message', (m) => {
    if (m.type === 'stop') stop = true;
    else if (m.type === 'respawn') herd.respawn(m.i, cryptoRandomBig);
    else if (m.type === 'snapshot') parentPort.postMessage({ type: 'snapshot', herd: herd.serialize() });
  });
  while (!stop) {
    const dps = [];
    let jumps = 0;
    const tEnd = Date.now() + SLOT * intensity;
    while (Date.now() < tEnd) {
      jumps += herd.walk(8, dpBits, (dp) => dps.push({ x: xKey(dp.x), d: dHex(dp.d), t: dp.type, i: dp.i }));
    }
    parentPort.postMessage({ type: 'tick', jumps, dps });
    // yield every slice so stop, respawn and snapshot requests get through
    await (intensity < 1 ? sleep(SLOT * (1 - intensity)) : new Promise((r) => setImmediate(r)));
  }
  parentPort.postMessage({ type: 'final', herd: herd.serialize() });
}

// ---- settings ----
function config() {
  const argv = parseArgs(process.argv.slice(2));
  const num = (v, def) => (v === undefined || v === '' || v === true || !Number.isFinite(Number(v)) ? def : Number(v));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const key = modeKey(argv.mode ?? process.env.MODE);
  if (!key) {
    console.error(`unknown mode "${argv.mode ?? process.env.MODE}": use joey, hopper or bigred`);
    process.exit(2);
  }
  const mode = MODES[key];
  const nCpu = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  const label = argv.label || process.env.LABEL || os.hostname();
  return {
    server: (argv.server || process.env.SERVER || 'http://localhost:8140').replace(/\/$/, ''),
    address: (argv.address === true ? '' : argv.address) || process.env.ADDRESS || '',
    label,
    data: argv.data || process.env.DATA || path.join(os.homedir(), DATA_ROOT, safe(label)),
    mode,
    nCpu,
    cores: Math.round(clamp(num(argv.cores ?? process.env.CORES, Math.max(1, Math.round(nCpu * mode.cpuShare))), 1, nCpu)),
    intensity: clamp(num(argv.intensity ?? process.env.INTENSITY, mode.intensity), 0.05, 1),
    herdSize: Math.max(12, Math.round(num(argv.herd, 192))),
    bank: !argv['no-bank'],
    syncMs: num(argv['bank-sync-min'], 10) * 60000,
  };
}

async function main() {
  const C = config();
  fs.mkdirSync(C.data, { recursive: true });
  const ID_FILE = path.join(C.data, 'worker.json');
  const HERD_FILE = path.join(C.data, 'herd.json');
  const RECEIPT_FILE = path.join(C.data, 'receipt.json');   // the pool's signed word on your credit: keep it
  const api = async (pathname, body) => {
    const res = await fetch(C.server + pathname, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`${pathname} -> ${res.status} ${json.error || ''}`); e.status = res.status; throw e; }
    return json;
  };

  const speed = C.intensity >= 1 ? 'full time' : `${Math.round(C.intensity * 100)}% of the time`;
  // the chip's model, like "Apple M4" or "AMD Ryzen 9 7950X", for the leaderboard; never the computer's name
  const hardware = hardwareLabel('cpu', os.cpus()[0]?.model || '');
  let hardwareSent = false;
  console.log(`mobpool CPU worker v${CLIENT_VERSION} -> ${C.server}  data=${C.data}`);
  console.log(`  mode ${C.mode.name}: ${C.cores} of ${C.nCpu} cores, ${speed}, ${priorityWords(C.mode.priority)}`);
  if (!C.address) console.log('  (no --address given: you can still contribute, but no payout can reach you)');
  lowerPriority(C.mode.priority);   // before any walking; on Linux the core threads inherit it

  // the pool knows the newest client: update when an installer started this one, else say so
  // (at most every 6 hours) when this one is older
  const autoUpdate = process.env.MOBPOOL_AUTOUPDATE === '1';
  let toldUpdate = 0;
  const checkVersion = (latest) => {
    if (!(latest > CLIENT_VERSION)) return;
    if (autoUpdate) {
      if (!exitForUpdate) console.log(`\nA newer worker is out (version ${latest}; this is ${CLIENT_VERSION}): updating`);
      exitForUpdate = true;
      return;
    }
    if (Date.now() - toldUpdate < 6 * 3600e3) return;
    toldUpdate = Date.now();
    console.log(`\nA newer worker is out (version ${latest}; this is ${CLIENT_VERSION}). It keeps working meanwhile. To update:\n` +
      updateSteps('cpu', fs.existsSync('/.dockerenv')).map((l) => '  ' + l).join('\n') + '\n');
  };
  const job = await api('/api/job');
  if (job.protocol !== PROTOCOL && autoUpdate) { console.log('the pool runs a newer protocol: updating'); exitForUpdate = true; return; }
  if (job.protocol !== PROTOCOL) throw new Error(`server speaks ${job.protocol}, this client ${PROTOCOL}: update the client (git pull)`);
  checkVersion(job.client);
  if (exitForUpdate) return;
  if (job.solved) { console.log('puzzle already solved; nothing to do'); return; }
  const ctx = makeContext([BigInt('0x' + job.targetX), BigInt('0x' + job.targetY)], job.range);
  const nTame = Math.ceil(C.herdSize / 3), nWild = C.herdSize - nTame;
  const names = Array.from({ length: C.cores }, (_, i) => `c${i}`);   // one herd per core

  const snap = readJSON(HERD_FILE);
  const same = snap && (!snap.target || snap.target === job.targetX);
  let pending = (same && snap.pending) || [];
  const saved = (same && snap.herds) || {};                        // herd name -> serialized herd
  const synced = (same && snap.herds && snap.synced) || {};        // herd name -> the bank holds a copy on loan to us

  const register = async (rate) => {
    // aim for roughly one credited point a minute from the whole machine
    const want = Math.round(Math.log2(Math.max(2, rate * 60)));
    // no name: the label only names the data folder here. Of the machine, only the chip's model.
    const reg = await api('/api/register', { payoutAddress: C.address, kind: 'cpu', hardware, dpBits: want });
    const id = { server: C.server, target: job.targetX, workerId: reg.workerId, token: reg.token, dpBits: reg.dpBits };
    writeJSON(ID_FILE, id);
    return id;
  };

  let id = readJSON(ID_FILE);
  let spare = [];
  if (!id || id.server !== C.server || id.target !== job.targetX) {
    // first run: time one core, then register for the whole machine
    const h = new Herd(ctx);
    h.spawn(nTame, nWild, cryptoRandomBig);
    const t0 = Date.now(); let j = 0;
    while (Date.now() - t0 < 1500) j += h.walk(4, 256, null);   // no DPs at level 256
    id = await register((j / ((Date.now() - t0) / 1000)) * C.cores * C.intensity);
    spare = h.toBank();   // these walks fill whatever the bank cannot
  }
  console.log(`  on the pool's leaderboard as ${publicName(id.workerId)} (${id.workerId}), CPU${hardware ? ' · ' + hardware : ''}`);
  console.log(`worker ${id.workerId}, DP ${id.dpBits} bits (1 point ~ ${fmt(2 ** id.dpBits)} jumps)`);

  // A herd the bank lent us is only ours while the loan lasts: after a long
  // absence it went back to the pool and someone else may be walking it.
  const onLoan = Object.keys(saved).filter((n) => synced[n]);
  if (C.bank && onLoan.length) {
    const held = await bankCheck(C.server, id, onLoan).catch(() => null);
    const gone = held ? onLoan.filter((n) => !held[n]) : [];
    for (const n of gone) { delete saved[n]; synced[n] = false; }
    if (gone.length) console.log(`the pool took ${gone.length} herd(s) back while we were away; taking walks from the bank instead`);
  }
  // Fewer cores than last time: the extra herds go back to the bank for others.
  let returned = 0;
  for (const n of Object.keys(saved)) {
    if (names.includes(n)) continue;
    const h = Herd.restore(ctx, saved[n]);
    if (h && C.bank) {
      try { await bankSync(C.server, id, n, h.toBank(), true); returned += h.size; } catch { /* the lease returns them later */ }
    }
    delete saved[n]; delete synced[n];
  }
  if (returned) console.log(`handed ${returned} walks from cores no longer in use back to the pool's bank`);

  let fromBank = 0, resumed = 0, fresh = 0;
  const snaps = [];
  for (const n of names) {
    let h = saved[n] ? Herd.restore(ctx, saved[n]) : null;
    if (h) { resumed += h.size; snaps.push(h.serialize()); continue; }
    h = new Herd(ctx);
    synced[n] = false;
    if (C.bank) {
      const got = await bankTake(C.server, id, n, nTame, nWild).catch(() => []);
      if (got.length) { h.addFromBank(got); synced[n] = true; fromBank += got.length; }
    }
    let needT = nTame - h.countType(TAME), needW = nWild - h.countType(WILD);
    const fill = [], rest = [];
    for (const k of spare) {
      if (k.type === TAME ? needT-- > 0 : needW-- > 0) fill.push(k); else rest.push(k);
    }
    spare = rest;
    if (fill.length) h.addFromBank(fill);
    const before = h.size - fill.length;
    h.spawn(Math.max(0, nTame - h.countType(TAME)), Math.max(0, nWild - h.countType(WILD)), cryptoRandomBig);
    fresh += h.size - before;
    snaps.push(h.serialize());
  }
  console.log(`${C.cores} core(s) walking: ${fromBank} walks from the pool's bank, ${resumed} resumed here, ${fresh} fresh (range ${job.range})`);

  // ---- start the cores ----
  let jumps = 0, credited = 0, stop = false, solvedNow = false;
  const origin = new Map();   // x of an unsent point -> [core, kangaroo] (to respawn merged walks)
  const threads = snaps.map((s, i) => {
    const w = new Worker(new URL(import.meta.url), { execArgv: [], workerData: {
      snap: s, targetX: job.targetX, targetY: job.targetY, range: job.range,
      dpBits: id.dpBits, intensity: C.intensity, priority: C.mode.priority } });
    w.waiting = [];
    w.on('message', (m) => {
      if (m.type === 'tick') {
        jumps += m.jumps;
        for (const p of m.dps) { pending.push({ x: p.x, d: p.d, t: p.t }); origin.set(p.x, [i, p.i]); }
      } else if (m.type === 'snapshot') { snaps[i] = m.herd; w.waiting.shift()?.(); }
      else if (m.type === 'final') { snaps[i] = m.herd; w.done?.(); }
    });
    w.on('error', (e) => { console.error(`core ${i} failed: ${e.message}`); stop = true; });
    return w;
  });
  // fresh copies of every herd (a core that does not answer in 5 s keeps its last one)
  const refresh = () => Promise.all(threads.map((w) => new Promise((r) => {
    const t = setTimeout(r, 5000);
    w.waiting.push(() => { clearTimeout(t); r(); });
    w.postMessage({ type: 'snapshot' });
  })));

  const released = new Set();   // herds handed back during shutdown: never keep those locally
  const save = () => {
    const keep = names.filter((n) => !released.has(n));
    writeJSON(HERD_FILE, { v: 2, target: job.targetX, pending,
      herds: Object.fromEntries(keep.map((n) => [n, snaps[names.indexOf(n)]])),
      synced: Object.fromEntries(keep.map((n) => [n, !!synced[n]])) });
  };
  const syncAll = async (release) => {
    let kept = 0, failed = 0, err = '';
    for (let i = 0; i < names.length; i++) {
      const h = Herd.restore(ctx, snaps[i]);
      try {
        const r = await bankSync(C.server, id, names[i], h.toBank(), release);
        kept += r.kept || 0;
        // only a herd the bank actually kept is on loan (a new worker's allowance may not cover them all)
        synced[names[i]] = !release && (r.kept || 0) > 0;
        if (release) released.add(names[i]);
      } catch (e) { failed++; err = e.message; }
    }
    return { kept, failed, err };
  };
  let lastReceipt = -1;
  const submit = async () => {
    const batch = pending.slice(0, 5000);
    const r = await api('/api/submit', { workerId: id.workerId, token: id.token, dps: batch,
      ...(hardwareSent ? {} : { hardware }) });
    hardwareSent = true;
    checkVersion(r.client);
    pending = pending.slice(batch.length);   // points that arrived meanwhile stay queued
    credited += r.credited || 0;
    if (r.receipt && r.receipt.bytes !== lastReceipt) { lastReceipt = r.receipt.bytes; writeJSON(RECEIPT_FILE, r.receipt); }
    for (const xHex of r.dead || []) {
      const o = origin.get(xHex);
      if (o) threads[o[0]].postMessage({ type: 'respawn', i: o[1] });
    }
    for (const p of batch) origin.delete(p.x);
    return r;
  };

  // First Ctrl-C: the cores finish their slice, walks go back to the pool, exit.
  // Second: save everything here and exit at once. Closing the terminal window (SIGHUP; on
  // Windows Node turns closing the console into SIGHUP too) stops it the gentle way, and the
  // log lines that then have nowhere to go are dropped instead of crashing the hand-back.
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {
    if (stop) {
      try { save(); } catch { /* exiting anyway */ }
      console.log(`\nstopped; walks kept in ${HERD_FILE}`);
      process.exit(130);
    }
    stop = true;
    console.log('\nstopping: handing your walks back to the pool (Ctrl-C again to quit at once)');
  });

  const t0 = Date.now();
  let lastSave = t0, lastLog = t0, lastSend = t0, lastSync = t0;
  while (!stop) {
    await sleep(250);
    if (pending.length && (Date.now() - lastSend > 3000 || pending.length >= 500)) {
      lastSend = Date.now();
      try {
        const r = await submit();
        if (r.solved) { console.log(`\n*** POOL SOLVED (${r.solved.by} x ${r.solved.other}) ***`); solvedNow = true; break; }
      } catch (e) {
        if (e.status === 401) { console.log('server does not know this worker; registering again'); id = await register(jumps / ((Date.now() - t0) / 1000)); }
        else if (e.status === 422 || e.status === 403) throw e;
        else console.log(`submit failed (${e.message}${e.cause ? ': ' + e.cause.code + ' ' + e.cause.message : ''}); keeping ${pending.length} points for retry`);
      }
    }
    if (stop || exitForUpdate) break;
    if (Date.now() - lastSave > 30000) { await refresh(); save(); lastSave = Date.now(); }
    if (C.bank && Date.now() - lastSync > C.syncMs) {
      lastSync = Date.now();
      await refresh();
      const r = await syncAll(false);
      if (r.failed) console.log(`bank sync failed for ${r.failed} herd(s) (${r.err}); will retry`);
      save();
    }
    if (Date.now() - lastLog > 10000) {
      const rate = jumps / ((Date.now() - t0) / 1000);
      console.log(`  ${fmt(rate)} jumps/s on ${C.cores} core(s)  credited ${credited} points (${fmt(credited * 2 ** id.dpBits)} jumps)  unsent ${pending.length}`);
      lastLog = Date.now();
    }
  }

  // ---- shutdown: stop the cores, send the last points, hand the walks back ----
  await Promise.all(threads.map((w) => new Promise((r) => {
    const t = setTimeout(r, 5000);
    w.done = () => { clearTimeout(t); r(); };
    w.postMessage({ type: 'stop' });
  })));
  await Promise.all(threads.map((w) => w.terminate()));
  if (pending.length && !solvedNow) {
    try { const r = await submit(); solvedNow = !!r.solved; } catch { /* kept in the checkpoint, sent next start */ }
  }
  let solved = solvedNow;
  if (!solved) try { solved = (await api('/api/job')).solved; } catch { /* offline */ }
  if (C.bank && !solved) {
    const r = await syncAll(true);
    save();
    if (!r.failed) {
      console.log(`handed ${r.kept} walks back to the pool's bank; ${pending.length} unsent points saved to ${HERD_FILE}; bye`);
      return;
    }
    console.log(`could not hand ${r.failed} herd(s) back (${r.err}); keeping them here`);
  }
  save();
  console.log(`checkpoint saved to ${HERD_FILE}; bye`);
}

// Only ever lowers priority: raising it needs admin rights, and normal is the most we use.
function lowerPriority(p) {
  try { if (p > os.getPriority()) os.setPriority(p); } catch { /* not allowed here: run at normal priority */ }
}

function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writeJSON(f, o) { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); }
function fmt(n) {
  for (const [u, v] of [['E', 1e18], ['P', 1e15], ['T', 1e12], ['G', 1e9], ['M', 1e6], ['K', 1e3]]) if (n >= v) return (n / v).toFixed(2) + u;
  return String(Math.round(n));
}
function safe(s) { return String(s).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40); }
function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i];
  return o;
}
