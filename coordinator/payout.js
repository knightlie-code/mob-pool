// The payout rules, in one place. The pool uses them for its live preview and for the real
// payout; tools/audit.js uses the same code to recheck it. Amounts are integer satoshis.
//
//   60% (8.4 BTC)       the cracker: the workers whose two points collided, split evenly
//   30% (4.2 BTC)       everyone, in proportion to credited work
//   10% (1.4 BTC) + rest the pool operator, who also pays the transaction fee out of it
//
// Work is grouped by payout address (one person may run many workers). An address whose share
// of the 30% would be under MIN_PAYOUT_SATS is left out and that share goes to everyone else, in
// proportion to work. A worker without a valid mainnet address cannot be paid: its work is left
// out of the division the same way, and a cracker share it would have had joins the 30% pot.

import crypto from 'crypto';

export const PRIZE_SATS = 1_400_000_000n;      // 14 BTC
export const MIN_PAYOUT_SATS = 10_000n;        // 0.0001 BTC
export const SPLIT = { cracker: 6n, pool: 3n, operator: 1n, of: 10n };

// ---- addresses ----

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58check(s) {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let hex = n ? n.toString(16) : '';
  if (hex.length % 2) hex = '0' + hex;
  const lead = s.length - s.replace(/^1+/, '').length;
  const buf = Buffer.concat([Buffer.alloc(lead), Buffer.from(hex, 'hex')]);
  if (buf.length < 5) return null;
  const body = buf.subarray(0, -4);
  return sha256(sha256(body)).subarray(0, 4).equals(buf.subarray(-4)) ? body : null;
}

const BECH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i];
  }
  return chk;
}

// BIP173 / BIP350 segwit address -> { version, program } or null
function segwit(s) {
  if (s.length > 90 || (s !== s.toLowerCase() && s !== s.toUpperCase())) return null;
  s = s.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (s.slice(0, pos) !== 'bc' || s.length - pos - 1 < 7) return null;
  const data = [];
  for (const ch of s.slice(pos + 1)) {
    const v = BECH.indexOf(ch);
    if (v < 0) return null;
    data.push(v);
  }
  const hrp = [...'bc'].map((c) => c.charCodeAt(0));
  const chk = polymod([...hrp.map((c) => c >> 5), 0, ...hrp.map((c) => c & 31), ...data]);
  const version = data[0];
  if (chk !== (version === 0 ? 1 : 0x2bc830a3)) return null;
  let acc = 0, bits = 0;
  const prog = [];
  for (const v of data.slice(1, -6)) {
    acc = (acc << 5) | v; bits += 5;
    while (bits >= 8) { bits -= 8; prog.push((acc >> bits) & 255); }
  }
  if (bits >= 5 || (acc & ((1 << bits) - 1))) return null;
  return { version, program: Buffer.from(prog) };
}

// A mainnet address we can pay -> { type, script (hex scriptPubKey) }, else null.
// Witness versions above 1 are refused: nobody can spend from them yet.
export function addressInfo(a) {
  if (typeof a !== 'string') return null;
  a = a.trim();
  if (/^[13]/.test(a)) {
    const b = base58check(a);
    if (!b || b.length !== 21) return null;
    const h = b.subarray(1).toString('hex');
    if (b[0] === 0x00) return { type: 'p2pkh', script: `76a914${h}88ac` };
    if (b[0] === 0x05) return { type: 'p2sh', script: `a914${h}87` };
    return null;
  }
  const w = segwit(a);
  if (!w) return null;
  const p = w.program.toString('hex');
  if (w.version === 0 && w.program.length === 20) return { type: 'p2wpkh', script: `0014${p}` };
  if (w.version === 0 && w.program.length === 32) return { type: 'p2wsh', script: `0020${p}` };
  if (w.version === 1 && w.program.length === 32) return { type: 'p2tr', script: `5120${p}` };
  return null;
}

// Until the payout the pool publishes this instead of the address: enough to group workers and
// for you to find your own (tools/audit.js --address), not enough to read anyone's address.
export function addressId(a) {
  const info = addressInfo(a);
  return info ? crypto.createHash('sha256').update(`kangaroo-pool address|${info.script}`).digest('hex').slice(0, 16) : null;
}

// ---- the split ----

// a worker's payout key: its address's script, or a stand-in (w.script: an addressId, or null
// for no valid address) when the addresses themselves are not public yet
const infoOf = (w) => (!w ? null : w.script !== undefined ? (w.script ? { script: w.script } : null) : addressInfo(w.address));

// workers:  [{ id, address, work: BigInt jumps }]  (or { id, script, work }, see infoOf)
// crackers: the two worker ids whose points collided ([] before a solve: a preview)
export function computePayout({ workers, crackers = [], prizeSats = PRIZE_SATS, minSats = MIN_PAYOUT_SATS }) {
  const crackerPot = prizeSats * SPLIT.cracker / SPLIT.of;
  let poolPot = prizeSats * SPLIT.pool / SPLIT.of;

  const groups = new Map();                 // script -> { address, script, workers, work }
  const unpayable = [];
  const byId = new Map(workers.map((w) => [w.id, w]));
  for (const w of workers) {
    if (w.work <= 0n) continue;
    const info = infoOf(w);
    if (!info) { unpayable.push({ worker: w.id, address: w.address || '', work: w.work }); continue; }
    const g = groups.get(info.script) || { address: (w.address ?? w.script).trim(), script: info.script, workers: [], work: 0n };
    g.workers.push(w.id);
    g.work += w.work;
    groups.set(info.script, g);
  }

  const crackerSats = new Map();            // script -> sats
  const ids = [...new Set(crackers)];
  const unpaidCrackers = [];
  if (ids.length) {
    const each = crackerPot / BigInt(ids.length);
    for (const id of ids) {
      const w = byId.get(id);
      const info = infoOf(w);
      if (!info) { poolPot += each; unpaidCrackers.push(id); continue; }
      crackerSats.set(info.script, (crackerSats.get(info.script) || 0n) + each);
      if (!groups.has(info.script)) groups.set(info.script, { address: (w.address ?? w.script).trim(), script: info.script, workers: [id], work: 0n });
    }
  }

  // Largest set of addresses that all clear the minimum: the most-worked first, and a cracker's
  // address always (its payment is large anyway). Adding an address only lowers everyone's
  // share, so the first one that misses the minimum ends the set.
  const order = [...groups.values()].sort((a, b) => (a.work === b.work ? (a.script < b.script ? -1 : 1) : a.work > b.work ? -1 : 1));
  const paid = order.filter((g) => crackerSats.has(g.script));
  let total = paid.reduce((s, g) => s + g.work, 0n);
  const rest = order.filter((g) => !crackerSats.has(g.script));
  let m = 0;
  for (; m < rest.length; m++) {
    const t = total + rest[m].work;
    if (poolPot * rest[m].work / t < minSats) break;
    total = t;
    paid.push(rest[m]);
  }
  const belowMinimum = rest.slice(m).map((g) => ({ address: g.address, workers: g.workers, work: g.work,
    wouldBe: poolPot * g.work / (total + g.work) }));

  const outputs = paid.map((g) => {
    const poolSats = total ? poolPot * g.work / total : 0n;
    const cracker = crackerSats.get(g.script) || 0n;
    return { address: g.address, script: g.script, sats: cracker + poolSats, crackerSats: cracker, poolSats,
      work: g.work, workers: g.workers };
  }).filter((o) => o.sats > 0n)
    .sort((a, b) => (a.sats === b.sats ? (a.script < b.script ? -1 : 1) : a.sats > b.sats ? -1 : 1));
  const paidOut = outputs.reduce((s, o) => s + o.sats, 0n);
  return { prizeSats, minSats, crackerPot, poolPot, crackers: ids, unpaidCrackers, totalWork: total,
    outputs, belowMinimum, unpayable, operatorSats: prizeSats - paidOut };
}

// BigInts as strings, for JSON
export function payoutJSON(p) {
  return JSON.parse(JSON.stringify(p, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}
