// Herd bank: keeps the pool's walks alive across contributors.
//
// A kangaroo walk only helps once it reaches the pool's next distinguished
// point, which at #140's level is ~1.4e11 jumps away. A phone or a rig that
// leaves for good would take its unfinished walks with it, so clients hand them
// to the bank instead, and newcomers continue them rather than starting fresh.
//
// Every walk is in exactly one place:
//   free lots    lot-<id>.bin                handed back, waiting for a taker
//   held herds   herd-<worker>-<name>.bin    on loan to a client, last synced state
//
//   take(n)      free walks -> the client's herd (most-walked first for fast
//                clients, least-walked first for slow ones)
//   sync         the client's current herd replaces its stored copy (still on loan)
//   release      sync, then the herd becomes a free lot
//   expiry       herds of a client not seen for leaseIdleMs become free lots, so
//                a crashed or vanished client loses at most what it walked since
//                its last sync
//
// Records are 25 bytes (src/rck.js packKangaroos); counts come from file sizes,
// so the files are the truth and bank.json only carries estimates. Each walk's
// "w" is the server's estimate of jumps already walked: it is derived from
// credited work, never from what a client claims.

import fs from 'fs';
import path from 'path';
import { BANK_REC } from '../src/rck.js';

const NAME = /^[a-z0-9_-]{1,24}$/;

// A 192-bit two's complement bound as six 32-bit limbs, low first; the top one signed.
function limbs(v) {
  const u = BigInt.asUintN(192, v);
  return Array.from({ length: 6 }, (_, i) => (i === 5 ? Number(BigInt.asIntN(32, u >> 160n)) : Number((u >> BigInt(32 * i)) & 0xFFFFFFFFn)));
}
// Record distance at offset o vs. a bound: -1, 0, 1. Plain number compares: a
// 4090's herd (700k walks) is checked in a fraction of the BigInt time.
function cmp192(buf, o, b) {
  const top = buf.readInt32LE(o + 20);
  if (top !== b[5]) return top < b[5] ? -1 : 1;
  for (let i = 4; i >= 0; i--) {
    const x = buf.readUInt32LE(o + 4 * i);
    if (x !== b[i]) return x < b[i] ? -1 : 1;
  }
  return 0;
}

export class Bank {
  // allowance(workerId) -> how many walks this worker may hold
  // workOf(workerId) -> credited work so far (for the w estimate)
  constructor(dir, { bounds, maxBytes = 4 * 2 ** 30, leaseIdleMs = 12 * 3600e3, allowance, workOf }) {
    this.dir = dir;
    this.bounds = bounds;
    this.maxBytes = maxBytes;
    this.leaseIdleMs = leaseIdleMs;
    this.allowance = allowance;
    this.workOf = workOf;
    this._lim = { lo: limbs(bounds.lo), tameHi: limbs(bounds.tameHi), wildHi: limbs(bounds.wildHi) };
    fs.mkdirSync(dir, { recursive: true });
    const meta = readJSON(path.join(dir, 'bank.json')) || {};
    this.nextId = meta.nextId || 1;
    this.lots = new Map();   // id -> { id, count, w, at }
    this.herds = new Map();  // key -> { worker, name, count, w, since, syncedAt, workAt }
    // worker -> its credited work when it last held no herd: work after that
    // point was walked by whatever herd it syncs next
    this.idleWork = new Map(Object.entries(meta.idleWork || {}));
    // the files are the truth: rebuild from what is on disk, keep estimates from bank.json
    for (const f of fs.readdirSync(dir)) {
      const size = fs.statSync(path.join(dir, f)).size;
      const count = Math.floor(size / BANK_REC);
      // a kill mid-append leaves a partial record; later appends would land misaligned
      if (size % BANK_REC && f.endsWith('.bin')) fs.truncateSync(path.join(dir, f), count * BANK_REC);
      let m;
      if ((m = /^lot-(\d+)\.bin$/.exec(f))) {
        const id = Number(m[1]), old = (meta.lots || {})[id] || {};
        if (count) this.lots.set(id, { id, count, w: old.w || 0, at: old.at || Date.now() });
        else fs.unlinkSync(path.join(dir, f));
        this.nextId = Math.max(this.nextId, id + 1);
      } else if ((m = /^herd-(w_[0-9a-z]+)-([a-z0-9_-]+)\.bin$/.exec(f))) {
        const key = `${m[1]}/${m[2]}`, old = (meta.herds || {})[key] || {};
        this.herds.set(key, { worker: m[1], name: m[2], count, w: old.w || 0, since: old.since || Date.now(),
          syncedAt: old.syncedAt || Date.now(), workAt: old.workAt ?? this.workOf(m[1]) });
      } else if (f.endsWith('.tmp')) fs.unlinkSync(path.join(dir, f));
    }
    this.dirty = false;
  }

  _lotPath(id) { return path.join(this.dir, `lot-${id}.bin`); }
  _herdPath(h) { return path.join(this.dir, `herd-${h.worker}-${h.name}.bin`); }
  _write(file, buf) { fs.writeFileSync(file + '.tmp', buf); fs.renameSync(file + '.tmp', file); }

  held(worker) {
    let n = 0;
    for (const h of this.herds.values()) if (h.worker === worker) n += h.count;
    return n;
  }

  // Advance a herd's walked-jumps estimate by its share of the worker's newly
  // credited work. Credit is ~ jumps, so (new work / walks held) ~ jumps per walk.
  _age(h) {
    const work = this.workOf(h.worker);
    const held = this.held(h.worker) || 1;
    if (work > h.workAt) h.w += (work - h.workAt) / held;
    h.workAt = work;
  }

  take(worker, name, nTame, nWild, { slowFirst = false } = {}) {
    if (!NAME.test(name)) throw new Error('bad herd name');
    const room = Math.max(0, this.allowance(worker) - this.held(worker));
    const want = Math.max(0, nTame) + Math.max(0, nWild);
    if (want > room) { const f = room / want; nTame = Math.floor(nTame * f); nWild = Math.floor(nWild * f); }
    const need = [Math.max(0, nTame), Math.max(0, nWild)];   // [tame, wild]
    const taken = [];
    let wSum = 0;
    const order = [...this.lots.values()].sort((a, b) => slowFirst ? a.w - b.w : b.w - a.w);
    for (const lot of order) {
      if (need[0] + need[1] === 0) break;
      const buf = fs.readFileSync(this._lotPath(lot.id));
      const keep = [];
      for (let o = 0; o < buf.length; o += BANK_REC) {
        const rec = buf.subarray(o, o + BANK_REC);
        const t = rec[24] & 1;
        if (need[t] > 0) { taken.push(rec); need[t]--; wSum += lot.w; } else keep.push(rec);
      }
      if (keep.length === lot.count) continue;
      if (keep.length) { this._write(this._lotPath(lot.id), Buffer.concat(keep)); lot.count = keep.length; }
      else { fs.unlinkSync(this._lotPath(lot.id)); this.lots.delete(lot.id); }
    }
    const out = Buffer.concat(taken);
    if (taken.length) {
      const key = `${worker}/${name}`;
      let h = this.herds.get(key);
      if (!h) {
        h = { worker, name, count: 0, w: 0, since: Date.now(), syncedAt: Date.now(), workAt: this.workOf(worker) };
        this.herds.set(key, h);
      }
      this._age(h);
      try {
        fs.appendFileSync(this._herdPath(h), out);
      } catch (e) {
        try { fs.truncateSync(this._herdPath(h), h.count * BANK_REC); } catch { /* nothing more to do */ }
        throw e;
      }
      h.w = (h.w * h.count + wSum) / (h.count + taken.length);
      h.count += taken.length;
      this.dirty = true;
    }
    return out;
  }

  // buf: packed records of the client's whole current herd `name`.
  sync(worker, name, buf, { release = false } = {}) {
    if (!NAME.test(name)) throw new Error('bad herd name');
    const key = `${worker}/${name}`;
    let h = this.herds.get(key);
    const before = h ? h.count : 0;
    const total = Math.floor(buf.length / BANK_REC);
    let ok = this._valid(buf);
    const max = Math.max(before, this.allowance(worker) - (this.held(worker) - before));
    const dropped = total - Math.min(ok.length, max);
    // over the allowance: keep an evenly spread subset, so tame and wild walks
    // stay in proportion (herds list their tame walks first)
    if (ok.length > max) { const n = ok.length; ok = ok.filter((_, i) => Math.floor((i + 1) * max / n) > Math.floor(i * max / n)); }
    const out = Buffer.alloc(ok.length * BANK_REC);
    for (let i = 0; i < ok.length; i++) {
      buf.copy(out, i * BANK_REC, ok[i], ok[i] + BANK_REC);
      out[i * BANK_REC + 24] &= 3;
    }

    if (!h) {
      // walks this client spawned itself: they have walked since it last held nothing
      h = { worker, name, count: 0, w: 0, since: Date.now(), syncedAt: Date.now(), workAt: this.idleWork.get(worker) || 0 };
      this.herds.set(key, h);
    } else if (ok.length > before && before) h.w = h.w * before / ok.length; // added fresh walks start at 0
    h.count = ok.length;
    this._age(h);
    h.syncedAt = Date.now();
    this.dirty = true;
    if (ok.length) this._write(this._herdPath(h), out);
    else if (fs.existsSync(this._herdPath(h))) fs.unlinkSync(this._herdPath(h));
    if (release || !ok.length) this._free(key);
    this._evict();
    return { kept: ok.length, dropped, released: release };
  }

  // Offsets of the records worth keeping: well-formed, a distance a real walk of
  // this search can have, no copies (same distance and type).
  _valid(buf) {
    const keep = [], seen = new Set();
    for (let o = 0; o + BANK_REC <= buf.length; o += BANK_REC) {
      const tf = buf[o + 24];
      if (tf > 3) continue;
      if (cmp192(buf, o, this._lim.lo) < 0 || cmp192(buf, o, tf & 1 ? this._lim.wildHi : this._lim.tameHi) > 0) continue;
      const id = buf.toString('latin1', o, o + 24) + (tf & 1);
      if (seen.has(id)) continue;
      seen.add(id);
      keep.push(o);
    }
    return keep;
  }

  // Herd -> free lot.
  _free(key) {
    const h = this.herds.get(key);
    if (!h) return;
    this.herds.delete(key);
    this.dirty = true;
    if (!this.held(h.worker)) this.idleWork.set(h.worker, this.workOf(h.worker));
    if (!h.count) return;
    const id = this.nextId++;
    fs.renameSync(this._herdPath(h), this._lotPath(id));
    this.lots.set(id, { id, count: h.count, w: h.w, at: Date.now() });
  }

  // Which of these herds does the bank still hold for this worker?
  check(worker, names) {
    const out = {};
    for (const n of names) if (NAME.test(n)) out[n] = (this.herds.get(`${worker}/${n}`) || {}).count || 0;
    return out;
  }

  // Herds of workers idle for longer than the lease go back to the free pool.
  expire(lastSeen) {
    const now = Date.now();
    let n = 0;
    for (const [key, h] of [...this.herds]) {
      const seen = lastSeen(h.worker) || 0;
      if (now - Math.max(seen, h.syncedAt) > this.leaseIdleMs) { this._age(h); this._free(key); n++; }
    }
    if (n) this._evict();
    return n;
  }

  // Over the size cap: drop the least-walked free lots first.
  _evict() {
    let bytes = this.bytes();
    if (bytes <= this.maxBytes) return 0;
    let n = 0;
    for (const lot of [...this.lots.values()].sort((a, b) => a.w - b.w)) {
      if (bytes <= this.maxBytes) break;
      fs.unlinkSync(this._lotPath(lot.id));
      this.lots.delete(lot.id);
      bytes -= lot.count * BANK_REC;
      n += lot.count;
      this.dirty = true;
    }
    return n;
  }

  bytes() {
    let n = 0;
    for (const l of this.lots.values()) n += l.count;
    for (const h of this.herds.values()) n += h.count;
    return n * BANK_REC;
  }

  stats() {
    let free = 0, held = 0, freeW = 0;
    for (const l of this.lots.values()) { free += l.count; freeW += l.w * l.count; }
    for (const h of this.herds.values()) held += h.count;
    return { free, held, lots: this.lots.size, herds: this.herds.size, bytes: (free + held) * BANK_REC,
      maxBytes: this.maxBytes, freeAvgJumps: free ? freeW / free : 0 };
  }

  save() {
    if (!this.dirty) return;
    const meta = { nextId: this.nextId, lots: {}, herds: {}, idleWork: Object.fromEntries(this.idleWork) };
    for (const l of this.lots.values()) meta.lots[l.id] = { w: l.w, at: l.at };
    for (const [k, h] of this.herds) meta.herds[k] = { w: h.w, since: h.since, syncedAt: h.syncedAt, workAt: h.workAt };
    const f = path.join(this.dir, 'bank.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(meta));
    fs.renameSync(f + '.tmp', f);
    this.dirty = false;
  }
}

function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
