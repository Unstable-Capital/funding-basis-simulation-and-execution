/** A finite, immutable sequence of ordinary threshold reloads. No price or execution-policy overrides. */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { telemetryProcessRunId } from "../log/telemetry.ts";
import { growthOrderSchema } from "../log/growth-order.ts";
import { z } from "zod";
import type { Config } from "../config/schema.ts";
import { bridgeRouteFor, transferFromJournal, transferOf } from "../bridge/types.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { pendingArrival } from "../engine/arrivals.ts";
import { planGoal } from "../engine/goals.ts";
import { isSafe } from "../engine/safe.ts";
import { configHash, type TickResult } from "../engine/types.ts";
import { countedState, distances, ordinaryTriggers, planRebalance, rebalancePolicy, type PolicyState } from "../rebalance/policy.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import type { Journal, JournalAction } from "../state/journal.ts";
import type { EngineVenue } from "../cli/engine-venue.ts";
import { lastSeq } from "./daemon.ts";
import { applyThresholdProfile, readThresholdBytes, thresholdProfileSchema } from "./thresholds.ts";

const seconds = z.number().finite().int();
const direction = z.enum(["toHyperCore", "fromHyperCore"]);
const ordinaryCause = z.enum(["perp", "lending", "leverage"]);
const stageSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  profile: thresholdProfileSchema.omit({ version: true, market: true }),
  onRiskPreemption: z.literal("record-and-continue").optional(),
  expect: z.strictObject({ resize: z.enum(["shrink", "grow"]), cause: ordinaryCause, bridge: direction.optional() }),
}).refine(s => !s.onRiskPreemption || (s.expect.cause === "leverage" && s.expect.resize === "grow"),
  "risk preemption is only supported for leverage growth");
export const thresholdSequenceSchema = z.strictObject({
  version: z.literal(1), market: z.string().min(1),
  initialWaitSeconds: seconds.min(0).max(600), settleSeconds: seconds.min(1).max(600),
  gapSeconds: seconds.min(1).max(3600), stageTimeoutSeconds: seconds.min(10).max(3600),
  stages: z.array(stageSchema).min(2).max(16),
}).superRefine((v, c) => {
  if (new Set(v.stages.map(s => s.name)).size !== v.stages.length) c.addIssue({ code: "custom", message: "stage names must be unique" });
  if (v.settleSeconds >= v.stageTimeoutSeconds) c.addIssue({ code: "custom", message: "settling must fit inside a stage timeout" });
});
export type ThresholdSequence = z.infer<typeof thresholdSequenceSchema>;
export interface SequenceDocument { sequence: ThresholdSequence; configs: Config[]; sha256: string; baseHash: string }

export function readThresholdSequence(path: string, base: Config, expectedSha256?: string): SequenceDocument {
  const bytes = readThresholdBytes(path), sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 !== undefined && sha256 !== expectedSha256) throw new Error("threshold sequence differs from its pinned SHA-256");
  let input: unknown;
  try { input = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("threshold sequence is not valid JSON"); }
  const parsed = thresholdSequenceSchema.safeParse(input);
  if (!parsed.success) throw new Error("invalid threshold sequence: check numeric profiles, timing bounds and unique stage names");
  const sequence = parsed.data;
  if (sequence.market !== base.strategy.market) throw new Error("threshold sequence market does not match strategy.market");
  const configs = sequence.stages.map(s => applyThresholdProfile(base, { version: 1, market: sequence.market, ...s.profile }));
  const baseHash = configHash(base), hashes = [baseHash, ...configs.map(configHash)];
  if (hashes.some((h, i) => i > 0 && h === hashes[i - 1])) throw new Error("each sequence stage must change the effective thresholds");
  if (hashes.at(-1) !== baseHash) throw new Error("threshold sequence must finish by restoring the base configuration");
  return { sequence, configs, sha256, baseHash };
}

const sizesSchema = z.strictObject({ collateral: z.number().finite().positive(), short: z.number().finite().positive() });
type Sizes = z.infer<typeof sizesSchema>;
const previewSchema = z.strictObject({
  growthOrder: growthOrderSchema.optional(),
  lending: z.number().finite(), lendingTrigger: z.number().finite(), perp: z.number().finite(), perpTrigger: z.number().finite(),
  leverage: z.number().finite(), leverageTrigger: z.number().finite(), ordinaryWinner: ordinaryCause.nullable(), fired: z.array(ordinaryCause).max(3),
});
/** The upcoming profile uses the same coin's maintenance margin and LLTV as the current venue. */
export function previewOrdinaryTriggers(config: Config, current: Targets, reading: PolicyState) {
  const t = deriveTargets(config.rebalance, current.lltv, 1 / (2 * current.maintenanceMargin));
  const d = distances(reading, t);
  const { leverage, leverageTrigger, fired } = ordinaryTriggers(countedState(reading, config.capital.maxEquityUsd), d, t);
  const growthOrder = planRebalance(reading, rebalancePolicy(config, t)).growthOrder;
  return { ...(growthOrder && { growthOrder }), ...d, lendingTrigger: t.lending.trigger, perpTrigger: t.perp.trigger, leverage, leverageTrigger, ordinaryWinner: fired[0] ?? null, fired };
}
const evidenceSchema = z.strictObject({ preemptedBy: z.enum(["lending", "perp"]).optional(), episodes: z.array(z.string()).max(100), bridges: z.array(z.string()).max(100) });
export type SequenceEvidence = z.infer<typeof evidenceSchema>;
const settlementSchema = z.strictObject({ withinOrdinaryBands: z.boolean(), residualCause: ordinaryCause.optional() });
const resultSchema = z.strictObject({ preview: previewSchema.optional(), index: z.number().int().nonnegative(), name: z.string(), requestedAtMs: z.number().int(), appliedAtMs: z.number().int(), settledAtMs: z.number().int(), before: sizesSchema, after: sizesSchema, evidence: evidenceSchema, settlement: settlementSchema.optional() });
const stateSchema = z.strictObject({
  version: z.literal(1), binding: z.string(), phase: z.enum(["waiting", "requested", "active", "gap", "complete", "failed"]),
  index: z.number().int().min(0).max(15), appliedIndex: z.number().int().min(-1).max(15), changedAtMs: z.number().int(),
  deadlineMs: z.number().int().nullable(), requestedAtMs: z.number().int().nullable(), appliedAtMs: z.number().int().nullable(),
  // Optional evidence fields keep checkpoints from earlier binaries restartable.
  stageAudit: z.strictObject({ sequenceSha256: z.string(), name: z.string(), configHash: z.string(), expectedCause: ordinaryCause }).optional(),
  observerProcessRunId: z.string().optional(),
  preview: previewSchema.optional(), floor: z.number().int().nonnegative(), before: sizesSchema.nullable(), results: z.array(resultSchema).max(16), failure: z.string().nullable(),
});
type SequenceState = z.infer<typeof stateSchema>;
export interface SequenceObservation { configHash: string; sizes: Sizes; evidence?: SequenceEvidence; settlement?: z.infer<typeof settlementSchema>; preview?: z.infer<typeof previewSchema> }

/** Journal-owned cursor. Requested profiles never replace the last applied configuration during crash recovery. */
export class ThresholdSequenceController {
  private readonly id: string;
  private readonly binding: string;
  private state?: SequenceState;
  private quietSince?: number;
  private deadlineMono?: number;
  private lastUtc: number;
  constructor(readonly journal: Journal, readonly path: string, readonly base: Config, readonly document: SequenceDocument,
    private readonly event: (event: string, data: Record<string, unknown>) => void = () => {},
    private readonly clock = { utc: () => Date.now(), mono: () => performance.now() }) {
    this.id = `threshold-sequence-${configHash(resolve(path))}`;
    this.binding = configHash({ sha256: document.sha256, base: document.baseHash });
    this.lastUtc = this.clock.utc();
    const prior = journal.action(this.id);
    if (prior) {
      if (prior.kind !== "threshold-sequence") throw new Error("invalid sequence checkpoint kind");
      this.state = stateSchema.parse(prior.steps.at(-1)?.data);
      if (this.state.binding !== this.binding) throw new Error("threshold sequence or baseline differs from its restart checkpoint");
      if (this.state.index >= document.configs.length || this.state.appliedIndex >= document.configs.length || this.state.results.length > document.configs.length)
        throw new Error("invalid sequence checkpoint index");
      this.validate(this.state);
      if (this.lastUtc < this.state.changedAtMs) throw new Error("threshold sequence clock precedes its checkpoint");
      if (this.state.deadlineMs !== null) this.deadlineMono = this.clock.mono() + Math.max(0, this.state.deadlineMs - this.lastUtc);
    }
  }
  get config(): Config { return this.state && this.state.appliedIndex >= 0 ? this.document.configs[this.state.appliedIndex]! : this.base; }
  get reloadConfig(): Config { return this.state?.phase === "requested" ? this.document.configs[this.state.index]! : this.config; }
  get upcomingConfig(): Config | undefined {
    return this.state?.phase === "waiting" || this.state?.phase === "gap" ? this.document.configs[this.state.index] : undefined;
  }
  get requested(): boolean { return this.state?.phase === "requested"; }
  get complete(): boolean { return this.state?.phase === "complete"; }
  get stage() { return this.document.sequence.stages[this.state?.index ?? 0]!; }
  get floor(): number { return this.state?.floor ?? 0; }
  get active(): boolean { return this.state?.phase === "active"; }

  start(): void {
    if (!this.state) {
      const now = this.clock.utc(), timeout = (this.document.sequence.initialWaitSeconds + this.document.sequence.stageTimeoutSeconds) * 1000;
      this.save({ version: 1, binding: this.binding, phase: "waiting", index: 0, appliedIndex: -1, changedAtMs: now,
        deadlineMs: now + timeout, requestedAtMs: null, appliedAtMs: null, floor: 0, before: null, results: [], failure: null }, "started");
      this.deadlineMono = this.clock.mono() + timeout;
    }
    this.check();
  }
  /** Also checked by tickFinished: engine read failures do not bypass the timeout. */
  check(): void {
    if (!this.state) throw new Error("threshold sequence has not started");
    if (this.state.phase === "failed") throw new Error(`threshold sequence stopped: ${this.state.failure}`);
    const now = this.clock.utc();
    if (now < this.lastUtc) this.fail("clock-regression");
    this.lastUtc = now;
    if (this.state.deadlineMs !== null && (now >= this.state.deadlineMs || this.clock.mono() >= this.deadlineMono!)) this.fail("stage-timeout");
  }
  beforeTick(hash: string): void {
    this.check();
    if (this.requested && hash === configHash(this.reloadConfig)) {
      this.save({ ...this.state!, phase: "active", appliedIndex: this.state!.index, appliedAtMs: this.clock.utc() }, "applied");
      this.quietSince = undefined;
    }
    if (hash !== configHash(this.config)) this.fail("unexpected-running-configuration");
  }
  /** A null observation breaks continuity. Gaps never reuse earlier health or shorten after a restart. */
  observe(observation: SequenceObservation | null): boolean {
    this.check();
    if (this.complete) return false;
    if (!observation || observation.configHash !== configHash(this.config) || !sizesSchema.safeParse(observation.sizes).success) {
      this.quietSince = undefined; return this.requested;
    }
    const s = this.state!, seq = this.document.sequence;
    if (s.phase === "requested") return true;
    if (s.phase === "active") {
      const sign = this.stage.expect.resize === "grow" ? 1 : -1;
      if (!observation.evidence || sign * (observation.sizes.collateral - s.before!.collateral) <= 1e-10 || sign * (observation.sizes.short - s.before!.short) <= 1e-10) {
        this.quietSince = undefined; return false;
      }
    }
    this.quietSince ??= this.clock.mono();
    const seconds = s.phase === "waiting" ? Math.max(seq.initialWaitSeconds, seq.settleSeconds) : s.phase === "gap" ? seq.gapSeconds : seq.settleSeconds;
    if (this.clock.mono() - this.quietSince < seconds * 1000) return false;
    this.quietSince = undefined;
    if (s.phase === "active") {
      const result = { index: s.index, name: this.stage.name, requestedAtMs: s.requestedAtMs!, appliedAtMs: s.appliedAtMs!, settledAtMs: this.clock.utc(),
        preview: s.preview, before: s.before!, after: observation.sizes, evidence: observation.evidence!, settlement: observation.settlement };
      const results = [...s.results, result], done = results.length === seq.stages.length;
      this.save({ ...s, results, phase: done ? "complete" : "gap", index: done ? s.index : s.index + 1,
        deadlineMs: null, preview: undefined, stageAudit: undefined, before: null, floor: 0, requestedAtMs: null, appliedAtMs: null }, done ? "complete" : "settled");
      this.deadlineMono = undefined;
      return false;
    }
    const now = this.clock.utc(), timeout = seq.stageTimeoutSeconds * 1000;
    this.save({ ...s, phase: "requested", preview: observation.preview, floor: lastSeq(this.journal), before: observation.sizes,
      requestedAtMs: now, appliedAtMs: null, deadlineMs: now + timeout,
      stageAudit: { sequenceSha256: this.document.sha256, name: this.stage.name,
        configHash: configHash(this.document.configs[s.index]), expectedCause: this.stage.expect.cause } }, "requested");
    this.deadlineMono = this.clock.mono() + timeout;
    return true;
  }
  fail(reason: string): never {
    if (this.state && this.state.phase !== "failed") this.save({ ...this.state, phase: "failed", failure: reason, deadlineMs: null }, "failed");
    throw new Error(`threshold sequence stopped: ${reason}`);
  }
  finish() {
    if (this.state && !this.complete && this.state.phase !== "failed") this.save({ ...this.state, phase: "failed", failure: "incomplete-stop", deadlineMs: null }, "failed");
    return this.summary();
  }
  summary() {
    const stages = this.state?.results ?? [];
    const retryStages = stages.filter(s => s.evidence.preemptedBy).map(s => s.name);
    return { kind: "lfa-threshold-sequence-summary.v1", sequenceSha256: this.document.sha256,
      status: this.complete ? (retryStages.length ? "coverage-incomplete" : "complete") : "incomplete",
      ...(this.state?.phase === "failed" && this.state.requestedAtMs !== null && { failedStageCheckpointId: this.id }),
      processedStages: stages.length, completedStages: stages.length - retryStages.length, retryStages,
      totalStages: this.document.sequence.stages.length, failure: this.state?.failure ?? null,
      activeStage: this.complete ? null : this.stage.name, activeStageRequested: this.state?.requestedAtMs != null, stages };
  }
  private save(next: SequenceState, event: string): void {
    // Clock regression must still be able to durably stop a sequence whose earlier results have later timestamps.
    const observedUtcMs = this.clock.utc();
    const value = stateSchema.parse({ ...next, observerProcessRunId: telemetryProcessRunId, changedAtMs: next.phase === "failed" ? Math.max(next.changedAtMs, observedUtcMs) : observedUtcMs });
    this.validate(value);
    this.journal.append(this.id, "threshold-sequence", "checkpoint", value);
    this.state = value;
    this.event(event, { kind: "lfa-threshold-sequence-event.v1", event, index: event === "settled" ? value.results.at(-1)!.index : value.index,
      stage: event === "settled" ? value.results.at(-1)!.name : this.stage.name, phase: value.phase, sequenceSha256: this.document.sha256,
      processedStages: value.results.length, completedStages: value.results.filter(r => !r.evidence.preemptedBy).length,
      ...(value.results.at(-1)?.evidence.preemptedBy && (event === "settled" || event === "complete") && { preemptedBy: value.results.at(-1)!.evidence.preemptedBy }),
      ...(event === "requested" && value.preview && { preview: value.preview }), utc: new Date(value.changedAtMs).toISOString(), observedUtcMs });
  }
  private validate(s: SequenceState): void {
    const n = this.document.sequence.stages.length;
    const bad = () => { throw new Error("inconsistent threshold sequence checkpoint"); };
    if (s.floor > lastSeq(this.journal) || s.appliedIndex > s.index || s.results.length > n) bad();
    for (const [i, r] of s.results.entries()) {
      const stage = this.document.sequence.stages[i]!, sign = stage.expect.resize === "grow" ? 1 : -1;
      if ((r.evidence.preemptedBy && !stage.onRiskPreemption) || r.index !== i || r.name !== stage.name || r.requestedAtMs > r.appliedAtMs || r.appliedAtMs > r.settledAtMs || r.settledAtMs > s.changedAtMs ||
          (i > 0 && r.requestedAtMs < s.results[i - 1]!.settledAtMs) || !r.evidence.episodes.length ||
          (stage.expect.bridge && !r.evidence.bridges.length) || sign * (r.after.collateral - r.before.collateral) <= 1e-10 || sign * (r.after.short - r.before.short) <= 1e-10) bad();
    }
    if (s.phase === "failed") { if (!s.failure || s.deadlineMs !== null) bad(); return; }
    if (s.failure !== null || s.index !== (s.phase === "complete" ? n - 1 : s.results.length)) bad();
    if (s.phase === "waiting") {
      if (s.index !== 0 || s.appliedIndex !== -1 || s.deadlineMs === null || s.before !== null || s.requestedAtMs !== null || s.appliedAtMs !== null) bad();
    } else if (s.phase === "requested" || s.phase === "active") {
      if (!s.before || s.requestedAtMs === null || s.requestedAtMs > s.changedAtMs || s.deadlineMs === null || s.deadlineMs <= s.requestedAtMs ||
          s.appliedIndex !== s.index - (s.phase === "requested" ? 1 : 0) ||
          (s.phase === "requested" ? s.appliedAtMs !== null : s.appliedAtMs === null || s.appliedAtMs < s.requestedAtMs || s.appliedAtMs > s.changedAtMs)) bad();
    } else if (s.deadlineMs !== null || s.before !== null || s.requestedAtMs !== null || s.appliedAtMs !== null ||
        s.appliedIndex !== s.results.length - 1 || (s.phase === "gap" && (s.results.length === 0 || s.results.length === n)) ||
        (s.phase === "complete" && s.results.length !== n)) bad();
  }
}

/** Only the stage's own completed recentre episodes and their specific bridge IDs qualify. */
export function sequenceEvidence(sequence: ThresholdSequenceController, v: Pick<EngineVenue, "journal" | "configHash" | "market" | "mode">): SequenceEvidence | undefined {
  const episodes = new EpisodeLog(v.journal), actions = v.journal.actions();
  // A failed transfer drops out of inFlight even when the source already debited. Another arrived bridge
  // must not hide it. Inspect this stage's chain/route inventory even if no episode ever recorded a done step.
  for (const action of actions) {
    if (action.kind !== "bridge" || action.step !== "failed" || action.steps[0]!.seq <= sequence.floor ||
        !transferOf(action, v.market.chain, bridgeRouteFor(v.mode))) continue;
    const transfer = transferFromJournal(action);
    if (transfer.sourceMoved || transfer.sourceTx) sequence.fail("stage-transfer-failed-after-source");
  }
  const candidates = actions.filter(a => a.kind === "episode" && a.steps[0]!.seq > sequence.floor).map(a => ({ a, ep: episodes.load(a.id) }));
  for (const { ep } of candidates) if (ep.end && ep.end !== "completed") sequence.fail("stage-episode-aborted");
  const expected = sequence.stage.expect.cause;
  function evidenceFor(cause: z.infer<typeof ordinaryCause>): SequenceEvidence | undefined {
    const preempted = cause !== expected;
    const matched: string[] = [], bridges = new Set<string>();
    const ordinary = (a: JournalAction, kind: "recentre" | "arrival") => episodes.entries(a.id).every(e =>
      e.phase !== "recovery" && (!preempted || e.phase !== "settled" || e.data.by === "engine") && ((e.phase !== "planned" && e.phase !== "replanned") ||
        (e.data.plan.kind === kind && (kind === "arrival" || e.data.plan.cause === cause))));
    const roots = candidates.filter(({ a, ep }) => ep.configHash === v.configHash && ep.plan.kind === "recentre" && ep.planKind === "recentre" &&
      ep.plan.cause === cause && ep.end === "completed" && ordinary(a, "recentre"));
    if (!roots.length) return;
    for (const { ep } of roots) for (const step of ep.steps) {
      const id = step.done?.transferId;
      if (!id || !step.settled.some(s => s.status === "applied" && s.by === "engine" && s.transferId === id && step.intents[s.intent]?.target.kind === "bridge")) continue;
      const a = v.journal.action(id);
      if (!a || a.kind !== "bridge" || a.steps[0]!.seq <= sequence.floor || !transferOf(a, v.market.chain, bridgeRouteFor(v.mode))) continue;
      if (transferFromJournal(a).status === "arrived") bridges.add(id);
    }
    const linked = candidates.filter(({ a, ep }) => {
      if (ep.configHash !== v.configHash || ep.plan.kind !== "arrival" || ep.planKind !== "arrival" || ep.end !== "completed" || !ordinary(a, "arrival")) return false;
      // Replay precisely the journal prefix the engine saw before planning this arrival. Do not borrow future state.
      const prefix: Pick<Journal, "actions"> = { actions: kind => actions.flatMap(x => {
        if (kind && x.kind !== kind) return [];
        const steps = x.steps.filter(e => e.seq < a.steps[0]!.seq), first = steps[0], last = steps.at(-1);
        return !first || !last ? [] : [{ id: x.id, kind: x.kind, steps, step: last.step, done: last.final === true,
          data: Object.assign({}, ...steps.map(e => e.data)), startedAt: first.at, updatedAt: last.at }];
      }) };
      const arrival = pendingArrival(prefix);
      return arrival !== undefined && bridges.has(arrival.id);
    });
    let long = false, short = false;
    for (const { ep } of [...roots, ...linked]) {
      matched.push(ep.id);
      for (const step of ep.steps) {
        if (!step.done) continue;
        const applied = step.settled.filter(x => x.status === "applied" && x.by === "engine").map(x => step.intents[x.intent]!);
        long ||= applied.some(i => i.target.kind === "resizeLong" && i.key.kind === "baseTx");
        short ||= applied.some(i => i.target.kind === "resizeShort" && i.key.kind === "hlOrder" && (!preempted || (i.key.side === "sell" && !i.key.reduceOnly)));
      }
    }
    const expectedBridge = !sequence.stage.expect.bridge || [...bridges].some(id => transferFromJournal(v.journal.action(id)!).direction === sequence.stage.expect.bridge);
    if (preempted && (matched.length !== candidates.length || [...bridges].some(id =>
      transferFromJournal(v.journal.action(id)!).direction !== sequence.stage.expect.bridge) ||
      actions.some(a => a.kind === "bridge" && a.steps[0]!.seq > sequence.floor && !bridges.has(a.id)))) return;
    if (!long || !short || !expectedBridge) return;
    const evidence: SequenceEvidence = { episodes: matched, bridges: [...bridges] };
    if (preempted && cause !== "leverage") evidence.preemptedBy = cause;
    return evidence;
  }
  const requested = evidenceFor(expected);
  if (requested || !sequence.stage.onRiskPreemption) return requested;
  return evidenceFor("lending") ?? evidenceFor("perp");
}

/** Shared by the actual daemon and the fork test: always acquire a new two-venue reading before advancing. */
export async function advanceThresholdSequence(sequence: ThresholdSequenceController, outcome: { result: TickResult | null }, v: EngineVenue): Promise<boolean> {
  sequence.check();
  if (sequence.complete) return false;
  const r = outcome.result;
  if (r?.status === "halted" && !r.unread) sequence.fail("engine-halted");
  if (sequence.active) sequenceEvidence(sequence, v); // Aborted episodes are terminal even when the tick is not idle.
  if (!r || r.status !== "idle" || !r.safe.safe || r.open.length || new EpisodeLog(v.journal).openIds().length || v.bridge.inFlight().length)
    return sequence.observe(null);
  let snapshot;
  try { snapshot = await v.readRaw({ staged: NO_STAGED, goal: { kind: "run" } }); }
  catch { return sequence.observe(null); }
  if (snapshot.down.base || snapshot.down.hl || snapshot.inFlight.length || v.bridge.inFlight().length || new EpisodeLog(v.journal).openIds().length ||
      !isSafe(snapshot.policy, v.targets, v.config.monitor.maxNetDeltaRatio, []).safe)
    return sequence.observe(null);
  const plan = planGoal({ kind: "run" }, { config: v.config, targets: v.targets, policy: v.policy, snap: snapshot }, NO_STAGED,
    () => new EpisodeLog(v.journal).newestFirst(), { arrival: pendingArrival(v.journal) })!;
  // An ordinary risk or leverage trigger can persist after both legs settle when every corrective action is below its floor.
  const residualCause = plan.kind === "recentre" && (plan.cause === "lending" || plan.cause === "perp" || plan.cause === "leverage") ? plan.cause : undefined;
  if (plan.steps.length || (plan.kind !== "none" && !residualCause)) return sequence.observe(null);
  const d = distances(snapshot.policy, v.targets);
  const settlement = { withinOrdinaryBands: d.lending >= v.targets.lending.trigger && d.perp >= v.targets.perp.trigger, residualCause };
  const upcoming = sequence.upcomingConfig;
  // Only a finite fresh read can provide a prospective detector snapshot for the next reload.
  const preview = upcoming && previewSchema.safeParse(previewOrdinaryTriggers(upcoming, v.targets, snapshot.policy));
  if (preview && !preview.success) return sequence.observe(null);
  return sequence.observe({ configHash: v.configHash, settlement, ...(preview && { preview: preview.data }), sizes: { collateral: snapshot.policy.collateral, short: snapshot.policy.short },
    ...(sequence.active && { evidence: sequenceEvidence(sequence, v) }) });
}
