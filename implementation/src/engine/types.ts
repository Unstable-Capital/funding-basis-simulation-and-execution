/**
 * The engine contract (SERVICE-PLAN.md decision 5), frozen in R0c so that P5b (execution primitives), P5c (resize
 * API), P5d (engine), P6b, P7b and P8a can be built in parallel against it without editing this file.
 *
 * - Types, schemas and constants here are final; journal entries of kind "episode" must pass episodeEntrySchema.
 * - A throwing stub marks each function a later phase implements. The phase writes it in its own module with the
 *   type given here (`satisfies typeof <stub>`), and the merge that lands it deletes the stub.
 * - Existing types are reused, not copied: the policy's Step and Plan, the bridge's Transfer, the executor's plans,
 *   PerpTrader, Journal. Compile-time checks fail if the policy's Step or Plan drift from the schemas journaled here.
 */
import { createHash } from "node:crypto";
import { keccak256, stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import type { Direction, Transfer } from "../bridge/types.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import type { ClosePlan, OpenPlan } from "../executor/executor.ts";
import { toJson, type Logger } from "../log/logger.ts";
import type { PositionSnapshot } from "../markets/types.ts";
import type { Alerter } from "../monitor/alerts.ts";
import type { Fill, PerpOrder, PerpTrader } from "../perp/venue.ts";
import type { Plan, Policy, PolicyState, Step } from "../rebalance/policy.ts";
import type { StartBalances } from "../startup/plan.ts";
import type { Journal, JournalEntry } from "../state/journal.ts";
import type { Targets } from "../strategy/targets.ts";
import type { SwapQuote, SwapSettings } from "../swap/aggregator.ts";

type Phase = "P5b" | "P5c" | "P5d";
function stub<F extends (...args: never[]) => unknown>(phase: Phase, name: string): F {
  return (() => {
    throw new Error(`not implemented: ${phase} (${name})`);
  }) as unknown as F;
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

const hex = (bytes?: number) =>
  z.custom<Hex>(
    (v) => typeof v === "string" && (bytes === undefined ? /^0x(?:[0-9a-fA-F]{2})*$/ : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`)).test(v),
    bytes === undefined ? "expected 0x-prefixed hex bytes" : `expected ${bytes} bytes of 0x-prefixed hex`,
  );
const amount = z.number().min(0);
const count = z.number().int().min(0);
const epochMs = z.number().int().positive();
const direction = z.enum(["toHyperCore", "fromHyperCore"]);

// ── Goals ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** image(x), acceptance only: the USD state a price `drop` would leave at the triggers, or `freeMargin` USD of isolated margin moved to free. */
export const imageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("drop"), fraction: z.number().gt(0).lt(1) }),
  z.strictObject({ kind: z.literal("freeMargin"), usd: z.number().positive() }),
]);
export type ImageSpec = z.infer<typeof imageSchema>;

/**
 * What a tick works towards. A rewind is a goal, not a replay of inverse steps.
 * run: planRebalance / planArrival · start: planStartup's sizing · local: run with transfers off (each venue moves
 * toward its target on its own cash, staged USDC repaid, released margin re-added) · flat: close both legs (Base close
 * confirmed, then the HL buy-back; `consolidate` then bridges HL's USDC to the chain) · emergency-only: invariants
 * only, no re-centre or relever · image: acceptance only, `lfa run` refuses it.
 */
export const goalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run") }),
  z.strictObject({ kind: z.literal("start") }),
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("flat"), consolidate: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("emergency-only") }),
  z.strictObject({ kind: z.literal("image"), image: imageSchema }),
]);
export type Goal = z.infer<typeof goalSchema>;

// ── Plans and leg state ────────────────────────────────────────────────────────────────────────────────────────

/** The policy's Step as journaled. Sizes (collateral, size) are targets; USD amounts are moved as given. */
export const stepSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("resizeLong"), collateral: amount }),
  z.strictObject({ kind: z.literal("borrow"), usd: amount }),
  z.strictObject({ kind: z.literal("repay"), usd: amount }),
  z.strictObject({ kind: z.literal("bridge"), direction, usd: amount }),
  z.strictObject({ kind: z.literal("resizeShort"), size: amount }),
  z.strictObject({ kind: z.literal("addMargin"), usd: amount }),
  z.strictObject({ kind: z.literal("removeMargin"), usd: amount }),
]);
type _StepIsJournaled = Assert<Same<z.infer<typeof stepSchema>, Step>>;

/** Where each step acts. One group runs its Base steps (each confirmed), then its HL steps, then its bridge sends. */
export const STEP_VENUE = {
  resizeLong: "base",
  borrow: "base",
  repay: "base",
  resizeShort: "hl",
  addMargin: "hl",
  removeMargin: "hl",
  bridge: "bridge",
} as const satisfies Record<Step["kind"], "base" | "hl" | "bridge">;
export type StepVenue = (typeof STEP_VENUE)[Step["kind"]];
export const STEP_KINDS = Object.keys(STEP_VENUE) as Step["kind"][];

/** An episode's plan: the policy's (run, local, emergency-only), or a goal's own (start, flat, image) of the same steps. */
export const episodePlanSchema = z.strictObject({
  kind: z.enum(["none", "emergency", "recentre", "arrival", "hedge", "start", "flat", "image"]),
  cause: z.enum(["lending", "perp", "both", "leverage", "hedge"]).optional(),
  steps: z.array(stepSchema),
  reason: z.string(),
});
export type EpisodePlan = z.infer<typeof episodePlanSchema>;
type _PolicyPlanKinds = Assert<Same<Exclude<EpisodePlan["kind"], "start" | "flat" | "image">, Plan["kind"]>>;
type _PolicyPlanIsJournaled = Assert<Same<Omit<EpisodePlan, "kind">, Omit<Plan, "kind">>>;

/** Leg quantities in the policy's units that a step reads before and expects after; absent fields are not checked. */
export const legStateSchema = z.strictObject({
  collateral: amount.optional(),
  debt: amount.optional(),
  short: amount.optional(),
  margin: z.number().optional(),
  freeMargin: amount.optional(),
  wallet: amount.optional(),
  perpLeverage: z.number().int().positive().optional(),
  /** The short's isolated margin without unrealized PnL (HL rawUsd): what a margin move changes, while `margin` moves with the mark. */
  rawMargin: z.number().optional(),
});
export type LegState = z.infer<typeof legStateSchema>;
type _LegFields = Assert<Same<Omit<LegState, "rawMargin">, Partial<Pick<PolicyState, "collateral" | "debt" | "short" | "margin" | "freeMargin" | "wallet" | "perpLeverage">>>>;

/**
 * USDC set aside for an episode's transfers: borrowed for a bridge (on the chain) or released for a withdrawal (on HL).
 * The policy's input excludes it, so it is never read as an arrival (policy.ts would repay it).
 */
export const stagedSchema = z.strictObject({ chainUsd: amount, hlUsd: amount });
export type Staged = z.infer<typeof stagedSchema>;

/** The prices a step's result was read at; acceptance evaluates A1, A2 and A4 at the episode's final step's. */
export const priceStampSchema = z.strictObject({ oracle: z.number().positive(), block: count, mark: z.number().positive(), ts: epochMs });
export type PriceStamp = z.infer<typeof priceStampSchema>;

// ── Action keys: journaled and fsynced before the action, settled by on resume ───────────────────────────────────

/** A signed Hyperliquid /exchange request. Re-submitted only before `expiresAfter`; HL refuses a used nonce, so it applies once. */
export const signedHlActionSchema = z.strictObject({
  action: z.record(z.string(), z.unknown()),
  nonce: epochMs,
  expiresAfter: epochMs,
  signature: z.strictObject({ r: hex(32), s: hex(32), v: z.number().int() }),
});
export type SignedHlAction = z.infer<typeof signedHlActionSchema>;

export const actionKeySchema = z.discriminatedUnion("kind", [
  /**
   * A Base tx (TxLane; the bridge shares its nonce allocator). Settled by the receipt for `hash`: before `deadline` the
   * same `raw` bytes are rebroadcast; past it a 0-value self-send at `nonce` cancels it (its own key, `cancelOf` set),
   * and whichever mines settles both. No fee bump, no re-quote.
   */
  z.strictObject({ kind: z.literal("baseTx"), nonce: count, raw: hex(), hash: hex(32), deadline: epochMs, cancelOf: hex(32).optional() }),
  /** An HL IOC order, cloid = cloidFor(…). orderStatus(cloid): unknownOid before `expiresAfter` means wait, after it never placed. */
  z.strictObject({ kind: z.literal("hlOrder"), cloid: hex(16), expiresAfter: epochMs, side: z.enum(["buy", "sell"]), size: z.string().min(1), reduceOnly: z.boolean() }),
  /** An isolated-margin move of `usd` (< 0 removes). Past expiry, rawMargin is compared with pre.rawMargin (+ usd); ambiguous → L5. */
  z.strictObject({ kind: z.literal("hlMargin"), signed: signedHlActionSchema, usd: z.number(), pre: z.strictObject({ rawMargin: z.number() }) }),
  /** A leverage setting, settled like a margin move against the setting it found. */
  z.strictObject({ kind: z.literal("hlLeverage"), signed: signedHlActionSchema, leverage: z.number().int().positive(), pre: z.strictObject({ leverage: z.number().int().positive() }) }),
  /** A transfer: the bridge journals it; bridgeOnce(stepKey) adopts one started after this intent, and TransferInFlightError means wait. */
  z.strictObject({ kind: z.literal("bridge"), stepKey: z.string().min(1), direction, usd: z.number().positive() }),
]);
export type ActionKey = z.infer<typeof actionKeySchema>;

/** A step's key across its attempts (bridgeOnce, the TxLane): `<episode>:<step>`. */
export const stepKey = (episode: string, step: number) => `${episode}:${step}`;

/** HL client order id of one attempt, keccak(episode, step, attempt)[0:16]: a resume finds the order by it. */
export const cloidFor = (episode: string, step: number, attempt: number): Hex => keccak256(stringToHex(`${episode}:${step}:${attempt}`)).slice(0, 34) as Hex;

// ── Failures and the recovery ladder ─────────────────────────────────────────────────────────────────────────────

/**
 * Why an attempt failed, which picks the rung. transient (nothing happened), refused (quote, venue or bridge refusal,
 * simulated revert), reverted (mined, atomic) → L0 · partial (filled short of the target) → remainder, then L2 · stale
 * (compare-and-set mismatch, did not act), diverged (the previous step's expectedPost not met), infeasible → L1 ·
 * unknown (outcome unknown) → emergency-only, then L5.
 */
export const FAILURE_CLASSES = ["transient", "refused", "reverted", "partial", "stale", "diverged", "infeasible", "unknown"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** L0 retry · L1 re-plan · L2 hedge restore (partial rewind) · L3 local (partial rewind) · L4 flat (full rewind) · L5 halt. */
export const RECOVERY_LEVELS = ["L0", "L1", "L2", "L3", "L4", "L5"] as const;
export type RecoveryLevel = (typeof RECOVERY_LEVELS)[number];

// ── Fault injection (drills) ─────────────────────────────────────────────────────────────────────────────────────

/** Where an action can be hit: quote, intent journaled, the external call, its return, the result confirmed. */
export const FAULT_PHASES = ["quote", "intent", "send", "sent", "confirmed"] as const;
export type FaultPhase = (typeof FAULT_PHASES)[number];
export type FaultPoint = `${"before" | "after"}:${Step["kind"]}.${FaultPhase}`;
const FAULT_POINT = new RegExp(`^(?:before|after):(?:${STEP_KINDS.join("|")})\\.(?:${FAULT_PHASES.join("|")})$`);
export const faultPointSchema = z.custom<FaultPoint>((v) => typeof v === "string" && FAULT_POINT.test(v), "expected before|after:<step kind>.<phase>");

/**
 * throw: an unexpected error · kill: SIGKILL (sim-world: a simulated crash) · reject: the venue's refusal, nothing
 * sent · minOutBump: a minOut above the quote, so the swap reverts on-chain.
 */
export const FAULT_KINDS = ["throw", "kill", "reject", "minOutBump"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];
const UNTIL = ["recovery", ...RECOVERY_LEVELS] as const;

/** One armed fault: fires `times` times (default 1), or a reject keeps firing `until` the engine reaches that rung ("recovery": past L0). */
export const faultSpecSchema = z
  .strictObject({ kind: z.enum(FAULT_KINDS), point: faultPointSchema, times: z.number().int().positive().optional(), until: z.enum(UNTIL).optional() })
  .refine((f) => f.until === undefined || (f.kind === "reject" && f.times === undefined), { path: ["until"], message: "only a reject, without times, waits until a recovery point" });
export type FaultSpec = z.infer<typeof faultSpecSchema>;

/** The hooks the actions call at every point (P5b, exec/faults.ts). */
export interface Faults {
  readonly armed: boolean;
  /** The fault armed at `point`, consumed as it fires; the caller applies it. */
  at(point: FaultPoint): FaultKind | undefined;
  /** The engine escalated to `level`: disarms the `reject until` faults waiting for it. */
  reached(level: RecoveryLevel): void;
  /** The stage deadline passed: disarms every `reject until`. */
  expire(): void;
}

/** What runs whenever faults are not armed: nothing ever fires. */
export const NO_FAULTS: Faults = Object.freeze({ armed: false, at: () => undefined, reached: () => {}, expire: () => {} });

/** Faults arm only with both LFA_FAULTS and --drill, so neither alone (a stray env var, a flag) can inject one; `lfa run` refuses both. */
export const faultsArmed = (env: NodeJS.ProcessEnv, argv: readonly string[]) => Boolean(env.LFA_FAULTS) && argv.includes("--drill");

/**
 * LFA_FAULTS: comma-separated `<kind>@<point>[×<n>][ until:<recovery|L1…L5>]`; a bare step kind as the point means
 * `before:<kind>.send`. E.g. `reject@resizeShort until:recovery`, `minOutBump@resizeLong×1`, `kill@after:bridge.sent`.
 */
export const parseFaults = stub<(spec: string) => FaultSpec[]>("P5b", "parseFaults");

// ── Episode journal (kind "episode") ─────────────────────────────────────────────────────────────────────────────

export const EPISODE_KIND = "episode";
export const EPISODE_ENDS = ["completed", "aborted", "aborted:drill", "halted"] as const;
export type EpisodeEnd = (typeof EPISODE_ENDS)[number];
const STEP_PHASES = ["intent", "done", "failed"] as const;
type StepPhase = (typeof STEP_PHASES)[number];

/**
 * Each journal step's data. `step:<i>:<phase>` steps carry an episode-wide index i, never reused across re-plans: it
 * keys cloids and bridge steps. An episode ends with exactly one final step (EPISODE_ENDS), journaled `final`.
 */
export const EPISODE_DATA = {
  /** Fixes the intent: goal, plan and the effective config (overlay included) it runs under; `fingerprint` (of the plan) feeds the no-progress guard. */
  planned: z.strictObject({
    goal: goalSchema,
    fingerprint: z.string().min(1),
    plan: episodePlanSchema,
    config: z.record(z.string(), z.unknown()),
    configHash: z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest"),
    staged: stagedSchema,
  }),
  /** Before each external action of step i, once per key (each attempt, each tx). The amount was derived from `pre`, read fresh. */
  intent: z.strictObject({ target: stepSchema, attempt: count, pre: legStateSchema, expectedPost: legStateSchema, key: actionKeySchema }),
  done: z.strictObject({ observed: legStateSchema, prices: priceStampSchema, costUsd: z.number(), staged: stagedSchema.optional(), transferId: z.string().optional() }),
  failed: z.strictObject({ class: z.enum(FAILURE_CLASSES), attempt: count, error: z.string() }),
  /** Only on divergence, a new emergency or an infeasible step; `count` ≤ engine.maxReplans. */
  replanned: z.strictObject({ plan: episodePlanSchema, fingerprint: z.string().min(1), count: z.number().int().positive(), reason: z.string(), staged: stagedSchema }),
  /** A rung taken: `step` the failed step, `goal` the goal L3 (local) or L4 (flat) switches to. */
  recovery: z.strictObject({ level: z.enum(RECOVERY_LEVELS), reason: z.string(), step: count.optional(), goal: goalSchema.optional() }),
  completed: z.strictObject({ costUsd: z.number() }),
  /** `next`: the goal it hands over to, e.g. local after a config-hash mismatch. */
  aborted: z.strictObject({ reason: z.string(), costUsd: z.number(), next: goalSchema.optional() }),
  /** Aborted at an armed fault point: not counted by the breakers. */
  "aborted:drill": z.strictObject({ reason: z.string(), costUsd: z.number(), point: faultPointSchema }),
  /** L5: the exact `lfa resolve` commands the critical alert carries. */
  halted: z.strictObject({ reason: z.string(), costUsd: z.number(), resolve: z.array(z.string()) }),
} as const;
export type EpisodePhase = keyof typeof EPISODE_DATA;
export type EpisodeData<P extends EpisodePhase> = z.infer<(typeof EPISODE_DATA)[P]>;
export type Planned = EpisodeData<"planned">;
export type StepIntent = EpisodeData<"intent">;
export type StepDone = EpisodeData<"done">;
export type StepFailed = EpisodeData<"failed">;
export type Replanned = EpisodeData<"replanned">;
export type Recovery = EpisodeData<"recovery">;

/** The journal step name of a phase: `step:<i>:<phase>` for a step's phases, the phase itself otherwise. */
export function episodeStep(phase: StepPhase, index: number): string;
export function episodeStep(phase: Exclude<EpisodePhase, StepPhase>): string;
export function episodeStep(phase: EpisodePhase, index?: number): string {
  const isStep = (STEP_PHASES as readonly string[]).includes(phase);
  if (isStep !== (index !== undefined) || (index !== undefined && !(Number.isInteger(index) && index >= 0))) throw new Error(`episode step "${phase}" with index ${index}`);
  return isStep ? `step:${index}:${phase}` : phase;
}

export function parseEpisodeStep(step: string): { phase: EpisodePhase; index?: number } | undefined {
  const m = /^step:(0|[1-9]\d*):(intent|done|failed)$/.exec(step);
  if (m) return { phase: m[2] as StepPhase, index: Number(m[1]) };
  return Object.hasOwn(EPISODE_DATA, step) && !(STEP_PHASES as readonly string[]).includes(step) ? { phase: step as EpisodePhase } : undefined;
}

/** A journal entry of kind "episode", its step name split into `phase` (and `index`) and its data typed. */
export type EpisodeEntry = {
  [P in EpisodePhase]: Omit<JournalEntry, "kind" | "data"> & { kind: typeof EPISODE_KIND; phase: P; data: EpisodeData<P> } & (P extends StepPhase ? { index: number } : {});
}[EpisodePhase];

/** Validates a JournalEntry (as Journal stores it) of kind "episode": the step name, `final` on exactly the ends, and the data. */
export const episodeEntrySchema = z
  .strictObject({
    seq: z.number().int().positive(),
    at: z.iso.datetime(),
    id: z.string().min(1),
    kind: z.literal(EPISODE_KIND),
    step: z.string(),
    final: z.literal(true).optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .transform((e, ctx): EpisodeEntry => {
    const name = parseEpisodeStep(e.step);
    if (!name) {
      ctx.addIssue({ code: "custom", path: ["step"], message: `"${e.step}" is not an episode step` });
      return z.NEVER;
    }
    const end = (EPISODE_ENDS as readonly string[]).includes(name.phase);
    if (end !== (e.final === true)) ctx.addIssue({ code: "custom", path: ["final"], message: `"${e.step}" ${end ? "ends the episode: final must be true" : "is not an end: final must be absent"}` });
    const data = EPISODE_DATA[name.phase].safeParse(e.data);
    if (!data.success) for (const i of data.error.issues) ctx.addIssue({ code: "custom", path: ["data", ...i.path], message: i.message });
    if (!data.success || end !== (e.final === true)) return z.NEVER;
    return { ...e, ...name, data: data.data } as EpisodeEntry;
  });

/** An episode folded from its entries. */
export interface Episode {
  id: string;
  goal: Goal;
  config: Record<string, unknown>;
  configHash: string;
  /** The last re-plan's, else the planned one. */
  plan: EpisodePlan;
  fingerprint: string;
  replans: number;
  staged: Staged;
  steps: { index: number; intents: StepIntent[]; failed: StepFailed[]; done?: StepDone }[];
  recoveries: Recovery[];
  costUsd: number;
  end?: EpisodeEnd;
}
export const foldEpisode = stub<(entries: EpisodeEntry[]) => Episode>("P5d", "foldEpisode");

/** sha256 of the effective config as canonical JSON (keys sorted): an open episode continues only under its own hash. */
export function configHash(config: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(toJson(sorted(config))).digest("hex");
}

// ── Execution primitives (P5b) ───────────────────────────────────────────────────────────────────────────────────

/** A trader whose actions carry keys (P5b: perp/hyperliquid.ts and perp/paper.ts). */
export interface KeyedPerpTrader extends PerpTrader {
  /** An IOC order with its cloid; HL refuses it after `expiresAfter`. Returns the fill (possibly partial); throws on a refusal. */
  placeOrder(o: PerpOrder, key: { cloid: Hex; expiresAfter: number; reduceOnly: boolean }): Promise<Fill>;
  /** What the order with `cloid` filled, or "unknownOid" when HL has no such order. */
  orderStatus(cloid: Hex): Promise<Fill | "unknownOid">;
  /** Signed, not sent: the payload is journaled first, then submitted (again only before it expires). */
  signIsolatedMargin(asset: number, usd: number, expiresAfter: number): Promise<SignedHlAction>;
  signLeverage(asset: number, leverage: number, expiresAfter: number): Promise<SignedHlAction>;
  submit(signed: SignedHlAction): Promise<void>;
  /** The coin's isolated margin without unrealized PnL (rawUsd). */
  rawMargin(coin: string): Promise<number>;
}

/** Paper Hyperliquid calls a fault applies to (default: all). */
export type PaperAction = "order" | "margin" | "leverage" | "withdraw";

/** Faults of the paper Hyperliquid (P5b, perp/paper.ts), driven by sim-world and unit tests. */
export interface PaperHyperliquidFaults {
  /** The next `n` calls are refused with HL's error text; nothing applies. */
  rejectNext(n: number, on?: PaperAction): void;
  /** Refuse until `until()` holds (a FaultPlan's recovery point). */
  rejectUntil(until: () => boolean, on?: PaperAction): void;
  /** The next order fills only `ratio` of its size, in whole lots. */
  partialFill(ratio: number): void;
  /** The next call applies, then fails as a lost response would. */
  timeoutAfterApply(on?: PaperAction): void;
  /** The next call fails as a lost response would, without applying. */
  timeoutBeforeApply(on?: PaperAction): void;
  /** While on, every call (reads included) fails as an unreachable API. */
  down(on: boolean): void;
}

/** Faults of the fake bridge (P5b, bridge/fake.ts). */
export interface FakeBridgeFaults {
  /** The next `times` (1) transfers fail: at "quote" or "send" refused, nothing moved; "afterBurn" debited, then held in flight with a CHECK MANUALLY note. */
  fail(stage: "quote" | "send" | "afterBurn", times?: number): void;
  /** The next transfer stays "sent" until clear(): a slow CCTP, which never escalates to a flatten. */
  stuck(): void;
  /** The next transfer arrives `ms` after its eta. */
  late(ms: number): void;
  clear(): void;
}

/**
 * Grows or shrinks the long through LeverageExecutor with no contract change (P5c, executor/executor.ts). ensureLong
 * reads the collateral Q fresh and moves it by |target − Q| for the policy's resizeLong target.
 */
export interface LongResizer {
  /** `open` with zero equity: flash-borrow `debt` loan base units (Δq × the market price), swap into ≥ minCollateral, supply, borrow `debt` back. */
  prepareGrow(p: LongResizeContext & { debt: bigint; check?: (minCollateral: bigint) => string[] }): Promise<OpenPlan>;
  /**
   * Sell `collateral` base units with flash = repayAssets = the quote's minOut, so all proceeds repay (prepareClose's
   * fraction returns about 25% to the wallet). A full close stays prepareClose(fraction 1).
   */
  prepareShrink(p: LongResizeContext & { position: Pick<PositionSnapshot, "collateral" | "debt">; collateral: bigint; check?: (q: SwapQuote) => string[] }): Promise<ClosePlan>;
}
export interface LongResizeContext {
  client: PublicClient;
  market: MarketConfig;
  executor: Address;
  user: Address;
  swap: SwapSettings;
}
export const longResizer: LongResizer = { prepareGrow: stub("P5c", "prepareGrow"), prepareShrink: stub("P5c", "prepareShrink") };

/** What one attempt of a step gets from the engine. */
export interface ActionContext {
  episode: string;
  step: number;
  /** 0, then one more per L0 retry or partial-fill remainder; each gets a fresh quote and a new key. */
  attempt: number;
  /** Compare-and-set: the action reads the venue first and acts only while it still shows this. */
  pre: LegState;
  /** An emergency: no gas cap, the urgent Base deadline and fee multiple. */
  urgent: boolean;
  /** Journal `step:<step>:intent` with this key, fsynced. Called before every external action, once per key. */
  record(key: ActionKey): void;
  faults: Faults;
}

/** A known outcome. An unknown one throws ActionError("unknown") with its key. */
export type ActionResult =
  | { kind: "done"; observed: LegState; prices: PriceStamp; costUsd: number; transferId?: string }
  /** Filled short of the target: the remainder is the next attempt. */
  | { kind: "partial"; observed: LegState; prices: PriceStamp; costUsd: number }
  /** The venue no longer showed ctx.pre: nothing was done. */
  | { kind: "stale"; observed: LegState };

export class ActionError extends Error {
  constructor(
    readonly failure: FailureClass,
    message: string,
    readonly key?: ActionKey,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Where a journaled key stands (resume). */
export type Settlement =
  /** Mined successfully (`block`: the receipt's, for pinned reads), filled (`fill`), applied, or the transfer sent. */
  | { status: "applied"; block?: number; fill?: Fill; transferId?: string }
  /** Never happened (cancelled, reverted, expired unplaced, refused): the step may run again with a new key. */
  | { status: "none"; reason: string }
  /** Inside its deadline or expiry (same bytes rebroadcast, same payload resubmitted), or a transfer in flight: wait. */
  | { status: "pending" }
  /** Cannot tell (HL unreachable, an ambiguous margin): emergency-only, then L5. */
  | { status: "unknown"; reason: string };

/** The journaled actions, one per step kind (P5b, exec/actions.ts). */
export interface Actions {
  /** resizeLong: the long to `collateral` tokens through the LongResizer. */
  ensureLong(target: { collateral: number }, ctx: ActionContext): Promise<ActionResult>;
  /** borrow / repay: the debt to `debt` loan tokens. */
  ensureDebt(target: { debt: number }, ctx: ActionContext): Promise<ActionResult>;
  /** resizeShort: IOC orders with cloids; surplus margin moved out, or the leverage setting raised, before growing. */
  ensureShort(target: { size: number }, ctx: ActionContext): Promise<ActionResult>;
  /** addMargin / removeMargin: the short's rawMargin to `rawMargin`; removals stop at the removal floor. */
  ensureMargin(target: { rawMargin: number }, ctx: ActionContext): Promise<ActionResult>;
  /** bridge: one transfer for stepKey(episode, step), adopting one started since its intent; never resent. Done once sent. */
  bridgeOnce(target: { direction: Direction; usd: number }, ctx: ActionContext): Promise<ActionResult>;
  settle(key: ActionKey): Promise<Settlement>;
}

/** One fresh reading (P5b, exec/snapshot.ts). */
export interface EngineSnapshot {
  /** The policy's input, staged USDC taken out of `wallet` and `freeMargin`. */
  policy: PolicyState;
  /** The raw venue reads: what `start` plans from (planStartup) and the low-ETH alert reads. */
  balances: StartBalances;
  rawMargin: number;
  staged: Staged;
  prices: PriceStamp;
  /** The hedge coin's lot (10^−szDecimals coins). */
  lot: number;
  baseFeeGwei: number;
  inFlight: Transfer[];
  /**
   * A venue that could not be read fresh, and why. Its fields are the last good reading: used only to let the other
   * venue act in its own emergency (HL down: Base acts only if d_L < emergency; Base down: HL only if d_P < emergency).
   */
  down: { base?: string; hl?: string };
}
export interface FreshOptions {
  /** Base reads at or after this block (our last receipt's), falling back across RPCs. */
  minBlock?: number;
  /** HL is polled until it shows this (our last action) for up to EXECUTION.hlReadAfterWriteMs, else ActionError("unknown"). */
  hlExpect?: LegState;
  staged: Staged;
}
export type ReadFresh = (o: FreshOptions) => Promise<EngineSnapshot>;

// ── Engine (P5d) ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Fixed rules of decision 5: what the keys, the tests and the acceptance assertions assume. */
export const EXECUTION = {
  /** L0: the first attempt, then engine.maxRetries retries after these delays (the last repeats), each with a fresh quote and state. */
  retryDelaysMs: [2_000, 5_000, 15_000],
  /** A Base tx not mined by its deadline is cancelled at its nonce, never fee-bumped. */
  baseDeadlineMs: { normal: 120_000, urgent: 30_000 },
  /** maxFeePerGas = multiple × base fee + tip, fixed at signing; a cancel pays cancelFeeBump × that. */
  baseFeeMultiple: { normal: 3, urgent: 10 },
  cancelFeeBump: 1.5,
  /** HL orders and signed margin and leverage moves expire this long after signing. */
  hlExpiresAfterMs: 30_000,
  /** How long HL may take to show our last action before its outcome counts as unknown. */
  hlReadAfterWriteMs: 15_000,
  /** L4's reduce-only buy-back, one attempt per slippage. */
  buyBackSlippageBps: [50, 150, 300],
  /** isSafe's net-delta floor: max(maxNetDeltaRatio × N, this + 1 lot). */
  netDeltaFloorUsd: 10,
  /** Breakers: a rolling window, and the aborted (non-drill) episodes in it that halt. */
  breakerWindowMs: 24 * 3_600_000,
  maxAbortedEpisodes: 3,
} as const;

/** The `engine` config block; P5d wires it into config/schema.ts. */
export const engineConfigSchema = z
  .strictObject({
    /** L2's time limit to restore the hedge; the rest of the episode is dropped. */
    maxUnhedgedSeconds: z.number().positive(),
    maxRetries: z.number().int().min(0),
    maxReplans: z.number().int().min(0),
    /** Non-urgent Base steps wait while the base fee is above this; emergencies are never capped. */
    gasCapGwei: z.number().positive(),
    lowEthAlert: z.number().min(0),
    /** Breakers. */
    maxEpisodeCostUsd: z.number().positive(),
    maxDailyCostUsd: z.number().positive(),
  })
  .refine((e) => e.maxEpisodeCostUsd <= e.maxDailyCostUsd, { path: ["maxEpisodeCostUsd"], message: "must not exceed maxDailyCostUsd" });
export type EngineConfig = z.infer<typeof engineConfigSchema>;

/** The `acceptance` config block (P8a). */
export const acceptanceConfigSchema = z
  .strictObject({
    maxSpendUsd: z.number().positive(),
    /** Kept out of maxSpendUsd for the flatten an aborted run ends with. */
    flattenReserveUsd: z.number().min(0),
    /** L5's image drop. */
    imageDrop: z.number().gt(0).lt(1),
    /** A stage's time limit; it also disarms the stage's `reject until` faults. */
    stageDeadlineSeconds: z.number().positive(),
    /** No stage starts after BTC moved this much in the last hour. */
    maxBtcMove1h: z.number().gt(0).lt(1),
  })
  .refine((a) => a.flattenReserveUsd < a.maxSpendUsd, { path: ["flattenReserveUsd"], message: "must be below maxSpendUsd" });
export type AcceptanceConfig = z.infer<typeof acceptanceConfigSchema>;

/**
 * isSafe holds when |Q·r − S| × mark ≤ max(maxNetDeltaRatio × N, netDeltaFloorUsd + 1 lot × mark) with N =
 * max(Q·r, S) × mark, d_L ≥ emergency_L and d_P ≥ emergency_P, and no action of unknown outcome is open.
 */
export interface SafeInputs {
  collateral: number;
  ratio: number;
  short: number;
  mark: number;
  lot: number;
  maxNetDeltaRatio: number;
  distances: { lending: number; perp: number };
  emergency: { lending: number; perp: number };
  unknownActions: number;
}
export interface SafeVerdict {
  safe: boolean;
  netDeltaUsd: number;
  toleranceUsd: number;
  reasons: string[];
}
export const isSafe = stub<(i: SafeInputs) => SafeVerdict>("P5d", "isSafe");

/** An ended episode, for the breakers. */
export interface EpisodeCost {
  end: EpisodeEnd;
  endedAt: number;
  costUsd: number;
}
export interface BreakerVerdict {
  tripped: boolean;
  reasons: string[];
}
/** Trips on an episode over maxEpisodeCostUsd, 24 h cost over maxDailyCostUsd, or 3 aborted episodes in 24 h (drills not counted). Never flattens: L5. */
export const breakers = stub<(ended: EpisodeCost[], open: { costUsd: number } | undefined, cfg: EngineConfig, now: number) => BreakerVerdict>("P5d", "breakers");

export interface RecoveryInput {
  goal: Goal;
  /** The failed step, after `attempts` tries; absent when an invariant fired (net delta, a leg below emergency, a breaker). */
  failed?: { index: number; target: Step; class: FailureClass; attempts: number };
  snapshot: EngineSnapshot;
  safe: SafeVerdict;
  breaker: BreakerVerdict;
  replans: number;
  config: EngineConfig;
  targets: Targets;
}
export interface RecoveryDecision {
  level: RecoveryLevel;
  reason: string;
  /** L0: when to retry. */
  retryInMs?: number;
  /** L2: the hedge-restoring steps, never on the venue whose action just failed. */
  steps?: Step[];
  /** L3: local; L4: flat. */
  goal?: Goal;
}
/** The ladder (engine/recover.ts), with the L2 rule of decision 5; a `start` whose short fails after L0 goes to L4, never L2. */
export const recover = stub<(i: RecoveryInput) => RecoveryDecision>("P5d", "recover");

export interface EngineDeps {
  /** The effective config (overlay included) and its configHash(). */
  config: Config;
  configHash: string;
  /** The `engine` block (config.engine once P5d wires it into the schema). */
  engine: EngineConfig;
  targets: Targets;
  policy: Policy;
  /** The process's one writer, shared with the bridge. */
  journal: Journal;
  readFresh: ReadFresh;
  actions: Actions;
  alerter: Alerter;
  log: Logger;
  faults: Faults;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface TickResult {
  /** idle: nothing to do, nothing open (quiescent) · ran: one group ran · waiting: on a transfer, an expiry, the gas cap or a retry delay · ended: see `end` · halted: L5, emergencies only until resolved. */
  status: "idle" | "ran" | "waiting" | "ended" | "halted";
  episode?: string;
  end?: EpisodeEnd;
  recovery?: RecoveryLevel;
  safe: SafeVerdict;
  reason: string;
}

/** An open action of unknown outcome: what `lfa resolve` lists and every acceptance stage requires none of. */
export interface OpenAction {
  episode: string;
  step: number;
  key: ActionKey;
  since: string;
}

export interface Engine {
  /**
   * One tick: resume() settles every open key (an open episode continues only under its journaled configHash, else
   * it is aborted to `local`) → readFresh() → invariants pre-empt the goal (an emergency, then the hedge) → continue
   * the open episode or plan `goal` → run one group (Base steps each confirmed, then HL steps, then bridge sends;
   * a group ends before any step that needs an arrival).
   */
  tick(goal: Goal): Promise<TickResult>;
  unknown(): OpenAction[];
}
export const createEngine = stub<(deps: EngineDeps) => Engine>("P5d", "createEngine");

// ── The lfa CLI (P7b) and the acceptance stages (P8a) ────────────────────────────────────────────────────────────

export interface LfaCommandSpec {
  /** Changes venue state: refuses while another process holds the journal lock; a one-shot --execute rehearses on a fork first. */
  mutating: boolean;
  /** The goal it runs on the engine. */
  goal?: Goal["kind"];
  flags: readonly string[];
}

export const LFA_COMMANDS = {
  status: { mutating: false, flags: [] },
  start: { mutating: true, goal: "start", flags: ["--execute"] },
  /** The daemon: single writer, SIGHUP reloads the config between episodes; refuses image goals, overlays, LFA_FAULTS and --drill. */
  run: { mutating: true, goal: "run", flags: ["--emergency-only"] },
  rebalance: { mutating: true, goal: "run", flags: ["--once", "--execute"] },
  close: { mutating: true, goal: "flat", flags: ["--consolidate", "--execute"] },
  /** Reaches flat from any state. */
  flatten: { mutating: true, goal: "flat", flags: ["--execute"] },
  /** Lists actions of unknown outcome with the exact commands that settle them. */
  resolve: { mutating: false, flags: [] },
  bridge: { mutating: true, flags: ["--to", "--usd", "--all", "--execute"] },
  deploy: { mutating: true, flags: ["--execute"] },
  check: { mutating: false, flags: [] },
  /** Fork only: start → −5% → +5% → close. */
  demo: { mutating: true, flags: [] },
  /** A parent supervisor that never holds the lock; `--child --stage --overlay` is the child it spawns per stage. */
  acceptance: { mutating: true, flags: ["--plan", "--rehearse", "--execute", "--from", "--only", "--drill", "--child", "--stage", "--overlay"] },
} as const satisfies Record<string, LfaCommandSpec>;
export type LfaCommand = keyof typeof LFA_COMMANDS;

export const ACCEPTANCE_STAGES = ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L6b", "L7a", "L7b", "L8"] as const;
export type AcceptanceStage = (typeof ACCEPTANCE_STAGES)[number];
