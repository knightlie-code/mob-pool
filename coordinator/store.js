// Durable pool state, deliberately boring: an append-only text log of
// distinguished points plus small JSON files written atomically.
//
//   dps.log       one line per stored DP: "<x hex> <type> <signed d hex> <worker>"
//   pool.json     puzzle, protocol, blinding secret c, solve record
//   ledger.json   credited work per worker (what the 4 BTC pool split is paid on)
//   workers.json  registered workers (token hashes only, never tokens)
//
// At #140 scale the log is ~200 GB at DP 37 and moves to packed 27-byte records
// sharded by x prefix; the format change is local to this file.

import fs from 'fs';
import path from 'path';
import { parseD, dHex } from '../src/rck.js';

export class DPStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.logPath = path.join(dir, 'dps.log');
    this.pending = [];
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

  // Yields { xHex, type, d, worker } for every stored DP.
  *entries() {
    if (!fs.existsSync(this.logPath)) return;
    const text = fs.readFileSync(this.logPath, 'utf8');
    for (const ln of text.split('\n')) {
      if (!ln) continue;
      const [xHex, type, d, worker] = ln.split(' ');
      yield { xHex, type: Number(type), d: parseD(d), worker };
    }
  }

  add(xHex, d, type, worker) { this.pending.push(`${xHex} ${type} ${dHex(d)} ${worker}\n`); }

  flush() {
    if (!this.pending.length) return;
    const size = fs.existsSync(this.logPath) ? fs.statSync(this.logPath).size : 0;
    try {
      fs.appendFileSync(this.logPath, this.pending.join(''));
    } catch (e) {
      // a full disk can take part of the write: undo it, the points stay pending
      try { fs.truncateSync(this.logPath, size); } catch { /* nothing more to do */ }
      throw e;
    }
    this.pending = [];
  }

  saveJSON(name, obj) {
    const p = path.join(this.dir, name);
    fs.writeFileSync(p + '.tmp', JSON.stringify(obj, null, 1));
    fs.renameSync(p + '.tmp', p);
  }

  loadJSON(name) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return null; }
  }
}
