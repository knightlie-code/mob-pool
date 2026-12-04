# mobpool

Puzzle #140, pooled.

A shared search for Bitcoin puzzle **#140**: 14 BTC at `1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo`. Its public
key has been on-chain since 2019, so the private key can be found with Pollard's kangaroo method
instead of brute force. Kangaroo work pools well: everyone's points go into one shared table, and the
key falls out when two walks meet.

Join from an NVIDIA GPU, a CPU, or a browser tab on a phone or an old laptop. Give as much or as
little as you like, for as long as you like, and stop whenever you want. Every client starts its walks
at its own random points but jumps by exactly the same rules as RetiredCoder's RCKangaroo. So nobody
repeats anyone's work, and when a phone's walk lands anywhere a 4090's walk has been, the two meet: a
phone's point and a 4090's point can be the two halves of the winning collision.

The puzzles are public challenges, funded by their creator in 2015. This touches no wallet that was
not published as a puzzle.

## Join

**Browser (phones, laptops).** Open the pool's website, press **Run in browser**, enter your Bitcoin
payout address, choose how hard to work and press Start. Press Stop or close the tab whenever you like.

**Pick your effort.** The CPU and GPU workers take `--mode`:

| Mode | | CPU | GPU | Priority |
|---|---|---|---|---|
| `joey` | rides along in the background; you won't notice it | ¼ of the cores, half pace | computes 25% of the time | lowest |
| `hopper` (default) | a steady all-day worker | ½ of the cores, full pace | computes 60% of the time | below normal |
| `bigred` | every core, flat out: let's crack this | every core, full pace | computes 100% of the time | normal |

Lowest priority means your own programs always go first. `--cores N` and `--intensity 0.05–1` (the
share of each core's time, or of each GPU's) override the mode. Credit is per jump, so a Joey's work
counts exactly like Big Red's; there is just less of it.

**One line, on a Mac, Windows or Linux.** The pool's Download page gives a command that sets
everything up and starts the CPU worker, with the effort and payout address you pick. In a Mac or
Linux terminal:

```
curl -fsSL https://POOL-ADDRESS/install.sh | MODE=hopper ADDRESS=bc1q... sh
```

In Windows PowerShell:

```
$env:MODE='hopper'; $env:ADDRESS='bc1q...'; irm https://POOL-ADDRESS/install.ps1 | iex
```

Everything goes in `~/.mobpool`: the worker as the pool serves it, your identity and credit, and a
private Node.js from nodejs.org only if the machine has no Node 20 or newer. No admin rights, and it
updates itself while it runs; Ctrl-C hands the walks back. The scripts are
[install/install.sh](install/install.sh) and [install/install.ps1](install/install.ps1).

**CPU from a clone.** Needs Node 20+. Clone this repository, then:

```
node worker/cli.js --server https://POOL-ADDRESS --address bc1q... --mode hopper
```

It runs one walking thread per core and prints what it took, e.g. `mode Hopper: 5 of 10 cores, full
time, below-normal priority`.

**Docker** (NVIDIA GPU or CPU, prebuilt images, nothing to compile). In a new folder, fetch the
pool's [compose.yaml](compose.yaml), which comes with the pool's address filled in, and save a file
named `.env` beside it:

```
curl -fsSLO https://POOL-ADDRESS/compose.yaml
```

```
ADDRESS=bc1q...
MODE=hopper
COMPOSE_PROFILES=gpu
```

(`cpu` on the last line if you have no NVIDIA GPU). For the GPU, run the self-test once; it must end
with `SELFTEST: PASS`:

```
docker compose run --rm --pull always gpu selftest
```

That tests the first card; add `--gpus 1` for the second, and so on. Then join with
`docker compose up --pull always` to watch it in the window (Ctrl-C once stops it and hands the walks
back), or `docker compose up -d --pull always` to run it in the background (`docker compose logs -f`
watches it, `docker compose stop` stops it). Either line fetches any update as it starts. The Download
page has the same steps as ready-made commands, plus a cron line that updates every hour. The images are built from this repository by
[.github/workflows/images.yml](.github/workflows/images.yml) whenever the client version goes up.

**NVIDIA GPU.** Linux or Windows with the NVIDIA driver and CUDA Toolkit 12.x (12.8 for RTX 50xx):

```
gpu/build.sh                  # Windows: gpu\build.cmd
node gpu/selftest.js          # must finish with "SELFTEST: PASS"
node gpu/pool-bridge.js --server https://POOL-ADDRESS --address bc1q... --mode hopper
```

Run the self-test first and do not join if it fails. It solves a throwaway key on your card and
replays your card's walks in JavaScript to prove they match everyone else's. Joey and Hopper leave the
card idle between bursts, so it runs cooler and quieter; a game still shares the card, so stop the
worker while you play. The GPU worker has been checked against a CPU emulator of the kernel; the
self-test is how each real card proves itself.
Docker and every option are in [gpu/README.md](gpu/README.md).

The pool website's **Download** page shows these commands with the pool's real address filled in.
Without `--address` you still contribute, but no payout can reach you.

**Privacy.** The pool takes no name and no computer name. About your machine it keeps whether it is a
CPU, a GPU or a browser, and the model of the chip or card, like `Apple M4` or `RTX 4080` (a browser
reports only `Mac`, `iPhone` and so on). The model label is rebuilt from known chip and card names
(`src/hardware.js`), on your machine and again on the server, so nothing else can slip through. You
appear on the leaderboard under a name made from your random worker id, like `steady-numbat-b04e`;
your client prints yours. `--label` only names the data folder on your own
machine. Your payout address stays private until the payout transaction makes it public anyway.

**Stopping.** Ctrl-C (or Stop in the browser) hands your unfinished walks back to the pool, and the
next person to start continues them, so stopping early wastes nothing. Points you already reported
stay credited to you.

**Updating.** The one-line installers update the worker themselves while it runs. Other workers print a
notice when the pool has a newer version and keep working meanwhile. Docker: start it again with
`--pull always`, as above. From a clone: stop the worker, `git pull`, and start it again (GPU: run
`gpu/build.sh` and the self-test first). Stopping hands your walks back and your data keeps your credit,
so an update loses nothing. The browser page updates when you reload it.

## Payout

If the key is found, the 14 BTC are split three ways:

- **60%, 8.4 BTC, to the cracker.** A key is found when two points collide; the two contributors who
  reported them share the 8.4.
- **30%, 4.2 BTC, to everyone**, in proportion to credited work.
- **10%, 1.4 BTC, to the pool operator**, who also pays the transaction fee out of it, so everyone else
  gets exactly their share.

Each accepted point is credited with the expected number of jumps it took to find it. Work is added
up per payout address, so several machines with one address count as one.

- **Minimum payout: 0.0001 BTC per address.** A smaller share of the 4.2 BTC is not sent; it goes to
  everyone else, in proportion to work. The 8.4 BTC cracker share has no minimum.
- **Only valid mainnet addresses can be paid** (`bc1q…`, `bc1p…`, `1…`, `3…`). Work under a missing
  or mistyped address is left out of the split the same way, and a cracker share it would have had
  joins the 4.2 BTC. Check your address before you start.

The site's leaderboard shows everyone's credit, and what each address would get if the key were found
now. The rules are code: `coordinator/payout.js`.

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
- **You don't have to trust its arithmetic.** The pool publishes everyone's credit as it goes, with a
  fingerprint of each payout address (`/api/ledger/credits`; `tools/audit.js --address bc1q…` finds
  yours), and signs the SHA-256 of its point log. Every submit returns a
  signed receipt of your credit, which the clients keep (`receipt.json` in the data folder; the browser
  page offers a download). Once the prize is paid, the pool publishes the whole point log, the
  blinding secret, the key and the payout addresses, and `node tools/audit.js --server https://POOL-ADDRESS --receipt
  receipt.json` rechecks every point, the solve, the payout, the payout transaction and your receipt.
  Shorting anyone would be provable by anyone.
- **The point log stays private until then.** Tame points are plain multiples of G, so anyone
  searching #140 with the same jump rules could use them to find the real key.
- **No contributor can quietly take the prize.** Workers search a blinded target, so a key a worker
  finds on its own is not the puzzle key. Turning it into one means brute-forcing a 131-bit secret
  offset: more than a hundred RTX-4090-years. And the winning collision is almost never between two of
  one worker's own points (10% of the pool gives about a 1% chance).
- **Only the pool sees everyone's points** until the payout, so only it can solve a collision between
  two workers.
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
node test/payout.js                # the payout rules, addresses, and the audit catching a doctored log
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
coordinator/pool.js    blinding, verification, credit, collisions
coordinator/payout.js  the payout rules: split, minimum, addresses
coordinator/store.js   the point log, which is the ledger: append-only, hashed
coordinator/ledger.js  signed log heads and receipts
coordinator/history.js the measured pool and worker rates, and the 30-day rate history
coordinator/bundle.js  the CPU worker as a .tar.gz, for the one-line installers
install/               the one-line installers the pool serves (install.sh: Mac and Linux; install.ps1: Windows)
coordinator/bank.js    the bank of walks: free walks, held walks, leases, allowances
coordinator/server.js  HTTP API and the website
Dockerfile             the pool server image
compose.yaml           runs the published worker images (CPU or GPU) for contributors
.github/workflows/     builds and publishes those images when src/version.js goes up
src/modes.js           the effort modes (Joey, Hopper, Big Red)
src/names.js           public names made from the random worker id
src/hardware.js        the chip or card model label, rebuilt from known model names
src/version.js         the client version: raise it when a client changes, and older clients say so
worker/cli.js          CPU worker: one walking thread per core, checkpointing
worker/Dockerfile      CPU worker image
web/                   the website: dashboard, browser worker, download page
gpu/rckangaroo/        RCKangaroo v4.0 fork with pool mode and herd checkpoints (GPLv3)
gpu/pool-bridge.js     runs the fork, streams its points, moves its walks to and from the bank
gpu/seed.js            turns bank walks into a seed file for the card, and checkpoints back into walks
gpu/selftest.js        one-command GPU test against a throwaway local pool
gpu/verify-walk.js     replays GPU walks in JavaScript against the GPU's own reports
gpu/emu/               CPU emulator of the CUDA runtime and reference kernel, for testing without a GPU
vendor/RCKangaroo/     unmodified upstream, for comparing with the fork
tools/audit.js         rechecks the pool's books: log, receipts, every point, the solve, the payout
test/                  pool, bank, payout and end-to-end tests
```

## License

GPLv3. The GPU worker is a fork of RCKangaroo by RetiredCoder (GPLv3).
