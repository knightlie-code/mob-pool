// In-process proof of the pool core: several workers (one at a lower DP level,
// like a browser) walk RCKangaroo-compatible herds against the blinded target,
// the Pool detects a cross-worker collision and recovers the real key through
// the blind. Also checks forged points are rejected and replays earn nothing.
//
//   node test/solve-core.js 30 35 40

import { Pool } from '../coordinator/pool.js';
import { getPuzzle } from '../src/puzzles.js';
import { Herd, cryptoRandomBig, dHex, xKey } from '../src/rck.js';

const ids = process.argv.slice(2).map(Number);
let allOk = true;

for (const id of ids.length ? ids : [30, 35, 40]) {
  const pz = getPuzzle(id);
  const range = pz.bits - 1;
  const dpTop = Math.max(4, Math.floor(range / 2) - 9);
  const pool = new Pool({ pub: pz.pub, bits: pz.bits, blindBits: range - 8, dpBits: dpTop, minDpBits: dpTop - 3 });

  // 3 "GPU-like" workers at the top level, 1 "browser" three levels lower
  const workers = [0, 1, 2, 3].map((i) => ({ id: `w${i}`, dpBits: i === 3 ? dpTop - 3 : dpTop, spot: 0, strikes: 0 }));
  const herds = workers.map(() => { const h = new Herd(pool.ctx); h.spawn(32, 64, cryptoRandomBig); return h; });

  // forged point: valid-looking DP x that does not match its distance
  const forged = pool.submit({ id: 'evil', dpBits: dpTop, spot: 0 }, [{ x: '1'.padStart(64, '0'), d: '1234', t: 0 }]);
  const fraudOk = forged.fraud === true && !pool.ledger.has('evil');

  let jumps = 0, rounds = 0, replayOk = null;
  const t0 = Date.now();
  while (!pool.solved && rounds < 5000) {
    rounds++;
    for (let w = 0; w < workers.length && !pool.solved; w++) {
      const found = [], origin = new Map();
      jumps += herds[w].walk(10, workers[w].dpBits, (dp) => {
        found.push({ x: xKey(dp.x), d: dHex(dp.d), t: dp.type });
        origin.set(xKey(dp.x), dp.i);
      });
      if (!found.length) continue;
      const r = pool.submit(workers[w], found);
      if (replayOk === null && !r.solved) {
        const again = pool.submit(workers[w], found);  // exact replay of the batch
        replayOk = again.credited === 0;
      }
      for (const x of r.dead) if (origin.has(x)) herds[w].respawn(origin.get(x), cryptoRandomBig);
    }
  }

  const s = pool.solved;
  const keyOk = s && BigInt('0x' + s.key) === pz.key;
  const blindHidden = pool.ctx.Q[0] !== pool.P[0];
  const lowLevel = pool.ledger.get('w3');
  const unitOk = !lowLevel || Math.abs(lowLevel.work / lowLevel.dps - 2 ** (dpTop - 3)) < 1e-9;
  const pay = pool.payout();
  const sum = pay.owner + pay.cracker.reduce((a, c) => a + c.btc, 0) + pay.pool.reduce((a, c) => a + c.btc, 0);
  const ok = keyOk && blindHidden && fraudOk && replayOk !== false && unitOk && Math.abs(sum - 14) < 1e-9;
  allOk &&= ok;
  console.log(`#${id}: ${ok ? 'PASS' : 'FAIL'}  key ${s ? s.key : '-'} ${keyOk ? '(matches)' : '(WRONG)'}` +
    `  collision ${s ? `${s.byWorker} x ${s.otherWorker}` : '-'}  ${jumps.toLocaleString()} jumps` +
    ` (K=${(jumps / 2 ** (range / 2)).toFixed(2)})  ${Date.now() - t0} ms`);
  console.log(`      blinded=${blindHidden} forgedRejected=${fraudOk} replayEarnsNothing=${replayOk}` +
    ` lowDPcreditPerPoint=${lowLevel ? lowLevel.work / lowLevel.dps : '-'} payoutSum=${sum}`);
}
console.log(allOk ? 'ALL PASS' : 'SOME FAILED');
process.exit(allOk ? 0 : 1);
