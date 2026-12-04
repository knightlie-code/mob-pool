// Web Worker: walks the same RCKangaroo-compatible herd as the GPU and CLI
// clients (/src/rck.js), off the UI thread, so a phone's points share one DP
// space with every 4090 in the pool. Talks to the coordinator itself and streams
// stats and checkpoints back to the page.
//
// Herd bank: it starts by continuing walks other contributors handed back,
// syncs its herd to the pool every minute, and hands it back on Stop (the page
// does the same with a beacon when the tab closes), so a phone's walks keep
// going after the phone leaves.

import { makeContext, Herd, cryptoRandomBig, dHex, xKey, dpLevel, PROTOCOL, TAME, WILD } from '/src/rck.js';
import { bankTake, bankSync, bankCheck } from '/src/bank-client.js';
import { CLIENT_VERSION } from '/src/version.js';

const N_TAME = 12, N_WILD = 24;
const SYNC_MS = 60000;

let stop = false;

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'start') { stop = false; run(m).catch((err) => self.postMessage({ type: 'error', msg: err.message })); }
  if (m.type === 'stop') stop = true;
};

async function post(server, path, body) {
  const r = await fetch(server + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const err = new Error(j.error || `HTTP ${r.status}`); err.status = r.status; throw err; }
  return j;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ server, job, creds, profile, intensity, checkpoint }) {
  if (job.protocol !== PROTOCOL) throw new Error('this page and the pool server are different versions; reload the page');
  const ctx = makeContext([BigInt('0x' + job.targetX), BigInt('0x' + job.targetY)], job.range);

  const sameTarget = checkpoint && (checkpoint.target ? checkpoint.target === job.targetX : !!Herd.restore(ctx, checkpoint.herd));
  let herd = sameTarget && checkpoint.herd ? Herd.restore(ctx, checkpoint.herd) : null;
  let pending = (sameTarget && checkpoint.pending) || [];
  let synced = !!(herd && checkpoint.synced);   // the bank has a copy of this herd on loan to us

  const origin = new Map();
  // lvl: the highest DP level this point passes, so calibration points can be
  // kept or dropped once the server assigns this device its level
  const collect = (dp) => {
    const x = xKey(dp.x);
    pending.push({ x, d: dHex(dp.d), t: dp.type, lvl: dpLevel(dp.x) });
    origin.set(x, dp.i);
  };

  let jumps = 0, solvedNow = false, hardwareSent = !profile.hardware;   // restated once per visit
  let toldUpdate = false;
  const t0 = performance.now();

  async function register() {
    // ~1.5 s calibration; points found meanwhile are kept if they meet the level
    const tc = performance.now(); let j = 0;
    while (performance.now() - tc < 1500) { j += herd.walk(2, job.minDpBits, collect); await sleep(0); }
    jumps += j;
    const rate = j / ((performance.now() - tc) / 1000);
    const want = Math.round(Math.log2(Math.max(2, rate * intensity * 60)));
    creds = await post(server, '/api/register', { ...profile, dpBits: want });
    creds.target = job.targetX;
    self.postMessage({ type: 'registered', creds });
    pending = pending.filter((p) => p.lvl >= creds.dpBits);
  }
  let resumed = !!herd, banked = 0;
  // A full herd: walks from the bank first, then `spare` walks of the type still
  // missing, then fresh ones.
  async function fromBank(spare) {
    const h = new Herd(ctx);
    synced = false;
    const got = await bankTake(server, creds, 'main', N_TAME, N_WILD).catch(() => []);
    if (got.length) { banked = h.addFromBank(got); synced = true; }
    let needT = N_TAME - h.countType(TAME), needW = N_WILD - h.countType(WILD);
    const fill = spare.filter((k) => (k.type === TAME ? needT-- > 0 : needW-- > 0));
    if (fill.length) h.addFromBank(fill);
    h.spawn(Math.max(0, N_TAME - h.countType(TAME)), Math.max(0, N_WILD - h.countType(WILD)), cryptoRandomBig);
    origin.clear();   // kangaroo indices changed
    return h;
  }
  if (!creds) {
    // first visit: measure this device on a fresh herd, then swap in walks from
    // the bank (most visitors come once, so this is where the bank matters most)
    const calibrating = !herd;
    if (calibrating) { herd = new Herd(ctx); herd.spawn(N_TAME, N_WILD, cryptoRandomBig); synced = false; }
    await register();
    if (calibrating) herd = await fromBank(herd.toBank());
  } else {
    // a herd the bank lent us is ours only while the loan lasts
    if (herd && synced) {
      const held = await bankCheck(server, creds, ['main']).catch(() => null);
      if (held && !held.main) { herd = null; resumed = false; }
    }
    if (!herd) herd = await fromBank([]);
  }
  self.postMessage({ type: 'herd', size: herd.size, resumed, banked, pending: pending.length });
  const ckData = (withHerd = true) => ({ target: job.targetX, herd: withHerd ? herd.serialize() : null, pending, synced });

  let credited = 0, lastSend = performance.now(), lastStat = 0, lastCk = performance.now(), lastSync = performance.now();
  const slot = 100; // ms duty-cycle period

  async function flush() {
    if (!pending.length) return null;
    const batch = pending.slice(0, 2000);
    const r = await post(server, '/api/submit', { workerId: creds.workerId, token: creds.token,
      dps: batch.map(({ x, d, t }) => ({ x, d, t })), ...(hardwareSent ? {} : { hardware: profile.hardware }) });
    hardwareSent = true;
    if (r.client > CLIENT_VERSION && !toldUpdate) { toldUpdate = true; self.postMessage({ type: 'update', version: r.client }); }
    pending = pending.slice(batch.length);
    credited += r.credited || 0;
    if (r.receipt) self.postMessage({ type: 'receipt', receipt: r.receipt });
    for (const xHex of r.dead || []) {
      const i = origin.get(xHex);
      if (i !== undefined) herd.respawn(i, cryptoRandomBig);
    }
    if (!pending.length) origin.clear();
    return r;
  }

  while (!stop) {
    const tEnd = performance.now() + slot * intensity;
    while (performance.now() < tEnd) jumps += herd.walk(2, creds.dpBits, collect);
    await sleep(intensity >= 1 ? 0 : slot * (1 - intensity));

    const now = performance.now();
    if (pending.length && now - lastSend > 4000) {
      lastSend = now;
      try {
        const r = await flush();
        if (r && r.solved) { solvedNow = true; self.postMessage({ type: 'solved', by: r.solved.by, other: r.solved.other }); stop = true; break; }
      } catch (err) {
        if (err.status === 401) await register();
        else if (err.status === 422 || err.status === 403) throw err;
        // network hiccup: points stay in `pending` and in the checkpoint
      }
    }
    if (now - lastStat > 1000) {
      self.postMessage({ type: 'stat', rate: jumps / ((now - t0) / 1000), credited, banked,
        work: credited * 2 ** creds.dpBits, dpBits: creds.dpBits, pending: pending.length });
      lastStat = now;
    }
    if (now - lastSync > SYNC_MS) {
      lastSync = now;
      try { await bankSync(server, creds, 'main', herd.toBank(), false); synced = true; } catch { /* next minute */ }
    }
    if (now - lastCk > 15000) { self.postMessage({ type: 'checkpoint', data: ckData() }); lastCk = now; }
  }

  try { await flush(); } catch { /* kept in checkpoint */ }
  // hand the walks back so they keep going after this tab stops
  let released = 0;
  if (!solvedNow) {
    try { released = (await bankSync(server, creds, 'main', herd.toBank(), true)).kept; synced = false; } catch { /* keep it here */ }
  }
  self.postMessage({ type: 'checkpoint', data: ckData(!released && !solvedNow) });
  self.postMessage({ type: 'stopped', credited, released, work: credited * 2 ** creds.dpBits });
}
