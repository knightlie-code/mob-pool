"""
Proof of the pool's cryptographic core.

Workers collectively solve a puzzle whose private key NONE of them can compute,
because the coordinator hands out a BLINDED target.

  Coordinator knows: P (real pubkey), A (interval base), c (secret blind)
  Worker is given:   T = P - (A - c)*G  and a width W'
  Worker solves:     u  with  u*G == T
  Coordinator gets:  k = u + A - c

Uses Montgomery batch inversion: one modular inverse per step for the whole
herd, mirroring what RCKangaroo does in assembly.
"""
import random, sys, time

PF = 2**256 - 2**32 - 977
NO = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
     0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)
JMP_CNT = 128


def inv(a):
    return pow(a, PF - 2, PF)


def add(p, q):
    if p is None: return q
    if q is None: return p
    if p[0] == q[0]:
        if (p[1] + q[1]) % PF == 0: return None
        lam = 3 * p[0] * p[0] % PF * inv(2 * p[1] % PF) % PF
    else:
        lam = (q[1] - p[1]) % PF * inv((q[0] - p[0]) % PF) % PF
    x = (lam * lam - p[0] - q[0]) % PF
    return (x, (lam * (p[0] - x) - p[1]) % PF)


def mul(k, p=G):
    k %= NO
    r, acc = None, p
    while k:
        if k & 1: r = add(r, acc)
        acc = add(acc, acc)
        k >>= 1
    return r


def neg(p):
    return None if p is None else (p[0], (-p[1]) % PF)


def batch_inv(vals):
    """Montgomery's trick: n inverses for the price of one."""
    n = len(vals)
    pre = [0] * n
    run = 1
    for i in range(n):
        pre[i] = run
        run = run * vals[i] % PF
    run = inv(run)
    out = [0] * n
    for i in range(n - 1, -1, -1):
        out[i] = run * pre[i] % PF
        run = run * vals[i] % PF
    return out


def decompress(h):
    b = bytes.fromhex(h)
    x = int.from_bytes(b[1:], "big")
    y = pow((x * x % PF * x + 7) % PF, (PF + 1) // 4, PF)
    return (x, y if (y & 1) == (b[0] & 1) else PF - y)


class Coordinator:
    def __init__(self, pub_hex, bits, blind_bits):
        self.P = decompress(pub_hex)
        self.A = 1 << (bits - 1)
        self.c = random.getrandbits(blind_bits)
        self.T = add(self.P, neg(mul(self.A - self.c)))
        self.W = (1 << (bits - 1)) + (1 << blind_bits)
        self.dps, self.shares = {}, {}
        self.solved = None

    def submit(self, worker, dps):
        """Returns (key_or_None, x_values_whose_walks_are_now_duplicates)."""
        self.shares[worker] = self.shares.get(worker, 0) + len(dps)
        dead = []
        for x, dist, kind in dps:
            prior = self.dps.get(x)
            if prior is None:
                self.dps[x] = (dist, kind, worker)
            elif prior[1] != kind:
                t, w = (prior[0], dist) if prior[1] == 0 else (dist, prior[0])
                for cand in (t - w, w - t):
                    k = (cand + self.A - self.c) % NO
                    if mul(k) == self.P:
                        self.solved = (k, worker, prior[2])
                        return k, dead
            elif prior[0] != dist:
                # Same type, different distance: these two walks have merged and
                # are duplicates from here on. Retire the newcomer or it burns
                # GPU forever in lockstep with a walk already in the table.
                dead.append(x)
        return None, dead


class Worker:
    """Knows only (T, W). Herd state in self.herd IS the on-disk checkpoint."""

    def __init__(self, name, T, W, dp_bits, seed, n_tame, n_wild):
        self.name, self.T, self.dpmask = name, T, (1 << dp_bits) - 1
        jr = random.Random(12345)                    # same table for every worker
        mean = max(2, int(W**0.5) // 2)
        self.jd = [jr.randrange(1, 2 * mean) | 1 for _ in range(JMP_CNT)]
        self.jp = [mul(d) for d in self.jd]
        self.rng, self.W = random.Random(seed), W
        self.origin = {}
        r = self.rng
        self.herd = []
        # both herds spread across the WHOLE interval so neither can start
        # entirely beyond the other -- this is what the first version got wrong
        for _ in range(n_tame):
            d = r.randrange(W)
            self.herd.append([mul(d), d, 0])          # 0 = tame
        for _ in range(n_wild):
            d = r.randrange(W)
            self.herd.append([add(T, mul(d)), d, 1])  # 1 = wild

    def run(self, steps):
        out = []
        for _ in range(steps):
            idx = [k[0][0] % JMP_CNT for k in self.herd]
            dens = [(self.jp[idx[i]][0] - self.herd[i][0][0]) % PF or 1
                    for i in range(len(self.herd))]
            invs = batch_inv(dens)
            for i, k in enumerate(self.herd):
                px, py = k[0]
                qx, qy = self.jp[idx[i]]
                lam = (qy - py) % PF * invs[i] % PF
                nx = (lam * lam - px - qx) % PF
                k[0] = (nx, (lam * (px - nx) - py) % PF)
                k[1] += self.jd[idx[i]]
                if nx & self.dpmask == 0:
                    out.append((nx, k[1], k[2]))
                    self.origin[nx] = i
        return out

    def respawn(self, xs):
        """Re-seed walks the coordinator flagged as duplicates."""
        for x in xs:
            i = self.origin.pop(x, None)
            if i is None:
                continue
            d = self.rng.randrange(self.W)
            kind = self.herd[i][2]
            pt = mul(d) if kind == 0 else add(self.T, mul(d))
            self.herd[i] = [pt, d, kind]


PUZZLES = {
    30: ("030d282cf2ff536d2c42f105d0b8588821a915dc3f9a05bd98bb23af67a2e92a5b", 0x3D94CD64),
    35: ("02f6a8148a62320e149cb15c544fe8a25ab483a0095d2280d03b8a00a7feada13d", 0x4AED21170),
    40: ("03a2efa402fd5268400c77c20e574ba86409ededee7c4020e4b9f0edbee53de0d4", 0xE9AE4933D6),
}


def solve(bits, dp_bits, n_workers, blind_bits, budget):
    pub, known = PUZZLES[bits]
    co = Coordinator(pub, bits, blind_bits)
    print(f"\n--- puzzle #{bits} ---", flush=True)
    print(f"  real pubkey x  {co.P[0]:#066x}")
    print(f"  worker sees    {co.T[0]:#066x}  <- blinded, {co.c.bit_length()}-bit secret")

    ws = [Worker(f"w{i}", co.T, co.W, dp_bits, 100 + i, 4, 8) for i in range(n_workers)]
    t0, jumps, herd = time.time(), 0, sum(len(w.herd) for w in ws)
    while jumps < budget:
        for w in ws:
            key, dead = co.submit(w.name, w.run(50))
            jumps += 50 * len(w.herd)
            if dead:
                w.respawn(dead)
            if key is not None:
                k, by, other = co.solved
                print(f"  SOLVED  key {k:#x}  known {known:#x}  match {k == known}")
                print(f"  jumps {jumps:,} = {jumps / bits_sqrt(bits):.2f}x sqrt(W)"
                      f"   herd {herd}  DPs {len(co.dps):,}  {time.time()-t0:.1f}s")
                print(f"  collision between {by} and {other}; shares {co.shares}")
                return k == known
    print(f"  no solve in {jumps:,} jumps")
    return False


def bits_sqrt(bits):
    return (1 << (bits - 1)) ** 0.5


if __name__ == "__main__":
    random.seed(7)
    rs = [solve(30, 6, 3, 10, 4_000_000),
          solve(35, 7, 4, 14, 12_000_000),
          solve(40, 8, 6, 16, 40_000_000)]
    print("\nRESULT: " + " | ".join(
        f"#{b} {'PASS' if r else 'FAIL'}" for b, r in zip((30, 35, 40), rs)))
