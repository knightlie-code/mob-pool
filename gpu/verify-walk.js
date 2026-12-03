#!/usr/bin/env node
// Checks that a GPU build of the RCKangaroo fork walks exactly the path the JS
// clients walk (src/rck.js). If it does, a phone and a 4090 that land on the
// same point follow the same trail and report the same distinguished point, so
// their collisions solve the puzzle. If it does not, the GPU's points can only
// ever collide with themselves, and this tool says so.
//
// It needs the herd as it was BEFORE a run -- a checkpoint (--state), or the
// seed file of walks the run took from the pool's herd bank (--seed, with
// --kangs) -- and the raw DP lines of that run (gpu/pool-bridge.js --dp-log).
// gpu/selftest.js does all of this for you; by hand:
//
//   cp herd-...-gpu0.state before.state        # after a first run has stopped
//   node gpu/pool-bridge.js ... --dp-log run.log  # resumes, then Ctrl-C
//   node gpu/verify-walk.js --state before.state --log run.log --pub <job.targetPub>
//
// Checks, in order:
//   1. every kangaroo in the checkpoint satisfies point == d*G (+ wild base)
//   2. every logged DP's x matches the point recomputed from its distance
//   3. N kangaroos replayed in JS from the checkpoint reach, step for step, the
//      exact first DP (x and distance) the GPU logged for them

import fs from 'fs';
import { decompress, toAffine } from '../src/secp.js';
import { makeContext, Herd, pointOf, isDP, xKey, parseD, TAME, WILD } from '../src/rck.js';

const argv = parseArgs(process.argv.slice(2));
if (!(argv.state || (argv.seed && argv.kangs && argv.dp)) || !argv.log || !argv.pub) {
  console.log('usage: node gpu/verify-walk.js --state <checkpoint> --log <dp log> --pub <target pubkey hex> [--n 128] [--dp N] [--rnd N] [--gpu N]\n' +
    '       node gpu/verify-walk.js --seed <seed file> --kangs <GPU herd size> --dp N --log <dp log> --pub <hex> [...]');
  process.exit(2);
}
const HDR = 96;
const le = (b, off, len) => { let v = 0n; for (let i = len - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]); return v; };
const fmt = (n) => n.toLocaleString('en-US');

function readState(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 8) !== 'RCKPOOL1') throw new Error(`${file} is not a kangaroo-pool GPU checkpoint`);
  const h = {
    version: b.readUInt32LE(8), range: b.readUInt32LE(12), dp: b.readUInt32LE(16), kangCnt: b.readUInt32LE(20),
    blockCnt: b.readUInt32LE(24), mpCnt: b.readUInt32LE(28), smInv: b.readUInt32LE(32),
    targetX: le(b, 36, 32), l1Size: Number(b.readBigUInt64LE(68)),
  };
  const K = h.kangCnt;
  if (b.length !== HDR + K * 96 + h.l1Size) throw new Error(`${file}: size ${b.length} does not match its header`);
  const threads = h.blockCnt * 256;
  h.kang = (i) => {
    let d = le(b, HDR + 64 * K + 32 * i, 24);
    if (d >> 191n) d -= 1n << 192n;
    // reference kernel layout: one u32 of L1S2 flags per thread, bit = group
    const word = b.readUInt32LE(HDR + 96 * K + 4 * (i % threads));
    return {
      x: le(b, HDR + 32 * i, 32), y: le(b, HDR + 32 * K + 32 * i, 32), d,
      type: i < Math.floor(K / 3) ? TAME : WILD,
      flag: (word >>> Math.floor(i / threads)) & 1,
    };
  };
  return h;
}

// Seed file (GpuKang.cpp LoadSeed): tame records fill slots 0.., wild records
// slots K/3.., in order; slots past the records started fresh and are unknown.
function readSeed(file, K) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 8) !== 'RCKSEED1') throw new Error(`${file} is not a seed file`);
  const SH = 72, SR = 96, n = b.readUInt32LE(16), tameEnd = Math.floor(K / 3);
  const slot = new Map();
  let nt = 0, nw = tameEnd;
  for (let j = 0; j < n; j++) {
    const o = SH + j * SR, type = b[o + 88];
    if (type === TAME ? nt >= tameEnd : nw >= K) continue;
    slot.set(type === TAME ? nt++ : nw++, o);
  }
  return {
    range: b.readUInt32LE(12), dp: 0, kangCnt: K, targetX: le(b, 24, 32), smInv: 0, blockCnt: 0, seeded: slot.size,
    has: (i) => slot.has(i), slots: () => [...slot.keys()],
    kang: (i) => {
      const o = slot.get(i);
      let d = le(b, o + 64, 24);
      if (d >> 191n) d -= 1n << 192n;
      return { x: le(b, o, 32), y: le(b, o + 32, 32), d, type: b[o + 88], flag: b[o + 89] };
    },
  };
}

function readLog(file) {
  const first = new Map(); const all = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const [tag, t, x, d, k, g] = line.trim().split(' ');
    if (tag !== 'DP' || k === undefined) continue;
    if (argv.gpu !== undefined && g !== undefined && g !== String(argv.gpu)) continue;
    const dp = { t: Number(t), x, d: parseD(d), k: Number(k) };
    all.push(dp);
    if (!first.has(dp.k)) first.set(dp.k, dp);
  }
  return { first, all };
}

// Walk the chosen kangaroos until each one's first DP at `dpBits`, dropping
// finished ones from the herd as it goes. Returns Map(kangInd -> {x, d}).
function replay(ctx, kangs, dpBits, maxSteps, progress) {
  const h = new Herd(ctx);
  let ids = [];
  for (const k of kangs) { h._push(k.x, k.y, k.d, k.type, k.flag); ids.push(k.ind); }
  const found = new Map();
  let steps = 0, last = Date.now();
  while (ids.length && steps < maxSteps) {
    h.walk(32, dpBits, ({ i, x, d }) => { if (!found.has(ids[i])) found.set(ids[i], { x, d, step: steps }); });
    steps += 32;
    const keep = ids.map((id) => !found.has(id));
    if (keep.includes(false)) {
      for (const f of ['x', 'y', 'd', 'type', 'flag', 'ring', 'pos']) h[f] = h[f].filter((_, j) => keep[j]);
      ids = ids.filter((_, j) => keep[j]);
    }
    if (progress && Date.now() - last > 5000) { last = Date.now(); progress(found.size, steps); }
  }
  return found;
}

function main() {
  const st = argv.state ? readState(argv.state) : readSeed(argv.seed, Number(argv.kangs));
  const Q = toAffine(decompress(argv.pub));
  const ctx = makeContext(Q, st.range);
  const dpBits = Number(argv.dp || st.dp);
  if (argv.state)
    console.log(`checkpoint: range ${st.range}, GPU DP ${st.dp}, ${fmt(st.kangCnt)} kangaroos, ${st.blockCnt} blocks` +
      `${st.smInv ? ` (turbo kernel, ${st.smInv} inverse SMs)` : ' (reference kernel)'}`);
  else console.log(`seed: range ${st.range}, ${fmt(st.seeded)} walks from the herd bank in a herd of ${fmt(st.kangCnt)}`);
  if (st.targetX !== ctx.pnt[0]) throw new Error(`${argv.state ? 'checkpoint' : 'seed'} was made for a different target than --pub`);
  const known = st.has || (() => true);
  let fail = 0;

  // 1. invariants
  const K = st.kangCnt;
  const ids = st.slots ? st.slots() : [...Array(K).keys()];
  const all = ids.length <= 20000 || argv.all;
  const stride = all ? 1 : Math.ceil(ids.length / 4000);
  let bad = 0, n = 0;
  for (let j = 0; j < ids.length; j += stride, n++) {
    const k = st.kang(ids[j]);
    const a = toAffine(pointOf(ctx, k.d, k.type));
    if (!a || a[0] !== k.x || a[1] !== k.y) bad++;
  }
  console.log(`1. point == distance*G on ${fmt(n - bad)}/${fmt(n)} kangaroos${all ? '' : ' (sampled)'}: ${bad ? 'FAIL' : 'ok'}`);
  if (bad) fail++;

  // 2. every logged DP recomputes
  const log = readLog(argv.log);
  if (!log.all.length) throw new Error(`${argv.log} has no DP lines (was the bridge run with --dp-log?)`);
  const lstride = Math.max(1, Math.ceil(log.all.length / 20000));
  let lbad = 0, ln = 0, lowLevel = 0;
  for (let i = 0; i < log.all.length; i += lstride, ln++) {
    const dp = log.all[i];
    const a = toAffine(pointOf(ctx, dp.d, dp.t));
    if (!a || xKey(a[0]) !== dp.x) lbad++;
    else if (!isDP(a[0], dpBits)) lowLevel++;
    if (dp.t !== (dp.k < Math.floor(K / 3) ? TAME : WILD)) lbad++;
  }
  console.log(`2. logged DPs recompute from their distance: ${fmt(ln - lbad)}/${fmt(ln)}${lstride > 1 ? ' (sampled)' : ''}` +
    `${lowLevel ? `, ${lowLevel} below DP ${dpBits}` : ''}: ${lbad || lowLevel ? 'FAIL' : 'ok'}`);
  if (lbad || lowLevel) fail++;

  // 3. replay
  const want = Number(argv.n || 128);
  const have = [...log.first.keys()].filter(known);
  let seed = Number(argv.rnd || 1);
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = new Set();
  // half tame, half wild where possible
  const tame = have.filter((k) => k < Math.floor(K / 3)), wild = have.filter((k) => k >= Math.floor(K / 3));
  for (const [pool, cnt] of [[tame, want >> 1], [wild, want - (want >> 1)]])
    for (let i = 0; i < cnt && pool.length; i++) pick.add(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
  const kangs = [...pick].map((ind) => ({ ind, ...st.kang(ind) }));
  const maxSteps = 48 * 2 ** dpBits;
  console.log(`3. replaying ${kangs.length} kangaroos in JS to their first DP (about ${fmt(2 ** dpBits)} jumps each)...`);
  const t0 = Date.now();
  const res = replay(ctx, kangs, dpBits, maxSteps, (f, s) => console.log(`   ${f}/${kangs.length} done after ${fmt(s)} steps`));
  let ok = 0, flipped = 0, mism = [], none = [];
  const retry = [];
  for (const k of kangs) {
    const g = log.first.get(k.ind), r = res.get(k.ind);
    if (r && xKey(r.x) === g.x && r.d === g.d) ok++;
    else retry.push(k);
  }
  // A miss with the decoded L1S2 flag gets one retry with the flag flipped:
  // the turbo kernels may lay that buffer out differently from the reference
  // kernel. A match then still proves the walk is identical.
  if (retry.length) {
    const res2 = replay(ctx, retry.map((k) => ({ ...k, flag: k.flag ^ 1 })), dpBits, maxSteps);
    for (const k of retry) {
      const g = log.first.get(k.ind), r = res2.get(k.ind), r1 = res.get(k.ind);
      if (r && xKey(r.x) === g.x && r.d === g.d) flipped++;
      else if (!r1 && !r) none.push(k.ind);
      else mism.push({ k: k.ind, gpu: g, js: r1 });
    }
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`   exact match ${ok}, match after flipping the L1S2 flag ${flipped}, different DP ${mism.length}, ` +
    `no DP within ${fmt(maxSteps)} steps ${none.length}  (${secs}s)`);
  for (const m of mism.slice(0, 5))
    console.log(`   kangaroo ${m.k}: GPU logged x=${m.gpu.x} d=${m.gpu.d.toString(16)}, JS reached ` +
      `${m.js ? `x=${xKey(m.js.x)} d=${m.js.d.toString(16)}` : 'nothing'}`);
  if (flipped) console.log('   note: the L1S2 decode in this tool does not fit this kernel; the walk itself matches');
  if (mism.length || none.length || !(ok + flipped)) fail++;

  console.log(fail ? '\nRESULT: FAIL -- this GPU build does not walk the pool\'s path; do not point it at the pool'
    : '\nRESULT: PASS -- this GPU build walks exactly the path the browser and CPU clients walk');
  process.exit(fail ? 1 : 0);
}

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i];
  return o;
}

try { main(); } catch (e) { console.error('verify-walk:', e.message); process.exit(1); }
