/**
 * @fileoverview Priority-aware, coalescing Async Command Queue / Mutex for WebHID Feature Report 0.
 * Eliminates USB Feature Report mailbox races between background polling, UI drags, and settings reads.
 */

const PRIORITY_RANK = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
};

/**
 * FIFO-within-priority mutex queue with single-slot coalescing for interactive slider/color drags.
 */
export class HidCommandQueue {
  /**
   * @param {{ maxTrace?: number, onStats?: (stats: object) => void }} [opts]
   */
  constructor(opts = {}) {
    this._queue = [];
    this._running = false;
    this._lowPaused = false;
    this._maxTrace = opts.maxTrace ?? 80;
    this._onStats = opts.onStats ?? null;
    this._trace = [];
    this._latencies = [];
    this.stats = {
      pending: 0,
      totalExecuted: 0,
      coalescedCount: 0,
      errorCount: 0,
      lastLatencyMs: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
    };
  }

  /**
   * Pause or resume `'low'` priority tasks (e.g. background battery keepalive).
   * @param {boolean} paused
   */
  setLowPriorityPaused(paused) {
    const next = Boolean(paused);
    if (this._lowPaused === next) return;
    this._lowPaused = next;
    if (!next) {
      this._drain();
    }
  }

  /**
   * Clear any pending queued low-priority tasks (used when disconnecting or entering DFU).
   */
  clearPendingLowPriority() {
    for (let i = this._queue.length - 1; i >= 0; i--) {
      if (this._queue[i].priority === "low") {
        const [removed] = this._queue.splice(i, 1);
        removed.reject(new Error("Cancelled low-priority HID task"));
      }
    }
    this._updatePending();
  }

  /**
   * Clear all pending non-running tasks (on device disconnect).
   */
  clearAll(reason = "Device disconnected") {
    while (this._queue.length > 0) {
      const task = this._queue.shift();
      task.reject(new Error(reason));
    }
    this._updatePending();
  }

  /**
   * Enqueue a serialized HID operation.
   * If `coalesceKey` matches a pending (not yet started) queued item, the superseded item
   * resolves with `{ coalesced: true }` instead of flooding USB with stale slider/color frames.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @param {{ priority?: 'critical'|'high'|'normal'|'low', label?: string, coalesceKey?: string }} [opts]
   * @returns {Promise<T>}
   */
  enqueue(fn, opts = {}) {
    const priority = opts.priority ?? "normal";
    const label = opts.label ?? "hid-cmd";
    const coalesceKey = opts.coalesceKey ?? null;

    if (this._lowPaused && priority === "low") {
      return Promise.resolve({ skipped: true });
    }

    if (coalesceKey) {
      const idx = this._queue.findIndex((item) => item.coalesceKey === coalesceKey);
      if (idx !== -1) {
        const [stale] = this._queue.splice(idx, 1);
        this.stats.coalescedCount += 1;
        stale.resolve({ coalesced: true });
      }
    }

    return new Promise((resolve, reject) => {
      const item = {
        fn,
        priority,
        rank: PRIORITY_RANK[priority] ?? 2,
        label,
        coalesceKey,
        enqueuedAt: performance.now(),
        resolve,
        reject,
      };
      // Insert preserving FIFO order within same priority rank
      let insertAt = this._queue.length;
      for (let i = 0; i < this._queue.length; i++) {
        if (this._queue[i].rank > item.rank) {
          insertAt = i;
          break;
        }
      }
      this._queue.splice(insertAt, 0, item);
      this._updatePending();
      this._drain();
    });
  }

  /**
   * Record raw TX/RX trace entry for diagnostics drawer.
   * @param {{ dir: 'TX'|'RX'|'EVT', channel: '64'|'512'|'IN4', bytes: Uint8Array|number[], note?: string }} entry
   */
  recordTrace(entry) {
    const arr = Array.from(entry.bytes.slice(0, 20), (b) => b.toString(16).padStart(2, "0").toUpperCase());
    this._trace.push({
      ts: new Date().toISOString().slice(11, 23),
      dir: entry.dir,
      channel: entry.channel,
      hex: arr.join(" ") + (entry.bytes.length > 20 ? " …" : ""),
      note: entry.note ?? "",
    });
    if (this._trace.length > this._maxTrace) {
      this._trace.shift();
    }
  }

  getTrace() {
    return this._trace.slice();
  }

  _updatePending() {
    this.stats.pending = this._queue.length;
    this._onStats?.({ ...this.stats });
  }

  _pickNextIndex() {
    for (let i = 0; i < this._queue.length; i++) {
      if (this._lowPaused && this._queue[i].priority === "low") continue;
      return i;
    }
    return -1;
  }

  async _drain() {
    if (this._running) return;
    this._running = true;
    try {
      while (true) {
        const idx = this._pickNextIndex();
        if (idx === -1) break;
        const [task] = this._queue.splice(idx, 1);
        this._updatePending();

        const t0 = performance.now();
        try {
          const result = await task.fn();
          const dt = performance.now() - t0;
          this._recordLatency(dt);
          task.resolve(result);
        } catch (err) {
          const dt = performance.now() - t0;
          this._recordLatency(dt, true);
          task.reject(err);
        }
      }
    } finally {
      this._running = false;
      this._updatePending();
    }
  }

  _recordLatency(dt, isError = false) {
    this.stats.totalExecuted += 1;
    if (isError) this.stats.errorCount += 1;
    this.stats.lastLatencyMs = Math.round(dt * 10) / 10;
    this._latencies.push(dt);
    if (this._latencies.length > 200) this._latencies.shift();
    const sum = this._latencies.reduce((a, b) => a + b, 0);
    this.stats.avgLatencyMs = Math.round((sum / this._latencies.length) * 10) / 10;
    const sorted = this._latencies.slice().sort((a, b) => a - b);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    this.stats.p95LatencyMs = Math.round(sorted[p95Idx] * 10) / 10;
    this._onStats?.({ ...this.stats });
  }
}
