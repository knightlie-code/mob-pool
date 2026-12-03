// RCKangaroo-compatible walk (RCKangaroo v4.0, SOTA v2), in plain JS BigInt.
//
// Every pool worker -- the CUDA fork, the Node CLI and the browser tab -- walks
// this exact function, so a phone's distinguished point and a 4090's live in one
// DP space and can collide with each other. The semantics are taken from
// vendor/RCKangaroo: RCKangaroo.cpp (jump tables, collision), GpuKang.cpp (start
// points) and RCGpuCore.cu (KernelA step, KernelB loop check, KernelC escape).
//
//   target       PntToSolve = Q + x32*G,  x32 = 2^(range-5)
//   tame start   d*G,                     d in [0, x32)
//   wild start   -PntToSolve + d*G,       d in [0, 34*x32), d even
//   step         i = x mod 512; table = J2 if the 2-cycle flag is set, else J1
//                y odd  -> P - J[i], d -= dist[i];  y even -> P + J[i], d += dist[i]
//   2-cycle      flag set when the next step would undo this one (same i,
//                opposite sign); a flagged step uses J2 and clears the flag
//   loops 4..10  low 64 bits of d repeat 4/6/8/10 steps back -> one J3 jump
//   DP level D   D <= 32: bits [224, 224+D) of x are zero (RCKangaroo's mask)
//                D > 32: top 32 bits zero and bits [192, 192+D-32) zero (pool
//                extension; nested, so every level-D point is also level D-1)

import { P, N, mod, batchInv, mulGFast, jAdd, jAddAffine, neg, batchToAffine, toAffine } from './secp.js';

export const PROTOCOL = 'rck4';
export const JMP_CNT = 512;
export const MD_LEN = 10;
export const TAME = 0;
export const WILD = 1;

const INV_FLAG = 0x200;

// ---------------------------------------------------------------------------
// std::mt19937_64, bit-exact. RCKangaroo builds its jump tables after
// SetRndSeed(0), so every client can regenerate identical tables offline.

export class MT64 {
  constructor(seed = 5489n) { this.mt = new BigUint64Array(312); this.seed(seed); }

  seed(s) {
    const mt = this.mt;
    mt[0] = BigInt.asUintN(64, BigInt(s));
    for (let i = 1; i < 312; i++) {
      const p = mt[i - 1];
      mt[i] = BigInt.asUintN(64, 6364136223846793005n * (p ^ (p >> 62n)) + BigInt(i));
    }
    this.idx = 312;
  }

  next() {
    const mt = this.mt;
    if (this.idx >= 312) {
      for (let i = 0; i < 312; i++) {
        const x = (mt[i] & 0xFFFFFFFF80000000n) | (mt[(i + 1) % 312] & 0x7FFFFFFFn);
        let xa = x >> 1n;
        if (x & 1n) xa ^= 0xB5026F5AA96619E9n;
        mt[i] = mt[(i + 156) % 312] ^ xa;
      }
      this.idx = 0;
    }
    let y = mt[this.idx++];
    y ^= (y >> 29n) & 0x5555555555555555n;
    y ^= (y << 17n) & 0x71D67FFFEDA60000n;
    y ^= (y << 37n) & 0xFFF7EEE000000000n;
    y ^= y >> 43n;
    return y;
  }
}

// EcInt::RndBits / EcInt::RndMax
function rndBits(rng, nbits) {
  let v = 0n;
  for (let i = 0; i < Math.ceil(nbits / 64); i++) v |= rng.next() << BigInt(64 * i);
  return v & ((1n << BigInt(nbits)) - 1n);
}

function rndMax(rng, max) {
  if (max === 0n) return 0n;
  const bits = max.toString(2).length;
  let v = rndBits(rng, bits);
  while (v >= max) v = rndBits(rng, bits);
  return v;
}

// ---------------------------------------------------------------------------
// Context: everything derived from (target point, range). Built once per job.

export function jumpDistances(range) {
  const rng = new MT64(0n);
  const table = (minBits) => {
    const min = 1n << BigInt(minBits);
    const out = [];
    for (let i = 0; i < JMP_CNT; i++) out.push((min + rndMax(rng, min)) & ~1n);
    return out;
  };
  // order matters: one RNG stream feeds J1, then J2, then J3
  const d1 = table(Math.floor(range / 2) + 3);
  const d2 = table(range - 10);
  const d3 = table(range - 12);
  return [d1, d2, d3];
}

// Q: affine [x, y] of the (blinded) target. range: RCKangaroo -range value.
export function makeContext(Q, range) {
  if (range < 16 || range > 170) throw new Error(`unsupported range ${range}`);
  const x32 = 1n << BigInt(range - 5);
  const dists = jumpDistances(range);
  const pts = batchToAffine(dists.flat().map((d) => mulGFast(d)));
  const tables = dists.map((ds, t) => ({
    x: pts.slice(t * JMP_CNT, (t + 1) * JMP_CNT).map((p) => p[0]),
    y: pts.slice(t * JMP_CNT, (t + 1) * JMP_CNT).map((p) => p[1]),
    d: ds,
  }));
  const solveJ = jAddAffine(mulGFast(x32), Q[0], Q[1]);
  const pnt = toAffine(solveJ);               // PntToSolve, affine
  const wildBase = [pnt[0], mod(-pnt[1]), 1n]; // -PntToSolve, Jacobian
  return {
    range, x32, Q, pnt, wildBase,
    tameMax: x32,
    wildMax: 34n * x32,
    J1: tables[0], J2: tables[1], J3: tables[2],
  };
}

export function isDP(x, bits) {
  if (bits <= 32) return ((x >> 224n) & ((1n << BigInt(bits)) - 1n)) === 0n;
  return (x >> 224n) === 0n && ((x >> 192n) & ((1n << BigInt(bits - 32)) - 1n)) === 0n;
}

// Highest level a point passes (0..64): isDP(x, b) === (b <= dpLevel(x)).
const ctz32 = (v) => 31 - Math.clz32(v & -v);
export function dpLevel(x) {
  const top = Number(x >> 224n);
  if (top) return ctz32(top);
  const w = Number((x >> 192n) & 0xFFFFFFFFn);
  return w ? 32 + ctz32(w) : 64;
}

// signed distance <-> hex ("-1a2b" for negatives)
export const dHex = (d) => d.toString(16);
export const parseD = (s) => (s[0] === '-' ? -BigInt('0x' + s.slice(1)) : BigInt('0x' + s));

// Point for a (distance, type) pair. Used for spawning and for verification.
export function pointOf(ctx, d, type) {
  let p = mulGFast(d < 0n ? -d : d);
  if (d < 0n) p = neg(p);
  if (type === WILD) p = jAdd(p, ctx.wildBase);
  return p;
}

// ---------------------------------------------------------------------------
// Herd: struct-of-arrays so the hot loop touches plain arrays.

export class Herd {
  constructor(ctx) {
    this.ctx = ctx;
    this.x = []; this.y = []; this.d = []; this.type = [];
    this.flag = [];      // L1S2: next step uses J2
    this.ring = [];      // BigUint64Array(MD_LEN) of past low-64 distances
    this.pos = [];       // ring write position
  }

  get size() { return this.x.length; }

  // randomBig(max): uniform in [0, max). Must be a real RNG, never MT64: two
  // workers with the same start positions would duplicate work.
  spawn(nTame, nWild, randomBig) {
    const ds = [], types = [];
    for (let i = 0; i < nTame + nWild; i++) {
      const type = i < nTame ? TAME : WILD;
      let d;
      do d = type === TAME ? randomBig(this.ctx.tameMax) : randomBig(this.ctx.wildMax) & ~1n;
      while (d === 0n);
      ds.push(d); types.push(type);
    }
    const aff = batchToAffine(ds.map((d, i) => pointOf(this.ctx, d, types[i])));
    for (let i = 0; i < ds.length; i++) {
      if (!aff[i]) continue; // landed exactly on the target's negation: skip
      this._push(aff[i][0], aff[i][1], ds[i], types[i], 0);
    }
  }

  // Replace kangaroo i with a fresh random one of the same type.
  respawn(i, randomBig) {
    const type = this.type[i];
    let aff = null, d;
    while (!aff) {
      d = type === TAME ? randomBig(this.ctx.tameMax) : randomBig(this.ctx.wildMax) & ~1n;
      if (d !== 0n) aff = toAffine(pointOf(this.ctx, d, type));
    }
    this.x[i] = aff[0]; this.y[i] = aff[1]; this.d[i] = d;
    this.flag[i] = 0; this.ring[i].fill(0n); this.pos[i] = 0;
  }

  _push(x, y, d, type, flag) {
    this.x.push(x); this.y.push(y); this.d.push(d); this.type.push(type);
    this.flag.push(flag); this.ring.push(new BigUint64Array(MD_LEN)); this.pos.push(0);
  }

  // Advance every kangaroo `steps` times. onDP({i, x, d, type}) is called for
  // each point that passes the level-dpBits test, exactly when the GPU would
  // emit it. Returns the number of jumps made.
  walk(steps, dpBits, onDP) {
    const { J1, J2 } = this.ctx;
    const n = this.size;
    const X = this.x, Y = this.y, D = this.d, F = this.flag;
    const dx = new Array(n);
    const idx = new Int32Array(n);
    let jumps = 0;

    for (let s = 0; s < steps; s++) {
      for (let k = 0; k < n; k++) {
        const i = Number(X[k] & 511n);
        idx[k] = i;
        const jx = (F[k] ? J2 : J1).x[i];
        let v = X[k] - jx;
        if (v < 0n) v += P;
        dx[k] = v === 0n ? 1n : v; // x == jx: degenerate, handled below
      }
      const inv = batchInv(dx);

      for (let k = 0; k < n; k++) {
        const i = idx[k];
        const T = F[k] ? J2 : J1;
        const x0 = X[k], y0 = Y[k], jx = T.x[i];
        if (x0 === jx) { this._degenerate(k); continue; }
        const odd = (y0 & 1n) === 1n;
        const jy = odd ? P - T.y[i] : T.y[i];
        let lam = (y0 - jy) * inv[k] % P; if (lam < 0n) lam += P;
        let x1 = (lam * lam - jx - x0) % P; if (x1 < 0n) x1 += P;
        let y1 = (lam * (x0 - x1) - y0) % P; if (y1 < 0n) y1 += P;
        const d1 = odd ? D[k] - T.d[i] : D[k] + T.d[i];
        X[k] = x1; Y[k] = y1; D[k] = d1;

        if (F[k] === 0) {
          const cur = i | (odd ? INV_FLAG : 0);
          const next = Number(x1 & 511n) | ((y1 & 1n) ? 0 : INV_FLAG);
          if (cur === next) F[k] = 1;
        } else {
          F[k] = 0;
        }

        if (onDP && isDP(x1, dpBits)) onDP({ i: k, x: x1, d: d1, type: this.type[k] });

        // KernelB: loop of size 4, 6, 8 or 10 (2 is the flag above)
        const lo = BigInt.asUintN(64, d1);
        const ring = this.ring[k], p = this.pos[k];
        const looped = ring[(p + 6) % 10] === lo || ring[(p + 4) % 10] === lo
          || ring[(p + 2) % 10] === lo || ring[p] === lo;
        ring[p] = lo;
        this.pos[k] = (p + 1) % 10;
        if (looped) this._escape(k);
      }
      jumps += n;
    }
    return jumps;
  }

  // KernelC: one jump from table 3 from the looping point. No DP test, no
  // flag change, no ring write -- exactly like the GPU.
  _escape(k) {
    const { J3 } = this.ctx;
    const x0 = this.x[k], y0 = this.y[k];
    const i = Number(x0 & 511n);
    const odd = (y0 & 1n) === 1n;
    const jx = J3.x[i], jy = odd ? P - J3.y[i] : J3.y[i];
    let dxv = x0 - jx; if (dxv < 0n) dxv += P;
    if (dxv === 0n) { this._degenerate(k); return; }
    const lam = mod((y0 - jy) * batchInv([dxv])[0]);
    const x1 = mod(lam * lam - jx - x0);
    const y1 = mod(lam * (x0 - x1) - y0);
    this.x[k] = x1; this.y[k] = y1;
    this.d[k] = odd ? this.d[k] - J3.d[i] : this.d[k] + J3.d[i];
  }

  // x equals a jump point's x (probability ~2^-247). Recompute from d so the
  // invariant point == base + d*G is never broken, then nudge with J3.
  _degenerate(k) {
    const aff = toAffine(pointOf(this.ctx, this.d[k] + this.ctx.J3.d[0], this.type[k]));
    this.d[k] += this.ctx.J3.d[0];
    this.x[k] = aff[0]; this.y[k] = aff[1];
  }

  // ---- checkpoint: plain JSON, small enough for localStorage ----
  serialize() {
    return {
      v: PROTOCOL,
      target: this.ctx.Q[0].toString(16),
      range: this.ctx.range,
      k: this.x.map((x, i) => [x.toString(16), this.y[i].toString(16), dHex(this.d[i]), this.type[i], this.flag[i]]),
    };
  }

  static restore(ctx, snap) {
    if (!snap || snap.v !== PROTOCOL || snap.range !== ctx.range
      || BigInt('0x' + snap.target) !== ctx.Q[0]) return null;
    const h = new Herd(ctx);
    for (const [x, y, d, type, flag] of snap.k) h._push(BigInt('0x' + x), BigInt('0x' + y), parseD(d), type, flag);
    return h;
  }

  // Invariant check used by tests and the GPU replay tool.
  check(k) {
    const a = toAffine(pointOf(this.ctx, this.d[k], this.type[k]));
    return a && a[0] === this.x[k] && a[1] === this.y[k];
  }
}

// ---------------------------------------------------------------------------
// Collision_SOTA. Given two DPs with the same x, return K' with K'*G ==
// PntToSolve, or null. tame/wild: t = +-(w - K'), so K' = w -+ t.
// wild/wild (different d): w1 - K' = -(w2 - K'), so K' = (w1 + w2) / 2.
export function solveCollision(ctx, a, b) {
  if (a.type === TAME && b.type === TAME) return null;
  const cands = [];
  if (a.type !== b.type) {
    const t = a.type === TAME ? a.d : b.d;
    const w = a.type === TAME ? b.d : a.d;
    cands.push(w - t, w + t, t - w, -t - w);
  } else {
    for (const s of [a.d + b.d, a.d - b.d]) if ((s & 1n) === 0n) cands.push(s / 2n, -s / 2n);
  }
  for (const c of cands) {
    const k = mod(c, N);
    if (k === 0n) continue;
    const pt = toAffine(mulGFast(k));
    if (pt && pt[0] === ctx.pnt[0] && pt[1] === ctx.pnt[1]) return k;
  }
  return null;
}

// Real scalar for Q from K' (undo the x32 edge-smoothing shift).
export const keyFromSolve = (ctx, kPrime) => mod(kPrime - ctx.x32, N);

// Uniform random BigInt in [0, max) from a crypto source. Works in Node 19+
// and every browser.
export function cryptoRandomBig(max) {
  const bits = max.toString(2).length;
  const bytes = Math.ceil(bits / 8);
  const buf = new Uint8Array(bytes);
  const mask = (1n << BigInt(bits)) - 1n;
  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    let v = 0n;
    for (const b of buf) v = (v << 8n) | BigInt(b);
    v &= mask;
    if (v < max) return v;
  }
}

// Wire/store key of a DP: the low 128 bits of x, which is exactly what the GPU
// kernel reports. 2^128 leaves no room for accidental matches.
export const X128 = (1n << 128n) - 1n;
export const xKey = (x) => (x & X128).toString(16).padStart(32, '0');

// ---------------------------------------------------------------------------
// Herd bank records. A walk is fully described by its distance, its type and
// its 2-cycle flag: the point is recomputed from the distance by whoever
// continues it, so a bad record can never make an honest client report a point
// that fails verification. 25 bytes: distance as 192-bit two's complement,
// little-endian, then (type | flag << 1).

export const BANK_REC = 25;

export function packKangaroos(list) {
  const buf = new Uint8Array(list.length * BANK_REC);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < list.length; i++) {
    const k = list[i], o = i * BANK_REC;
    const v = BigInt.asUintN(192, k.d);
    dv.setBigUint64(o, v & 0xFFFFFFFFFFFFFFFFn, true);
    dv.setBigUint64(o + 8, (v >> 64n) & 0xFFFFFFFFFFFFFFFFn, true);
    dv.setBigUint64(o + 16, v >> 128n, true);
    buf[o + 24] = (k.type & 1) | ((k.flag & 1) << 1);
  }
  return buf;
}

export function unpackKangaroos(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = [];
  for (let o = 0; o + BANK_REC <= buf.length; o += BANK_REC) {
    const v = dv.getBigUint64(o, true) | (dv.getBigUint64(o + 8, true) << 64n) | (dv.getBigUint64(o + 16, true) << 128n);
    out.push({ d: BigInt.asIntN(192, v), type: buf[o + 24] & 1, flag: (buf[o + 24] >> 1) & 1 });
  }
  return out;
}

// Distances a real walk can have. A walk's distance drifts like a random walk
// with steps near 2^(range/2+3), so even 2^40 steps stay far inside this margin;
// anything outside is not a walk of this search and is refused by the bank.
export function bankBounds(ctx) {
  const margin = 1n << BigInt(Math.floor(ctx.range / 2) + 48);
  return { lo: -margin, tameHi: ctx.tameMax + margin, wildHi: ctx.wildMax + margin };
}

export const inBankBounds = (b, k) => k.d >= b.lo && k.d <= (k.type === TAME ? b.tameHi : b.wildHi);

// Add banked walks to a herd (points recomputed from distances). Returns how
// many were added; a record whose point is the point at infinity is skipped.
Herd.prototype.addFromBank = function (records) {
  const aff = batchToAffine(records.map((k) => pointOf(this.ctx, k.d, k.type)));
  let n = 0;
  for (let i = 0; i < records.length; i++) {
    if (!aff[i]) continue;
    this._push(aff[i][0], aff[i][1], records[i].d, records[i].type, records[i].flag);
    n++;
  }
  return n;
};

Herd.prototype.toBank = function () {
  return this.d.map((d, i) => ({ d, type: this.type[i], flag: this.flag[i] }));
};

Herd.prototype.countType = function (type) {
  return this.type.reduce((n, t) => n + (t === type ? 1 : 0), 0);
};
