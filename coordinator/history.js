// The pool's rate, measured: credited work sampled once a minute.
//
//   * every 5th sample goes to history.log ("<ms> <work> <active>" per line), so the 30-day
//     chart on the front page survives restarts
//   * the last 30 minutes stay in memory with each worker's work, for the current pool rate
//     and each worker's rate on the leaderboard
//
// Work is what the ledger credits (2^dp jumps per accepted point), so a rate is "credited jumps
// per second": what a worker's points prove it did, not what it claims.

import fs from 'fs';
import path from 'path';

const DAY = 86400e3;

export class History {
  constructor(dir, { sampleMs = 60e3, keepEvery = 5, days = 30, windowMs = 30 * 60e3 } = {}) {
    this.file = path.join(dir, 'history.log');
    Object.assign(this, { sampleMs, keepEvery, days, windowMs });
    this.long = [];              // [t, work, active], every keepEvery-th sample, last `days` days
    this.recent = [];            // { t, work, byWorker: Map(id -> work) }, last windowMs
    this.n = 0;
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) return;
    const from = Date.now() - this.days * DAY;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n');
    for (const ln of lines) {
      const [t, work, active] = ln.split(' ').map(Number);
      if (t >= from && Number.isFinite(work)) this.long.push([t, work, active || 0]);
    }
    // the file only grows; once it holds twice what we show, rewrite it with what we keep
    if (lines.length > 2 * (this.days * DAY / (this.sampleMs * this.keepEvery)))
      fs.writeFileSync(this.file, this.long.map((s) => s.join(' ') + '\n').join(''));
  }

  // ledger: Map(id -> { work }), as Pool keeps it
  sample(work, active, ledger, t = Date.now()) {
    this.recent.push({ t, work, byWorker: new Map([...ledger].map(([id, e]) => [id, e.work])) });
    while (this.recent.length > 2 && t - this.recent[1].t >= this.windowMs) this.recent.shift();
    if (this.n++ % this.keepEvery === 0) {
      const s = [t, work, active];
      this.long.push(s);
      while (this.long.length && this.long[0][0] < t - this.days * DAY) this.long.shift();
      try { fs.appendFileSync(this.file, s.join(' ') + '\n'); } catch (e) { console.warn(`history.log: ${e.message}`); }
    }
  }

  // the oldest in-memory sample, so a rate spans up to windowMs; null until two samples apart
  _base(now) {
    const b = this.recent.find((s) => now - s.t <= this.windowMs + this.sampleMs) || null;
    return b && now - b.t >= 2 * this.sampleMs ? b : null;
  }

  // credited jumps per second, pool-wide, over the last ~30 minutes
  rate(work, now = Date.now()) {
    const b = this._base(now);
    return b ? Math.max(0, (work - b.work) / ((now - b.t) / 1000)) : null;
  }

  workerRate(id, work, now = Date.now()) {
    const b = this._base(now);
    return b ? Math.max(0, (work - (b.byWorker.get(id) || 0)) / ((now - b.t) / 1000)) : null;
  }

  // the stored samples plus one for now, for the chart
  series(work, active, now = Date.now()) {
    return [...this.long, [now, work, active]];
  }
}
