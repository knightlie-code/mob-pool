// The payout rules (coordinator/payout.js), then the books end to end: a pool solves a test key over
// HTTP, and tools/audit.js must pass on the real log and receipts and fail on doctored ones and on a
// payout transaction that pays someone short.
//
//   node test/payout.js

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { addressInfo, addressId, computePayout, PRIZE_SATS } from '../coordinator/payout.js';
import { publicName } from '../src/names.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const ok = (good, what, detail = '') => { console.log(`${good ? 'ok  ' : 'FAIL'} ${what}${detail ? `  (${detail})` : ''}`); if (!good) fails++; };
const A = ['BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
  '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', '1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo'];
const sum = (p) => p.outputs.reduce((s, o) => s + o.sats, p.operatorSats);

// ---- addresses: BIP173 / BIP350 vectors and near misses ----
ok(addressInfo(A[0])?.script === '0014751e76e8199196d454941c45d1b3a323f1433bd6', 'bech32 P2WPKH (BIP173 vector)');
ok(addressInfo(A[1])?.script === '512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'bech32m P2TR (BIP350 vector)');
ok(addressInfo(A[2])?.type === 'p2sh' && addressInfo(A[3])?.type === 'p2pkh', 'base58 P2SH and P2PKH');
ok(['', 'demo', '1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xp', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5',
  'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'bc1QW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'].every((a) => !addressInfo(a)),
'typos, testnet and mixed case are refused');

// ---- the split ----
let p = computePayout({ workers: [{ id: 'a', address: A[0], work: 3n }, { id: 'b', address: A[1], work: 1n }] });
ok(p.outputs[0].sats === 300_000_000n && p.outputs[1].sats === 100_000_000n && sum(p) === PRIZE_SATS,
  'before a solve: 4 BTC by work, the rest stays with the operator', `${p.outputs.map((o) => o.sats).join(' / ')}`);

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 1_000_000_000n }, { id: 'b', address: A[1], work: 1n }] });
ok(p.outputs.length === 1 && p.outputs[0].sats === 400_000_000n && p.belowMinimum.length === 1,
  'a share under the minimum goes to the others', `${p.belowMinimum[0]?.wouldBe} sats would have been sent`);

p = computePayout({ prizeSats: 14_000n, minSats: 1500n, workers: ['a', 'b', 'c'].map((id, i) => ({ id, address: A[i], work: 10n })) });
ok(p.outputs.length === 2 && p.outputs.every((o) => o.sats === 2000n) && p.belowMinimum.length === 1,
  'the minimum keeps the largest set that all clear it', '3 equal shares of 1,333 under a 1,500 minimum -> 2 of 2,000');

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 5n }, { id: 'a2', address: A[0].toLowerCase(), work: 5n },
  { id: 'b', address: A[1], work: 10n }] });
ok(p.outputs.length === 2 && p.outputs.every((o) => o.sats === 200_000_000n), 'workers with one address are paid as one');

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 1_000_000_000n }, { id: 'b', address: A[1], work: 10_000n },
  { id: 'c', address: A[2], work: 99n }], crackers: ['b', 'c'] });
const ob = p.outputs.find((o) => o.address === A[1]);
ok(ob && ob.crackerSats === 400_000_000n && ob.poolSats > 0n && ob.poolSats < p.minSats && sum(p) === PRIZE_SATS,
  'crackers split 8 BTC and keep their pool share even under the minimum', `${ob && ob.sats} sats to the tiny cracker`);

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 1n }, { id: 'x', address: 'oops', work: 1n }], crackers: ['a', 'x'] });
ok(p.outputs.length === 1 && p.outputs[0].sats === 1_200_000_000n && p.unpaidCrackers[0] === 'x',
  'a cracker without a valid address: its 4 BTC joins the pot', `${p.outputs[0].sats} sats to the other`);

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 7n }], crackers: ['a', 'a'] });
ok(p.outputs[0].crackerSats === 800_000_000n, 'a collision within one worker: it takes all 8 BTC');

p = computePayout({ workers: Array.from({ length: 997 }, (_, i) => ({ id: `w${i}`, address: A[i % 4], work: BigInt(1 + i * 7919 % 1000) })) });
ok(sum(p) === PRIZE_SATS && p.outputs.every((o) => o.sats >= p.minSats), 'every satoshi is accounted for and every output clears the minimum');

// ---- privacy: an old pool's records with a computer name in them ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-payout-'));
const startPool = async (port, data, extra = {}) => {
  const p = spawn(process.execPath, ['coordinator/server.js'], { cwd: ROOT, stdio: 'pipe',
    env: { ...process.env, TEST_BITS: '40', DP_BITS: '8', PORT: String(port), DATA_DIR: data, ...extra } });
  p.stderr.resume();
  await new Promise((r) => p.stdout.on('data', (d) => /listening/.test(d) && r()));
  p.done = new Promise((r) => p.on('exit', r));
  return p;
};
{
  const old = path.join(dir, 'old'), id = 'w_3f9a2c71b04e', secret = 'Jane-Does-MacBook-Pro';
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'workers.json'), JSON.stringify({ [id]: { id, tokenHash: 'x', payoutAddress: A[2],
    label: secret, device: `GPU all @ ${secret}`, dpBits: 8, spot: 0, strikes: 0, created: 1 } }));
  fs.writeFileSync(path.join(old, 'dps.log'), `${'ab'.repeat(16)} 0 123 ${id} 8\n`);
  const p = await startPool(8192, old);
  const pub = JSON.stringify([await (await fetch('http://localhost:8192/api/leaderboard')).json(),
    await (await fetch('http://localhost:8192/api/ledger/credits')).json(), await (await fetch('http://localhost:8192/api/ledger')).json()]);
  p.kill('SIGINT'); await p.done;
  const stored = fs.readFileSync(path.join(old, 'workers.json'), 'utf8');
  ok(!stored.includes(secret) && !/"label"|"device"/.test(stored) && JSON.parse(stored)[id].kind === 'gpu',
    'a stored computer name is scrubbed at start; only the kind is kept');
  ok(!pub.includes(secret) && pub.includes(publicName(id)) && pub.includes('"kind":"GPU"'),
    'the public lists show the made-up name and kind only', publicName(id));
  ok(!pub.includes(A[2]) && pub.includes(addressId(A[2])), 'before the payout, addresses appear only as fingerprints');
  const reg = await (async () => { const q = await startPool(8192, old); try {
    return await (await fetch('http://localhost:8192/api/register', { method: 'POST',
      body: JSON.stringify({ payoutAddress: A[1], label: secret, device: `GPU 0 @ ${secret}`, dpBits: 8 }) })).json();
  } finally { q.kill('SIGINT'); await q.done; } })();
  ok(!fs.readFileSync(path.join(old, 'workers.json'), 'utf8').includes(secret) && reg.name === publicName(reg.workerId),
    'a client that still sends a name: the pool does not keep it', reg.name);
}

// ---- the books, end to end ----
const PORT = 8193, SERVER = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['coordinator/server.js'], { cwd: ROOT, stdio: 'pipe',
  env: { ...process.env, TEST_BITS: '40', DP_BITS: '8', PORT: String(PORT), DATA_DIR: path.join(dir, 'pool') } });
srv.stderr.resume();
await new Promise((r) => srv.stdout.on('data', (d) => /listening/.test(d) && r()));
const get = async (u, h = {}) => fetch(SERVER + u, { headers: h });

ok((await get('/api/ledger/log')).status === 403, 'before a solve the point log is not published');
const workersRun = [0, 1].map((i) => {
  const w = spawn(process.execPath, ['worker/cli.js', '--server', SERVER, '--address', A[i],
    '--label', `t${i}`, '--cores', '2', '--data', path.join(dir, `w${i}`)], { cwd: ROOT, stdio: 'ignore' });
  w.done = new Promise((r) => w.on('exit', r));   // they stop on their own once the pool solves
  return w;
});
const t0 = Date.now();
let s;
while (Date.now() - t0 < 180000) {
  await new Promise((r) => setTimeout(r, 1000));
  s = await (await get('/api/stats')).json();
  if (s.solved) break;
}
for (const w of workersRun) if (w.exitCode === null) w.kill('SIGINT');
await Promise.all(workersRun.map((w) => w.done));
const seen = fs.readFileSync(path.join(dir, 'pool', 'workers.json'), 'utf8')
  + JSON.stringify(await (await get('/api/leaderboard')).json());
ok(!seen.includes(os.hostname()) && !/"label"|"device"|"t[01]"/.test(seen),
  'the CPU workers sent no name and no computer name');
ok(!!s.solved && s.released && !!s.solved.key, 'the test key is solved, and released because it is a test key');

const receipts = [0, 1].map((i) => path.join(dir, `w${i}`, 'receipt.json')).filter((f) => fs.existsSync(f));
ok(receipts.length === 2, 'both workers kept a signed receipt');
const L = await (await get('/api/ledger')).json();
const audit = (...a) => spawnSync(process.execPath, ['tools/audit.js', '--server', SERVER, ...receipts.flatMap((f) => ['--receipt', f]), ...a],
  { cwd: ROOT, encoding: 'utf8' });

let r = audit();
ok(r.status === 0, 'the audit passes on the real log and receipts', (r.stdout.match(/\n\s+ok /g) || []).length + ' checks');
if (r.status !== 0) console.log(r.stdout + r.stderr);

const logFile = path.join(dir, 'pool', 'dps.log');
const lines = fs.readFileSync(logFile, 'utf8').split('\n');
const [from, to] = receipts.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')).worker);
const victim = lines.findIndex((l) => l.split(' ')[3] === from);
const moved = lines.slice();
moved[victim] = moved[victim].replace(` ${from} `, ` ${to} `);
fs.writeFileSync(path.join(dir, 'moved.log'), moved.join('\n'));
r = audit('--log', path.join(dir, 'moved.log'));
ok(r.status === 1 && /FAIL the log matches the signed head/.test(r.stdout) && /FAIL receipt/.test(r.stdout),
  'a point moved to another worker: the head and that worker\'s receipt both catch it');

const forged = lines.slice();
const f = forged[victim + 1].split(' ');
f[2] = f[2].replace(/.$/, (c) => (c === '1' ? '2' : '1'));
forged[victim + 1] = f.join(' ');
fs.writeFileSync(path.join(dir, 'forged.log'), forged.join('\n'));
r = audit('--log', path.join(dir, 'forged.log'));
ok(r.status === 1 && /FAIL every point checked/.test(r.stdout), 'a changed distance: the point no longer lands on its x');

// a payout transaction: exactly as owed, then one satoshi short
const varint = (n) => (n < 0xfd ? Buffer.from([n]) : Buffer.from([0xfd, n & 255, n >> 8]));
const tx = (outs) => Buffer.concat([Buffer.from('02000000', 'hex'), varint(1), Buffer.alloc(32), Buffer.from('ffffffff00ffffffff', 'hex'),
  varint(outs.length), ...outs.flatMap(([script, sats]) => { const v = Buffer.alloc(8); v.writeBigUInt64LE(BigInt(sats));
    const sc = Buffer.from(script, 'hex'); return [v, varint(sc.length), sc]; }), Buffer.alloc(4)]).toString('hex');
const owed = L.payout.outputs.map((o) => [o.script, o.sats]);
fs.writeFileSync(path.join(dir, 'good.hex'), tx([...owed, ['6a', '0']]));
fs.writeFileSync(path.join(dir, 'short.hex'), tx(owed.map(([sc, v], i) => [sc, i ? v : String(BigInt(v) - 1n)])));
r = audit('--tx', path.join(dir, 'good.hex'));
ok(r.status === 0 && /ok   the payout transaction pays every address/.test(r.stdout), 'a payout transaction that pays everyone passes');
r = audit('--tx', path.join(dir, 'short.hex'));
ok(r.status === 1 && /FAIL the payout transaction/.test(r.stdout), 'one satoshi short fails');

const part = await get('/api/ledger/log', { Range: 'bytes=10-19' });
ok(part.status === 206 && (await part.text()).length === 10, 'the log download resumes with Range requests');

srv.kill('SIGINT');
await new Promise((res) => srv.on('exit', res));
fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
