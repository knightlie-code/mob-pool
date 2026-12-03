// The pool's brain. Holds the real target and the blinding secret (never sent to
// workers), the shared distinguished-point store, the work ledger, and the
// collision solver that turns two matching DPs into the private key.
//
// Walk protocol: src/rck.js (RCKangaroo v4.0 compatible), so GPU, CPU and
// browser workers all feed one DP space.
//
// Blinding: workers get Q = P - (A - c)*G with a secret c < 2^blindBits, so the
// key they could find is k - A + c, not k. P is public for #140, so anyone who
// finds a collision on their own can recover c with a kangaroo of 2^(blindBits/2)
// work. With blindBits = range - 8 that is ~120 GPU-years for #140: a real cost
// on theft, not a guarantee. See README "What blinding does and does not do".

import { decompress, mulGFast, jAdd, neg, toAffine, compress, mod, N } from '../src/secp.js';
import { makeContext, isDP, parseD, pointOf, solveCollision, keyFromSolve, xKey, X128, TAME, WILD, PROTOCOL } from '../src/rck.js';

export class Pool {
  constructor({ pub, bits, blindBits, c = null, dpBits, minDpBits }) {
    this.Pj = decompress(pub);
    this.P = toAffine(this.Pj);
    this.bits = bits;
    this.range = bits - 1;                        // key - A in [0, 2^range)
    this.A = 1n << BigInt(this.range);
    if (blindBits > this.range - 5) throw new Error(`blindBits must be <= ${this.range - 5}`);
    this.blindBits = blindBits;
    this.c = c ?? randBig(blindBits);
    this.dpBits = dpBits;                         // top level (what GPUs submit at)
    this.minDpBits = minDpBits;                   // slowest devices may go this low
    const Q = toAffine(jAdd(this.Pj, neg(mulGFast(this.A - this.c))));
    this.ctx = makeContext(Q, this.range);

    this.store = new Map();                       // xKey (low 128 bits of x) -> { d, type, worker }
    this.ledger = new Map();                      // worker -> { work, dps }
    this.totalWork = 0;                           // jumps, as a float
    this.totalDPs = 0;
    this.solved = null;                           // { key, byWorker, otherWorker, at }
    this.onInsert = null;                         // persistence hook (xHex, d, type, worker)
    this.startedAt = Date.now();
  }

  // Expected jumps to solve: SOTA K=1.15 over the widened interval.
  get expectedWork() {
    return 1.15 * Math.sqrt(2 ** this.range + 2 ** this.blindBits);
  }

  job() {
    const Q = this.ctx.Q;
    return {
      protocol: PROTOCOL,
      range: this.range,
      targetX: Q[0].toString(16).padStart(64, '0'),
      targetY: Q[1].toString(16).padStart(64, '0'),
      targetPub: compress(Q),
      dpBits: this.dpBits,
      minDpBits: this.minDpBits,
    };
  }

  clampDP(v) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return this.dpBits;
    return Math.max(this.minDpBits, Math.min(this.dpBits, n));
  }

  // Rebuild the store from disk at boot. The ledger is restored separately.
  rehydrate(entries) {
    for (const e of entries) this.store.set(e.xHex, { d: e.d, type: e.type, worker: e.worker });
  }

  restoreLedger(obj) {
    for (const [w, v] of Object.entries(obj || {})) {
      this.ledger.set(w, { work: v.work, dps: v.dps });
      this.totalWork += v.work;
      this.totalDPs += v.dps;
    }
  }

  // worker: { id, dpBits, spot } (spot = DPs verified so far)
  // dps: [{ x: hex of the low 128 bits of x, d: signed hex, t: 0|1 }]
  // Returns { solved, dead: [xKey], credited, rejected, fraud }.
  //
  // Verification recomputes the point from (d, t): its x must match and pass the
  // worker's DP level. ~0.15 ms each, so production verifies everything
  // (verifyFrac 1); a GPU self-test at a tiny DP level samples instead.
  submit(worker, dps, { verifyFirst = 32, verifyFrac = 1 } = {}) {
    const out = { solved: this.solved, dead: [], credited: 0, rejected: 0, fraud: false };
    if (this.solved) return out;

    // parse + cheap checks first, spot-check before touching the store, so a
    // batch containing any forged point is rejected as a whole
    const batch = [];
    for (const raw of dps) {
      let x, d;
      try {
        if (typeof raw.x !== 'string' || raw.x.length > 64 || typeof raw.d !== 'string' || raw.d.length > 60) throw 0;
        x = BigInt('0x' + raw.x) & X128;
        d = parseD(raw.d);
      } catch { out.rejected++; continue; }
      if ((d < 0n ? -d : d) >> BigInt(this.range + 64)) { out.rejected++; continue; } // absurd distance
      batch.push({ x, d, type: raw.t === 1 ? WILD : TAME });
    }
    for (const dp of batch) {
      if (worker.spot < verifyFirst || Math.random() < verifyFrac) {
        worker.spot++;
        const a = toAffine(pointOf(this.ctx, dp.d, dp.type));
        if (!a || (a[0] & X128) !== dp.x || !isDP(a[0], worker.dpBits)) {
          out.fraud = true; out.rejected += batch.length; return out;
        }
      }
    }

    const unit = 2 ** worker.dpBits;
    for (const dp of batch) {
      const xHex = xKey(dp.x);
      const prior = this.store.get(xHex);
      if (!prior) {
        this.store.set(xHex, { d: dp.d, type: dp.type, worker: worker.id });
        if (this.onInsert) this.onInsert(xHex, dp.d, dp.type, worker.id);
        this._credit(worker.id, unit);
        out.credited++;
        continue;
      }
      if (prior.type === dp.type && prior.d === dp.d) {
        // the very same walk again: a retried batch or a duplicated kangaroo
        out.dead.push(xHex);
        continue;
      }
      this._credit(worker.id, unit);
      out.credited++;
      if (prior.type === TAME && dp.type === TAME) { out.dead.push(xHex); continue; }
      const kPrime = solveCollision(this.ctx, prior, dp);
      if (kPrime === null) {
        console.error(`collision at ${xHex} did not solve (${prior.worker} x ${worker.id})`);
        out.dead.push(xHex);
        continue;
      }
      const key = mod(keyFromSolve(this.ctx, kPrime) + this.A - this.c, N);
      const chk = toAffine(mulGFast(key));
      if (!chk || chk[0] !== this.P[0] || chk[1] !== this.P[1]) {
        console.error(`collision solved Q but not P at ${xHex}: blinding state is wrong`);
        out.dead.push(xHex);
        continue;
      }
      this.solved = { key: key.toString(16), byWorker: worker.id, otherWorker: prior.worker, at: Date.now() };
      out.solved = this.solved;
      return out;
    }
    return out;
  }

  _credit(id, work) {
    const e = this.ledger.get(id) || { work: 0, dps: 0 };
    e.work += work;
    e.dps += 1;
    this.ledger.set(id, e);
    this.totalWork += work;
    this.totalDPs += 1;
  }

  // ---- payout: 8 BTC cracker / 2 BTC owner / 4 BTC pool by work ----
  // "cracker" = the workers whose two DPs collided, splitting the 8 evenly.
  payout(totalBTC = 14, ownerBTC = 2, crackerBTC = 8) {
    const poolBTC = totalBTC - ownerBTC - crackerBTC;
    const result = { owner: ownerBTC, crackerEach: 0, cracker: [], pool: [] };
    if (this.solved) {
      const a = this.solved.byWorker, b = this.solved.otherWorker;
      const uniq = a === b ? [a] : [a, b];
      result.crackerEach = crackerBTC / uniq.length;
      result.cracker = uniq.map((w) => ({ worker: w, btc: result.crackerEach }));
    }
    const total = this.totalWork || 1;
    for (const [worker, e] of this.ledger) result.pool.push({ worker, work: e.work, btc: poolBTC * e.work / total });
    result.pool.sort((x, y) => y.work - x.work);
    return result;
  }

  stats() {
    return {
      protocol: PROTOCOL,
      bits: this.bits,
      range: this.range,
      storedDPs: this.store.size,
      totalSubmitted: this.totalDPs,
      totalWork: this.totalWork,
      expectedWork: this.expectedWork,
      workers: this.ledger.size,
      solved: this.solved ? { key: this.solved.key } : null,
    };
  }
}

export function randBig(bits) {
  if (bits <= 0) return 0n;
  const buf = new Uint8Array(Math.ceil(bits / 8));
  globalThis.crypto.getRandomValues(buf);
  let v = 0n;
  for (const b of buf) v = (v << 8n) | BigInt(b);
  return v & ((1n << BigInt(bits)) - 1n);
}
