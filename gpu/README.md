# GPU worker

`gpu/rckangaroo` is RetiredCoder's RCKangaroo v4.0 (GPLv3, upstream commit 618473a) with a pool mode
added. `gpu/pool-bridge.js` runs it, registers with the pool, and streams its distinguished points.
The kernels are untouched, so RTX 40xx/50xx cards get his turbo kernels (14.5 GH/s on a 4090, 19.3 GH/s
on a 5090, his figures) and every other card gets the reference CUDA kernel.

## What the fork changes

Host code only (`RCKangaroo.cpp`, `GpuKang.cpp/.h`, `utils.cpp/.h`, `CMakeLists.txt`):

- `-pool`: no local DP table. Every DP goes to stdout as
  `DP <type> <x low 128 bits> <signed distance> <kangaroo> <gpu>`.
- `-pool-dp N` (up to 64): the GPU kernel's DP mask is 32 bits, so for the pool's level 37 the GPU runs at
  32 and the host recomputes each point from its distance and keeps those that pass 37. When the two
  levels are equal it spot-checks 20 points a second instead. A mismatch prints `BADDP`.
- `-state PREFIX`, `-state-sec N`: the herd (points, distances, 2-cycle flags) is written to
  `PREFIX-gpuN.state` every N seconds and on stop, and resumed on start if it matches the target and card.
- `-pool-stdin`: `stop` checkpoints and exits; `save` checkpoints now; `restart <gpu> <kangaroo>` starts
  that walk afresh (the pool answers that it merged into another walk). End of input means the bridge
  died: the binary exits *without* checkpointing, because the points it printed since then were never
  received, and the next run resumes from the last periodic checkpoint and prints them again.
- Herd bank seed: on a fresh start the binary loads `PREFIX-gpuN.seed` if present: walks from the pool's
  herd bank (point, distance, type, 2-cycle flag), tame ones into tame slots and wild ones into wild
  slots; the rest of the herd starts fresh. The file becomes `.seed.used` and is deleted at the first
  checkpoint, so a crash in between loads it again.
- `-pool-duty N` (1 to 100, default 100): after each kernel batch the card rests for (100 − N)/N of the
  time that batch took, so it computes N% of the time. It rests in naps of at most 50 ms, so a stop is
  still seen at once. The bridge sets it from the effort mode.
- `-pool-info`: prints `INFO GPU <n> kangaroos <herd size> turbo <0|1>` per card and exits, so the bridge
  knows how many walks to ask the bank for.
- Kangaroo start points come from `std::random_device` instead of the clock, so two rigs started in the
  same second never walk the same paths.
- Turbo cubins are loaded from the binary's folder, only on cards that use them.
- Builds on ARM64 hosts (portable fallbacks for two x86 intrinsics), for the emulator.

## Build

Linux: NVIDIA driver, CUDA Toolkit 12.x (12.8 for RTX 50xx), cmake 3.17+, g++, Node 20+.

```
gpu/build.sh
```

Windows: the same plus Visual Studio 2022 with the C++ workload. Run `gpu\build.cmd`.

The binary and the two cubins end up in `gpu/rckangaroo/build/bin/`. CMake uses
`/usr/local/cuda-12.8` or `/usr/local/cuda` when present, else whatever nvcc it finds; pass
`-DCMAKE_CUDA_COMPILER=/path/to/nvcc` to `build.sh` to choose.

Docker (Linux with the NVIDIA Container Toolkit, or Docker Desktop on WSL2) needs no build: the
image is published as `ghcr.io/knightlie-code/mob-pool-gpu`. Use [compose.yaml](../compose.yaml) as the
main README describes (`COMPOSE_PROFILES=gpu`), then `docker compose run --rm --pull always gpu selftest`
(once per card: `--gpus 1` for the second) and `docker compose up -d --pull always`. To build the image yourself instead:

```
docker build -f gpu/Dockerfile -t mobpool-gpu .
docker run --rm --gpus all mobpool-gpu selftest
docker run -d --name mobpool-gpu --restart unless-stopped --stop-timeout 120 --gpus all \
  -v mobpool-gpu:/data -e SERVER=https://POOL -e ADDRESS=bc1q... -e MODE=hopper mobpool-gpu
```

`docker compose stop` (or `docker stop mobpool-gpu`) is Ctrl-C: the herd goes back to the bank. The
stop timeout gives it time to.

## Self-test: run this before joining

```
node gpu/selftest.js            # first GPU
node gpu/selftest.js --gpus 1   # another one
```

It starts a throwaway pool on this machine with a random test key sized so this card solves it in
about two and a half minutes (about 83 bits on a 4090), and then:

1. runs the GPU worker on a fresh herd for 15 s and stops it: it checkpoints and hands the whole herd
   to the pool's herd bank, and its local checkpoint is removed
2. starts it again: it must take those walks back from the bank and load them on the card, sync its
   herd to the bank, and then survive the bridge being killed (`SIGKILL`) without checkpointing past
   points it never sent
3. starts it once more: it must resume its own herd (the bank still holds it), and the pool must
   recover the key, with a JS CPU worker contributing alongside
4. replays 48 of the walks that came from the bank in JavaScript (`verify-walk.js --seed`): each one
   must reach exactly the point and distance the GPU reported first

It ends with `SELFTEST: PASS` or `FAIL`, after about five minutes on any card. The replay step is
the important one: if it fails, this card's points can only ever match its own, so it adds
nothing to the pool. Send the full output with any bug report.

Options: `--bits` (key size, default: sized to the card), `--dp` (default 18), `--warmup` (seconds, default 15), `--n`
(kangaroos to replay), `--keep` (keep the scratch folder), `--bin` (another binary).

Without a GPU, `node gpu/selftest.js --emu` runs the same test on `gpu/emu`, a CPU stand-in for the CUDA
runtime plus a line-by-line port of the reference kernel. It is slow (about 20 M jumps/s) and exists so
the host code and the walk can be tested anywhere.

## Join a pool

```
node gpu/pool-bridge.js --server https://POOL --address bc1q... --mode hopper [--gpus 01]
```

**Effort modes.** Pick how hard the cards work:

| Mode | | Card computes | Priority |
|---|---|---|---|
| `joey` | rides along in the background | 25% of the time | lowest |
| `hopper` (default) | a steady all-day worker | 60% of the time | below normal |
| `bigred` | every card flat out: let's crack this | 100% | normal |

Between batches the card sits idle, so Joey and Hopper run cooler, quieter and on less power, and the
desktop stays smooth. A game shares the card in slices with the worker, so stop the worker while you
play. `--intensity 0.4` sets the share of time directly (0.05 to 1). Priority is the operating
system's: the CPU thread that feeds each card yields to your other programs.

| Option | Default | |
|---|---|---|
| `--server` | `$SERVER` | pool URL |
| `--address` | `$ADDRESS` | payout address |
| `--mode` | `$MODE`, else `hopper` | `joey`, `hopper` or `bigred` |
| `--intensity` | from the mode | share of time each card computes, 0.05 to 1 (`$INTENSITY`) |
| `--label` | `<hostname>-gpu` | names the data folder on this machine; never sent to the pool |
| `--gpus` | all | RCKangaroo's `-gpu` list, e.g. `0` or `013` |
| `--data` | `~/.mobpool/<label>` | identity, herd checkpoints, unsent points, your receipt |
| `--state-sec` | 300 | checkpoint interval |
| `--bin` | `gpu/rckangaroo/build/bin/rckangaroo` or `$RCK_BIN` | |
| `--bank-sync-min` | 60 | how often each GPU's herd is copied to the pool's herd bank |
| `--no-bank` | | keep the herd on this machine only (no take, sync or hand-back) |
| `--dp-log` | | also append raw DP lines to a file, for `verify-walk.js` |

**Herd bank.** A walk only helps the pool once it reaches a pool-level point, about 1.4×10¹¹ jumps in, so
the bridge keeps walks alive across contributors:

- On start, each GPU resumes its own checkpoint if it has one. Otherwise the bridge asks the pool's bank
  for as many handed-back walks as the card runs (the most-walked first, once the pool has seen
  this worker's speed; a new worker starts with an allowance of 1,024), rebuilds their points on the
  CPU (about 18k a second per core, all cores), and the card continues them. The rest of the herd
  starts fresh.
- Every `--bank-sync-min` minutes, right after a checkpoint, the herd's distances are sent to the bank
  (25 bytes a walk: about 17 MB for a 4090), so a rig that dies loses at most that much walking.
- Ctrl-C asks the binary to checkpoint and exit, sends what is queued, then hands the herd back to the
  bank and deletes the local checkpoint. If points are still unsent (server unreachable), the herd stays
  on this machine instead and resumes next start.
- A rig that disappears without stopping keeps its herd for 12 hours. After
  that the bank gives it to others, and when the rig returns it starts from the bank rather than walk the
  same trails twice.

The bank only stores distances; whoever continues a walk recomputes its point. A bad record can only
become a different valid walk, never a point that fails verification.

Anything the server did not take is saved to `pending.json` for next time. If the binary crashes, the
bridge restarts it (5 s, doubling to 60 s). A server answer that a point is invalid stops the worker: that
means the card is computing wrong, usually from overclocking or heat.

Keep the data folder. It holds your worker identity (and so your credit), the herd checkpoint while the
rig runs (several tens of MB on a big card), unsent points, and `receipt.json`: the pool's signed
statement of your credit, which `tools/audit.js` checks against the point log after the payout.

## Checking a real GPU by hand

`verify-walk.js` works on any checkpoint plus the DP log of the run that resumed from it. Use
`--no-bank`, so stopping keeps the checkpoint instead of handing it back:

```
node gpu/pool-bridge.js ... --no-bank --state-sec 20                # run a while, Ctrl-C
cp ~/.mobpool/my-rig/herd-XXXX-gpu0.state /tmp/before.state
node gpu/pool-bridge.js ... --no-bank --dp-log /tmp/run.log         # resume, let it run, Ctrl-C
node gpu/verify-walk.js --state /tmp/before.state --log /tmp/run.log --pub <targetPub from /api/job> --gpu 0
```

For walks that came from the bank, `--seed <copy of herd-XXXX-gpu0.seed.used> --kangs <herd size>
--dp <pool DP>` replaces `--state`. At the real pool's DP 37 a replay to the next point would take
JavaScript days, so do this against a test pool with a low DP, which is what `selftest.js` does.
