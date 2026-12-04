#!/usr/bin/env node
// GPU pool worker. Registers with the pool once, runs the RCKangaroo fork
// (gpu/rckangaroo) in pool mode against the pool's blinded target, streams its
// distinguished points to /api/submit, and keeps everything resumable:
//
//   * the GPU herd is checkpointed by the binary every 5 min and on stop
//   * points not yet accepted by the server are saved to disk on exit
//   * the binary is restarted with backoff if it crashes
//   * herd bank: each GPU starts by continuing walks other contributors handed
//     back, syncs its herd to the pool every hour, and hands it back on stop,
//     so a rig that leaves for good takes no half-walked trails with it
//     (--no-bank keeps the herd on this machine only, as before)
//
//   node gpu/pool-bridge.js --server https://pool.example --address bc1q... \
//        [--mode joey|hopper|bigred] [--intensity 0.05..1] [--label rig-1] [--gpus 01]
//   --label only names the data folder on this machine; the pool is never sent a name.
//        [--bin path/to/rckangaroo] [--data dir] [--no-bank] [--bank-sync-min 60]
//
// Modes (src/modes.js): joey computes 25% of the time and rests in between, so the
// card stays cool and the desktop smooth; hopper 60% (the default); bigred 100%.
// --intensity sets the share directly.
//
// Ctrl-C asks the binary to checkpoint and exit, sends what is left, hands the
// herd back to the pool's bank, then quits.

import { spawn, execFile } from 'child_process';
import readline from 'readline';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { PROTOCOL, makeContext } from '../src/rck.js';
import { decompress } from '../src/secp.js';
import { bankTakeRaw, bankSync, bankCheck } from '../src/bank-client.js';
import { writeSeed, readHerd, readSeedRecords } from './seed.js';
import { publicName } from '../src/names.js';
import { hardwareLabel } from '../src/hardware.js';
import { CLIENT_VERSION, updateSteps } from '../src/version.js';
import { MODES, modeKey, priorityWords } from '../src/modes.js';
// ~/.mobpool, or the old ~/.kangaroo-pool folder if this machine already has one (it holds the identity and credit)
const DATA_ROOT = (fs.existsSync(path.join(os.homedir(), '.kangaroo-pool')) && !fs.existsSync(path.join(os.homedir(), '.mobpool')) ? '.kangaroo-pool' : '.mobpool');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = parseArgs(process.argv.slice(2));
const SERVER = (argv.server || process.env.SERVER || 'http://localhost:8140').replace(/\/$/, '');
const ADDRESS = argv.address || process.env.ADDRESS || '';
const LABEL = argv.label || process.env.LABEL || `${os.hostname()}-gpu`;
const GPUS = argv.gpus || process.env.GPUS || '';
const MODE_KEY = modeKey(argv.mode ?? process.env.MODE);
if (!MODE_KEY) { console.error(`unknown mode "${argv.mode ?? process.env.MODE}": use joey, hopper or bigred`); process.exit(2); }
const MODE = MODES[MODE_KEY];
const INTENSITY_SET = argv.intensity ?? process.env.INTENSITY;
const DUTY = INTENSITY_SET !== undefined && INTENSITY_SET !== '' && Number.isFinite(Number(INTENSITY_SET))
  ? Math.round(Math.min(1, Math.max(0.05, Number(INTENSITY_SET))) * 100) : MODE.gpuDuty;   // percent
const EXE = process.platform === 'win32' ? 'rckangaroo.exe' : 'rckangaroo';
const BIN = path.resolve(argv.bin || process.env.RCK_BIN || path.join(__dirname, 'rckangaroo', 'build', 'bin', EXE));
const DATA = path.resolve(argv.data || process.env.DATA || path.join(os.homedir(), DATA_ROOT, safe(LABEL)));
const STATE_SEC = Number(argv['state-sec'] || 300);
const DP_LOG = argv['dp-log'] || '';   // optional: raw DP lines (with kangaroo index) for gpu/verify-walk.js
const BANK = !argv['no-bank'] && process.env.NO_BANK !== '1';
const SYNC_MS = Number(argv['bank-sync-min'] || process.env.BANK_SYNC_MIN || 60) * 60000;
fs.mkdirSync(DATA, { recursive: true });
const ID_FILE = path.join(DATA, 'worker.json');
const PENDING_FILE = path.join(DATA, 'pending.json');
const RECEIPT_FILE = path.join(DATA, 'receipt.json');   // the pool's signed word on your credit: keep it
const BANK_FILE = path.join(DATA, 'bank.json');   // which GPU herds the pool's bank holds a copy of

const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJSON = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function api(pathname, body) {
  const res = await fetch(SERVER + pathname, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`${pathname} -> ${res.status} ${json.error || ''}`); e.status = res.status; throw e; }
  return json;
}

let job, id, child = null, stopping = false, solved = false;
// card models the binary reports ("GPU 0: NVIDIA GeForce RTX 4080, ..."), cleaned to "RTX 4080";
// sent with the next submit whenever they change. Never the computer's name.
const gpuNames = new Map();
let hardwareSent = '';
const noteGpu = (line) => {
  const m = /^GPU (\d+): ([^,\r\n]+),/.exec(line);
  if (m) gpuNames.set(m[1], m[2]);
};
const hardware = () => hardwareLabel('gpu', [...gpuNames.values()]);
// the pool knows the newest client; say so (at most every 6 hours) when this one is older
let toldUpdate = 0;
const checkVersion = (latest) => {
  if (!(latest > CLIENT_VERSION) || Date.now() - toldUpdate < 6 * 3600e3) return;
  toldUpdate = Date.now();
  log(`a newer GPU worker is out (version ${latest}; this is ${CLIENT_VERSION}). It keeps working meanwhile. To update:`);
  for (const l of updateSteps('gpu', fs.existsSync('/.dockerenv'))) log('  ' + l);
};
let queue = readJSON(PENDING_FILE) || [];
let sent = 0, credited = 0;
const origin = new Map();   // x of an unsent point -> "gpu kang", to restart walks that merged into another
// DP log for gpu/verify-walk.js: written synchronously (every 100 ms) so a killed
// bridge loses at most the last 100 ms of it
const dpLogFd = DP_LOG ? fs.openSync(DP_LOG, 'a') : null;
let dpLogBuf = [];
const flushDpLog = () => { if (dpLogFd !== null && dpLogBuf.length) { fs.writeSync(dpLogFd, dpLogBuf.join('')); dpLogBuf = []; } };
if (dpLogFd !== null) setInterval(flushDpLog, 100).unref();

// ---- herd bank ----
let ctx, prefix, gpus = [], bankOn = false, bankState = null, bankSince = 0;
let syncChain = Promise.resolve();
const lastSync = new Map();
const rm = (f) => { try { fs.unlinkSync(f); } catch {} };
const herdFiles = (idx) => ({ state: `${prefix}-gpu${idx}.state`, seed: `${prefix}-gpu${idx}.seed`, used: `${prefix}-gpu${idx}.seed.used` });
const saveBankState = () => writeJSON(BANK_FILE, bankState);

// Herd size per GPU, from the binary itself.
function poolInfo() {
  return new Promise((resolve) => {
    const args = ['-pool-info'];
    if (GPUS) args.push('-gpu', GPUS);
    execFile(BIN, args, { cwd: path.dirname(BIN), timeout: 120000 }, (err, stdout) => {
      const out = [];
      for (const line of String(stdout || '').split('\n')) noteGpu(line);
      for (const m of String(stdout || '').matchAll(/^INFO GPU (\d+) kangaroos (\d+) turbo (\d)/gm))
        out.push({ idx: Number(m[1]), kangs: Number(m[2]), turbo: m[3] === '1' });
      resolve(out);
    });
  });
}

// Before the binary starts: per GPU, resume its own herd if the pool still
// counts it as ours, else take walks from the bank and write them as a seed.
async function prepareBank() {
  gpus = await poolInfo();
  if (!gpus.length) { log('the GPU binary did not report its herd size (older build?): running without the herd bank'); return false; }
  let held;
  try { held = await bankCheck(SERVER, id, gpus.map((g) => `gpu${g.idx}`)); }
  catch (e) { log(`herd bank not available (${e.message}): running without it, the herd stays on this machine`); return false; }
  const old = readJSON(BANK_FILE);
  bankState = old && old.server === SERVER && old.target === job.targetX && old.workerId === id.workerId
    ? old : { server: SERVER, target: job.targetX, workerId: id.workerId, synced: {} };
  for (const g of gpus) {
    const f = herdFiles(g.idx), name = `gpu${g.idx}`;
    let local = Object.values(f).some((p) => fs.existsSync(p));
    if (local && bankState.synced[g.idx] && !held[name]) {
      // the lease ran out while this rig was away and the bank gave the herd to
      // others: walking it here too would only retrace their steps
      log(`GPU ${g.idx}: away longer than the pool's lease, so its herd went to other contributors; not resuming it`);
      for (const p of Object.values(f)) rm(p);
      bankState.synced[g.idx] = false;
      local = false;
    }
    if (local) { log(`GPU ${g.idx}: resuming its own herd`); continue; }
    const tame = Math.floor(g.kangs / 3);
    try {
      const recs = await bankTakeRaw(SERVER, id, name, tame, g.kangs - tame);
      if (!recs.length) { log(`GPU ${g.idx}: no handed-back walks in the bank; ${g.kangs} fresh kangaroos`); continue; }
      const t0 = Date.now();
      const n = await writeSeed(f.seed, ctx, recs);
      bankState.synced[g.idx] = true;
      log(`GPU ${g.idx}: continuing ${n} walks other contributors started, ${g.kangs - n} fresh (points rebuilt in ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (e) { log(`GPU ${g.idx}: could not take walks from the bank (${e.message}); starting fresh`); }
  }
  saveBankState();
  return true;
}

// Replace the bank's copy of this GPU's herd with its latest checkpoint;
// release: hand it back for others to continue.
async function syncHerd(idx, release) {
  const f = herdFiles(idx);
  let recs;
  try {
    if (fs.existsSync(f.state)) {
      const h = readHerd(f.state);
      if (h.targetX !== ctx.pnt[0]) return false;
      recs = h.records;
    } else if (release && (fs.existsSync(f.seed) || fs.existsSync(f.used))) {
      recs = readSeedRecords(fs.existsSync(f.seed) ? f.seed : f.used);   // never checkpointed
    } else return false;
    const r = await bankSync(SERVER, id, `gpu${idx}`, recs, release);
    lastSync.set(idx, Date.now());
    bankState.synced[idx] = !release && r.kept > 0;
    saveBankState();
    const over = r.dropped ? ` (${r.dropped} over this worker's allowance were not kept)` : '';
    log(release ? `GPU ${idx}: handed ${r.kept} walks back to the pool${over}` : `GPU ${idx}: herd synced to the pool's bank, ${r.kept} walks${over}`);
    return true;
  } catch (e) {
    log(`GPU ${idx}: bank ${release ? 'hand-back' : 'sync'} failed (${e.message})`);
    return false;
  }
}
function queueSync(idx, release = false) {
  const p = syncChain.then(() => syncHerd(idx, release));
  syncChain = p.catch(() => {});
  return p;
}

async function register() {
  // no name: the label only names the data folder here. The card models follow with the first submit.
  const reg = await api('/api/register', { payoutAddress: ADDRESS, kind: 'gpu', dpBits: job.dpBits });
  id = { server: SERVER, target: job.targetX, workerId: reg.workerId, token: reg.token, dpBits: reg.dpBits };
  writeJSON(ID_FILE, id);
  log(`registered ${id.workerId} at DP ${id.dpBits}`);
}

function startChild() {
  const gpuDp = Math.min(32, id.dpBits);
  const args = ['-pool', '-pool-stdin', '-pubkey', job.targetPub, '-start', '0', '-range', String(job.range),
    '-dp', String(gpuDp), '-pool-dp', String(id.dpBits),
    '-state', prefix, '-state-sec', String(STATE_SEC)];
  if (GPUS) args.push('-gpu', GPUS);
  if (DUTY < 100) args.push('-pool-duty', String(DUTY));
  log(`starting ${BIN} (gpu DP ${gpuDp}, pool DP ${id.dpBits})`);
  const c = spawn(BIN, args, { cwd: path.dirname(BIN), stdio: ['pipe', 'pipe', 'inherit'] });
  // the card's host thread can keep a CPU core busy while it waits; let other apps come first
  try { if (MODE.priority > 0) os.setPriority(c.pid, MODE.priority); } catch { /* not allowed: normal priority */ }
  c.stdin.on('error', () => {});
  readline.createInterface({ input: c.stdout }).on('line', (raw) => {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('DP ')) {
      const [, t, x, d, k, g] = line.split(' ');
      queue.push({ x, d, t: Number(t) });
      if (g !== undefined) origin.set(x, `${g} ${k}`);
      if (dpLogFd !== null) dpLogBuf.push(line + '\n');
    } else if (line.trim()) {
      log(`[rck] ${line}`);
      noteGpu(line);
      const m = /^STATE GPU (\d+) saved /.exec(line);
      if (m && bankOn && !stopping) {
        const idx = Number(m[1]);
        if (Date.now() - (lastSync.get(idx) || bankSince) >= SYNC_MS) { lastSync.set(idx, Date.now()); queueSync(idx); }
      }
    }
  });
  return c;
}

async function runChild() {
  let backoff = 5000;
  while (!stopping) {
    const t0 = Date.now();
    child = startChild();
    const code = await new Promise((r) => child.on('exit', (c, sig) => r(sig || c)));
    child = null;
    if (stopping) break;
    if (Date.now() - t0 > 600000) backoff = 5000;
    log(`GPU worker exited (${code}); restarting in ${backoff / 1000}s`);
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 60000);
  }
}

let lastReceipt = -1;
async function sendOnce() {
  if (!queue.length) return;
  const batch = queue.slice(0, 5000);
  try {
    const hw = hardware();
    const r = await api('/api/submit', { workerId: id.workerId, token: id.token, dps: batch,
      ...(hw && hw !== hardwareSent ? { hardware: hw } : {}) });
    if (hw) hardwareSent = hw;
    checkVersion(r.client);
    queue = queue.slice(batch.length);
    sent += batch.length;
    for (const xHex of r.dead || []) {
      const o = origin.get(xHex);
      if (o && child) child.stdin.write(`restart ${o}\n`);
    }
    for (const p of batch) origin.delete(p.x);
    credited += r.credited || 0;
    if (r.receipt && r.receipt.bytes !== lastReceipt) { lastReceipt = r.receipt.bytes; writeJSON(RECEIPT_FILE, r.receipt); }
    if (r.solved && !solved) {
      solved = true;
      log(`*** POOL SOLVED (${r.solved.by} x ${r.solved.other}) ***`);
      stop();
    }
  } catch (e) {
    if (e.status === 401) { log('server does not know this worker; registering again'); await register(); }
    else if (e.status === 422 || e.status === 403) {
      log(`server rejected a point as invalid: ${e.message}. Check the GPU for overclock/thermal faults; stopping.`);
      queue = [];
      stop();
    } else log(`submit failed (${e.message}); ${queue.length} points queued`);
  }
}

async function sender() {
  let lastStat = Date.now();
  while (!stopping || child) {
    await sendOnce();
    if (Date.now() - lastStat > 30000) {
      log(`sent ${sent} points, credited ${credited}, queued ${queue.length}`);
      lastStat = Date.now();
    }
    await sleep(queue.length >= 5000 ? 50 : 2000);
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  if (child) { log('stopping GPU worker (it checkpoints its herd first)...'); child.stdin.write('stop\n'); }
}

async function main() {
  log(`mobpool GPU worker v${CLIENT_VERSION} -> ${SERVER}`);
  log(`mode ${MODE.name}: GPUs compute ${DUTY}% of the time${DUTY < 100 ? ' and rest in between' : ''}, CPU side at ${priorityWords(MODE.priority)}`);
  if (!fs.existsSync(BIN)) throw new Error(`GPU binary not found at ${BIN}; build it with gpu/build.sh or pass --bin`);
  if (!ADDRESS) log('no --address: you can contribute, but no payout can reach you');
  job = await api('/api/job');
  if (job.protocol !== PROTOCOL) throw new Error(`server speaks ${job.protocol}, this client ${PROTOCOL}: update (git pull, then gpu/build.sh)`);
  checkVersion(job.client);
  if (job.solved) { log('puzzle already solved'); return; }
  if (job.dpBits < 14) throw new Error(`this pool's DP level (${job.dpBits}) is below the GPU minimum of 14`);
  id = readJSON(ID_FILE);
  if (!id || id.server !== SERVER || id.target !== job.targetX) await register();
  else log(`worker ${id.workerId}, DP ${id.dpBits}`);
  log(`on the pool's leaderboard as ${publicName(id.workerId)}`);
  if (id.dpBits < 14) throw new Error(`registered DP ${id.dpBits} is below the GPU minimum of 14`);
  if (queue.length) log(`resending ${queue.length} points saved last time`);

  ctx = makeContext(decompress(job.targetPub), job.range);
  prefix = path.join(DATA, `herd-${job.targetX.slice(0, 16)}`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, stop);
  if (BANK) bankOn = await prepareBank();
  else log('herd bank off (--no-bank): the herd stays on this machine');
  bankSince = Date.now();
  const running = stopping ? Promise.resolve() : runChild();
  await sender();
  await running;

  for (let i = 0; i < 3 && queue.length && !solved; i++) await sendOnce();
  if (queue.length && !solved) { writeJSON(PENDING_FILE, queue); log(`saved ${queue.length} unsent points to ${PENDING_FILE}`); }
  else if (fs.existsSync(PENDING_FILE)) fs.unlinkSync(PENDING_FILE);

  // hand the herd back, unless the pool is solved or points are still unsent
  // (walks handed back past points nobody has would lose those points)
  if (bankOn && !solved) {
    await syncChain;
    if (queue.length) log('herd kept on this machine until its points are sent; it resumes next start');
    else for (const g of gpus) {
      const f = herdFiles(g.idx);
      if (await queueSync(g.idx, true)) for (const p of Object.values(f)) rm(p);
      else if (fs.existsSync(f.state)) log(`GPU ${g.idx}: herd kept on this machine; it resumes next start`);
    }
  }
  flushDpLog();
  log(`done: sent ${sent} points, credited ${credited}`);
}

function safe(s) { return String(s).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40); }
function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i];
  return o;
}

main().catch((e) => { console.error('bridge error:', e.message); process.exit(1); });
