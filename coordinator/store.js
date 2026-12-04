// Durable pool state, deliberately boring: an append-only text log of
// distinguished points plus small JSON files written atomically.
//
//   dps.log       one line per credited point: "<x hex> <type> <signed d hex> <worker> <dp>"
//                 (lines from before the dp field have four fields). It is the ledger: every
//                 worker's credit is the sum of 2^dp over its lines, and the payout is paid on it.
//   pool.json     puzzle, protocol, blinding secret c, receipt signing key, solve record
//   workers.json  registered workers (token hashes only, never tokens)
//
// The log is only ever appended to, and the pool signs the SHA-256 of all of it so far (the
// head) for anyone who asks, so it cannot be rewritten later without contradicting what it
// signed. The log itself is published once the prize is paid (see server.js /api/ledger).
//
// At #140 scale the log is ~200 GB at DP 37 and moves to packed 27-byte records
// sharded by x prefix; the format change is local to this file.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { parseD, dHex } from '../src/rck.js';

export class DPStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.logPath = path.join(dir, 'dps.log');
    this.pending = [];
    this.hash = crypto.createHash('sha256');   // load() replays the existing log into these
    this.bytes = 0;
    this.lines = 0;
    this.byWorker = new Map();
    this.headAt = Date.now();
    // A process killed mid-append (hosts send SIGKILL on redeploy) can leave half a line
    // at the end. Cut it off, or the next append would glue a new point onto it.
    const size = fs.existsSync(this.logPath) ? fs.statSync(this.logPath).size : 0;
    if (size) {
      const fd = fs.openSync(this.logPath, 'r');
      const tail = Buffer.alloc(Math.min(size, 4096));
      fs.readSync(fd, tail, 0, tail.length, size - tail.length);
      fs.closeSync(fd);
      const keep = size - tail.length + tail.lastIndexOf(10) + 1;
      if (keep < size) {
        fs.truncateSync(this.logPath, keep);
        console.warn(`dps.log: dropped ${size - keep} bytes of a half-written last line`);
      }
    }
  }

  // Reads the whole log once at boot. Returns [{ xHex, type, d, worker, dp }] and sets up the
  // running hash and per-worker totals. dpOf(worker) fills in dp for lines from before the field.
  load(dpOf = () => undefined) {
    this.hash = crypto.createHash('sha256');
    this.bytes = 0;
    this.lines = 0;
    this.byWorker = new Map();                  // worker -> { dps, work: BigInt }, as of the last flush
    this.headAt = Date.now();
    const out = [];
    if (!fs.existsSync(this.logPath)) return out;
    const buf = fs.readFileSync(this.logPath);
    this.hash.update(buf);
    this.bytes = buf.length;
    for (const ln of buf.toString('utf8').split('\n')) {
      if (!ln) continue;
      const [xHex, type, d, worker, dpField] = ln.split(' ');
      const dp = dpField === undefined ? dpOf(worker) : Number(dpField);
      out.push({ xHex, type: Number(type), d: parseD(d), worker, dp });
      this._tally(worker, dp);
      this.lines++;
    }
    return out;
  }

  _tally(worker, dp) {
    const t = this.byWorker.get(worker) || { dps: 0, work: 0n };
    t.dps++;
    if (dp !== undefined) t.work += 1n << BigInt(dp);
    this.byWorker.set(worker, t);
  }

  add(xHex, d, type, worker, dp) {
    this.pending.push({ line: `${xHex} ${type} ${dHex(d)} ${worker} ${dp}\n`, worker, dp });
  }

  // Appends and fsyncs what is pending. Only then does the head move, so the pool never signs
  // a head that a crash could take back.
  flush() {
    if (!this.pending.length) return;
    const data = Buffer.from(this.pending.map((p) => p.line).join(''));
    const size = fs.existsSync(this.logPath) ? fs.statSync(this.logPath).size : 0;
    let fd = null;
    try {
      fd = fs.openSync(this.logPath, 'a');
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } catch (e) {
      // a full disk can take part of the write: undo it, the points stay pending
      try { fs.truncateSync(this.logPath, size); } catch { /* nothing more to do */ }
      throw e;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* already reported */ }
    }
    this.hash.update(data);
    this.bytes += data.length;
    this.lines += this.pending.length;
    for (const p of this.pending) this._tally(p.worker, p.dp);
    this.headAt = Date.now();
    this.pending = [];
  }

  // SHA-256 of the first `bytes` bytes of dps.log: `head -c <bytes> dps.log | sha256sum`
  head() {
    return { bytes: this.bytes, lines: this.lines, sha256: this.hash.copy().digest('hex'), at: this.headAt };
  }

  tally(worker) { return this.byWorker.get(worker) || { dps: 0, work: 0n }; }

  saveJSON(name, obj) {
    const p = path.join(this.dir, name);
    fs.writeFileSync(p + '.tmp', JSON.stringify(obj, null, 1));
    fs.renameSync(p + '.tmp', p);
  }

  loadJSON(name) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return null; }
  }
}
