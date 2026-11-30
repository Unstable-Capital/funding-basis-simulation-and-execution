/**
 * What must hold before a stage acts (SERVICE-PLAN P8a1 step 2), and L0's preflight (P8c's table):
 * - the journal's writer lock: this run's in-process; free in a supervised run (P8a2: no `lfa run`, no child, no other
 *   writer holds it; the stage's children take it); no key open, no episode, bridge command or transfer left open;
 * - the expected state, from the venue reads (no position, USDC on both venues; or both legs open, hedged, above
 *   their emergency distances) and from the data directory (the state file's stage, live);
 * - spend so far under the run's limit (spend.ts spendLimit: its cap, or what the authorisation across runs leaves,
 *   less the flatten reserve sized from the position, or the run's full one when more);
 * - BTC moved less than acceptance.maxBtcMove1h (1.5%) in the last hour, before every stage;
 * - a stage that starts at rest (StageSpec.startsAtRest: L5, L6, L6b, L7a): goal run under the defaults plans nothing,
 *   nothing in flight, no hand-over (P.rest), after what they planned was settled first (harness.ts settlePending).
 * L0 adds: the signer is the account's own key; Base USDC and ETH, and Hyperliquid's USDC, within the profile's
 * bounds; live CCTP fast quotes both ways within the fee caps; Hyperliquid's mark within 0.5% of the oracle (the
 * collateral's market price against Morpho's); and the venue's own probes (the executor verified, the swap service's
 * /health, Iris reachable).
 */
import { parseUnits } from "viem";
import { BRIDGE_COMMAND_KIND } from "../bridge/command.ts";
import { feeCapUsd } from "../bridge/config.ts";
import { BRIDGE_KIND, errorLine, type Direction } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { pendingArrival } from "../engine/arrivals.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { belowEmergency, handoverOf, unhedged } from "../engine/safe.ts";
import { EPISODE_KIND, type AcceptanceConfig, type EngineSnapshot, type EpisodePlan } from "../engine/types.ts";
import { rebalancePolicy } from "../rebalance/policy.ts";
import type { Journal } from "../state/journal.ts";
import type { StrategyState } from "../state/store.ts";
import type { Targets } from "../strategy/targets.ts";
import { pp as pct, result, type AssertionResult } from "./assertions.ts";
import { predictPlan, stepLabels } from "./expect.ts";
import type { CapitalProfile } from "./profiles.ts";
import { flattenReserve, limitDetail, spendLimit, type Spend } from "./spend.ts";
import type { StageSpec } from "./stages.ts";


export interface PreconditionInput {
  stage: StageSpec;
  journal: Journal;
  snap: EngineSnapshot;
  targets: Targets;
  config: Config;
  acceptance: AcceptanceConfig;
  spend: Spend;
  /** What earlier live runs spent (the authorisation across runs: maxTotalSpendUsd); default none. */
  priorUsd?: number;
  /**
   * The flatten reserve the run keeps (spend.ts flattenReserve: the larger of the position now and the run's full one);
   * default sized from the position `snap` shows alone.
   */
  reserveUsd?: number;
  btcMove1h: number;
  /** Live: the data directory's state file (its stage must match). */
  state?: StrategyState;
  /**
   * A supervised run's P.lock (P8a2: the supervisor never holds the lock; it must be free for the stage's children).
   * Default: in-process, this run holds the journal's writer lock.
   */
  lock?: AssertionResult;
}

/** The preconditions of `stage` (see the module comment). */
export function preconditions(p: PreconditionInput): AssertionResult[] {
  const out: AssertionResult[] = [];
  const j = p.journal;
  out.push(p.lock ?? result("P.lock", !j.readOnly, j.readOnly ? "the journal is open read-only: another process holds it" : "this run holds the journal's writer lock (no `lfa run` or other writer)"));
  const log = new EpisodeLog(j);
  const keys = log.openIds().flatMap((id) => log.load(id).open);
  const open = [...j.open(EPISODE_KIND).map((a) => `episode ${a.id}`), ...j.open(BRIDGE_COMMAND_KIND).map((a) => `bridge command ${a.id}`), ...j.open(BRIDGE_KIND).map((a) => `transfer ${a.id}`)];
  out.push(result("P.keys", keys.length === 0 && open.length === 0, keys.length || open.length ? `open: ${[...keys.map((k) => `key ${k.episode}:${k.step}:${k.intent}`), ...open].join(", ")}` : "no key, episode, bridge command or transfer open"));
  const s = p.snap.policy;
  const down = p.snap.down.base ?? p.snap.down.hl;
  out.push(result("P.venues", !down, down ? `a venue cannot be read: ${down}` : "both venues read"));
  const hl = p.snap.balances.hyperliquid.withdrawable + p.snap.balances.hyperliquid.spotUsdc;
  if (p.stage.from === "idle") {
    const idle = !(s.collateral > 0) && !(s.debt > 0.01) && !(s.short > 0);
    const both = p.snap.balances.walletUsdc > 0 && hl > 0;
    out.push(result("P.state", idle && both, `${idle ? "no position" : `a position is open (${s.collateral} collateral, ${s.debt.toFixed(2)} debt, ${s.short} short)`}; USDC on Base ${p.snap.balances.walletUsdc.toFixed(2)}, Hyperliquid ${hl.toFixed(2)}${both ? "" : ": both venues must hold USDC"}`));
  } else {
    const legs = s.collateral > 0 && s.short > 0;
    const hedged = legs && !unhedged(s, p.config.monitor.maxNetDeltaRatio);
    const safe = legs && !belowEmergency(s, p.targets);
    out.push(result("P.state", legs && hedged && safe, `${legs ? `both legs open (${s.collateral} collateral, ${s.short} short)` : "the position is not open"}${legs && !hedged ? ", not hedged" : ""}${legs && !safe ? ", a leg below its emergency distance" : ""}`));
  }
  if (p.state) {
    // `lfa deposits` marks a ready, unopened data directory "funded": no position either, as runStart accepts.
    const want = p.stage.from === "idle" ? ["idle", "funded"] : ["hedged"];
    out.push(result("P.dataDir", want.includes(p.state.stage), `the state file says "${p.state.stage}" (expected ${want.map((x) => `"${x}"`).join(" or ")})`));
  }
  const limits = { priorUsd: p.priorUsd ?? 0, reserveUsd: p.reserveUsd ?? flattenReserve(p.acceptance, p.snap, p.config.execution.slippageBps) };
  const limit = spendLimit(p.acceptance, limits);
  out.push(result("P.spend", p.spend.usd < limit, `spent ${p.spend.usd.toFixed(2)} USD so far (costed ${p.spend.costedUsd.toFixed(2)}, loss ${p.spend.lossUsd.toFixed(2)}) ${p.spend.usd < limit ? "<" : "≥"} ${limitDetail(p.acceptance, limits)}`));
  out.push(
    Number.isFinite(p.btcMove1h)
      ? result("P.btc", p.btcMove1h < p.acceptance.maxBtcMove1h, `BTC moved ${pct(p.btcMove1h)} in the last hour (under ${pct(p.acceptance.maxBtcMove1h)})`)
      : result("P.btc", false, "BTC's move over the last hour could not be read (Hyperliquid's candles): no stage starts without it"),
  );
  const rest = restResult(p.stage, p.snap, { config: p.config, targets: p.targets, journal: p.journal });
  if (rest) out.push(rest);
  return out;
}

/**
 * Children a settle before a stage that starts at rest runs at most, one episode each: a hand-over's local, a
 * re-centre, the arrival of its transfer (a re-centre that withdraws from Hyperliquid, or bridges to it, ends with the
 * transfer in flight), and the re-centre that finishes a relever once its margin landed (assertions.ts FOLLOW_UPS).
 */
export const SETTLE_EPISODES = 4;

/** A plan as the records print it: kind/cause [steps], a shrink that keeps with what it keeps (stepLabels). */
export const planLine = (p: Pick<EpisodePlan, "kind" | "cause" | "steps">) => `${p.kind}${p.cause ? `/${p.cause}` : ""} [${stepLabels(p.steps).join(", ")}]`;

/** What a stage settles first under the defaults (pendingSettle). */
export interface PendingSettle {
  /** What is pending, for the record. */
  what: string;
  /** Goal run's plan under the defaults on the reading (engine.ts newEpisode, as predictPlan has it). */
  plan: EpisodePlan;
  /**
   * A child under the defaults settles it: false when goal run plans an emergency or the hedge restore first (the
   * watcher's to act on; P.state or P.rest refuses the stage), or, for a stage that need not start at rest, anything
   * but the arrival or the hand-over pending (its plan check decides).
   */
  settles: boolean;
}

/**
 * What a stage that starts from an open position settles first under the defaults (harness.ts settlePending), on this
 * reading, if anything: for one that starts at rest (StageSpec.startsAtRest), whatever goal run under the defaults would
 * do now (a plan with steps, a transfer of ours in flight, a hand-over to local; nothing: at rest); for any other, only
 * what an earlier stage left for goal run to plan first: an arrival of ours (arrivals.ts pendingArrival: a stage
 * interrupted after its transfer arrived) or a hand-over to local (an overlay's episode the watcher aborted), whose plan
 * the stage's plan check would otherwise see instead of its own. Read-only: `lfa acceptance --plan` predicts it too.
 */
export function pendingSettle(stage: Pick<StageSpec, "from" | "readOnly" | "startsAtRest">, snap: EngineSnapshot, d: { config: Config; targets: Targets; journal: Journal }): PendingSettle | undefined {
  if (stage.readOnly || stage.from !== "hedged") return undefined;
  const arrival = pendingArrival(d.journal);
  const handover = handoverOf(new EpisodeLog(d.journal).newestFirst());
  const plan = predictPlan({ kind: "run" }, snap, { config: d.config, targets: d.targets, policy: rebalancePolicy(d.config, d.targets), journal: d.journal });
  const urgent = plan.kind === "emergency" || plan.kind === "hedge";
  if (stage.startsAtRest) {
    const inFlight = snap.inFlight.map((t) => `transfer ${t.id} in flight (${t.status})`);
    if (plan.steps.length === 0 && inFlight.length === 0 && !handover && !arrival) return undefined;
    const what = [...(handover ? [`a hand-over to goal ${handover.goal.kind}`] : []), ...(arrival ? [`transfer ${arrival.id}'s arrival (${arrival.usd.toFixed(2)} USDC ${arrival.direction})`] : []), ...inFlight, ...(plan.steps.length > 0 ? [`${planLine(plan)}: ${plan.reason}`] : [])].join("; ");
    return { what: `goal run under the defaults plans ${what}`, plan, settles: !urgent };
  }
  if (!arrival && !handover) return undefined;
  const what = handover ? `a hand-over to goal ${handover.goal.kind}` : `transfer ${arrival!.id}'s arrival (${arrival!.usd.toFixed(2)} USDC ${arrival!.direction})`;
  return { what, plan, settles: handover ? !urgent : plan.kind === "arrival" || plan.steps.length === 0 };
}

/** P.rest of a stage that starts at rest (StageSpec.startsAtRest): goal run under the defaults plans nothing now. */
export function restResult(stage: Pick<StageSpec, "id" | "from" | "readOnly" | "startsAtRest">, snap: EngineSnapshot, d: { config: Config; targets: Targets; journal: Journal }): AssertionResult | undefined {
  if (!stage.startsAtRest || stage.readOnly || stage.from !== "hedged") return undefined;
  if (!(snap.policy.collateral > 0 && snap.policy.short > 0)) return result("P.rest", false, "the position is not open: no rest to start from");
  const p = pendingSettle(stage, snap, d);
  if (!p) return result("P.rest", true, `at rest: goal run under the defaults plans nothing (${stage.id} starts only at rest: ${stage.startsAtRest})`);
  return result("P.rest", false, `not at rest: ${p.what}; ${stage.id} starts only at rest (${stage.startsAtRest})`);
}

/** L0's checks from the reading and the bridge (beyond the preconditions and the venue's own probes). */
export async function preflightChecks(p: {
  snap: EngineSnapshot;
  profile: CapitalProfile;
  config: Config;
  quote(usd: number, direction: Direction): Promise<{ feeUsd: number }>;
  signer(): Promise<{ apiWallet: boolean }>;
}): Promise<AssertionResult[]> {
  const out: AssertionResult[] = [];
  const b = p.snap.balances;
  const f = p.profile.preflight;
  try {
    const { apiWallet } = await p.signer();
    out.push(result("L0.signer", !apiWallet, apiWallet ? "the Hyperliquid signer is an API wallet: it cannot withdraw" : "the Hyperliquid signer is the account's own key"));
  } catch (err) {
    out.push(result("L0.signer", false, `the signer could not be checked: ${errorLine(err)}`));
  }
  out.push(result("L0.base", b.walletUsdc >= f.baseUsdcMin && b.walletEth >= f.ethMin, `Base: ${b.walletUsdc.toFixed(2)} USDC (at least ${f.baseUsdcMin}), ${b.walletEth} ETH (at least ${f.ethMin})`));
  const hl = b.hyperliquid.withdrawable + b.hyperliquid.spotUsdc;
  out.push(result("L0.hyperliquid", hl >= f.hlUsdcMin && hl <= f.hlUsdcMax, `Hyperliquid: ${hl.toFixed(2)} USDC (${f.hlUsdcMin}–${f.hlUsdcMax}: both venues hold USDC)`));
  for (const direction of ["toHyperCore", "fromHyperCore"] as const) {
    const usd = 10;
    try {
      const q = await p.quote(usd, direction);
      const cap = feeCapUsd(p.config.bridge, usd);
      out.push(result(`L0.quote.${direction}`, q.feeUsd <= cap + 1e-9, `a ${usd} USD ${p.config.bridge.mode} quote ${direction}: fee ${q.feeUsd.toFixed(4)} (cap ${cap.toFixed(4)})`));
    } catch (err) {
      out.push(result(`L0.quote.${direction}`, false, `no ${direction} quote: ${errorLine(err)}`));
    }
  }
  const s = p.snap.policy;
  const off = Math.abs((s.mark * s.ratio) / s.oracle - 1);
  out.push(result("L0.markOracle", off <= 0.005, `Hyperliquid's mark × ratio ${(s.mark * s.ratio).toFixed(2)} vs the Morpho oracle ${s.oracle.toFixed(2)}: ${pct(off)} apart (at most 0.50%)`));
  return out;
}

/** A $`usd` quote's route fee from a bridge (the venue's or the engine's), USD. */
export const quoteFee = async (bridge: { quote(amount: bigint, d: Direction): Promise<{ fee: bigint }> }, usd: number, d: Direction) => ({ feeUsd: Number((await bridge.quote(parseUnits(usd.toFixed(2), 6), d)).fee) / 1e6 });
