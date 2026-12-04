#!/usr/bin/env node
// Rechecks the pool's books, so nobody has to take the operator's word for the payout.
//
//   node tools/audit.js --server https://POOL [--receipt FILE ...] [--tx FILE ...]
//
// While the pool is searching it checks the pool's signature on the point log's head, that each
// receipt is genuine and that its worker has not lost credit since, and recomputes the payout
// preview from the public credit list.
//
// Once the prize is paid the pool publishes the point log, the blinding secret and the key. Then
// it also downloads the log and checks that its SHA-256 matches every signed head and receipt,
// recomputes every point from its distance, recounts everyone's credit, redoes the solve, and
// recomputes the payout; with --tx (raw transaction hex, one per file) it checks that the
// payout transactions pay every address at least what it is owed.
//
// Options: --log FILE      use a copy of the point log instead of downloading it
//          --verify-frac F recompute only this share of the points (default 1: all)
//          --address ADDR  find your own entry: until the payout the pool shows only a fingerprint
//                          of each payout address, and this prints yours
//          --data DIR      the operator's own data folder instead of --server (works before the
//                          release); --out FILE writes the payout it computes as JSON

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import readline from 'readline';
import { Pool } from '../coordinator/pool.js';
import { computePayout, addressId, payoutJSON, SPLIT } from '../coordinator/payout.js';
import { publicName } from '../src/names.js';
import { headMessage, receiptMessage, verify } from '../coordinator/ledger.js';
import { PUZZLES } from '../src/puzzles.js';
import { isDP, pointOf, solveCollision, keyFromSolve, xKey, parseD, X128 } from '../src/rck.js';
import { mod, N, toAffine, mulGFast, compress } from '../src/secp.js';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const all = (k) => args.flatMap((a, i) => (a === `--${k}` ? [args[i + 1]] : []));
const SERVER = (opt('server') || '').replace(/\/$/, '');
const DATA = opt('data');
const VERIFY_FRAC = Number(opt('verify-frac') ?? 1);
if (!SERVER && !DATA) { console.error('usage: node tools/audit.js --server https://POOL [--receipt FILE] [--tx FILE]'); process.exit(2); }

let failures = 0;
const ok = (good, what, detail = '') => {
  console.log(`${good ? '  ok  ' : '  FAIL'} ${what}${detail ? `  (${detail})` : ''}`);
  if (!good) failures++;
  return good;
};
const btc = (sats) => (Number(sats) / 1e8).toFixed(8);
const getJSON = async (p) => { const r = await fetch(SERVER + p); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return r.json(); };

// ---- what the pool says: from the server, or from its data folder ----
async function fromServer() {
  const L = await getJSON('/api/ledger');
  const C = await getJSON('/api/ledger/credits');
  return { L, C };
}

function fromData() {
  const meta = JSON.parse(fs.readFileSync(path.join(DATA, 'pool.json'), 'utf8'));
  const workers = JSON.parse(fs.readFileSync(path.join(DATA, 'workers.json'), 'utf8'));
  const known = PUZZLES[meta.puzzle];
  const pub = known ? known.pub : compress(toAffine(mulGFast(BigInt('0x' + meta.testKey))));
  const L = { puzzle: meta.puzzle, bits: meta.bits, blindBits: meta.blindBits, pub, solved: meta.solved
    ? { at: meta.solved.at, by: meta.solved.byWorker, other: meta.solved.otherWorker } : null,
    released: true, secret: meta.solved ? { c: meta.c, key: meta.solved.key } : { c: meta.c }, local: true };
  const C = { workers: Object.values(workers).map((w) => ({ id: w.id, name: publicName(w.id), address: w.payoutAddress || '',
    addressId: addressId(w.payoutAddress), dpBits: w.dpBits })) };
  return { L, C };
}

async function download(dest) {
  const r = await fetch(SERVER + '/api/ledger/log');
  if (!r.ok) throw new Error(`log: HTTP ${r.status}`);
  const out = fs.createWriteStream(dest);
  for await (const chunk of r.body) if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
  await new Promise((res) => out.end(res));
}

// SHA-256 of the first n bytes, for every n asked
async function prefixHashes(file, offsets) {
  const want = [...new Set(offsets)].sort((a, b) => a - b);
  const h = crypto.createHash('sha256'), out = new Map();
  let pos = 0, k = 0;
  while (k < want.length && want[k] === 0) out.set(want[k++], h.copy().digest('hex'));
  for await (const chunk of fs.createReadStream(file)) {
    let off = 0;
    while (k < want.length && want[k] <= pos + chunk.length) {
      h.update(chunk.subarray(off, want[k] - pos)); off = want[k] - pos;
      out.set(want[k++], h.copy().digest('hex'));
    }
    h.update(chunk.subarray(off));
    pos += chunk.length;
  }
  return { hashes: out, size: pos };
}

// outputs of a raw transaction, and its txid
function parseTx(hex) {
  const b = Buffer.from(hex.trim(), 'hex');
  let p = 4;
  const varint = () => {
    const f = b[p++];
    if (f < 0xfd) return f;
    if (f === 0xfd) { const v = b.readUInt16LE(p); p += 2; return v; }
    if (f === 0xfe) { const v = b.readUInt32LE(p); p += 4; return v; }
    const v = Number(b.readBigUInt64LE(p)); p += 8; return v;
  };
  const segwit = b[4] === 0 && b[5] === 1;
  if (segwit) p += 2;
  const body0 = p;
  const nIn = varint();
  for (let i = 0; i < nIn; i++) { p += 36; const len = varint(); p += len + 4; }   // outpoint, script, sequence
  const outs = [];
  const nOut = varint();
  for (let i = 0; i < nOut; i++) {
    const sats = b.readBigUInt64LE(p); p += 8;
    const len = varint();
    outs.push({ script: b.subarray(p, p + len).toString('hex'), sats }); p += len;
  }
  const body1 = p;
  const stripped = Buffer.concat([b.subarray(0, 4), b.subarray(body0, body1), b.subarray(b.length - 4)]);
  const sha = (x) => crypto.createHash('sha256').update(x).digest();
  return { outs, txid: Buffer.from(sha(sha(stripped))).reverse().toString('hex') };
}

async function main() {
  const { L, C } = DATA ? fromData() : await fromServer();
  console.log(`pool: puzzle ${L.puzzle}, ${L.bits} bits, ${C.workers.length} contributors` +
    (L.solved ? `, solved by ${L.solved.by} x ${L.solved.other}` : ', searching'));

  // the real public key must be the puzzle's, not whatever the server says
  const known = PUZZLES[L.puzzle];
  if (known) ok(known.pub === L.pub, 'the pool searches the puzzle\'s real public key');

  if (!L.local) {
    console.log(`signing key ${L.signKey}: compare it with the one in your receipt`);
    ok(verify(headMessage(L.head), L.head.sig, L.signKey), 'the log head is signed by the pool',
      `${L.head.lines} points, ${L.head.bytes} bytes, sha256 ${L.head.sha256.slice(0, 16)}…`);
    ok(verify(headMessage(C.head), C.head.sig, L.signKey), 'the credit list\'s head is signed by the pool');
  }

  const receipts = all('receipt').map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(f, 'utf8')) }));
  const credits = new Map(C.workers.map((w) => [w.id, w]));
  for (const r of receipts) {
    ok(!L.signKey || r.signKey === L.signKey, `receipt ${path.basename(r.file)} names this pool's signing key`);
    ok(verify(receiptMessage(r), r.sig, r.signKey), `receipt ${path.basename(r.file)} is signed`,
      `${r.worker}: ${r.dps} points, ${r.work} jumps at log byte ${r.bytes}`);
    if (!L.local) ok(r.puzzle === String(L.puzzle) && r.target === L.targetX, `receipt ${path.basename(r.file)} is for this pool's target`);
    const c = credits.get(r.worker);
    if (C.workers[0] && C.workers[0].work !== undefined) {
      ok(r.dps === 0 || (!!c && c.dps >= r.dps && BigInt(c.work) >= BigInt(r.work)), `${r.worker} has at least its receipt's credit now`,
        c ? `${c.dps} points, ${c.work} jumps` : 'missing from the credit list');
    }
  }

  const mine = opt('address');
  if (mine) {
    const id = addressId(mine);
    const rows = C.workers.filter((w) => id && w.addressId === id);
    ok(!!id, `your address is a valid mainnet address`, id ? `fingerprint ${id}` : mine);
    for (const w of rows) console.log(`        ${w.name} (${w.id}): ${w.dps} points, ${w.work ?? '?'} jumps`);
    if (id && !rows.length) console.log('        no worker with this address has credit yet');
  }

  const released = L.local || (L.released && L.secret && L.secret.key);
  if (!released) {
    // before the release: the arithmetic on the pool's own credit list, by address fingerprint
    const workers = C.workers.map((w) => ({ id: w.id, script: w.addressId || null, work: BigInt(w.work) }));
    const p = computePayout({ workers, crackers: L.solved ? [L.solved.by, L.solved.other] : [] });
    report(p, C);
    if (L.payout) comparePayout(p, L.payout);
    console.log('\nThe point log, blinding secret and key are published once the prize is paid; run this again then.');
    return finish();
  }

  // ---- the full check ----
  let logFile = opt('log') || (DATA && path.join(DATA, 'dps.log'));
  if (!logFile) {
    logFile = path.join(os.tmpdir(), `kangaroo-audit-${L.puzzle}-dps.log`);
    console.log(`downloading the point log to ${logFile}`);
    await download(logFile);
  }
  const offsets = [...receipts.map((r) => r.bytes), ...(L.head ? [L.head.bytes] : [])];
  const { hashes, size } = await prefixHashes(logFile, offsets);
  if (L.head) ok(size === L.head.bytes && hashes.get(L.head.bytes) === L.head.sha256, 'the log matches the signed head');
  for (const r of receipts) ok(hashes.get(r.bytes) === r.sha256, `the log's first ${r.bytes} bytes match receipt ${path.basename(r.file)}`);

  // the blinded target from the published secret
  const pool = new Pool({ pub: L.pub, bits: L.bits, blindBits: L.blindBits, c: BigInt('0x' + L.secret.c), dpBits: 1, minDpBits: 1 });
  if (L.targetX) ok(pool.job().targetX === L.targetX, 'the published secret turns the puzzle key into the target everyone searched');
  const ctx = pool.ctx;

  const tally = new Map(), first = new Map(), atReceipt = new Map();
  const byLines = new Map();
  for (const r of receipts) byLines.set(r.lines, [...(byLines.get(r.lines) || []), r]);
  let lines = 0, checked = 0, bad = 0, wrongDp = 0, repeats = 0, last = null;
  const snap = () => { for (const r of byLines.get(lines) || []) atReceipt.set(r, { ...(tally.get(r.worker) || { dps: 0, work: 0n }) }); };
  snap();
  for await (const ln of readline.createInterface({ input: fs.createReadStream(logFile), crlfDelay: Infinity })) {
    if (!ln) continue;
    const [xHex, typeS, dS, worker, dpS] = ln.split(' ');
    const w = credits.get(worker);
    const dp = dpS === undefined ? w && w.dpBits : Number(dpS);
    const e = { xHex, type: Number(typeS), d: parseD(dS), worker, dp };
    if (!w || dp !== w.dpBits) wrongDp++;
    if (VERIFY_FRAC >= 1 || Math.random() < VERIFY_FRAC) {
      checked++;
      const a = toAffine(pointOf(ctx, e.d, e.type));
      if (!a || xKey(a[0] & X128) !== xHex || !isDP(a[0], dp)) { bad++; if (bad <= 3) console.log(`        bad point at line ${lines + 1}: ${ln}`); }
    }
    const f = first.get(xHex);
    if (!f) first.set(xHex, e);
    else if (f.type === e.type && f.d === e.d) repeats++;
    const t = tally.get(worker) || { dps: 0, work: 0n };
    t.dps++; t.work += 1n << BigInt(dp || 0);
    tally.set(worker, t);
    last = e;
    lines++;
    snap();
  }
  ok(bad === 0, `every point checked lands on its x and passes its DP level`, `${checked.toLocaleString()} of ${lines.toLocaleString()} recomputed`);
  ok(wrongDp === 0, 'every point is credited at its worker\'s registered DP level', wrongDp ? `${wrongDp} not` : '');
  ok(repeats === 0, 'no walk is credited twice for the same point', repeats ? `${repeats} repeats` : '');
  for (const r of receipts) {
    const t = atReceipt.get(r);
    ok(!!t && t.dps === r.dps && t.work === BigInt(r.work), `receipt ${path.basename(r.file)}: the log credits ${r.worker} exactly what it signed`,
      t ? `${t.dps} points, ${t.work} jumps` : `the log has fewer than ${r.lines} points`);
  }

  // credit list vs log
  if (C.workers[0] && C.workers[0].work !== undefined) {
    const off = C.workers.filter((w) => { const t = tally.get(w.id) || { dps: 0, work: 0n }; return t.dps !== w.dps || t.work !== BigInt(w.work); });
    ok(off.length === 0, 'the public credit list matches the log', off.length ? `${off.length} differ, e.g. ${off[0].id}` : '');
  }

  // the solve: the last point collides with the first one at its x
  if (L.solved && last) {
    const prior = first.get(last.xHex);
    const kPrime = prior && prior !== last ? solveCollision(ctx, prior, last) : null;
    const key = kPrime === null ? null : mod(keyFromSolve(ctx, kPrime) + pool.A - pool.c, N);
    const P = key === null ? null : toAffine(mulGFast(key));
    ok(!!P && P[0] === pool.P[0] && P[1] === pool.P[1] && key.toString(16) === L.secret.key,
      'the last two points give the published key, and it opens the puzzle', key === null ? 'no collision' : key.toString(16));
    ok(!!prior && last.worker === L.solved.by && prior.worker === L.solved.other, 'the cracker is who the pool says',
      prior ? `${last.worker} x ${prior.worker}` : '');
  }

  const workers = [...tally].map(([id, t]) => ({ id, address: (credits.get(id) || {}).address || '', work: t.work }));
  const p = computePayout({ workers, crackers: L.solved ? [L.solved.by, L.solved.other] : [] });
  report(p, C);
  if (L.payout) comparePayout(p, L.payout);
  if (opt('out')) { fs.writeFileSync(opt('out'), JSON.stringify(payoutJSON(p), null, 1)); console.log(`payout written to ${opt('out')}`); }

  // the payout transaction(s)
  const txs = all('tx').map((f) => parseTx(fs.readFileSync(f, 'utf8')));
  if (txs.length) {
    const paid = new Map();
    for (const t of txs) for (const o of t.outs) paid.set(o.script, (paid.get(o.script) || 0n) + o.sats);
    const short = p.outputs.filter((o) => (paid.get(o.script) || 0n) < o.sats);
    ok(short.length === 0, `the payout transaction${txs.length > 1 ? 's pay' : ' pays'} every address at least what it is owed`,
      short.length ? `${short.length} short, e.g. ${short[0].address} gets ${btc(paid.get(short[0].script) || 0n)} of ${btc(short[0].sats)}` : `${p.outputs.length} addresses`);
    if (L.payoutTxids && L.payoutTxids.length) {
      for (const t of txs) ok(L.payoutTxids.includes(t.txid), `transaction ${t.txid.slice(0, 16)}… is one the pool published`);
    }
  }
  return finish();
}

const pct = (part) => `${Number(part * 100n / SPLIT.of)}%`;
function report(p, C) {
  const label = new Map(C.workers.map((w) => [w.id, w.name || publicName(w.id)]));
  console.log(`\npayout${p.crackers.length ? '' : ` if the key were found now (the ${pct(SPLIT.pool)} pool share only)`}: ` +
    `minimum ${btc(p.minSats)} BTC per address, fee from the operator share`);
  for (const o of p.outputs.slice(0, 20)) {
    console.log(`  ${btc(o.sats).padStart(14)} BTC  ${o.address}  ${o.workers.map((id) => label.get(id) || id).join(', ').slice(0, 40)}` +
      (o.crackerSats ? '  (cracker)' : ''));
  }
  if (p.outputs.length > 20) console.log(`  … ${p.outputs.length - 20} more addresses`);
  if (p.belowMinimum.length) console.log(`  ${p.belowMinimum.length} address(es) below the minimum; their share went to the rest`);
  if (p.unpayable.length) console.log(`  ${p.unpayable.length} worker(s) without a valid mainnet address: ${p.unpayable.slice(0, 5).map((u) => label.get(u.worker) || u.worker).join(', ')}`);
  if (p.unpaidCrackers.length) console.log(`  cracker share of ${p.unpaidCrackers.join(', ')} had no valid address and joined the ${pct(SPLIT.pool)} pool share`);
  console.log(`  ${btc(p.operatorSats).padStart(14)} BTC  operator (${pct(SPLIT.operator)}, rounding, unpaid shares; pays the fee)`);
}

function comparePayout(p, theirs) {
  const mine = payoutJSON(p);
  const want = new Map(theirs.outputs.map((o) => [o.script, o.sats]));
  const same = mine.outputs.length === theirs.outputs.length
    && mine.outputs.every((o) => want.get(o.script) === o.sats) && mine.operatorSats === theirs.operatorSats;
  ok(same, 'the pool\'s published payout is exactly this one');
}

function finish() {
  console.log(failures ? `\nAUDIT: ${failures} CHECK(S) FAILED` : '\nAUDIT: everything checks out');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(`audit: ${e.message}`); process.exit(2); });
