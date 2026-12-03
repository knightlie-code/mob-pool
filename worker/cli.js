// Background CPU worker. Registers once (identity is saved), pulls the blinded
// target, walks an RCKangaroo-compatible herd, streams distinguished points, and
// checkpoints herd + unsent points so a crash loses nothing.
//
// Herd bank: on start it continues walks other contributors handed back (or its
// own), syncs its herd to the pool every 10 minutes, and hands it back on
// Ctrl-C, so its walks keep going after it leaves. --no-bank keeps the herd
// on this machine only.
//
//   node worker/cli.js --server http://host:8140 --address bc1q... \
//        --intensity 0.5 --label my-rig [--data dir]
//
// --intensity 0.05..1 is a duty cycle on one core: 0.5 walks half of the time.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { makeContext, Herd, cryptoRandomBig, dHex, xKey, PROTOCOL, TAME, WILD } from '../src/rck.js';
import { bankTake, bankSync, bankCheck } from '../src/bank-client.js';

const argv = parseArgs(process.argv.slice(2));
const SERVER = (argv.server || process.env.SERVER || 'http://localhost:8140').replace(/\/$/, '');
const ADDRESS = argv.address || process.env.ADDRESS || '';
const INTENSITY = Math.max(0.05, Math.min(1, Number(argv.intensity ?? process.env.INTENSITY ?? 1)));
const LABEL = argv.label || process.env.LABEL || os.hostname();
const DATA = argv.data || process.env.DATA || path.join(os.homedir(), '.kangaroo-pool', safe(LABEL));
const HERD_SIZE = Number(argv.herd || 192);
const USE_BANK = !argv['no-bank'];
const BANK_SYNC_MS = Number(argv['bank-sync-min'] || 10) * 60000;
fs.mkdirSync(DATA, { recursive: true });
const ID_FILE = path.join(DATA, 'worker.json');
const HERD_FILE = path.join(DATA, 'herd.json');

async function api(pathname, body) {
  const res = await fetch(SERVER + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`${pathname} -> ${res.status} ${json.error || ''}`); e.status = res.status; throw e; }
  return json;
}

const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJSON = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };

async function register(job, rate) {
  // aim for roughly one credited point a minute at this machine's speed
  const want = Math.round(Math.log2(Math.max(2, rate * INTENSITY * 60)));
  const reg = await api('/api/register', { payoutAddress: ADDRESS, label: LABEL,
    device: `${(os.cpus()[0]?.model || 'cpu').slice(0, 28)}`, dpBits: want });
  const id = { server: SERVER, target: job.targetX, workerId: reg.workerId, token: reg.token, dpBits: reg.dpBits };
  writeJSON(ID_FILE, id);
  return id;
}

async function main() {
  console.log(`worker "${LABEL}" -> ${SERVER}  intensity=${INTENSITY}  data=${DATA}`);
  if (!ADDRESS) console.log('  (no --address given: you can still contribute, but no payout can reach you)');
  const job = await api('/api/job');
  if (job.protocol !== PROTOCOL) throw new Error(`server speaks ${job.protocol}, this client ${PROTOCOL}: update the client`);
  if (job.solved) { console.log('puzzle already solved; nothing to do'); return; }

  const ctx = makeContext([BigInt('0x' + job.targetX), BigInt('0x' + job.targetY)], job.range);
  const nTame = Math.ceil(HERD_SIZE / 3), nWild = HERD_SIZE - nTame;
  const snap = readJSON(HERD_FILE);
  let pending = (snap && (!snap.target || snap.target === job.targetX) && snap.pending) || [];
  let herd = snap && snap.herd ? Herd.restore(ctx, snap.herd) : null;
  let synced = !!(herd && snap.synced);   // the bank has a copy of this herd on loan to us
  let fresh = false;                      // herd spawned during first-run calibration

  let id = readJSON(ID_FILE);
  if (!id || id.server !== SERVER || id.target !== job.targetX) {
    // first run: calibrate on a fresh herd and keep it
    if (!herd) { herd = new Herd(ctx); herd.spawn(nTame, nWild, cryptoRandomBig); synced = false; fresh = true; }
    const t0 = Date.now(); let j = 0;
    while (Date.now() - t0 < 1500) j += herd.walk(4, 256, null);  // calibration (no DPs at level 256)
    id = await register(job, j / ((Date.now() - t0) / 1000));
  }
  console.log(`worker ${id.workerId}, DP ${id.dpBits} bits (1 point ~ ${fmt(2 ** id.dpBits)} jumps)`);

  // A herd the bank lent us is only ours while the loan lasts: after a long
  // absence it went back to the pool and someone else may be walking it.
  if (herd && synced && USE_BANK) {
    const held = await bankCheck(SERVER, id, ['main']).catch(() => null);
    if (held && !held.main) { console.log('the pool took this herd back while we were away; starting from the bank'); herd = null; }
  }
  // first run: the calibration herd has walked 1.5 s; walks from the bank replace
  // it where the bank has them, and it fills the rest
  let spare = [];
  if (herd && fresh) { spare = herd.toBank(); herd = null; }
  if (herd) console.log(`resumed ${herd.size} kangaroos and ${pending.length} unsent points from checkpoint`);
  else {
    herd = new Herd(ctx);
    synced = false;
    if (USE_BANK) {
      const got = await bankTake(SERVER, id, 'main', nTame, nWild).catch(() => []);
      if (got.length) { herd.addFromBank(got); synced = true; }
    }
    const banked = herd.size;
    let needT = nTame - herd.countType(TAME), needW = nWild - herd.countType(WILD);
    const fill = spare.filter((k) => (k.type === TAME ? needT-- > 0 : needW-- > 0));
    if (fill.length) herd.addFromBank(fill);
    herd.spawn(Math.max(0, nTame - herd.countType(TAME)), Math.max(0, nWild - herd.countType(WILD)), cryptoRandomBig);
    console.log(`continuing ${banked} walks from the pool's bank, ${herd.size - banked} fresh (range ${job.range})`);
  }

  const save = (withHerd = true) => writeJSON(HERD_FILE, { target: job.targetX, herd: withHerd ? herd.serialize() : null, pending, synced });
  // First Ctrl-C: finish the current slice, hand the walks back, exit. Second: save locally and exit now.
  let stop = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
    if (stop) {
      try { save(); } catch { /* exiting anyway */ }
      console.log(`\nstopped; walks kept in ${HERD_FILE}`);
      process.exit(130);
    }
    stop = true;
    console.log('\nstopping: handing your walks back to the pool (Ctrl-C again to quit at once)');
  });
  const sync = async (release) => {
    const r = await bankSync(SERVER, id, 'main', herd.toBank(), release);
    synced = !release;
    return r;
  };

  let credited = 0, jumps = 0, lastSave = Date.now(), lastLog = Date.now(), lastSend = Date.now(), lastSync = Date.now();
  const t0 = Date.now();
  const slot = 200; // ms duty-cycle period
  const origin = new Map(); // x of an unsent point -> kangaroo index (to respawn merged walks)

  while (!stop) {
    const tEnd = Date.now() + slot * INTENSITY;
    while (Date.now() < tEnd) {
      jumps += herd.walk(8, id.dpBits, (dp) => {
        const x = xKey(dp.x);
        pending.push({ x, d: dHex(dp.d), t: dp.type });
        origin.set(x, dp.i);
      });
    }
    // Yield every slice, even at full intensity: Ctrl-C is only seen when the loop lets go,
    // and at the pool's DP level a CPU may go a minute or more without a point to send.
    if (INTENSITY < 1) await sleep(slot * (1 - INTENSITY));
    else await new Promise((r) => setImmediate(r));

    if (pending.length && (Date.now() - lastSend > 3000 || pending.length >= 500)) {
      lastSend = Date.now();
      try {
        const r = await api('/api/submit', { workerId: id.workerId, token: id.token, dps: pending.slice(0, 5000) });
        pending = pending.slice(5000);
        credited += r.credited || 0;
        for (const xHex of r.dead || []) {
          const i = origin.get(xHex);
          if (i !== undefined) herd.respawn(i, cryptoRandomBig);
        }
        if (!pending.length) origin.clear();
        if (r.solved) { console.log(`\n*** POOL SOLVED (${r.solved.by} x ${r.solved.other}) ***`); break; }
      } catch (e) {
        if (e.status === 401) { console.log('server does not know this worker; registering again'); id = await register(job, jumps / ((Date.now() - t0) / 1000)); }
        else if (e.status === 422 || e.status === 403) throw e;
        else console.log(`submit failed (${e.message}${e.cause ? ': ' + e.cause.code + ' ' + e.cause.message : ''}); keeping ${pending.length} points for retry`);
      }
    }
    if (Date.now() - lastSave > 30000) { save(); lastSave = Date.now(); }
    if (USE_BANK && Date.now() - lastSync > BANK_SYNC_MS) {
      lastSync = Date.now();
      await sync(false).catch((e) => console.log(`bank sync failed (${e.message}); will retry`));
      save();
    }
    if (Date.now() - lastLog > 10000) {
      const rate = jumps / ((Date.now() - t0) / 1000);
      console.log(`  ${fmt(rate)} jumps/s  credited ${credited} points (${fmt(credited * 2 ** id.dpBits)} jumps)  unsent ${pending.length}`);
      lastLog = Date.now();
    }
  }
  if (pending.length) {
    try {
      const r = await api('/api/submit', { workerId: id.workerId, token: id.token, dps: pending.slice(0, 5000) });
      pending = pending.slice(5000);
      credited += r.credited || 0;
    } catch { /* kept in the checkpoint, sent next start */ }
  }
  let solved = false;
  try { solved = (await api('/api/job')).solved; } catch { /* offline */ }
  if (USE_BANK && !solved) {
    try {
      const r = await sync(true);
      save(false);
      console.log(`handed ${r.kept} walks back to the pool's bank; ${pending.length} unsent points saved to ${HERD_FILE}; bye`);
      return;
    } catch (e) { console.log(`could not hand the herd back (${e.message}); keeping it here`); }
  }
  save();
  console.log(`checkpoint saved to ${HERD_FILE}; bye`);
}

function fmt(n) {
  for (const [u, v] of [['E', 1e18], ['P', 1e15], ['T', 1e12], ['G', 1e9], ['M', 1e6], ['K', 1e3]]) if (n >= v) return (n / v).toFixed(2) + u;
  return String(Math.round(n));
}
function safe(s) { return String(s).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i];
  return o;
}

main().catch((e) => { console.error('worker error:', e.message); process.exit(1); });
