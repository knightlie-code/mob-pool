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
import zlib from 'zlib';
import { addressInfo, addressId, computePayout, PRIZE_SATS } from '../coordinator/payout.js';
import { publicName } from '../src/names.js';
import { hardwareLabel, cpuModel, gpuModel, browserDevice } from '../src/hardware.js';
import { CLIENT_VERSION } from '../src/version.js';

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
ok(p.outputs[0].sats === 315_000_000n && p.outputs[1].sats === 105_000_000n && sum(p) === PRIZE_SATS,
  'before a solve: 4.2 BTC (30%) by work, the rest stays with the operator', `${p.outputs.map((o) => o.sats).join(' / ')}`);

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 1_000_000_000n }, { id: 'b', address: A[1], work: 1n }] });
ok(p.outputs.length === 1 && p.outputs[0].sats === 420_000_000n && p.belowMinimum.length === 1,
  'a share under the minimum goes to the others', `${p.belowMinimum[0]?.wouldBe} sats would have been sent`);

p = computePayout({ prizeSats: 14_000n, minSats: 1500n, workers: ['a', 'b', 'c'].map((id, i) => ({ id, address: A[i], work: 10n })) });
ok(p.outputs.length === 2 && p.outputs.every((o) => o.sats === 2100n) && p.belowMinimum.length === 1,
  'the minimum keeps the largest set that all clear it', '3 equal shares of 1,400 under a 1,500 minimum -> 2 of 2,100');

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 5n }, { id: 'a2', address: A[0].toLowerCase(), work: 5n },
  { id: 'b', address: A[1], work: 10n }] });
ok(p.outputs.length === 2 && p.outputs.every((o) => o.sats === 210_000_000n), 'workers with one address are paid as one');

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 1_000_000_000n }, { id: 'b', address: A[1], work: 10_000n },
  { id: 'c', address: A[2], work: 99n }], crackers: ['b', 'c'] });
const ob = p.outputs.find((o) => o.address === A[1]);
ok(ob && ob.crackerSats === 420_000_000n && ob.poolSats > 0n && ob.poolSats < p.minSats && sum(p) === PRIZE_SATS,
  'crackers split 8.4 BTC (60%) and keep their pool share even under the minimum', `${ob && ob.sats} sats to the tiny cracker`);

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 1n }, { id: 'x', address: 'oops', work: 1n }], crackers: ['a', 'x'] });
ok(p.outputs.length === 1 && p.outputs[0].sats === 1_260_000_000n && p.unpaidCrackers[0] === 'x',
  'a cracker without a valid address: its 4.2 BTC joins the pot', `${p.outputs[0].sats} sats to the other`);

p = computePayout({ workers: [{ id: 'a', address: A[0], work: 7n }], crackers: ['a', 'a'] });
ok(p.outputs[0].crackerSats === 840_000_000n && p.operatorSats === 140_000_000n,
  'a collision within one worker: it takes all 8.4 BTC, the operator 1.4 BTC');

p = computePayout({ workers: Array.from({ length: 997 }, (_, i) => ({ id: `w${i}`, address: A[i % 4], work: BigInt(1 + i * 7919 % 1000) })) });
ok(sum(p) === PRIZE_SATS && p.outputs.every((o) => o.sats >= p.minSats), 'every satoshi is accounted for and every output clears the minimum');

// ---- hardware labels: models kept, anything else dropped ----
{
  const cases = [
    ['cpu', 'Apple M4', 'Apple M4'],
    ['cpu', 'Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz', 'Intel Core i7-9750H'],
    ['cpu', 'AMD Ryzen 9 7950X 16-Core Processor', 'AMD Ryzen 9 7950X'],
    ['cpu', 'Intel(R) Xeon(R) CPU E5-2690 v4 @ 2.60GHz', 'Intel Xeon E5-2690 v4'],
    ['cpu', 'AMD Ryzen 9 on Jane-Does-PC', 'AMD Ryzen'],
    ['gpu', 'NVIDIA GeForce RTX 4080', 'RTX 4080'],
    ['gpu', 'NVIDIA GeForce RTX 4070 Ti SUPER', 'RTX 4070 Ti SUPER'],
    ['gpu', 'NVIDIA GeForce RTX 3060 Laptop GPU', 'RTX 3060 Laptop'],
    ['gpu', 'NVIDIA A100-SXM4-80GB', 'A100'],
    ['gpu', ['NVIDIA GeForce RTX 3090', 'NVIDIA GeForce RTX 3090', 'NVIDIA GeForce RTX 4090'], '2x RTX 3090 + RTX 4090'],
    ['gpu', 'GPU all @ Jane-Does-MacBook-Pro', ''],
    ['browser', 'MacIntel', 'Mac'],
    ['browser', 'Jane Doe', ''],
    ['cpu', 'Jane-Does-MacBook-Pro', ''],
  ];
  const bad = cases.filter(([k, raw, want]) => hardwareLabel(k, raw) !== want);
  ok(!bad.length, 'chip and card models become short labels; names and hostnames are dropped',
    bad.map(([k, raw]) => `${k} ${raw} -> ${hardwareLabel(k, raw)}`).join('; '));
  const labels = cases.flatMap(([k, raw]) => (Array.isArray(raw) ? raw : [raw]).map((r) => [k, hardwareLabel(k, r)]));
  ok(labels.every(([k, l]) => hardwareLabel(k, l) === l), 'a cleaned label comes back unchanged when the server cleans it again');
  ok(browserDevice('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5) === 'iPad'
    && browserDevice('Linux armv81', 'Mozilla/5.0 (Linux; Android 14; Pixel 8)') === 'Android'
    && cpuModel('') === '' && gpuModel('CPU emulator (reference kernels)') === '', 'browser devices, and unknown hardware stays blank');
}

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
  const old = path.join(dir, 'old'), id = 'w_3f9a2c71b04e', cpuId = 'w_00aa00bb00cc', secret = 'Jane-Does-MacBook-Pro';
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'workers.json'), JSON.stringify({
    [id]: { id, tokenHash: 'x', payoutAddress: A[2], label: secret, device: `GPU all @ ${secret}`, dpBits: 8, spot: 0, strikes: 0, created: 1 },
    [cpuId]: { id: cpuId, tokenHash: 'y', payoutAddress: A[3], label: secret, device: 'Apple M4', dpBits: 8, spot: 0, strikes: 0, created: 1 } }));
  fs.writeFileSync(path.join(old, 'dps.log'), `${'ab'.repeat(16)} 0 123 ${id} 8\n${'cd'.repeat(16)} 1 456 ${cpuId} 8\n`);
  const p = await startPool(8192, old);
  const pub = JSON.stringify([await (await fetch('http://localhost:8192/api/leaderboard')).json(),
    await (await fetch('http://localhost:8192/api/ledger/credits')).json(), await (await fetch('http://localhost:8192/api/ledger')).json()]);
  p.kill('SIGINT'); await p.done;
  const stored = fs.readFileSync(path.join(old, 'workers.json'), 'utf8');
  const W = JSON.parse(stored);
  ok(!stored.includes(secret) && !/"label"|"device"/.test(stored) && W[id].kind === 'gpu' && W[id].hardware === ''
    && W[cpuId].kind === 'cpu' && W[cpuId].hardware === 'Apple M4',
    'a stored computer name is scrubbed at start; the kind and a known chip model are kept');
  ok(!pub.includes(secret) && pub.includes(publicName(id)) && pub.includes('"kind":"GPU"') && pub.includes('"hardware":"Apple M4"'),
    'the public lists show the made-up name, kind and chip model only', publicName(id));
  ok(!pub.includes(A[2]) && pub.includes(addressId(A[2])), 'before the payout, addresses appear only as fingerprints');
  const post = (u, b) => fetch('http://localhost:8192' + u, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json());
  const [reg, reg2] = await (async () => { const q = await startPool(8192, old); try {
    const r1 = await post('/api/register', { payoutAddress: A[1], label: secret, device: `GPU 0 @ ${secret}`, dpBits: 8 });
    const r2 = await post('/api/register', { payoutAddress: A[1], kind: 'gpu', hardware: `NVIDIA GeForce RTX 4080 @ ${secret}`, dpBits: 8 });
    await post('/api/submit', { workerId: r2.workerId, token: r2.token, dps: [],
      hardware: ['NVIDIA GeForce RTX 3090', secret, 'NVIDIA GeForce RTX 3090'] });
    return [r1, r2];
  } finally { q.kill('SIGINT'); await q.done; } })();
  const after = fs.readFileSync(path.join(old, 'workers.json'), 'utf8');
  ok(!after.includes(secret) && reg.name === publicName(reg.workerId),
    'a client that still sends a name: the pool does not keep it', reg.name);
  ok(JSON.parse(after)[reg2.workerId].hardware === '2x RTX 3090',
    'a hardware string with a computer name in it: only the card models are kept', JSON.parse(after)[reg2.workerId].hardware);
}

// ---- one leaderboard row per payout address, and "your total" for an address ----
// Two machines pay to the same address (one wrote it in lower case), a third pays elsewhere.
{
  const grp = path.join(dir, 'grp'), w = ['w_111111111111', 'w_222222222222', 'w_333333333333'];
  fs.mkdirSync(grp, { recursive: true });
  const rec = (id, payoutAddress, kind, hardware, created) => ({ id, tokenHash: 'x', payoutAddress, kind, hardware, dpBits: 8, spot: 0, strikes: 0, created });
  fs.writeFileSync(path.join(grp, 'workers.json'), JSON.stringify({
    [w[0]]: rec(w[0], A[0], 'cpu', 'Apple M4', 1),
    [w[1]]: rec(w[1], A[0].toLowerCase(), 'gpu', 'RTX 4090', 2),
    [w[2]]: rec(w[2], A[1], 'cpu', 'Apple M4', 3) }));
  fs.writeFileSync(path.join(grp, 'dps.log'), [[w[0], 8], [w[0], 8], [w[1], 10], [w[2], 8]]
    .map(([id, dp], i) => `${(i + 1).toString(16).padStart(32, '0')} ${i % 2} ${100 + i} ${id} ${dp}\n`).join(''));
  const p = await startPool(8194, grp);
  try {
    const at = (u, b) => fetch('http://localhost:8194' + u, b && { method: 'POST', body: JSON.stringify(b) });
    const credits = await (await at('/api/ledger/credits')).json();
    const work = (id) => Number(credits.workers.find((x) => x.id === id)?.work || 0);
    const lb = (await (await at('/api/leaderboard')).json()).workers;
    const row = lb.find((r) => r.count === 2);
    ok(lb.length === 2 && !!row && row.shares === work(w[0]) + work(w[1]) && work(w[1]) > 0 && row.name === publicName(w[0])
      && row.machines?.length === 2 && lb.every((r) => !('script' in r)),
      'the leaderboard has one row per payout address, adding up its machines', row && `${row.count} machines, ${row.shares} jumps`);
    const tot = await (await at('/api/address', { address: A[0].toLowerCase() })).json();
    ok(tot.count === 2 && tot.shares === row?.shares && tot.name === row?.name && !JSON.stringify(tot).toLowerCase().includes(A[0].toLowerCase()),
      '"your total" adds up every machine paying to the address, and never echoes the address');
    const none = await (await at('/api/address', { address: A[3] })).json();
    ok((await at('/api/address', { address: 'not-an-address' })).status === 400 && none.count === 0 && none.shares === 0,
      'an address with no work has a zero total; a malformed one is refused');
  } finally { p.kill('SIGINT'); await p.done; }
}

// ---- the books, end to end ----
const PORT = 8193, SERVER = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['coordinator/server.js'], { cwd: ROOT, stdio: 'pipe',
  env: { ...process.env, TEST_BITS: '40', DP_BITS: '8', PORT: String(PORT), DATA_DIR: path.join(dir, 'pool'), HISTORY_SAMPLE_SEC: '0.5' } });
srv.stderr.resume();
await new Promise((r) => srv.stdout.on('data', (d) => /listening/.test(d) && r()));
const get = async (u, h = {}) => fetch(SERVER + u, { headers: h });

ok((await get('/api/ledger/log')).status === 403, 'before a solve the point log is not published');
const startWorker = (i, address) => {
  const w = spawn(process.execPath, ['worker/cli.js', '--server', SERVER, '--address', address,
    '--label', `t${i}`, '--cores', '2', '--data', path.join(dir, `w${i}`)], { cwd: ROOT, stdio: 'ignore' });
  w.done = new Promise((r) => w.on('exit', r));   // they stop on their own once the pool solves
  return w;
};
const workersRun = [startWorker(0, A[0]), startWorker(1, A[1])];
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
const chip = hardwareLabel('cpu', os.cpus()[0]?.model || '');
ok(!seen.includes(os.hostname()) && !/"label"|"device"|"t[01]"/.test(seen),
  'the CPU workers sent no name and no computer name');
ok((await (await get('/api/leaderboard')).json()).workers.every((w) => w.kind === 'CPU' && w.hardware === chip),
  'the leaderboard shows their chip model', chip || '(not a known chip)');
ok((await (await get('/api/job')).json()).client === CLIENT_VERSION, 'the pool announces the newest client version', `v${CLIENT_VERSION}`);

// the one-line installers on the Download page, and the worker they download
// (reached as localhost, the pool names this machine's network address instead, so other devices can use it)
const ORIGIN = (await (await get('/api/origin')).json()).origin;
ok(ORIGIN === SERVER || /^http:\/\/(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.[\d.]+:8193$/.test(ORIGIN),
  'the pool knows the address other devices reach it at', ORIGIN);
const installSh = await (await get('/install.sh')).text();
ok(installSh.includes(`POOL="\${SERVER:-${ORIGIN}}"`) && !installSh.includes('__POOL__'), 'the Mac/Linux installer points at this pool');
ok((await (await get('/install.ps1')).text()).includes(`else { '${ORIGIN}' }`), 'the Windows installer points at this pool');
ok((await (await get('/compose.yaml')).text()).includes(`SERVER: \${SERVER:-${ORIGIN}}`), 'the compose file defaults to this pool');
ok((await (await get('/install.sh', { 'X-Forwarded-Host': 'pool.example.org', 'X-Forwarded-Proto': 'https' })).text())
  .includes('POOL="${SERVER:-https://pool.example.org}"'), 'behind a proxy, the installer names the public address');
ok((await get('/install.sh', { 'X-Forwarded-Host': 'pool.example"; rm -rf ~' })).status === 400,
  'an odd Host header never makes it into an installer');
const bundle = zlib.gunzipSync(Buffer.from(await (await get('/client.tar.gz')).arrayBuffer()));
ok(bundle.toString('latin1', 257, 262) === 'ustar' && bundle.includes(fs.readFileSync(path.join(ROOT, 'worker', 'cli.js'))),
  'the client download holds this checkout\'s CPU worker');

// measured rates: the pool's history, its current rate and each worker's
const hist = await (await get('/api/history')).json();
const st2 = await (await get('/api/stats')).json();
const lb2 = await (await get('/api/leaderboard')).json();
ok(hist.t.length >= 3 && hist.work.every((x, i) => !i || x >= hist.work[i - 1]) && hist.work[hist.work.length - 1] === st2.totalWork
  && fs.existsSync(path.join(dir, 'pool', 'history.log')), 'the rate history: credited work over time, also kept on disk', `${hist.t.length} samples`);
ok(st2.rate > 0 && lb2.workers.every((w) => typeof w.rate === 'number' && w.rate >= 0) && lb2.workers.some((w) => w.rate > 0)
  && lb2.workers.every((w) => Number.isInteger(w.idleMin)) && st2.btcUsd === null,
  'the pool and each worker have a measured rate and idle time; a test pool looks up no price', `${Math.round(st2.rate)} jumps/s`);

// the front page's map feed: cells (top 11 bits of x) and types of the latest points, nothing more
const map = await (await get('/api/map?since=0')).json();
ok(map.full && map.cells.length > 0 && map.cells.length <= 600 && map.cells.length === map.types.length
  && map.cells.every((c) => Number.isInteger(c) && c >= 0 && c < 2048) && map.types.every((t) => t === 0 || t === 1)
  && Object.keys(map).sort().join() === 'cells,full,seq,types',
  'the map feed carries only map cells and point types', `${map.cells.length} points`);
const mapAgain = await (await get('/api/map?since=' + map.seq)).json();
const mapOld = await (await get('/api/map?since=5')).json();
ok(!mapAgain.full && mapAgain.cells.length === 0 && mapOld.full && mapOld.cells.length === map.cells.length,
  'asking since the latest point returns nothing new; a since from another run gets the full picture');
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
// move a point from a worker that has some (in a short test run one worker may credit none)
const rc = receipts.map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))).sort((a, b) => b.dps - a.dps);
const [from, to] = rc.map((x) => x.worker);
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
