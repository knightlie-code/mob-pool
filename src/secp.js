// secp256k1 over BigInt. Shared by the coordinator (blinding + verification)
// and every worker (walk engine). Correctness-first; the production GPU worker
// forks RCKangaroo's assembly kernels instead of this.
//
// Points are kept in Jacobian coordinates (X, Y, Z) so a kangaroo step costs no
// modular inverse. The affine x needed for the distinguished-point test is
// recovered for a whole herd at once with Montgomery batch inversion.

export const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
export const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
export const Gx = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
export const Gy = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

// ---- field arithmetic (mod P) ----

export function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

// Modular inverse via Fermat. One per batch, not per point.
export function inv(a, m = P) {
  return powmod(mod(a, m), m - 2n, m);
}

export function powmod(b, e, m) {
  b = mod(b, m);
  let r = 1n;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

// ---- Jacobian point type ----
// A point is [X, Y, Z]; affine (x, y) = (X/Z^2, Y/Z^3). Z === 0n is infinity.

export const INF = [0n, 1n, 0n];

export function isInf(Pt) { return Pt[2] === 0n; }

export function jDouble([X1, Y1, Z1]) {
  if (Z1 === 0n || Y1 === 0n) return INF;
  // a = 0 for secp256k1
  const Y1sq = mod(Y1 * Y1);
  const S = mod(4n * X1 * Y1sq);
  const M = mod(3n * X1 * X1);
  const X3 = mod(M * M - 2n * S);
  const Y3 = mod(M * (S - X3) - 8n * Y1sq * Y1sq);
  const Z3 = mod(2n * Y1 * Z1);
  return [X3, Y3, Z3];
}

// Full Jacobian addition (handles any pair, including doubling and infinity).
export function jAdd(Pt, Qt) {
  const [X1, Y1, Z1] = Pt, [X2, Y2, Z2] = Qt;
  if (Z1 === 0n) return Qt;
  if (Z2 === 0n) return Pt;
  const Z1Z1 = mod(Z1 * Z1);
  const Z2Z2 = mod(Z2 * Z2);
  const U1 = mod(X1 * Z2Z2);
  const U2 = mod(X2 * Z1Z1);
  const S1 = mod(Y1 * Z2 * Z2Z2);
  const S2 = mod(Y2 * Z1 * Z1Z1);
  if (U1 === U2) {
    if (S1 !== S2) return INF;       // P + (-P)
    return jDouble(Pt);               // P + P
  }
  const H = mod(U2 - U1);
  const R = mod(S2 - S1);
  const HH = mod(H * H);
  const HHH = mod(H * HH);
  const V = mod(U1 * HH);
  const X3 = mod(R * R - HHH - 2n * V);
  const Y3 = mod(R * (V - X3) - S1 * HHH);
  const Z3 = mod(Z1 * Z2 * H);
  return [X3, Y3, Z3];
}

// Mixed addition: Jacobian + affine (Z2 = 1). This is the kangaroo hot path.
export function jAddAffine([X1, Y1, Z1], ax, ay) {
  if (Z1 === 0n) return [ax, ay, 1n];
  const Z1Z1 = mod(Z1 * Z1);
  const U2 = mod(ax * Z1Z1);
  const S2 = mod(ay * Z1 * Z1Z1);
  if (X1 === U2) {
    if (Y1 !== S2) return INF;
    return jDouble([X1, Y1, Z1]);
  }
  const H = mod(U2 - X1);
  const R = mod(S2 - Y1);
  const HH = mod(H * H);
  const HHH = mod(H * HH);
  const V = mod(X1 * HH);
  const X3 = mod(R * R - HHH - 2n * V);
  const Y3 = mod(R * (V - X3) - Y1 * HHH);
  const Z3 = mod(Z1 * H);
  return [X3, Y3, Z3];
}

export function toAffine([X, Y, Z]) {
  if (Z === 0n) return null;
  const zi = inv(Z);
  const zi2 = mod(zi * zi);
  return [mod(X * zi2), mod(Y * zi2 * zi)];
}

// Montgomery batch inversion: n inverses for one powmod.
export function batchInv(vals, m = P) {
  const n = vals.length;
  const pre = new Array(n);
  let run = 1n;
  for (let i = 0; i < n; i++) { pre[i] = run; run = mod(run * vals[i], m); }
  let acc = inv(run, m);
  const out = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = mod(acc * pre[i], m);
    acc = mod(acc * vals[i], m);
  }
  return out;
}

// Given a herd of Jacobian points, return their affine x-coordinates cheaply.
export function batchAffineX(points) {
  const zs = points.map((pt) => (pt[2] === 0n ? 1n : pt[2]));
  const zis = batchInv(zs);
  return points.map((pt, i) => (pt[2] === 0n ? null : mod(pt[0] * zis[i] * zis[i])));
}

// ---- scalar multiplication ----

export function mulG(k) { return mul(k, [Gx, Gy, 1n]); }

export function mul(k, affineOrJac) {
  k = mod(k, N);
  let base = affineOrJac.length === 2 ? [affineOrJac[0], affineOrJac[1], 1n] : affineOrJac;
  let r = INF;
  while (k > 0n) {
    if (k & 1n) r = jAdd(r, base);
    base = jDouble(base);
    k >>= 1n;
  }
  return r;
}

export function neg([X, Y, Z]) { return Z === 0n ? INF : [X, mod(-Y), Z]; }

export function eq(Pt, Qt) {
  const a = toAffine(Pt), b = toAffine(Qt);
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1];
}

// ---- compressed pubkey decode ----

export function decompress(hex) {
  const b = hex.startsWith('0x') ? hex.slice(2) : hex;
  const prefix = parseInt(b.slice(0, 2), 16);
  const x = BigInt('0x' + b.slice(2));
  const y2 = mod(x * x % P * x + 7n);
  let y = powmod(y2, (P + 1n) / 4n, P);
  if ((y & 1n) !== BigInt(prefix & 1)) y = mod(-y);
  return [x, y, 1n];
}

export function hexX(pt) {
  const a = toAffine(pt);
  return a[0].toString(16).padStart(64, '0');
}

// ---- fixed-base multiplication (4-bit windows) ----
// table[w][j] = j * 16^w * G in affine form, built once (960 points, one batch
// inversion). k*G then costs at most 64 mixed additions instead of ~256
// doublings plus ~128 additions, which matters on phones.

let G_TABLE = null;

function buildGTable() {
  const jac = [];
  let base = [Gx, Gy, 1n];
  for (let w = 0; w < 64; w++) {
    let acc = base;
    const row = [acc];
    for (let j = 2; j < 16; j++) { acc = jAdd(acc, base); row.push(acc); }
    jac.push(row);
    base = jDouble(row[7]); // 16 * base = 2 * (8 * base)
  }
  const flat = jac.flat();
  const aff = batchToAffine(flat);
  G_TABLE = [];
  for (let w = 0; w < 64; w++) G_TABLE.push(aff.slice(w * 15, w * 15 + 15));
}

// k*G for 0 <= k < 2^256, returned in Jacobian form.
export function mulGFast(k) {
  if (!G_TABLE) buildGTable();
  k = mod(k, N);
  let r = INF;
  for (let w = 0; k > 0n; w++, k >>= 4n) {
    const j = Number(k & 15n);
    if (j) { const [ax, ay] = G_TABLE[w][j - 1]; r = jAddAffine(r, ax, ay); }
  }
  return r;
}

// Many Jacobian points to affine [x, y] with one inversion. Infinity -> null.
export function batchToAffine(points) {
  const zs = points.map((pt) => (pt[2] === 0n ? 1n : pt[2]));
  const zi = batchInv(zs);
  return points.map((pt, i) => {
    if (pt[2] === 0n) return null;
    const z2 = mod(zi[i] * zi[i]);
    return [mod(pt[0] * z2), mod(pt[1] * z2 * zi[i])];
  });
}

export function compress([x, y]) {
  return ((y & 1n) ? '03' : '02') + x.toString(16).padStart(64, '0');
}
