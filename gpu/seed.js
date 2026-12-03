// Bank walks <-> the RCKangaroo fork's files.
//
//   writeSeed   walks taken from the pool's herd bank -> <prefix>-gpuN.seed, which
//               the binary loads into a fresh herd (GpuKang.cpp LoadSeed). The
//               points are recomputed here from the distances (worker threads:
//               ~18k points/s per core), so a bad bank record can only ever
//               produce a valid walk.
//   readHerd    a GPU checkpoint (-state file) -> packed bank records, for sync
//               and hand-back. The distances are copied as they are: the
//               checkpoint already stores them as 192-bit two's complement.

import fs from 'fs';
import os from 'os';
import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
import { mulGFast, neg, jAdd, batchToAffine } from '../src/secp.js';
import { BANK_REC, TAME } from '../src/rck.js';

const SEED_HDR = 72, SEED_REC = 96, STATE_HDR = 96;

function bigLE(buf, off, len, v) { for (let i = 0; i < len; i++, v >>= 8n) buf[off + i] = Number(v & 0xFFn); }
function readD(rec, o) {
  let v = 0n;
  for (let i = 23; i >= 0; i--) v = (v << 8n) | BigInt(rec[o + i]);
  return BigInt.asIntN(192, v);
}

// packed bank records -> seed records (x, y, d, type, flag, pad)
function seedRecords(recs, wildBase) {
  const n = recs.length / BANK_REC;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const o = i * BANK_REC, d = readD(recs, o);
    let p = mulGFast(d < 0n ? -d : d);
    if (d < 0n) p = neg(p);
    if (recs[o + 24] & 1) p = jAdd(p, wildBase);
    pts.push(p);
  }
  const aff = batchToAffine(pts);
  const out = new Uint8Array(n * SEED_REC);
  let m = 0;
  for (let i = 0; i < n; i++) {
    if (!aff[i]) continue;                 // point at infinity: not a usable walk
    const o = m * SEED_REC, r = i * BANK_REC;
    bigLE(out, o, 32, aff[i][0]);
    bigLE(out, o + 32, 32, aff[i][1]);
    out.set(recs.subarray(r, r + 24), o + 64);
    out[o + 88] = recs[r + 24] & 1;
    out[o + 89] = (recs[r + 24] >> 1) & 1;
    m++;
  }
  return out.subarray(0, m * SEED_REC);
}

if (!isMainThread && workerData && workerData.seedJob) {
  const { recs, wildBase } = workerData;
  const out = seedRecords(recs, wildBase.map(BigInt));
  parentPort.postMessage(out, [out.buffer]);
}

// records: packed bank records (Uint8Array). Returns the number of walks written.
export async function writeSeed(file, ctx, records) {
  const n = records.length / BANK_REC;
  const threads = Math.max(1, Math.min(8, (os.availableParallelism?.() || os.cpus().length) - 1, Math.ceil(n / 20000)));
  const per = Math.ceil(n / threads);
  const wildBase = ctx.wildBase.map(String);
  const parts = await Promise.all(Array.from({ length: threads }, (_, t) => {
    const recs = records.slice(t * per * BANK_REC, Math.min(n, (t + 1) * per) * BANK_REC);
    if (threads === 1) return seedRecords(recs, ctx.wildBase);
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: { seedJob: true, recs, wildBase }, execArgv: [] });
      w.once('message', (m) => resolve(new Uint8Array(m)));
      w.once('error', reject);
    });
  }));
  const count = parts.reduce((s, p) => s + p.length / SEED_REC, 0);
  const hdr = Buffer.alloc(SEED_HDR);
  hdr.write('RCKSEED1', 0, 'latin1');
  hdr.writeUInt32LE(1, 8);
  hdr.writeUInt32LE(ctx.range, 12);
  hdr.writeUInt32LE(count, 16);
  bigLE(hdr, 24, 32, ctx.pnt[0]);
  fs.writeFileSync(file + '.tmp', Buffer.concat([hdr, ...parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.length))]));
  fs.renameSync(file + '.tmp', file);
  return count;
}

// GPU checkpoint -> { records (packed bank records), count, turbo, targetX }
export function readHerd(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 8) !== 'RCKPOOL1') throw new Error(`${file} is not a kangaroo-pool GPU checkpoint`);
  const K = b.readUInt32LE(20), blockCnt = b.readUInt32LE(24), smInv = b.readUInt32LE(32);
  const l1Size = Number(b.readBigUInt64LE(68));
  if (b.length !== STATE_HDR + K * 96 + l1Size) throw new Error(`${file}: size does not match its header`);
  let targetX = 0n;
  for (let i = 31; i >= 0; i--) targetX = (targetX << 8n) | BigInt(b[36 + i]);
  const threads = blockCnt * 256, tameEnd = Math.floor(K / 3);
  const out = Buffer.alloc(K * BANK_REC);
  for (let i = 0; i < K; i++) {
    b.copy(out, i * BANK_REC, STATE_HDR + 64 * K + 32 * i, STATE_HDR + 64 * K + 32 * i + 24);
    // 2-cycle flag: known for the reference kernel (one u32 per thread, bit =
    // group); the turbo kernels keep it elsewhere, so there it travels as 0 and
    // a walk caught mid 2-cycle takes one different step (still a valid walk)
    const flag = smInv ? 0 : (b.readUInt32LE(STATE_HDR + 96 * K + 4 * (i % threads)) >>> Math.floor(i / threads)) & 1;
    out[i * BANK_REC + 24] = (i < tameEnd ? TAME : 1) | (flag << 1);
  }
  return { records: out, count: K, turbo: !!smInv, targetX };
}

// A seed file that was never checkpointed (the binary stopped before its first
// save) -> packed bank records, so its walks can still be handed back.
export function readSeedRecords(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 8) !== 'RCKSEED1') throw new Error(`${file} is not a seed file`);
  const n = Math.min(b.readUInt32LE(16), Math.floor((b.length - SEED_HDR) / SEED_REC));
  const out = Buffer.alloc(n * BANK_REC);
  for (let i = 0; i < n; i++) {
    const o = SEED_HDR + i * SEED_REC;
    b.copy(out, i * BANK_REC, o + 64, o + 88);
    out[i * BANK_REC + 24] = (b[o + 88] & 1) | ((b[o + 89] & 1) << 1);
  }
  return out;
}
