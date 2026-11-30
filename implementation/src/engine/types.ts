/**
 * The engine contract (SERVICE-PLAN.md decision 5), frozen in R0c: what crosses phases, so that P5b (execution
 * primitives), P5c (resize API), P5d (engine), P6b, P7b and P8a build against it without editing this file. A phase's
 * internals (P5b's keyed trader and paper Hyperliquid faults, P5d's ladder, isSafe and breakers) live in its own
 * modules.
 *
 * - Types, schemas and constants here are final; journal entries of kind "episode" must pass episodeEntrySchema.
 * - A throwing stub marks each function a later phase implements. The phase writes it in its own module with the
 *   type given here (`satisfies typeof <stub>`), and the merge that lands it replaces the stub by its type (as
 *   ParseFaults, LoadFaults) or deletes it (longResizer: LongResizer).
 * - Existing types are reused, not copied: the policy's Step and Plan, the bridge's Transfer and Direction, the
 *   executor's plans, Journal. Compile-time checks fail if the policy's Step or Plan drift from the schemas here.
 */
import { growthOrderSchema } from "../log/growth-order.ts";
import { bridgeSuppressionSchema } from "../log/bridge-suppression.ts";
import { prefundedSellRefusalSchema, type PrefundedSellRefusal } from "../log/prefunded-sell.ts";
import { createHash } from "node:crypto";
import { keccak256, stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import { observedActionReadSchema } from "../log/strategy-nav.ts";
import type { Direction, Transfer } from "../bridge/types.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import type { ClosePlan, OpenPlan } from "../executor/executor.ts";
import { toJson, type Logger } from "../log/logger.ts";
import type { GroupAdmission } from "./group-admission.ts";
import type { Call, PositionSnapshot } from "../markets/types.ts";
import type { Alerter } from "../monitor/alerts.ts";
import type { Plan, Policy, PolicyState, Step } from "../rebalance/policy.ts";
import type { StartBalances } from "../startup/plan.ts";
import type { Journal, JournalEntry } from "../state/journal.ts";
import type { Targets } from "../strategy/targets.ts";
import type { SwapQuote, SwapSettings } from "../swap/aggregator.ts";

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
 * run: planRebalance / planArrival · start: planStartup's sizing; its resizeLong opens from the wallet's USDC (see
 * Actions.ensureLong) · local: run with transfers off (each venue moves toward its target on its own cash, staged USDC
 * repaid, released margin re-added) · flat: close both legs (Base close confirmed, then the HL buy-back; `consolidate`
 * then bridges HL's USDC to the chain) · emergency-only: invariants only, no re-centre or relever · image: acceptance
 * only, `lfa run` refuses it.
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
  z.strictObject({ kind: z.literal("resizeLong"), collateral: amount, keep: amount.optional() }),
  z.strictObject({ kind: z.literal("borrow"), usd: amount }),
  z.strictObject({ kind: z.literal("repay"), usd: amount }),
  z.strictObject({ kind: z.literal("bridge"), direction, usd: amount }),
  z.strictObject({ kind: z.literal("resizeShort"), size: amount }),
  z.strictObject({ kind: z.literal("addMargin"), usd: amount, restoreGrowthRelease: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("removeMargin"), usd: amount }),
]);
type _StepIsJournaled = Assert<Same<z.infer<typeof stepSchema>, Step>>;

/**
 * Where each step acts (a bridge step from the venue it leaves: a send to Hyperliquid is a Base burn). One group runs
 * its Base steps, each confirmed; then the bridge send to Hyperliquid; then its Hyperliquid steps (those needing the
 * bridged USDC wait for its arrival, a later group); then a withdrawal from Hyperliquid, after the Hyperliquid steps that
 * free its USDC (engine.ts groupRank). A cash-releasing close confirms its matching buyback and funded top-up before the send. A locally funded forward growth reserves margin, confirms its long and short, then stages the separate borrow and sends. A perp emergency puts free Hyperliquid USDC on the short first; an
 * emergency, or a hedge restore, acts on the venue that responds.
 */
export const STEP_VENUE = {
  resizeLong: "base",
  borrow: "base",
  repay: "base",
  resizeShort: "hl",
  addMargin: "hl",
  removeMargin: "hl",
  bridge: "bridge",
} as const satisfies Record<Step["kind"], "base" | "hl" | "bridge">;
export const STEP_KINDS = Object.keys(STEP_VENUE) as Step["kind"][];

/** An episode's plan: the policy's (run, local, emergency-only), or a goal's own (start, flat, image) of the same steps. */
export const episodePlanSchema = z.strictObject({
  bridgeSuppression: bridgeSuppressionSchema.optional(),
  cashSource: z.enum(["counted-wallet", "bridge-arrival"]).optional(),
  growthOrder: growthOrderSchema.optional(),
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
 * USDC set aside for an episode's transfers: borrowed for a bridge, or kept from a shrink's proceeds for one (on the
 * chain), or released for a withdrawal (on HL).
 * The engine passes the policy `wallet` and `freeMargin` net of it (EngineSnapshot.policy), so the policy takes no
 * staged input and never reads it as an arrival (policy.ts's wallet rule would repay it).
 */
export const stagedSchema = z.strictObject({ chainUsd: amount, hlUsd: amount });
export type Staged = z.infer<typeof stagedSchema>;

/** The prices a step's result was read at; acceptance evaluates A1, A2 and A4 at the episode's final step's. */
export const priceStampSchema = z.strictObject({ oracle: z.number().positive(), block: count, mark: z.number().positive(), ts: epochMs });
export type PriceStamp = z.infer<typeof priceStampSchema>;
/** What one venue's action read (Base: oracle and block; HL: mark); the engine completes it from its snapshot. */
export type ObservedPrices = Partial<Omit<PriceStamp, "ts">> & { ts: number };

// ── Action keys: journaled and fsynced before the action, settled on resume ──────────────────────────────────────

/** A signed Hyperliquid /exchange request. Re-submitted only before `expiresAfter`; HL refuses a used nonce, so it applies once. */
export const signedHlActionSchema = z.strictObject({
  action: z.record(z.string(), z.unknown()),
  nonce: epochMs,
  expiresAfter: epochMs,
  signature: z.strictObject({ r: hex(32), s: hex(32), v: z.number().int() }),
});
export type SignedHlAction = z.infer<typeof signedHlActionSchema>;

/** How each key settles: see Settlement for the statuses, and hlSettleAt for when an HL key's absence becomes final. */
export const actionKeySchema = z.discriminatedUnion("kind", [
  /**
   * A Base tx (TxLane; the bridge shares its nonce allocator), settled by the receipt for `hash` (success: applied;
   * reverted: none). Before `deadline` the same `raw` bytes are rebroadcast; past it a 0-value self-send at `nonce`
   * cancels it (its own key, `cancelOf` set), and whichever mines settles both. No fee bump, no re-quote; a nonce
   * still unused past its cancel's deadline (or a lower one blocking it) gets a further cancel at the urgent price.
   */
  z.strictObject({ kind: z.literal("baseTx"), nonce: count, raw: hex(), hash: hex(32), deadline: epochMs, cancelOf: hex(32).optional() }),
  /**
   * An HL IOC order, cloid = cloidFor(…). orderStatus(cloid): a fill is applied; `unknownOid` is pending until
   * hlSettleAt(expiresAfter), none after it. `signed` (R2): the exact signed order, recorded as the trader hands it over
   * (KeyedOrder.keep), before it is sent: a lost reply re-sends those bytes until answered or expired; on resume its
   * nonce is fenced by a noop (accepted or too low: none at once; duplicate: orderStatus), never re-sent. A key without
   * it settles by the cloid and the horizon alone.
   */
  z.strictObject({ kind: z.literal("hlOrder"), cloid: hex(16), expiresAfter: epochMs, side: z.enum(["buy", "sell"]), size: z.string().min(1), reduceOnly: z.boolean(), signed: signedHlActionSchema.optional() }),
  /**
   * An isolated-margin move of `usd` (< 0 removes). Before `expiresAfter` the identical payload is re-submitted (a
   * used-nonce refusal means it applied); past hlSettleAt, rawMargin is compared with pre.rawMargin (+ usd), which
   * nothing else moved (it is the step's only open key); ambiguous → unknown → L5.
   */
  z.strictObject({ kind: z.literal("hlMargin"), signed: signedHlActionSchema, usd: z.number(), pre: z.strictObject({ rawMargin: z.number() }) }),
  /** A leverage setting, settled like a margin move against the setting it found. */
  z.strictObject({ kind: z.literal("hlLeverage"), signed: signedHlActionSchema, leverage: z.number().int().positive(), pre: z.strictObject({ leverage: z.number().int().positive() }) }),
  /**
   * A transfer, journaled by the bridge itself; bridgeOnce adopts the one this intent started (its settlement's
   * transferId, else the bridge's first transfer of this direction and amount journaled after the intent) and never
   * sends a second. Applied once it is `sent` or later (a failure after the burn too: CHECK MANUALLY → L5); pending
   * while `pending` or send() threw TransferInFlightError; none when none started, or it failed before the burn.
   */
  z.strictObject({ kind: z.literal("bridge"), stepKey: z.string().min(1), direction, usd: z.number().positive() }),
]);
export type ActionKey = z.infer<typeof actionKeySchema>;

/** A step's key across its attempts (bridgeOnce, the TxLane): `<episode>:<step>`. */
export const stepKey = (episode: string, step: number) => `${episode}:${step}`;

/** HL client order id of one attempt, keccak(episode, step, attempt)[0:16]: a resume finds the order by it. */
export const cloidFor = (episode: string, step: number, attempt: number): Hex => keccak256(stringToHex(`${episode}:${step}:${attempt}`)).slice(0, 34) as Hex;

/** A known outcome, journaled as `step:<i>:settled`. */
export const knownSettlementSchema = z.discriminatedUnion("status", [
  /**
   * Mined successfully (`block`: the receipt's, for pinned reads), filled, applied, or the transfer sent (`transferId`).
   * An order's `filled`: what of its size filled (an IOC cut short fills less), so what it left is known without a
   * reading of Hyperliquid (appliedPost); absent (resolved by hand, or journaled before it was kept), its size.
   */
  z.strictObject({ status: z.literal("applied"), note: z.string(), block: count.optional(), transferId: z.string().optional(), filled: z.number().nonnegative().optional() }),
  /**
   * Never happened (cancelled, reverted, refused, expired unplaced, no transfer): the step may run again with a new key.
   * `block`: where the chain showed it (the block whose nonce count or receipt settled it; `lfa resolve --none` of a
   * Base tx), so the next reads pin at it.
   */
  z.strictObject({ status: z.literal("none"), note: z.string(), block: count.optional() }),
]);
export type KnownSettlement = z.infer<typeof knownSettlementSchema>;
/**
 * Where a journaled key stands. pending: inside its deadline or HL settle horizon (same bytes rebroadcast, same
 * payload re-submitted, a cancel broadcast), or a transfer still `pending`: wait · unknown: cannot tell (HL
 * unreachable, an ambiguous margin): emergency-only, then L5.
 */
export type Settlement = KnownSettlement | { status: "pending"; note: string } | { status: "unknown"; note: string };
/** Observation records proven outcomes without signing, retransmitting, canceling or minting. */
export type SettlementMode = "active" | "observe";
export function checkSettlementMode(mode: SettlementMode): void {
  if (mode !== "active" && mode !== "observe") throw new Error("invalid_settlement_mode");
}

// ── Failures and the recovery ladder ─────────────────────────────────────────────────────────────────────────────

/**
 * Why an attempt failed, which picks the rung. transient (nothing happened), refused (quote, venue or bridge refusal,
 * simulated revert), reverted (mined, atomic) → L0 · partial (filled short of the target) → remainder, then L2 · stale
 * (compare-and-set mismatch, did not act), diverged (the previous step's expectedPost not met), infeasible → L1 ·
 * unknown (outcome unknown: its key stays open) → emergency-only, then L5.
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
 * sent · minOutBump: a minOut above the quote, set at `after:<kind>.quote` (before the estimate, signing and the
 * intent), so the estimate's simulation refuses it: class refused, L0, nothing reaches the chain.
 */
export const FAULT_KINDS = ["throw", "kill", "reject", "minOutBump"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];
const UNTIL = ["recovery", ...RECOVERY_LEVELS] as const;

/** One armed fault: fires `times` times (default 1), or a reject keeps firing `until` the engine reaches that rung ("recovery": past L0). */
export const faultSpecSchema = z
  .strictObject({ kind: z.enum(FAULT_KINDS), point: faultPointSchema, times: z.number().int().positive().optional(), until: z.enum(UNTIL).optional() })
  .refine((f) => f.until === undefined || (f.kind === "reject" && f.times === undefined), { path: ["until"], message: "only a reject, without times, waits until a recovery point" });
export type FaultSpec = z.infer<typeof faultSpecSchema>;

/** The armed faults (P5b, exec/faults.ts); actions reach them through ActionContext.fault, which journals each firing. */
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
 * parseFaults (exec/faults.ts). LFA_FAULTS: comma-separated `<kind>@<point>[×<n>][ until:<recovery|L1…L5>]`. A bare
 * step kind as the point means `before:<kind>.send`, except a minOutBump (`after:<kind>.quote`) and a reject on a Base
 * step (resizeLong, borrow, repay), which means `before:<kind>.intent`: a Base-step reject at `after:<kind>.intent` or
 * `before:<kind>.send` is refused, since TxLane has already signed and journaled the tx at its nonce there. E.g.
 * `reject@resizeShort until:recovery`, `minOutBump@resizeLong×1`, `kill@after:bridge.sent`, `reject@bridge until:recovery`.
 */
export type ParseFaults = (spec: string) => FaultSpec[];

/**
 * loadFaults (exec/faults.ts), the only production constructor of Faults: NO_FAULTS unless faultsArmed(env, argv),
 * else LFA_FAULTS's specs. `journaled`: the journal's episode entries, of which only those after LFA_FAULTS_SINCE
 * replay when it is set (the journal seq the drill run began after: the acceptance parent's at each stage start). Each
 * `fault` entry consumes a firing and a `recovery` at or past a `reject until`'s rung disarms it, so a restarted child
 * re-arms nothing that already fired. Sim-world builds its faults through a test-only helper, never through this.
 */
export type LoadFaults = (env: NodeJS.ProcessEnv, argv: readonly string[], journaled: readonly EpisodeEntry[]) => Faults;

// ── Episode journal (kind "episode") ─────────────────────────────────────────────────────────────────────────────

export const EPISODE_KIND = "episode";
/**
 * An episode's final step, journaled `final`. An end is valid only once every intent of the episode has settled:
 * foldEpisode throws (an inconsistent journal, L5) on an end that follows an open key. `halted` is not an end.
 */
export const EPISODE_ENDS = ["completed", "aborted", "aborted:drill"] as const;
export type EpisodeEnd = (typeof EPISODE_ENDS)[number];
const STEP_PHASES = ["intent", "settled", "done", "failed", "fault"] as const;
type StepPhase = (typeof STEP_PHASES)[number];

const settledBy = { intent: count, by: z.enum(["engine", "operator"]) };

/**
 * Each journal step's data. `step:<i>:<phase>` steps carry an episode-wide index i: the planned plan's steps are
 * 0…n−1, and each later plan (replanned, an L2 recovery's steps) continues after every step planned before it, so an
 * index is never reused; it keys cloids and bridge steps.
 */
export const EPISODE_DATA = {
  /** Fixes the intent: goal, plan and the effective config (overlay included) it runs under; `fingerprint` (of the plan) feeds the no-progress guard. */
  planned: z
    .strictObject({
      goal: goalSchema,
      fingerprint: z.string().min(1),
      plan: episodePlanSchema,
      config: z.record(z.string(), z.unknown()),
      configHash: z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest"),
      staged: stagedSchema,
    })
    .refine((p) => configHash(p.config) === p.configHash, { path: ["configHash"], message: "not the hash of config" }),
  /**
   * Before each external action of step i, once per key, fsynced; the amount was derived from `pre`, read fresh.
   * `staged`: the staged balances once this key applies (a staging borrow or removeMargin adds its amount, a shrink
   * that keeps what its signed close leaves in the wallet at least (expect.ts keptBy), the bridge send or a local repay
   * or re-add takes it off, a cancel and most keys leave it). A step records its next key only once the previous one
   * settled, except a cancel (cancelOf) beside its open txs (see ActionContext.record).
   */
  intent: z.strictObject({ target: stepSchema, attempt: count, pre: legStateSchema, expectedPost: legStateSchema, key: actionKeySchema, staged: stagedSchema,
    /** Fresh-read provenance for NAV and cash-only arrival reconciliation. Older or resumed intents may lack a proven baseline. */
    preRead: z.strictObject({ base: z.boolean(), hl: z.boolean(), prices: priceStampSchema, walletCollateral: z.number().finite().nonnegative().optional(), borrowShares: z.string().regex(/^[1-9][0-9]{0,77}$/).optional() })
      .refine(v => (v.base || (v.walletCollateral === undefined && v.borrowShares === undefined)) && (v.borrowShares === undefined || v.walletCollateral !== undefined), "principal/collateral provenance requires a fresh complete Base observation").optional() }),
  /**
   * The known outcome of the step's `intent`-th intent: journaled by the action as it learns it, by settle() on resume
   * (both `engine`), or by `lfa resolve --applied|--none` (`operator`). An intent without one is open.
   */
  settled: z.discriminatedUnion("status", [
    z.strictObject({ ...settledBy, ...knownSettlementSchema.options[0].shape }),
    z.strictObject({ ...settledBy, ...knownSettlementSchema.options[1].shape }),
  ]),
  /** The step reached its target, its keys settled: it is closed. */
  done: z.strictObject({ observed: legStateSchema, prices: priceStampSchema, costUsd: z.number(), transferId: z.string().optional(), observedRead: observedActionReadSchema.optional() }),
  /** One attempt failed (a partial fill too: `done` would close the step). `costUsd`: paid anyway (a revert's gas, a partial fill's fees). */
  failed: z.strictObject({ prefundedSellRefusal: prefundedSellRefusalSchema.optional(), class: z.enum(FAILURE_CLASSES), attempt: count, error: z.string(), costUsd: z.number(), observed: legStateSchema.optional(), observedRead: observedActionReadSchema.optional() }),
  /** A drill fault fired in `attempt`, journaled before it is applied (before a kill): A11 counts these; loadFaults does not re-arm them. */
  fault: z.strictObject({ attempt: count, point: faultPointSchema, kind: z.enum(FAULT_KINDS) }),
  /** Only on divergence, a new emergency or an infeasible step; `count` ≤ engine.maxReplans. */
  replanned: z.strictObject({ plan: episodePlanSchema, fingerprint: z.string().min(1), count: z.number().int().positive(), reason: z.string(), staged: stagedSchema }),
  /**
   * A rung taken: `step` the failed step, `goal` the goal L3 (local) or L4 (flat) switches to. L2, and only L2,
   * journals its hedge-restoring `steps`: they are the episode's plan (kind "hedge") until it ends.
   */
  recovery: z
    .strictObject({ level: z.enum(RECOVERY_LEVELS), reason: z.string(), step: count.optional(), goal: goalSchema.optional(), steps: z.array(stepSchema).optional() })
    .refine((r) => (r.level === "L2") === (r.steps !== undefined), { path: ["steps"], message: "L2, and only L2, journals its hedge-restoring steps" }),
  /**
   * L5. Not an end: the episode stays open, resume() keeps settling its keys and only emergencies act. `resolve`: the
   * exact `lfa resolve` commands for its open keys. Once none is open, the engine ends it `aborted`.
   */
  halted: z.strictObject({ reason: z.string(), resolve: z.array(z.string()) }),
  completed: z.strictObject({ costUsd: z.number() }),
  /**
   * `next`: the goal it hands over to, e.g. local after a config-hash mismatch. `by: operator`: ended by the operator
   * (`npm run flatten` handing over to flat), not a failure of the strategy: the breakers do not count it.
   */
  aborted: z.strictObject({ reason: z.string(), costUsd: z.number(), next: goalSchema.optional(), by: z.literal("operator").optional() }),
  /** Aborted at an armed fault point: not counted by the breakers. */
  "aborted:drill": z.strictObject({ reason: z.string(), costUsd: z.number(), point: faultPointSchema }),
} as const;
export type EpisodePhase = keyof typeof EPISODE_DATA;
export type EpisodeData<P extends EpisodePhase> = z.infer<(typeof EPISODE_DATA)[P]>;
export type StepIntent = EpisodeData<"intent">;
export type StepSettled = EpisodeData<"settled">;
export type StepDone = EpisodeData<"done">;
export type StepFailed = EpisodeData<"failed">;
export type StepFault = EpisodeData<"fault">;
export type Recovery = EpisodeData<"recovery">;
export type Halted = EpisodeData<"halted">;

/**
 * What an applied key left on its venue: its expectedPost, but an order's short moved by what filled (its settlement's
 * `filled`: an IOC cut short fills less than its size). The engine keeps it as our last step there left it, and the
 * journal's seed (exec/snapshot.ts journaledLegs) takes it, for a step done or an attempt that failed partway alike.
 */
export function appliedPost(intent: Pick<StepIntent, "key" | "pre" | "expectedPost">, s: { filled?: number }): LegState {
  const k = intent.key;
  if (k.kind !== "hlOrder" || s.filled === undefined) return intent.expectedPost;
  const pre = intent.pre.short ?? 0;
  // 12 significant digits drop the float noise of the sum and keep every digit a Hyperliquid size can have.
  return { ...intent.expectedPost, short: Number((k.side === "sell" ? pre + s.filled : Math.max(0, pre - s.filled)).toPrecision(12)) };
}

/** The journal step name of a phase: `step:<i>:<phase>` for a step's phases, the phase itself otherwise. */
export function episodeStep(phase: StepPhase, index: number): string;
export function episodeStep(phase: Exclude<EpisodePhase, StepPhase>): string;
export function episodeStep(phase: EpisodePhase, index?: number): string {
  const isStep = (STEP_PHASES as readonly string[]).includes(phase);
  if (isStep !== (index !== undefined) || (index !== undefined && !(Number.isInteger(index) && index >= 0))) throw new Error(`episode step "${phase}" with index ${index}`);
  return isStep ? `step:${index}:${phase}` : phase;
}

const STEP_NAME = new RegExp(`^step:(0|[1-9]\\d*):(${STEP_PHASES.join("|")})$`);
export function parseEpisodeStep(step: string): { phase: EpisodePhase; index?: number } | undefined {
  const m = STEP_NAME.exec(step);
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

/** A recorded key with no `settled` yet: an outcome not known. isSafe counts these; every acceptance stage starts with none. */
export interface OpenAction {
  episode: string;
  step: number;
  /** Its index among the step's intents. */
  intent: number;
  attempt: number;
  key: ActionKey;
  /** When its intent was journaled (ISO time). A bridge key adopts by journal order, not by this time (clocks step back). */
  since: string;
}
/** How `lfa resolve` names an open key: `<episode>:<step>:<intent>`. */
export const keyRef = (o: Pick<OpenAction, "episode" | "step" | "intent">) => `${o.episode}:${o.step}:${o.intent}`;

/** An episode folded from its entries. */
export interface Episode {
  id: string;
  goal: Goal;
  config: Record<string, unknown>;
  configHash: string;
  /** The active plan: the last of planned, replanned, and an L2 recovery's steps (as kind "hedge"). */
  plan: EpisodePlan;
  fingerprint: string;
  replans: number;
  /** From the last of planned, replanned, and an intent settled `applied`, in journal order. */
  staged: Staged;
  steps: { index: number; intents: StepIntent[]; settled: StepSettled[]; failed: StepFailed[]; faults: StepFault[]; done?: StepDone }[];
  open: OpenAction[];
  recoveries: Recovery[];
  /** Set while L5 holds the episode open. */
  halted?: Halted;
  /** Every done's and failed's costUsd. */
  costUsd: number;
  end?: EpisodeEnd;
}
/**
 * Folds one episode's entries (journal order). Throws, as an inconsistent journal (L5), on: no planned first, or a
 * second; a step index no plan has; a settled for an intent that does not exist or already settled; an intent while
 * the step has another open key (other than the tx a cancel names); a done before its keys settled; an end that
 * follows an open key; any entry after the end.
 */
export type FoldEpisode = (entries: EpisodeEntry[]) => Episode;

/** sha256 of the effective config as canonical JSON (keys sorted): an open episode continues only under its own hash. */
export function configHash(config: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(toJson(sorted(config))).digest("hex");
}

// ── Execution primitives (P5b), the resize API (P5c) ─────────────────────────────────────────────────────────────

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
 * Grows or shrinks the long through LeverageExecutor with no contract change (P5c, executor/executor.ts longResizer).
 * ensureLong reads the collateral Q fresh and moves it by |target − Q| for the policy's resizeLong target. `check` (the
 * oracle-deviation bound, strategy/long.ts buyOracleCheck / sellOracleCheck) judges the first quote and the re-quote
 * right before the call is sent.
 */
export interface LongResizer {
  /**
   * `open`: flash-borrow `debt` loan base units, swap them and `equity` (default 0; loan base units pulled from the
   * wallet, equityToken = market.loan) into ≥ minCollateral, supply, and borrow `debt` back. Zero equity needs room
   * under the LLTV, so opening from no collateral (`start`) takes equity.
   */
  prepareGrow(p: LongResizeContext & { debt: bigint; equity?: bigint; check: (minCollateral: bigint) => string[] }): Promise<OpenPlan>;
  /**
   * Sell `collateral` base units. While the quote's minOut is below the debt, flash = repayAssets = minOut, so all the
   * guaranteed proceeds repay (prepareClose's fraction returns about 25% to the wallet); from the debt up, all of it is
   * repaid by shares (flash = debt + 0.1%), only `collateral` is withdrawn and the rest reaches the wallet. A long with
   * no debt cannot be shrunk this way. `fullRepayment` requires all supplied collateral and delegates to
   * prepareClose(fraction 1), preserving the buffered flash floor initially and on refresh. With `keep` (a rise's re-centre:
   * the shrink and its borrow in one transaction), flash = repayAssets = minOut − kept, so at least `kept` reaches the
   * wallet beside the swap's surplus (executor.ts keepTerms; ClosePlan.kept).
   */
  /** Exact wallet-collateral sale for flat cleanup; uses the same oracle and slippage limits. */
  prepareWalletSale?(p: LongResizeContext & { amountIn: bigint; fairOut: bigint; maxDeviationBps: number }): Promise<{ calls: Call[] }>;
  prepareShrink(p: LongResizeContext & { position: Pick<PositionSnapshot, "collateral" | "debt">; collateral: bigint; check: (q: SwapQuote) => string[]; keep?: ShrinkKeep; fullRepayment?: true }): Promise<ClosePlan>;
}
/**
 * What a shrink keeps of its proceeds (LongResizer.prepareShrink, executor.ts keepTerms): `amount` loan base units left
 * in the wallet instead of repaying debt, at most what keeps the debt after it at or under `maxDebt` (the target LTV on
 * the collateral left, at the oracle read before it: the cap a borrow after the shrink takes), and never so much that
 * the close repays less than `minRepay` (policy.ts MIN_KEEP_REPAY_USD).
 */
export interface ShrinkKeep {
  amount: bigint;
  maxDebt?: bigint;
  minRepay: bigint;
}
export interface LongResizeContext {
  client: PublicClient;
  market: MarketConfig;
  executor: Address;
  user: Address;
  swap: SwapSettings;
}

export type BridgeTarget = { direction: Direction; usd: number; purpose?: "rebalance" };

/** What one attempt of a step gets from the engine. */
export interface ActionContext {
  episode: string;
  step: number;
  /** 0, then one more per L0 retry or partial-fill remainder; each gets a fresh quote and a new key. */
  attempt: number;
  /**
   * Compare-and-set: the action reads the venue first and acts only while it still shows this, else returns `stale`
   * having done nothing. Sizes (collateral, short, perpLeverage) compare exactly; debt within the interest accrued
   * since + $0.01; HL margin by `rawMargin` within $0.01 (`margin` moves with the mark and is not compared); wallet
   * and freeMargin within $0.01, or above it by up to `credit`.
   */
  pre: LegState;
  /**
   * USD our transfers not final yet (in the bridge's journal: neither arrived nor failed) may still credit to the
   * wallet (fromHyperCore) or to free perps USDC (toHyperCore), as the engine finds them when it builds the context
   * (arrivals.ts creditInFlight): one sent earlier in the same group included. Its credit may land between the reading
   * `pre` came from and the action's own (live CCTP fast shows it on Hyperliquid ~10 s before Iris reports it), so the
   * compare-and-set takes `wallet` or `freeMargin` up to that much over `pre` (exec/snapshot.ts casMismatches, which
   * says why that never hides a step of ours). Absent: nothing in flight (any context not built by the engine).
   */
  credit?: Pick<LegState, "wallet" | "freeMargin">;
  /**
   * When `pre`'s Hyperliquid fields were read (EngineSnapshot.hlAt). Hyperliquid settles hourly funding into the
   * isolated rawUsd at :00 UTC, so a Hyperliquid step's compare-and-set allows rawMargin one funding payment per hour
   * boundary since (exec/snapshot.ts fundingPayment × hoursCrossed), as readFresh does with hlExpect: a payment over
   * the cent compared otherwise made the step stale (a withdrawal's staging removal: L3, aborted). Absent: none.
   */
  hlAt?: number;
  /**
   * The urgent Base deadline and fee multiple (TxLane): an emergency, a hedge restore (L2), or any step run while a leg
   * is below its emergency distance (a flat closing it). Such plans also wait for no gas cap or breaker.
   */
  urgent: boolean;
  /**
   * Set only for L4's and flat's reduce-only buy-back: EXECUTION.buyBackSlippageBps[attempt]. Otherwise absent, and
   * ensureShort uses config.execution.slippageBps; no other path may widen a slippage.
   */
  slippageBps?: number;
  /**
   * Journal `step:<step>:intent` for this key (the engine adds target, attempt, pre, expectedPost and staged), fsynced,
   * before its external action. Throws while the step has another open key, unless this one is a cancel (a baseTx key
   * with cancelOf) beside open baseTx keys: of the open tx, a further one at its nonce, or one clearing a lower
   * journaled nonce that blocks it (TxLane).
   */
  record(key: ActionKey): void;
  /**
   * Journal `step:<step>:settled` (by engine) for a recorded key once its outcome is known. An action settles every
   * key it recorded before it returns a result or throws a known class; a key it cannot settle stays open (class
   * unknown) for resume() and Actions.settle.
   */
  settled(key: ActionKey, s: KnownSettlement): void;
  /** The armed fault at `point` (Faults.at), journaled `step:<step>:fault` before it is returned for the caller to apply. */
  fault(point: FaultPoint): FaultKind | undefined;
}

/** A known outcome. A failure throws ActionError. */
export type ActionResult =
  | { kind: "done"; observed: LegState; prices: ObservedPrices; costUsd: number; transferId?: string }
  /** Filled short of the target: journaled failed (class partial); the remainder is the next attempt. */
  | { kind: "partial"; observed: LegState; prices: ObservedPrices; costUsd: number }
  /** The venue no longer showed ctx.pre: nothing was done. */
  | { kind: "stale"; observed: LegState };

export class ActionError extends Error {
  /** Paid anyway: a reverted tx's gas. */
  readonly costUsd: number;
  readonly observed?: LegState;
  readonly prefundedSellRefusal?: PrefundedSellRefusal;
  constructor(
    readonly failure: FailureClass,
    message: string,
    o: ErrorOptions & { costUsd?: number; observed?: LegState; prefundedSellRefusal?: PrefundedSellRefusal } = {},
  ) {
    super(message, o);
    this.prefundedSellRefusal = o.prefundedSellRefusal;
    this.costUsd = o.costUsd ?? 0;
    this.observed = o.observed;
  }
}

/** The journaled actions, one per step kind (P5b, exec/actions.ts). */
export interface Actions {
  /**
   * Principle 6: the bridge's fee and timing for `usd`, or ActionError("refused") when the route refuses or the fee is
   * over its cap. For every plan with a bridge step the engine calls it before the step that stages for it (the borrow,
   * the shrink that keeps, or removeMargin; without one, before the bridge step), as the bridge step's attempt: a
   * refusal stages nothing (L0, then L3).
   */
  quoteBridge(target: BridgeTarget, ctx: Pick<ActionContext, "fault">): Promise<{ feeUsd: number; etaSeconds: number }>;
  /**
   * resizeLong: the long to `collateral` tokens through the LongResizer. A grow borrows Δq × price − equityUsd and
   * takes `equityUsd` (default 0) of wallet USDC: goal `start` passes the unstaged wallet USDC, read fresh (at most
   * Δq × price), every other grow 0; expectedPost.debt follows from it. A shrink with `keep` leaves `keep.usd` of its
   * proceeds in the wallet (staged for its bridge), at most what keeps the debt after it at `keep.maxLtv` of the
   * collateral left at the oracle (as a borrow after it is capped; absent: no cap), and never so much that it repays
   * under policy.ts MIN_KEEP_REPAY_USD (executor.ts keepTerms): what its signed close keeps is what is staged.
   * Explicit `fullClose` target zero removes supplied/wallet collateral and all debt, and requires raw-zero readback.
   */
  ensureLong(target: { collateral: number; equityUsd?: number; keep?: { usd: number; maxLtv?: number }; fullClose?: true }, ctx: ActionContext): Promise<ActionResult>;
  /**
   * borrow / repay: the debt to `debt` loan tokens as ctx.pre read it, i.e. `debt` − ctx.pre.debt moved (the step's
   * amount; without ctx.pre.debt, from the debt read now): Morpho's interest since that reading, which the
   * compare-and-set allows, stays on the debt, so a repay of all a wallet holds never asks for more. `debt` 0 repays
   * all of it by shares, which needs the debt read then plus an hour's interest in the wallet; a wallet short of that
   * (the engine asks for all of it on 1 bp + $0.01, less than an hour's interest above ≈ 88% a year) repays by assets
   * down to a cent.
   */
  ensureDebt(target: { debt: number }, ctx: ActionContext): Promise<ActionResult>;
  /** resizeShort: IOC orders with cloids; surplus margin moved out, or the leverage setting raised, before growing (each its own key, settled before the next). */
  ensureShort(target: { size: number; reduceOnly?: true; prefundedGrowth?: true }, ctx: ActionContext): Promise<ActionResult>;
  /**
   * addMargin / removeMargin: the short's rawMargin to `rawMargin` as ctx.pre read it, i.e. `rawMargin` −
   * ctx.pre.rawMargin moved (without it, from the rawMargin read now): funding settled since stays on the margin;
   * adds stop at what is free, removals at the removal floor.
   */
  ensureMargin(target: { rawMargin: number; reserveForGrowth?: "emergency" | "trigger"; restoreGrowthRelease?: true }, ctx: ActionContext): Promise<ActionResult>;
  /** bridge: one transfer for stepKey(episode, step), adopting one an intent of the step started; never resent. Done once sent. */
  bridgeOnce(target: BridgeTarget, ctx: ActionContext): Promise<ActionResult>;
  /**
   * resume(): where an open key stands, journaling what it learns through ctx.settled (whichever of a tx and its cancel
   * mines settles both). A Base key past its deadline is cancelled at its nonce, the cancel recorded through ctx.record
   * before it is broadcast (then pending); a bridge key adopts only the transfer its intent started (journal order,
   * direction and amount); an HL order whose signed payload is journaled has its nonce fenced by a noop; HL keys
   * otherwise follow hlSettleAt.
   */
  settle(open: OpenAction, ctx: Pick<ActionContext, "record" | "settled" | "fault" | "urgent">, mode?: SettlementMode): Promise<Settlement>;
}

/** One fresh reading (P5b, exec/snapshot.ts). */
export interface EngineSnapshot {
  /** Diagnostic projection of rates already returned by these reads; never used for execution decisions. */
  rates?: { borrowAprContinuous?: number; fundingRateHourly?: number };
  /** The policy's input, with staged USDC taken out of `wallet` and `freeMargin`. */
  policy: PolicyState;
  /** The raw venue reads: what `start` plans from (planStartup) and the low-ETH alert reads. */
  balances: StartBalances;
  rawMargin: number;
  /** When its Hyperliquid reading was taken (HlReading.at; Hyperliquid down: its last good reading's): ActionContext.hlAt. */
  hlAt?: number;
  /** Source timestamp of the actual perpetual equity, when supplied by the venue. */
  hlAccountAtMs?: number;
  staged: Staged;
  /** For a venue that is down, its last good reading; the engine completes each ActionResult's prices from these. */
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
/** What the journal last knew of the legs and the prices (exec/snapshot.ts journaledLegs): FreshOptions.seed. */
export interface JournalSeed {
  legs: LegState;
  prices?: PriceStamp;
}
export interface FreshOptions {
  /** Base reads at or after this block (our last receipt's), falling back across RPCs. */
  minBlock?: number;
  /**
   * HL is polled until it shows this (our last action) for up to EXECUTION.hlReadAfterWriteMs: a reading that still
   * contradicts it is ActionError("unknown"); polls that only failed show Hyperliquid down (its last good reading).
   */
  hlExpect?: LegState;
  /**
   * The journal's last knowledge of the legs: how a venue this process has never read is shown while the other venue
   * answers (down, as for a last good reading), instead of no reading at all.
   */
  seed?: JournalSeed;
  staged: Staged;
  /**
   * The goal the reading is for (the open episode's, else the tick's). A wiring may read more for one goal than for
   * another: cli/engine-venue.ts startReads quotes the start's transfer and waits for its credit only for goal start.
   */
  goal?: Goal;
}
export type ReadFresh = (o: FreshOptions) => Promise<EngineSnapshot>;

// ── Engine (P5d) ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Fixed rules of decision 5: what the keys, the tests and the acceptance assertions assume. */
export const EXECUTION = {
  /** L0: the first attempt, then engine.maxRetries retries after these delays (the last repeats), each with a fresh quote and state. */
  retryDelaysMs: [2_000, 5_000, 15_000],
  /**
   * The unhedged budget (recover.ts overBudget): while this episode's own steps have the hedge off, an L0 retry starts
   * only if, after its delay, this much of engine.maxUnhedgedSeconds (counted from the step that took the hedge off) is
   * left, by the venue the restore acts on (the other one than the retried step's: L2 never retries the venue that
   * failed). It holds the retry, the reading after it should it fail too, and the restore. Live (2026-10-19, stages
   * L1, L3, L5, L7a): a retry's reading and the step's own read 4–10 s past its delay (the short's 4 s, the bridge's
   * 5–11 s), the reading after a failure 1.5–6 s, a restore on Hyperliquid 7–10 s (its read 4–6 s, the order to its
   * done ~3 s), on Base 11–21 s (its read 5–10 s, the tx to its pinned read-back 6–11 s). The live L7a reruns (44–63
   * s unhedged) measured the bridge's retry, its read and attempt, at 16 s and the restore on Hyperliquid after it at
   * ~13 s: 29 s against the 30 s first set here, so a restore on Hyperliquid keeps 40 s (11 s of margin for a slower
   * read through the RPC proxy). On Base 40 s stays: the 16 s was the bridge's attempt, on Base; a retry of the short
   * is a Hyperliquid order (4 s past its delay live; ≤ 10 s assumed with a slow read of both venues), then the reading
   * ≤ 6 s and a Base step ≤ 21 s: 31–37 s.
   */
  restoreReserveMs: { hl: 40_000, base: 40_000 },
  /** A Base tx not mined by its deadline is cancelled at its nonce, never fee-bumped. */
  baseDeadlineMs: { normal: 120_000, urgent: 30_000 },
  /** maxFeePerGas = multiple × base fee + tip, fixed at signing; a cancel pays cancelFeeBump × that. */
  baseFeeMultiple: { normal: 3, urgent: 10 },
  cancelFeeBump: 1.5,
  /** HL orders and signed margin and leverage moves expire this long after signing. */
  hlExpiresAfterMs: 30_000,
  /** How long HL may take to show our last action before its outcome counts as unknown. */
  hlReadAfterWriteMs: 15_000,
  /**
   * How long after a transfer of ours arrived a plan on it waits for its credit to show on the destination (HyperCore,
   * or a lagging RPC, can show it later than the bridge sees it): the start's credit wait (cli/engine-venue.ts) and goal
   * run's arrivals (K4). Past it, the balances are taken as they show.
   */
  creditWaitMs: 5 * 60_000,
  /** How far HL's clock, which judges expiresAfter, may run behind ours. */
  hlClockSkewMs: 2_000,
  /** L4's reduce-only buy-back, one attempt per slippage. */
  buyBackSlippageBps: [50, 150, 300],
  /** isSafe's net-delta floor: max(maxNetDeltaRatio × N, this + 1 lot). */
  netDeltaFloorUsd: 10,
  /** Breakers: a rolling window, and the aborted (non-drill) episodes in it that halt. */
  breakerWindowMs: 24 * 3_600_000,
  maxAbortedEpisodes: 3,
} as const;

/**
 * When an HL key's absence becomes final: HL may accept an order just before `expiresAfter` by its clock and show it
 * hlReadAfterWriteMs later. Until then `unknownOid`, or an unmoved margin or leverage, is pending; after it, none.
 */
export const hlSettleAt = (expiresAfter: number) => expiresAfter + EXECUTION.hlReadAfterWriteMs + EXECUTION.hlClockSkewMs;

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
    /** One run's cap (a run spans `--only` invocations): no stage starts, and a stage stops, at it less the flatten reserve. */
    maxSpendUsd: z.number().positive(),
    /**
     * What the operator authorised across runs (P8c: ≤ $30, reruns included): every live run's spend in the data
     * directory's logs counts, and a run stops (as at its own cap) at what this leaves of it, less the flatten reserve.
     */
    maxTotalSpendUsd: z.number().positive().default(30),
    /**
     * Kept out of the cap for the flatten an aborted run ends with: at least this, or what closing the position at the
     * time may cost at worst when more (acceptance/spend.ts flattenReserve).
     */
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
 * isSafe (engine/safe.ts) holds when |Q·r − S| × mark ≤ max(maxNetDeltaRatio × N, netDeltaFloorUsd + 1 lot × mark)
 * with N = max(Q·r, S) × mark, d_L ≥ emergency_L and d_P ≥ emergency_P, and no key is open.
 */
export interface SafeVerdict {
  safe: boolean;
  netDeltaUsd: number;
  toleranceUsd: number;
  reasons: string[];
}

export interface EngineDeps {
  /** The effective config (overlay included) and its configHash(). */
  config: Config;
  configHash: string;
  /** The `engine` block (config.engine once P5d wires it into the schema). */
  engine: EngineConfig;
  targets: Targets;
  policy: Policy;
  navCreditAccount?: string;
  navCreditHistory?: import("./nav-credit-history.ts").HistoricalNavCredits;
  /** The process's one writer, shared with the bridge. */
  journal: Journal;
  readFresh: ReadFresh;
  actions: Actions;
  alerter: Alerter;
  log: Logger;
  /** loadFaults(), or NO_FAULTS. */
  faults: Faults;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Optional finite-run reservation gate, awaited before every new action attempt. Never bypasses transport admission. */
  groupAdmission?: GroupAdmission;
  /** Optional shared owner exclusion. Release only when the underlying Engine operation settles. */
  enterOperation?: () => () => void;
}

export interface TickResult {
  /**
   * idle: nothing to do, no open key (quiescent) · ran: one group ran · waiting: on a transfer, a pending key, the gas
   * cap or a retry delay · ended: see `end` · halted: L5 (a halted episode still open, or a breaker): emergencies only.
   */
  status: "idle" | "ran" | "waiting" | "ended" | "halted";
  episode?: string;
  end?: EpisodeEnd;
  recovery?: RecoveryLevel;
  safe: SafeVerdict;
  /** Keys still open after this tick. */
  open: OpenAction[];
  reason: string;
  /**
   * Halted only because a venue could not be read, nothing journaled (no L5 marked): a later tick reads again and may
   * go on (a one-shot drive waits for it: cli/engine-venue.ts driveGoal).
   */
  unread?: true;
}

export interface Engine {
  /**
   * One tick: resume() settles every open key through Actions.settle (an open episode continues only under its
   * journaled configHash, else it is aborted to `local`) → readFresh() → invariants pre-empt the goal (an emergency,
   * then the hedge) → continue the open episode or plan `goal` → run one group: Base steps, each confirmed; then the
   * bridge send to Hyperliquid; then Hyperliquid steps; then a withdrawal from Hyperliquid (after the steps that free
   * its USDC). A group ends before any step that needs an arrival. A Hyperliquid action whose reply is lost is re-sent
   * as the identical signed payload (same nonce) until answered or expired; only past its settle horizon, its order
   * not found, does a new attempt sign anew (a restarted process fences the journaled nonce instead).
   */
  tick(goal: Goal, settlementMode?: SettlementMode): Promise<TickResult>;
  /** Observe existing requests/transfers by default; explicit EVM activity may replay/cancel existing keys only. Never plans or retires an episode. */
  reconcile(options?: { evm: SettlementMode }): Promise<ReconciliationResult>;
  /** Journal-only handover after stop/reconciliation. Never settles, reads a venue or submits cleanup itself. */
  prepareFlat(): Promise<FlatPreparation>;
}
export interface FlatPreparation {
  status: "ready" | "blocked" | "retained-protective";
  reasons: string[];
  retiredEpisodeIds: string[];
  retainedEpisodeIds: string[];
  unresolvedKeys: OpenAction[];
  unresolvedTransferIds: string[];
  /** Arrival status alone never establishes credit/accounting proof. Caller must reconcile these separately. */
  arrivedTransferIds: string[];
}
export interface ReconciliationResult {
  keys: { episode: string; step: number; intent: number; settlement: Settlement }[];
  unresolvedKeys: OpenAction[];
  /** Source-action settlement does not imply destination arrival. These liabilities remain separate. */
  unresolvedTransfers: Transfer[];
}
export type CreateEngine = (deps: EngineDeps) => Engine;

// ── The lfa CLI (P7b) and the acceptance stages (P8a) ────────────────────────────────────────────────────────────

export interface LfaCommandSpec {
  /**
   * writer: takes the journal lock, so it is refused while another process holds it, and its one-shot `--execute`
   * rehearses on a fork first · none: reads only · supervisor: never takes the lock or acts on a venue itself (its
   * children are writers), so it is exempt from both.
   */
  lock: "writer" | "none" | "supervisor";
  /** The goal it runs on the engine. */
  goal?: Goal["kind"];
  flags: readonly string[];
}

export const LFA_COMMANDS = {
  status: { lock: "none", flags: [] },
  start: { lock: "writer", goal: "start", flags: ["--execute"] },
  /** The daemon: single writer, SIGHUP reloads the config between episodes; refuses image goals, overlays, LFA_FAULTS and --drill. */
  run: { lock: "writer", goal: "run", flags: ["--emergency-only"] },
  rebalance: { lock: "writer", goal: "run", flags: ["--once", "--execute"] },
  close: { lock: "writer", goal: "flat", flags: ["--consolidate", "--execute"] },
  /** Reaches flat from any state. */
  flatten: { lock: "writer", goal: "flat", flags: ["--execute"] },
  /**
   * With no flag, lists the open keys (keyRef) and the exact commands that settle them; it only reads, so it runs
   * beside `lfa run`. `--applied|--none <episode>:<step>:<intent> --note <why>` journals the operator's `settled`.
   */
  resolve: { lock: "writer", flags: ["--applied", "--none", "--note"] },
  /** Lists scoped deterministic holds; --ack journals one matching retry without clearing any breaker/key. */
  failures: { lock: "writer", flags: ["--ack", "--note"] },
  bridge: { lock: "writer", flags: ["--to", "--usd", "--all", "--execute"] },
  deploy: { lock: "writer", flags: ["--execute"] },
  check: { lock: "none", flags: [] },
  /**
   * Fork only: start → −5% → +5% → close. It journals in its own journal (state/demo/, or a throwaway one: daemon/demo.ts),
   * never the data directory's, and refuses a live data directory: it takes no lock there, so it reads as none.
   */
  demo: { lock: "none", flags: ["--fund", "--fund-hyperliquid", "--move", "--fork-url", "--bridge-delay"] },
  /**
   * The parent supervisor (src/cli/acceptance.ts): `--plan|--rehearse|--execute`, `--from|--only Lk`, `--drill`,
   * `--capital 18|200`, `--trigger plan|minimal|price`, `--new-run` with `--acknowledge-spend <usd>`, `--rebind`;
   * `--child --stage --overlay` is the writer P8a2 spawns per stage. There is no flag that skips the rehearsal.
   */
  acceptance: {
    lock: "supervisor",
    flags: ["--plan", "--rehearse", "--execute", "--from", "--only", "--drill", "--capital", "--trigger", "--new-run", "--acknowledge-spend", "--rebind", "--child", "--stage", "--overlay"],
  },
} as const satisfies Record<string, LfaCommandSpec>;
export type LfaCommand = keyof typeof LFA_COMMANDS;

export const ACCEPTANCE_STAGES = ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L6b", "L7a", "L7b", "L8"] as const;
export type AcceptanceStage = (typeof ACCEPTANCE_STAGES)[number];
