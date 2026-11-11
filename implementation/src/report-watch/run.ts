import { join } from "node:path";
import { currentProcessIdentity } from "../soak/process-identity.ts";
import { superviseBundle, type WorkerResult } from "../report-bundle/supervise.ts";
import { active, check, observeTime, retained, scheduledSlots, type AttemptResult, type AttemptStart, type WatchClock, type WatchPayload } from "./model.ts";
import { bundleName, readSource, retainedBundleBytes, verifiedAttempt, WatchStore } from "./store.ts";
import { watchIndex, watchMarkdown } from "./report.ts";

export const reportingClock = (): WatchClock => ({ utcMs: Date.now(), monotonicNs: String(process.hrtime.bigint()), bootId: currentProcessIdentity().bootId });
const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms); signal.addEventListener("abort", done, { once: true }); if (signal.aborted) done();
});
export class ReportWatch {
  #clock: () => WatchClock; #worker: typeof superviseBundle; #wait: typeof wait;
  #active?: AbortController; #sleep?: AbortController;
  constructor(private readonly store: WatchStore, options: { clock?: () => WatchClock; worker?: typeof superviseBundle; wait?: typeof wait } = {}) {
    this.#clock = options.clock ?? reportingClock; this.#worker = options.worker ?? superviseBundle; this.#wait = options.wait ?? wait;
  }
  private time() { const clock = this.#clock(), state = this.store.state(); return { ...observeTime(this.store.request(), state, clock), clock }; }
  private publish() { const index = watchIndex(this.store.request(), this.store.events()); this.store.writeIndex(index); this.store.writeMarkdown(watchMarkdown(index)); return index; }
  stop() {
    try { this.latch("signal"); } finally { this.#active?.abort(); this.#sleep?.abort(); }
  }
  private latch(reason: Extract<WatchPayload, { type: "stopping" }>["reason"]) {
    const r = this.store.request(), s = this.store.state(); if (s.closed || s.stopping) return;
    const t = this.time(); if (t.broken) reason = "clock";
    if (reason === "expiry" && s.nextSlot < scheduledSlots(r)) {
      this.store.append({ type: "missed", firstSlot: s.nextSlot, lastSlot: scheduledSlots(r) - 1 }, t.clock);
    }
    const cutoff = reason === "expiry" ? r.until : Math.max(r.since, Math.min(r.until, t.clock.utcMs));
    this.store.append({ type: "stopping", reason, cutoff, deadline: (reason === "expiry" ? r.until : t.at) + r.finalGraceMs }, t.clock);
    this.publish();
  }
  private result(a: AttemptStart, worker: WorkerResult | undefined, recovered: boolean) {
    const r = this.store.request(); let bundle: AttemptResult["bundle"] = null;
    let status: AttemptResult["status"] = recovered ? "interrupted" : worker!.status;
    let bytes = r.bundleMaxBytes;
    try { readSource(r.journal, a.source); }
    catch { status = "source-changed"; }
    if (status !== "source-changed") {
      try { bundle = verifiedAttempt(this.store.root, r, a); if (recovered) status = "recovered"; }
      catch { if (status === "exited") status = "invalid-bundle"; }
    }
    try { bytes = retainedBundleBytes(join(this.store.root, bundleName(a.number)), r.bundleMaxBytes); }
    catch { status = "invalid-bundle"; bundle = null; }
    const t = this.time();
    if (!recovered && status === "exited" && t.at >= a.deadline) status = "timeout";
    this.store.append({ type: "attempt-result", number: a.number, status, exitCode: worker?.exitCode ?? null, bundle, retainedBytes: bytes, recovered }, t.clock);
    this.publish(); if (status === "source-changed") this.latch("source");
  }
  private async attempt(slot: number | null, cutoff: number) {
    const r = this.store.request(), s = this.store.state(), t = this.time();
    check(!t.broken); if (cutoff > t.clock.utcMs) { this.latch("clock"); return; }
    let source;
    try { source = readSource(r.journal, s.source); } catch { this.latch("source"); return; }
    const deadline = Math.min(t.at + r.workerMs, slot === null ? s.stopping!.deadline : r.until);
    if (deadline <= t.at) return;
    const start: AttemptStart = { type: "attempt-start", number: s.attempts.length + 1, slot, cutoff, deadline, source };
    this.store.append(start, t.clock); this.publish();
    const dispatch = this.time(), left = Math.floor(deadline - dispatch.at);
    this.#active = new AbortController();
    let result: WorkerResult;
    try {
      result = left < 1 ? { status: "timeout", exitCode: null, signal: null } : await this.#worker({ journal: r.journal, logs: r.logs,
        output: join(this.store.root, bundleName(start.number)), account: r.account, evmAccount: r.evmAccount, network: r.network,
        window: { since: r.since, until: cutoff }, collectorMs: r.collectorMs, maxBytes: r.bundleMaxBytes },
      { workerMs: left, notAfterMonotonicMs: Number(BigInt(dispatch.clock.monotonicNs)) / 1e6 + left,
        signal: this.#active.signal, inheritFence: () => this.store.workerDescriptor(), quiet: true });
    } catch { result = { status: "spawn-error", exitCode: null, signal: null }; }
    finally { this.#active = undefined; }
    this.result(start, result, false);
  }
  async run() {
    const pending = active(this.store.state()); if (pending) this.result(pending.start, undefined, true);
    this.publish();
    for (;;) {
      const r = this.store.request(), s = this.store.state(), t = this.time();
      if (s.closed) return this.publish();
      if (t.broken && !s.stopping) { this.latch("clock"); continue; }
      if (s.stopping) {
        const final = s.attempts.some(a => a.start.slot === null);
        if (!final && !t.broken && !["clock", "source"].includes(s.stopping.reason) && t.at < s.stopping.deadline &&
            s.attempts.length < r.maxAttempts && retained(r, s) + r.bundleMaxBytes <= r.maxRetainedBytes) {
          await this.attempt(null, s.stopping.cutoff);
        }
        this.store.append({ type: "closed" }, this.#clock()); return this.publish();
      }
      if (t.at >= r.until) { this.latch("expiry"); continue; }
      if (s.attempts.length + 1 >= r.maxAttempts || retained(r, s) + 2 * r.bundleMaxBytes > r.maxRetainedBytes) { this.latch("capacity"); continue; }
      const due = Math.floor((t.at - r.origin.utcMs) / r.everyMs);
      if (due >= s.nextSlot) {
        if (due > s.nextSlot) this.store.append({ type: "missed", firstSlot: s.nextSlot, lastSlot: due - 1 }, t.clock);
        await this.attempt(due, r.origin.utcMs + due * r.everyMs); continue;
      }
      this.#sleep = new AbortController();
      try { await this.#wait(Math.max(1, Math.min(1000, r.until - t.at, r.origin.utcMs + s.nextSlot * r.everyMs - t.at)), this.#sleep.signal); }
      finally { this.#sleep = undefined; }
    }
  }
}
