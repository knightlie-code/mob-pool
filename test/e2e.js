// End-to-end over real HTTP: spawn the coordinator process, launch N worker
// processes against it, and assert the pool recovers the real key through the
// network API. This is the "it truly works" test.

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPuzzle } from '../src/puzzles.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PUZZLE = Number(process.argv[2] || 35);
const NWORKERS = Number(process.argv[3] || 4);
const PORT = 8155;
const DATA = path.join(ROOT, 'data', 'e2e', `${PUZZLE}-${Date.now()}`);

const ADDRESSES = ['BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
  '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', '1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo'];   // valid mainnet addresses (test vectors)

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function get(p) {
  const r = await fetch(`http://localhost:${PORT}${p}`);
  return r.json();
}

async function main() {
  const env = { ...process.env, PORT: String(PORT), PUZZLE: String(PUZZLE), DATA_DIR: DATA };
  const startServer = async () => {
    const srv = spawn('node', ['coordinator/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
    srv.stdout.on('data', (d) => process.stdout.write('[srv] ' + d));
    srv.stderr.on('data', (d) => process.stderr.write('[srv!] ' + d));
    for (let i = 0; i < 100; i++) { try { await get('/api/job'); break; } catch { await wait(100); } }
    return srv;
  };
  let server = await startServer();

  // confirm blinding: real pubkey must not equal served target
  const { toAffine, decompress } = await import('../src/secp.js');
  const job = await get('/api/job');
  const realX = toAffine(decompress(getPuzzle(PUZZLE).pub))[0].toString(16).padStart(64, '0');
  const blinded = realX !== job.targetX;
  console.log(`blinded target served: ${blinded ? 'YES' : 'NO'} (worker cannot see #${PUZZLE} pubkey)`);

  const procs = [];
  for (let i = 0; i < NWORKERS; i++) {
    const w = spawn('node', ['worker/cli.js', '--server', `http://localhost:${PORT}`,
      '--address', ADDRESSES[i % ADDRESSES.length], '--label', `worker-${i}`, '--intensity', '1', '--cores', '1',
      '--data', path.join(DATA, `w${i}`)], { cwd: ROOT, env: process.env, stdio: 'pipe' });
    w.stdout.on('data', (d) => { if (/SOLVED|worker w_|resumed|spawned/.test(d)) process.stdout.write(`[w${i}] ${d}`); });
    w.stderr.on('data', (d) => process.stderr.write(`[w${i}!] ${d}`));
    procs.push(w);
  }

  const t0 = Date.now();
  let solved = null;
  while (Date.now() - t0 < 120000) {
    await wait(1000);
    const s = await get('/api/stats');
    if (s.solved) { solved = s.solved; break; }
    process.stdout.write(`\r  DPs=${s.storedDPs} work=${s.totalWork} workers=${s.activeWorkers} t=${s.uptimeSec}s   `);
  }
  console.log();

  procs.forEach((p) => p.kill('SIGINT'));
  await wait(600);
  const before = await get('/api/stats');
  const lb = await get('/api/leaderboard');
  server.kill('SIGINT');
  await new Promise((r) => server.on('exit', r));

  if (!solved) { console.log('\nRESULT: FAIL (no solve in budget)'); process.exit(1); }
  const keyOk = BigInt('0x' + solved.key) === getPuzzle(PUZZLE).key;
  console.log(`\nSOLVED through HTTP API: key=${solved.key} match=${keyOk}`);
  console.log(`payout: ${before.payout.paidAddresses} addresses paid, ${before.payout.belowMinimum} below the minimum, ` +
    `operator ${before.payout.operatorSats / 1e8} BTC`);
  console.log(`leaderboard: ${lb.workers.map((w) => `${w.name}:${w.dps}pts/${w.pct.toFixed(1)}%/${w.payoutSats / 1e8}BTC`).join('  ')}`);

  // restart: the solve record and the work ledger must survive
  server = await startServer();
  const after = await get('/api/stats');
  server.kill('SIGINT');
  const persistOk = !!after.solved && after.solved.key === solved.key && after.totalWork === before.totalWork
    && after.storedDPs === before.storedDPs;
  console.log(`after restart: solved=${!!after.solved} work ${after.totalWork} vs ${before.totalWork}, stored ${after.storedDPs} vs ${before.storedDPs} -> ${persistOk ? 'persisted' : 'LOST'}`);
  const ok = keyOk && persistOk;
  console.log(`RESULT: ${ok ? 'PASS' : 'FAIL'}`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
