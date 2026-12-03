# Puzzle #140 Kangaroo Pool

A shared search for Bitcoin puzzle **#140**: 14 BTC at `1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo`. Its public
key has been on-chain since 2019, so the private key can be found with Pollard's kangaroo method
instead of brute force. Kangaroo work pools well: everyone's points go into one shared table, and the
key falls out when two walks meet.

Join from an NVIDIA GPU, a CPU, or a browser tab on a phone or an old laptop. Give as much or as
little as you like, for as long as you like, and stop whenever you want. Every client walks exactly the
same path as RetiredCoder's RCKangaroo, so a phone's point and a 4090's point can be the two halves of
the winning collision.

The puzzles are public challenges, funded by their creator in 2015. This touches no wallet that was
not published as a puzzle.

## Join

**Browser (phones, laptops).** Open the pool's website, press **Run in browser**, enter your Bitcoin
payout address, choose how hard to work and press Start. Press Stop or close the tab whenever you like.

**CPU.** Needs Node 20+. Clone this repository, then:

```
node worker/cli.js --server https://POOL-ADDRESS --address bc1q... --intensity 0.5 --label my-laptop
```

One process uses one core, so start one per core you want to give. `--intensity` (0.05 to 1) is the
share of that core it uses. Docker instead:

```
docker build -f worker/Dockerfile -t kangaroo-cpu .
docker run -d --name kangaroo-cpu --restart unless-stopped -v kangaroo-cpu:/data \
  -e SERVER=https://POOL-ADDRESS -e ADDRESS=bc1q... -e INTENSITY=0.5 kangaroo-cpu
```

**NVIDIA GPU.** Linux or Windows with the NVIDIA driver and CUDA Toolkit 12.x (12.8 for RTX 50xx):

```
gpu/build.sh                  # Windows: gpu\build.cmd
node gpu/selftest.js          # must finish with "SELFTEST: PASS"
node gpu/pool-bridge.js --server https://POOL-ADDRESS --address bc1q... --label my-rig
```

Run the self-test first and do not join if it fails. It solves a throwaway key on your card and
replays your card's walks in JavaScript to prove they match everyone else's. The GPU worker has been
checked against a CPU emulator of the kernel; the self-test is how each real card proves itself.
Docker and every option are in [gpu/README.md](gpu/README.md).

The pool website's **Download** page shows these commands with the pool's real address filled in.
Without `--address` you still contribute, but no payout can reach you.

**Stopping.** Ctrl-C (or Stop in the browser) hands your unfinished walks back to the pool, and the
next person to start continues them, so stopping early wastes nothing. Points you already reported
stay credited to you.

## Payout

If the key is found, the 14 BTC are split three ways:

- **8 BTC to the cracker.** A key is found when two points collide; the two contributors who reported
  them share the 8.
- **4 BTC to everyone**, in proportion to credited work.
- **2 BTC to the pool operator.**

Each accepted point is credited with the expected number of jumps it took to find it. The site's
leaderboard shows everyone's credit live.

## Your odds

#140 needs about 9.6×10²⁰ jumps on average: roughly 2,100 RTX-4090-years, with a wide spread (half or
double that is ordinary luck). On 1,000 such GPUs that is about two years. At typical electricity
prices the expected value is negative, as with every puzzle. Treat it as a shared lottery with a
real jackpot.

| Device | Client | Jumps/s | To equal one 4090 |
|---|---|---|---|
| RTX 5090 / 4090 | GPU worker, turbo kernels | 19.3 G / 14.5 G | 0.75 / 1 |
| older NVIDIA | GPU worker, reference kernel | a few G | 3–15 |
| one CPU core (Apple M4) | Node | 670 K | ~22,000 |
| browser tab (Apple M4) | browser | 300 K | ~48,000 |
| phone browser tab | browser | ~50–100 K (estimate) | 150,000+ |

GPU figures are RetiredCoder's. CPU and browser figures were measured on this code.

## Trust

- **You trust the pool operator to pay out.** The pool holds the secret that turns a found key into
  the puzzle key, and sweeps the prize. Nothing in the protocol forces it to pay, the same as any
  mining pool.
- **No contributor can quietly take the prize.** Workers search a blinded target, so a key a worker
  finds on its own is not the puzzle key. Turning it into one means brute-forcing a 131-bit secret
  offset: more than a hundred RTX-4090-years. And the winning collision is almost never between two of
  one worker's own points (10% of the pool gives about a 1% chance).
- **Only the pool sees everyone's points**, so only it can solve a collision between two workers.
- **The code is all here.** Read it before you run it.

## How it works

1. **One walk for every client.** `src/rck.js` is an exact JavaScript port of RCKangaroo v4.0's walk:
   the same jump tables, step rule, 2-cycle handling, loop escape and distinguished-point test. The
   browser page, the CPU worker and the pool all use it. The GPU worker is RCKangaroo itself, forked
   (`gpu/rckangaroo`) to stream its points to the pool.
2. **Blinding.** The pool holds #140's real public key `P`, picks a secret `c`, and publishes only
   `T = P − (A − c)·G`. Workers walk toward `T`. A key for `T` becomes the puzzle key with
   `k = k_T + A − c`, which needs `c`.
3. **Distinguished points.** Workers report only points whose x-coordinate starts with D zero bits,
   plus the distance walked to reach them. GPUs report at D = 37. Slower devices report at a lower
   level, down to 14, so they send something about once a minute. The levels are nested, so their
   points still meet the GPUs' points.
4. **Collision.** When two reports share an x, their walks have merged, and the distances give the
   key. The pool checks it against `T`, unblinds it, and checks it against `P`.
5. **Checking.** Every point is recomputed from its distance before it counts. A forged point rejects
   the whole batch and earns a strike; three strikes and the worker is banned. Replays and duplicate
   walks earn nothing.
6. **Walks outlive their contributors.** A walk only reaches a pool-level point after about 1.4×10¹¹
   jumps, far longer than a phone or a weekend rig stays. So when a client stops, it hands its walks
   back to the pool's bank (25 bytes each), and the next client to start continues them. The
   most-walked go to fast clients, the least-walked to slow ones. Running clients send a copy
   regularly (the browser every minute, the CPU worker every 10, the GPU worker every 60), so one that
   vanishes loses only what it walked since. Whoever continues a walk recomputes its point from the
   distance, so a bad record can never get an honest client's points rejected.

Checkpoints are also kept on your machine (GPU every five minutes, CPU every 30 s, browser every
15 s), so a crash resumes the same walks.

## Check it yourself

```
node test/solve-core.js 30 35 40   # blinding, collisions across DP levels, fraud and replay rejection, payout split
node test/e2e.js 40                # a pool and CPU workers solve puzzle #40 over HTTP, restart, state persists
node test/bank.js                  # a walk handed between workers continues exactly
node gpu/selftest.js --emu         # the GPU worker on a CPU emulator: hand back, continue, crash, resume, solve
```

The GPU check replays the walks the GPU continued in JavaScript, and each must land on exactly the
point (x and distance) the GPU reported. On a real card, `node gpu/selftest.js` does the same against
the real kernels.

## Code layout

```
src/secp.js            secp256k1 over BigInt, fixed-base tables, batch inversion
src/rck.js             the RCKangaroo v4 walk, DP test, collision solver (Node and browser)
src/puzzles.js         test vectors #30–#45 and #140
src/bank-client.js     hands walks to and from the pool's bank; used by every client
coordinator/pool.js    blinding, verification, credit, collisions, payout split
coordinator/store.js   append-only point log
coordinator/bank.js    the bank of walks: free walks, held walks, leases, allowances
coordinator/server.js  HTTP API and the website
Dockerfile             the pool server image
worker/cli.js          CPU worker with checkpointing
worker/Dockerfile      CPU worker image
web/                   the website: dashboard, browser worker, download page
gpu/rckangaroo/        RCKangaroo v4.0 fork with pool mode and herd checkpoints (GPLv3)
gpu/pool-bridge.js     runs the fork, streams its points, moves its walks to and from the bank
gpu/seed.js            turns bank walks into a seed file for the card, and checkpoints back into walks
gpu/selftest.js        one-command GPU test against a throwaway local pool
gpu/verify-walk.js     replays GPU walks in JavaScript against the GPU's own reports
gpu/emu/               CPU emulator of the CUDA runtime and reference kernel, for testing without a GPU
vendor/RCKangaroo/     unmodified upstream, for comparing with the fork
test/                  pool, bank and end-to-end tests
```

## License

GPLv3. The GPU worker is a fork of RCKangaroo by RetiredCoder (GPLv3).
