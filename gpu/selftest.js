#!/usr/bin/env node
// GPU self-test. Run this once on any machine before pointing its GPU at the
// real pool. Everything happens locally, against a throwaway pool with a random
// test key:
//
//   1. start a local coordinator on a random test key sized to the card
//      (about 83 bits on a 4090; 63 on the emulator)
//   2. run the GPU worker on a fresh herd, stop it: it checkpoints and hands the
//      herd to the pool's herd bank
//   3. start it again: it must take those walks back from the bank, sync its
//      herd to the bank, and survive a crash of the bridge without
//      checkpointing past points it never sent
//   4. start it once more: it must resume its own herd, and the pool must solve
//      the key, with a JS CPU worker contributing alongside
//   5. replay the bank walks in JS (gpu/verify-walk.js --seed): each must reach
//      the exact distinguished point the GPU reported
//
//   node gpu/selftest.js                     # first GPU, binary from gpu/build.sh
//   node gpu/selftest.js --gpus 1 --bits 86  # another GPU, a longer test
//   node gpu/selftest.js --emu               # no GPU: CPU emulator (gpu/emu)
//
// Pass --keep to keep the scratch directory. It takes about five minutes on any
// card, most of it solving the key.

import { spawn, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = parseArgs(process.argv.slice(2));
const EMU = !!argv.emu;
const EXE = process.platform === 'win32' ? 'rckangaroo.exe' : 'rckangaroo';
const BIN = path.resolve(argv.bin || (EMU ? path.join(ROOT, 'gpu', 'emu', 'rckangaroo-emu')
  : path.join(ROOT, 'gpu', 'rckangaroo', 'build', 'bin', EXE)));
let BITS = Number(argv.bits || 0);   // 0: sized to the card in main()
const DP = Number(argv.dp || (EMU ? 14 : 18));
const WARMUP = Number(argv.warmup || (EMU ? 6 : 15)) * 1000;
const TIMEOUT = Number(argv.timeout || 1800) * 1000;
const GPUS = String(argv.gpus || '0');
const ENV = EMU ? { RCK_EMU_SM: process.env.RCK_EMU_SM || '1' } : {};
const procs = new Set();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[selftest] ${a.join(' ')}`);

function run(name, args, env = {}, onLine = () => {}, show = () => true) {
  const p = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(p);
  p.on('exit', () => procs.delete(p));
  let buf = '';
  const out = (d) => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const raw of lines) { const l = raw.replace(/\r$/, ''); if (!l.trim()) continue; onLine(l); if (show(l)) console.log(`[${name}] ${l}`); }
  };
  p.stdout.on('data', out); p.stderr.on('data', out);
  p.done = new Promise((r) => p.on('exit', r));
  return p;
}

const quiet = (l) => !/\*{10}|This software|It demonstrates|This version|Linux version|Windows version|^\S+ \[rck\] \*/.test(l);

// pid of the GPU binary a bridge started (found by its data directory)
function binaryPid(dataDir) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
    const line = out.split('\n').find((l) => l.includes(dataDir) && l.includes('-pool') && !l.includes('pool-bridge'));
    return line ? Number(line.trim().split(/\s+/)[0]) : 0;
  } catch { return 0; }
}

// Whether a process is still running. One that exited but was never reaped still answers
// kill(pid, 0): in Docker the GPU binary, orphaned by the crashed bridge, goes to PID 1, which is
// this script, and node never reaps a process it did not start. So a zombie counts as gone.
function running(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return st.slice(st.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch { /* no /proc here: ask ps */ }
  try { return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()); }
  catch { return false; }
}

async function attempt(dir, port) {
  const server = `http://localhost:${port}`;
  const get = async (p) => (await fetch(server + p)).json();
  // a big minimum allowance, so a whole herd makes the round trip through the bank
  const srv = run('pool', ['coordinator/server.js'], { PORT: String(port), TEST_BITS: String(BITS), DP_BITS: String(DP),
    VERIFY_FRAC: EMU ? '0.05' : '0.01', DATA_DIR: path.join(dir, 'pool'), BANK_MIN_ALLOWANCE: '10000000' },
    () => {}, (l) => /SOLVED|key =|error/i.test(l));
  let job;
  for (let i = 0; i < 100 && !job; i++) { try { job = await get('/api/job'); } catch { await wait(100); } }
  if (!job) throw new Error('local coordinator did not start');
  log(`local pool: ${BITS}-bit test key, DP ${job.dpBits}, target ${job.targetPub.slice(0, 18)}...`);

  const gpuDir = path.join(dir, 'gpu');
  const bridgeArgs = ['gpu/pool-bridge.js', '--server', server, '--address', 'selftest', '--label', 'selftest-gpu',
    '--bin', BIN, '--gpus', GPUS, '--data', gpuDir, '--state-sec', '10', '--mode', 'bigred'];
  const states = () => (fs.existsSync(gpuDir) ? fs.readdirSync(gpuDir).filter((f) => f.endsWith('.state')) : []);
  const r = { srv, job };
  let solved = false;
  const watchSolved = (l) => { if (/POOL SOLVED/.test(l)) solved = true; };

  // phase 1: fresh herd, then stop: it checkpoints and hands the herd to the bank
  log(`phase 1: fresh GPU herd for ${WARMUP / 1000}s, then stop (hand the herd back to the pool's bank)`);
  let ready = false;
  const b1 = run('gpu', bridgeArgs, ENV, (l) => {
    watchSolved(l);
    if (/POOL READY/.test(l)) ready = true;
    const m = /handed (\d+) walks back/.exec(l);
    if (m) r.handedBack = Number(m[1]);
  }, quiet);
  const t1 = Date.now();
  while (!ready && Date.now() - t1 < 120000 && b1.exitCode === null) await wait(200);
  if (!ready) throw new Error('GPU worker never reported POOL READY (see its output above)');
  await wait(WARMUP);
  b1.kill('SIGINT');
  await b1.done;
  if (solved) return { retry: true, srv };
  r.bankFree1 = (await get('/api/stats')).bank.free;
  r.stateGone = states().length === 0;

  // phase 2: a "new" rig takes the herd from the bank, syncs it, then crashes
  log('phase 2: start again, continue the handed-back walks, sync to the bank, then crash the bridge');
  const dpLog = path.join(dir, 'gpu-dps.log');
  const seedCopy = path.join(dir, 'before.seed');
  let synced = false, savesAfterSync = 0;
  const b2 = run('gpu', [...bridgeArgs, '--dp-log', dpLog, '--bank-sync-min', '0.1'], ENV, (l) => {
    watchSolved(l);
    let m;
    if ((m = /POOL READY .* (\d+) kangaroos on/.exec(l))) r.kangs = Number(m[1]);
    if ((m = /STATE GPU \d+ seeded (\d+) kangaroos/.exec(l))) {
      r.seeded = Number(m[1]);
      const used = fs.readdirSync(gpuDir).find((f) => f.endsWith('.seed.used'));
      if (used) fs.copyFileSync(path.join(gpuDir, used), seedCopy);   // the binary deletes it at its first checkpoint
    }
    if (/herd synced to the pool's bank, [1-9]/.test(l)) synced = true;
    else if (synced && /STATE GPU \d+ saved/.test(l)) savesAfterSync++;
  }, quiet);
  const t2 = Date.now();
  while (!(synced && savesAfterSync) && !solved && b2.exitCode === null && Date.now() - t2 < 300000) await wait(100);
  if (solved) { b2.kill('SIGINT'); await b2.done; return { retry: true, srv }; }
  if (!synced || !savesAfterSync) throw new Error('phase 2: the GPU herd was never synced to the bank (see output above)');
  await wait(2000);   // every point before that checkpoint is in the DP log by now
  const pid = binaryPid(gpuDir);
  const statePath = path.join(gpuDir, states()[0] || 'none');
  const stateBefore = fs.existsSync(statePath) ? fs.statSync(statePath).mtimeMs : 0;
  b2.kill('SIGKILL');
  await b2.done;
  const t3 = Date.now();
  while (pid && running(pid) && Date.now() - t3 < 120000) await wait(200);
  r.binaryExited = !!pid && !running(pid);
  r.noCheckpointAfterCrash = stateBefore > 0 && fs.existsSync(statePath) && fs.statSync(statePath).mtimeMs === stateBefore;
  r.seedCopied = fs.existsSync(seedCopy);

  // phase 3: the rig comes back: it must resume its own herd, not take another
  log('phase 3: restart after the crash: resume the herd, plus a JS CPU worker, until the pool solves the key');
  const b3 = run('gpu', [...bridgeArgs, '--dp-log', dpLog], ENV, (l) => {
    if (/resuming its own herd/.test(l)) r.resumedOwn = true;
    if (/STATE GPU \d+ resumed/.test(l)) r.resumed = true;
    if (/seeded|continuing \d+ walks/.test(l)) r.tookAgain = true;
  }, quiet);
  const cpu = run('cpu', ['worker/cli.js', '--server', server, '--address', 'selftest-cpu', '--label', 'selftest-cpu', '--cores', '1',
    '--data', path.join(dir, 'cpu'), '--intensity', '0.5'], {}, () => {}, (l) => /worker w_|SOLVED|error/i.test(l));
  const t4 = Date.now();
  let s = {};
  while (Date.now() - t4 < TIMEOUT) {
    await wait(2000);
    s = await get('/api/stats');
    if (s.solved || b3.exitCode !== null) break;
  }
  r.lb = await get('/api/leaderboard');
  b3.kill('SIGINT'); cpu.kill('SIGINT');
  await Promise.all([b3.done, cpu.done]);
  r.meta = JSON.parse(fs.readFileSync(path.join(dir, 'pool', 'pool.json'), 'utf8'));
  return { ...r, s, dpLog, seedCopy, secs: Math.round((Date.now() - t4) / 1000) };
}

// Key size for a solve of about two and a half minutes on this card, so the
// hand-back and crash phases (about 45 s) rarely see the key solved first.
// Expected jumps for a b-bit key: 1.15 * 2^((b-1)/2). Speed per kangaroo:
// ~19k/s on the turbo kernels (4090: 762k kangaroos, 14.5 GH/s), ~8k/s on the
// reference kernel.
function sizeKey() {
  if (BITS) return;
  if (EMU) { BITS = 63; return; }
  BITS = 78;
  try {
    const out = execFileSync(BIN, ['-pool-info', '-gpu', GPUS], { cwd: path.dirname(BIN), encoding: 'utf8', timeout: 120000 });
    const m = /INFO GPU \d+ kangaroos (\d+) turbo (\d)/.exec(out);
    if (m) {
      const speed = Number(m[1]) * (m[2] === '1' ? 19000 : 8000);
      BITS = Math.max(70, Math.min(86, Math.round(2 * Math.log2(150 * speed / 1.15)) + 1));
      log(`GPU ${GPUS}: ${Number(m[1]).toLocaleString()} kangaroos${m[2] === '1' ? ', turbo kernel' : ''}: using a ${BITS}-bit test key`);
    }
  } catch { /* the bridge will report what is wrong with the binary */ }
}

async function main() {
  if (EMU && !fs.existsSync(BIN)) execFileSync(path.join(ROOT, 'gpu', 'emu', 'build.sh'), { stdio: 'inherit' });
  if (!fs.existsSync(BIN)) throw new Error(`no GPU binary at ${BIN}: run gpu/build.sh first (or pass --bin)`);
  sizeKey();
  const base = argv.data ? path.resolve(argv.data) : fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-selftest-'));
  let r;
  for (let i = 1; i <= 3; i++) {
    const dir = path.join(base, `try${i}`);
    r = await attempt(dir, 18000 + Math.floor(Math.random() * 20000));
    if (!r.retry) break;
    log('the pool solved the key before the crash/resume checks could run; trying again with a new key');
    r.srv.kill('SIGINT'); await r.srv.done;
  }
  if (r.retry) throw new Error('solved too early three times; use a larger --bits');

  const checks = [];
  const ok = (name, pass, detail = '') => { checks.push(pass); console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };
  console.log('\n[selftest] results');
  ok('stopping hands the whole herd to the pool\'s bank', r.handedBack > 0 && r.bankFree1 === r.handedBack && r.stateGone,
    `${r.handedBack} walks handed back, bank holds ${r.bankFree1} free, local checkpoint ${r.stateGone ? 'removed' : 'still there'}`);
  ok('a new start continues those walks from the bank', r.seeded > 0 && r.seedCopied, `${r.seeded} of ${r.kangs} kangaroos seeded`);
  ok('after a bridge crash the GPU stops without checkpointing past unsent points', r.binaryExited && r.noCheckpointAfterCrash);
  ok('after the crash it resumes its own herd (still held by the bank)', r.resumedOwn && r.resumed && !r.tookAgain);
  const keyOk = !!r.s.solved && BigInt('0x' + r.s.solved.key) === BigInt('0x' + r.meta.testKey);
  ok('pool recovered the test key', keyOk, r.s.solved ? `${r.s.solved.key} in ${r.secs}s after resume` : `not solved in ${r.secs}s`);
  const gpuRow = r.lb.workers.find((w) => w.kind === 'GPU');
  ok('pool accepted GPU points', !!gpuRow && gpuRow.dps > 0, gpuRow ? `${gpuRow.dps.toLocaleString()} credited` : 'none');
  if (r.s.solved) {
    const who = (id) => (r.lb.workers.find((w) => w.id === id) || {}).name || id;
    console.log(`       collision: ${who(r.s.solved.by)} x ${who(r.s.solved.other)}`);
  }
  r.srv.kill('SIGINT'); await r.srv.done;

  console.log('\n[selftest] replaying GPU kangaroos in JS (gpu/verify-walk.js)');
  const v = run('verify', ['gpu/verify-walk.js', '--seed', r.seedCopy, '--kangs', String(r.kangs), '--log', r.dpLog,
    '--pub', r.job.targetPub, '--dp', String(r.job.dpBits), '--n', String(argv.n || (EMU ? 128 : 48))]);
  const code = await v.done;
  ok('GPU continues bank walks exactly as the browser/CPU walk them', code === 0);

  const pass = checks.every(Boolean);
  if (pass && !argv.keep && !argv.data) fs.rmSync(base, { recursive: true, force: true });
  else console.log(`[selftest] scratch files kept in ${base}`);
  console.log(`\nSELFTEST: ${pass ? 'PASS -- this GPU is ready for the pool' : 'FAIL -- do not point this GPU at the pool yet'}`);
  process.exit(pass ? 0 : 1);
}

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i];
  return o;
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const p of procs) p.kill('SIGINT'); setTimeout(() => process.exit(130), 3000); });
main().catch((e) => { console.error('selftest:', e.message); for (const p of procs) p.kill('SIGKILL'); process.exit(1); });
