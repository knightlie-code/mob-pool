// Herd bank, in-process. The property that matters: a walk handed from one
// worker to another through the bank continues exactly as if it had never
// stopped, so no work is lost and no trail is walked twice. Then the bank's
// guard rails: bounds, copies, allowance, check, expiry, eviction, ordering,
// and rebuilding from disk.
//
//   node test/bank.js

import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeContext, Herd, cryptoRandomBig, xKey, packKangaroos, unpackKangaroos, bankBounds, inBankBounds, TAME, WILD } from '../src/rck.js';
import { mulG, toAffine } from '../src/secp.js';
import { Bank } from '../coordinator/bank.js';

let fails = 0;
const ok = (name, cond, detail = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); if (!cond) fails++; };

const ctx = makeContext(toAffine(mulG(0x5a5a5a5a5a5an)), 47);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-test-'));
const work = new Map();
let allowanceOf = () => 1e9;
const mk = (opts = {}) => new Bank(dir, { bounds: bankBounds(ctx), allowance: (id) => allowanceOf(id),
  workOf: (id) => work.get(id) || 0, ...opts });
let bank = mk();

// ---- 1. handoff is exact ----
const DP = 7, STEPS = 4000;
const a = new Herd(ctx);
a.spawn(8, 16, cryptoRandomBig);
const ref = Herd.restore(ctx, a.serialize());       // same walks, never interrupted
const seen = (h, steps) => { const s = new Set(); h.walk(steps, DP, (p) => s.add(`${xKey(p.x)}:${p.d}`)); return s; };

// hand over at a moment when some walk is mid 2-cycle, so the flag must travel too
const fromA = seen(a, STEPS);
let extra = 0;
while (!a.flag.some(Boolean) && extra < 20000) { for (const k of seen(a, 1)) fromA.add(k); extra++; }
const flagged = a.flag.filter(Boolean).length;
const r1 = bank.sync('w_aaaa', 'main', Buffer.from(packKangaroos(a.toBank())), { release: true });
ok('worker A hands its 24 walks to the bank', r1.kept === 24 && bank.stats().free === 24);
const got = unpackKangaroos(bank.take('w_bbbb', 'main', 8, 16));
const b = new Herd(ctx);
b.addFromBank(got);
ok('worker B takes them (8 tame, 16 wild)', b.countType(TAME) === 8 && b.countType(WILD) === 16);
const fromB = seen(b, STEPS);
const fromRef = seen(ref, 2 * STEPS + extra);
const split = new Set([...fromA, ...fromB]);
const same = split.size === fromRef.size && [...fromRef].every((k) => split.has(k));
ok('A then B reports exactly the points of one unbroken walk', same,
  `${fromRef.size} points, ${flagged} walk(s) handed over mid 2-cycle`);

// ---- 2. guard rails ----
const bounds = bankBounds(ctx);
const junk = [
  { d: bounds.tameHi + 1n, type: TAME, flag: 0 },      // not a walk of this search
  { d: bounds.lo - 1n, type: WILD, flag: 0 },
  { d: 12345n, type: WILD, flag: 0 },
  { d: 12345n, type: WILD, flag: 0 },                  // copy
  { d: 777n, type: TAME, flag: 1 },
];
const r2 = bank.sync('w_cccc', 'main', Buffer.from(packKangaroos(junk)));
ok('out-of-range walks and copies are refused', r2.kept === 2 && r2.dropped === 3, `kept ${r2.kept}, dropped ${r2.dropped}`);
// the bank checks bounds on raw bytes; it must agree with the BigInt rule at every edge
const edges = [];
for (const v of [bounds.lo, bounds.tameHi, bounds.wildHi, 0n, ctx.tameMax, ctx.wildMax, 1n << 160n, -(1n << 160n)])
  for (const e of [-(1n << 64n), -(1n << 32n), -1n, 0n, 1n, 1n << 32n, 1n << 64n])
    for (const type of [TAME, WILD]) edges.push({ d: v + e, type, flag: 0 });
const rule = edges.filter((k) => inBankBounds(bounds, k)).length;
const kept = bank._valid(Buffer.from(packKangaroos(edges))).length;
ok('byte-level bounds check agrees with the BigInt rule at every edge', kept === rule, `${kept} of ${edges.length} kept, rule says ${rule}`);
ok('check: the bank holds w_cccc/main', bank.check('w_cccc', ['main', 'gpu0']).main === 2 && bank.check('w_cccc', ['gpu0']).gpu0 === 0);

allowanceOf = (id) => (id === 'w_dddd' ? 5 : 1e9);
const many = Array.from({ length: 20 }, (_, i) => ({ d: BigInt(1000 + 2 * i), type: i % 3 ? WILD : TAME, flag: 0 }));
const r3 = bank.sync('w_dddd', 'main', Buffer.from(packKangaroos(many)));
ok('a worker cannot hold more than its allowance', r3.kept === 5, `kept ${r3.kept} of 20`);
bank.sync('w_eeee', 'main', Buffer.from(packKangaroos(many)), { release: true });
const t1 = bank.take('w_dddd', 'x', 10, 10);
ok('nor take more', t1.length === 0, `took ${t1.length / 25}`);
allowanceOf = () => 1e9;

// expiry: w_cccc goes quiet
bank.leaseIdleMs = 1;
await new Promise((r) => setTimeout(r, 5));
const expired = bank.expire((id) => (id === 'w_cccc' ? 0 : Date.now()));
ok('an idle worker\'s herd returns to the free pool', expired === 1 && bank.check('w_cccc', ['main']).main === 0);
bank.leaseIdleMs = 12 * 3600e3;

// ordering: fast clients get the most-walked walks, slow clients the least
work.set('w_old', 0);
const oldHerd = Array.from({ length: 6 }, (_, i) => ({ d: BigInt(5000 + 2 * i), type: WILD, flag: 0 }));
bank.sync('w_old', 'main', Buffer.from(packKangaroos(oldHerd)));
work.set('w_old', 6e9);                         // it walked ~1e9 jumps per walk since
bank.sync('w_old', 'main', Buffer.from(packKangaroos(oldHerd)), { release: true });
const fast = unpackKangaroos(bank.take('w_fast', 'g', 0, 6));
const slow = unpackKangaroos(bank.take('w_slow', 'm', 0, 6, { slowFirst: true }));
ok('fast clients get the longest walks first', fast.every((k) => k.d >= 5000n && k.d < 5012n));
ok('slow clients get the shortest walks first', slow.every((k) => !(k.d >= 5000n && k.d < 5012n)));

// rebuild from disk
bank.save();
const before = bank.stats();
bank = mk();
const after = bank.stats();
ok('a restarted coordinator rebuilds the bank from its files', before.free === after.free && before.held === after.held,
  `${after.free} free, ${after.held} held`);

// eviction: cap below current size drops the least-walked free walks
const cap = mk({ maxBytes: (after.held + 2) * 25 });
cap.sync('w_zzzz', 'main', Buffer.alloc(0));
ok('over the size cap, the least-walked free walks are dropped first', cap.stats().bytes <= (after.held + 2) * 25,
  `${cap.stats().free} free left`);

fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
