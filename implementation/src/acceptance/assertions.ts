/**
 * The assertions after every stage (SERVICE-PLAN P8c, A1–A11) and each stage's own pass conditions, judged on the
 * stage's evidence (evidence.ts: venue reads and the journal, never stdout). Each returns pass, fail or n/a (nothing
 * to judge, e.g. A6 without a swap) with the numbers it judged.
 *
 * - A1, A2, A4: venue quantities (collateral, debt, short, margin, free USDC) at the oracle and the mark journaled for
 *   the final step of the stage's last episode (check/position.ts's A1, A2, A4 on the legs re-valued there: the margin
 *   moves with the mark by short × Δmark). d_L = target ± 0.6 pp; d_P = target −0.5 / +1.5 pp (the plan's bounds,
 *   judged as they are); lending share ± 3 pp, leverage ± 4%. A2.room, apart: d_P within what the last plan kept off
 *   the margin by design (its transfers' route fees, ADVERSE_MOVE and the taker fee of its short's reductions), which
 *   is not the plan's criterion: a profile may waive A2 where A2.room passes (profiles.ts `waive`, recorded "waived").
 * - A1L, A2L: at the prices read now, each leg at or above the stage's trigger (and so its emergency); ΔP recorded.
 * - A3: |Q·r − S| × mark ≤ max(maxNetDeltaRatio × N, $10 + 1 lot) at the live mark.
 * - A5: transfers as planned: each bridge step's one transfer, none outside them, the count and direction the plan
 *   check expected, the amount within 2% of the step's, each arrived with its fee within its quote, a withdrawal's
 *   Hyperliquid debit the amount plus at most $1.01 (check/position.ts A5 on what the venues show). One still in flight
 *   in the journal whose credit its destination already shows (evidence.ts creditedInFlight) is said so and judged on
 *   what a record of the venues' shows it delivered; never passed on a balance alone, nor when its credit does not show.
 * - A6: each resize's routes through allow-listed routers, its minimum out within maxOracleDeviationBps of its input's
 *   oracle value, `via` the service or the library; live, the executor's own history (check/position.ts A6). Where the
 *   venue records its swaps, a confirmed resizeLong with no synthetic quote fails it.
 * - A7: within each plan, every Base step settled before its first Hyperliquid action; the only exception is an
 *   emergency's free-margin step (its first). A hedge restored first in recovery (engine.ts hedgeFirst: L2's steps on
 *   Hyperliquid before L3 local's repay on Base) is a plan of its own, and the rung's plan after it another: each is
 *   judged on its own, with no exemption.
 * - A8: the executor holds nothing, the wallet ≤ 1000 sats of collateral, ≤ $5 of USDC on each venue beside an open
 *   position, no key open, one transaction per nonce, one transfer per bridge step.
 * - A9: stage loss ≤ 1.5 × the fee estimate + Σ(unhedged notional × |ΔP|) + $0.5; cumulative loss ≤ maxSpendUsd.
 * - A10: each phase's plan matched its expected plan before it acted (a rise's transfer to Hyperliquid staged by one
 *   borrow, or kept by the shrink: expect.ts `staged`), and the engine then planned that plan (a shrink that keeps
 *   counting as the shrink and its borrow: samePlanShape).
 * - A11: each armed point fired as specified (`reject until` = 1 + maxRetries times, or fewer and at least once when
 *   the unhedged budget took its rung early (refusals()), then disarmed; `×n` n times; a kill once), nothing fired where
 *   none was armed, and every episode a drill ended is `aborted:drill` (the breakers do not count it), with no other
 *   aborted episode.
 */
import { formatUnits } from "viem";
import { HL_WITHDRAW_RESERVE_USD } from "../bridge/hypercore.ts";
import { checkHedge, checkLending, checkPerp, checkShares, checkSwaps, checkTransfers, CHECK_TOLERANCE, type CheckResult, type ExecutorCheck, type TransferCheck } from "../check/position.ts";
import type { Config } from "../config/schema.ts";
import { endingFault, type EpisodeState } from "../engine/episode.ts";
import { UNHEDGED_BUDGET } from "../engine/recover.ts";
import { RECOVERY_LEVELS, type AcceptanceConfig, type EngineConfig, type EpisodePlan, type PriceStamp, type StepDone, type StepIntent } from "../engine/types.ts";
import { parseFaults } from "../exec/faults.ts";
import { ADVERSE_MOVE, distances, prefundedShortIndex, type PolicyState } from "../rebalance/policy.ts";
import { TAKER_FEE } from "../perp/venue.ts";
import type { Targets } from "../strategy/targets.ts";
import { REHEARSAL_MAX_UNHEDGED_SECONDS } from "./config.ts";
import { samePlanShape, stepLabels } from "./expect.ts";
import { firings, quotesOf, stageWindows, type StageEvidence, type TrailEntry } from "./evidence.ts";
import type { Spend } from "./spend.ts";
import type { StageCheck, StageSpec } from "./stages.ts";

export interface AssertionResult {
  id: string;
  /** waived: failed, and the capital profile waives it where its `.room` passed (profiles.ts `waive`): not a failure of the stage. */
  status: "pass" | "fail" | "n/a" | "waived";
  detail: string;
}

export const result = (id: string, ok: boolean, detail: string): AssertionResult => ({ id, status: ok ? "pass" : "fail", detail });
export const na = (id: string, detail: string): AssertionResult => ({ id, status: "n/a", detail });
const fromCheck = (r: CheckResult, id: string = r.id): AssertionResult => ({ id, status: r.status, detail: r.detail });
/** A fraction as a percentage, two decimals. */
export const pp = (x: number) => `${(x * 100).toFixed(2)}%`;

type Legs = Omit<PolicyState, "inFlight"> & { lot: number };

/** The legs re-valued at `at`: the oracle and the mark journaled, the short's margin moved with the mark (short × Δmark). */
export function legsAt(s: Legs, at: Pick<PriceStamp, "oracle" | "mark">): Legs {
  return { ...s, oracle: at.oracle, mark: at.mark, margin: s.short > 0 ? s.margin + s.short * (s.mark - at.mark) : s.margin };
}

/**
 * A1, A2 and A4 at the journaled prices `at`, against `targets`, at the plan's bounds. `perpFeeUsd`: what the last
 * phase's plan left off the margin by design (the route fees of its transfers to Hyperliquid: a re-centre's transfer is
 * sized without its fee, unlike a start's; and of its short's reductions ADVERSE_MOVE and the taker fee: policy.ts
 * perpSteps re-adds the released margin net of that room). It is judged apart, as A2.room: d_P within the plan's lower
 * bound less that much. At $200 that is ≈ 0.15 pp after L3; at $18 ≈ 1 pp.
 */
export function assertTargets(s: Legs, at: Pick<PriceStamp, "oracle" | "mark">, targets: Targets, o: { maxEquityUsd?: number; perpFeeUsd?: number } = {}): AssertionResult[] {
  const legs = legsAt(s, at);
  const where = ` (journaled oracle ${at.oracle.toFixed(2)}, mark ${at.mark})`;
  const a1 = fromCheck(checkLending({ legs, targets }));
  const a4 = fromCheck(checkShares({ legs, targets, ...(o.maxEquityUsd !== undefined && { maxEquityUsd: o.maxEquityUsd }) }));
  const a2 = fromCheck(checkPerp({ legs, targets }));
  const fee = o.perpFeeUsd ?? 0;
  const out = [a1, a2];
  if (fee > 0 && legs.short > 0) out.push(roomResult("A2.room", distances({ ...legs, inFlight: false }, targets).perp, targets.perp.target - CHECK_TOLERANCE.perp.below, fee / (legs.short * legs.mark) / (1 + targets.maintenanceMargin), fee, `d_P at the mark ${legs.mark}`, targets.perp.target + CHECK_TOLERANCE.perp.above));
  out.push(a4);
  return out.map((r) => ({ ...r, detail: r.detail + where }));
}

/** `<id>.room`: `got` at least `bound` less `room` (what the plan kept off by design, `usd`), not the plan's criterion. */
function roomResult(id: string, got: number, bound: number, room: number, usd: number, what: string, upper = Infinity): AssertionResult {
  const ok = got >= bound - room - 1e-12 && got <= upper + 1e-12;
  return result(id, ok, `${what} ${pp(got)} ≥ the plan's bound ${pp(bound)} − ${pp(room)} for the ${usd.toFixed(2)} USD its plan kept off the margin by design (route fees, ADVERSE_MOVE and the taker fee of its reductions): not the plan's criterion, the evidence for a waiver`);
}

/** ADVERSE_MOVE and the taker fee of the short's reductions in these episodes, at each step's journaled mark (USD). */
function reductionsKept(ev: StageEvidence, episodes: readonly string[]): number {
  let usd = 0;
  for (const ep of ev.episodes.filter((x) => episodes.includes(x.id))) {
    for (const st of ep.steps) {
      if (st.intents[0]?.target.kind !== "resizeShort" || !st.done) continue;
      const cut = (st.intents[0].pre.short ?? 0) - (st.done.observed.short ?? st.intents[0].pre.short ?? 0);
      if (cut > 0) usd += cut * st.done.prices.mark * (ADVERSE_MOVE + TAKER_FEE);
    }
  }
  return usd;
}

/** A1L, A2L: each leg at or above `targets`' trigger at the prices now (ΔP from the journaled mark in the detail). */
export function assertLive(s: Legs, targets: Targets, journaledMark?: number): AssertionResult[] {
  const d = distances({ ...s, inFlight: false }, targets);
  const dp = journaledMark ? ` · ΔP ${pp(s.mark / journaledMark - 1)} since the final step` : "";
  return [
    s.collateral > 0 ? result("A1L", d.lending >= targets.lending.trigger - 1e-9, `d_L ${pp(d.lending)} at the oracle now ${s.oracle.toFixed(2)} (trigger ${pp(targets.lending.trigger)}, emergency ${pp(targets.lending.emergency)})${dp}`) : na("A1L", "no long"),
    s.short > 0 ? result("A2L", d.perp >= targets.perp.trigger - 1e-9, `d_P ${pp(d.perp)} at the mark now ${s.mark} (trigger ${pp(targets.perp.trigger)}, emergency ${pp(targets.perp.emergency)})${dp}`) : na("A2L", "no short"),
  ];
}

export const assertHedge = (s: Legs, maxNetDeltaRatio: number): AssertionResult => fromCheck(checkHedge({ legs: s, maxNetDeltaRatio }));

/**
 * The most USDC an episode held staged on the chain for its bridge to Hyperliquid: what its borrow, or its shrink that
 * keeps (resizeLong.keep: the shrink and the borrow in one close), staged, as the journaled `staged` of each applied
 * key says (capped at the target LTV on the fresh oracle: what the bridge then sends). Staging only adds until the
 * bridge or local's repay takes it off, so the peak is what was staged.
 */
export const stagedOnChain = (ep: Pick<EpisodeState, "steps">): number =>
  Math.max(0, ...ep.steps.flatMap((s) => s.settled.filter((x) => x.status === "applied").map((x) => s.intents[x.intent]!.staged.chainUsd)));

/** The steps of `kind` in the stage's episodes. */
const stepsOf = (ev: Pick<StageEvidence, "episodes">, kind: string) => ev.episodes.flatMap((ep) => ep.steps.filter((s) => s.intents[0]?.target.kind === kind).map((s) => ({ ep, s })));

/**
 * A drilled `reject until` step's refusals (shortAttempts, bridgeAttempts, A11): the first attempt and
 * engine.maxRetries retries, or fewer (at least one) when the unhedged budget cut its retries: while the episode's own
 * steps had the hedge off, a retry that would leave too little of engine.maxUnhedgedSeconds for the restore is not
 * made, and the step takes its out-of-retries rung at once, its reason beginning with UNHEDGED_BUDGET (recover.ts
 * overBudget). Live, its Base steps take long enough that the bridge's or the short's later retries are cut (L7a on
 * 2026-10-19: 4 refusals and a 100 s window before the budget); a fork rehearsal (maxUnhedgedSeconds 300) cuts none.
 */
function refusals(n: number, want: number, cut: boolean): { ok: boolean; says: string } {
  if (!cut) return { ok: n === want, says: `expected ${want}: the first attempt and engine.maxRetries` };
  return { ok: n >= 1 && n < want, says: `expected ${want}, or fewer and at least 1: the unhedged budget cut its retries` };
}

/** Whether the rung that ended the retries of step `index` of `ep` was the unhedged budget's (its recovery's reason says so). */
const budgetCut = (ep: Pick<EpisodeState, "recoveries">, index: number) => ep.recoveries.some((r) => r.step === index && r.reason.startsWith(UNHEDGED_BUDGET));

/** The bridge steps the stage's episodes ran: their planned amount and the transfer each recorded. */
function bridgeSteps(episodes: readonly EpisodeState[]) {
  return episodes.flatMap((ep) =>
    ep.steps
      .filter((s) => s.intents[0]?.target.kind === "bridge")
      .map((s) => ({ episode: ep.id, index: s.index, target: s.intents[0]!.target as { kind: "bridge"; direction: string; usd: number }, keys: s.intents.map((i) => i.key), transferIds: [...new Set(s.settled.map((x) => ("transferId" in x ? x.transferId : undefined)).filter((x): x is string => x !== undefined))], done: s.done })),
  );
}

/**
 * A5. `expected`: per phase, the plan check's transfer expectation (a direction: one transfer that way; none; either)
 * and the transfers its later episodes may add (an image's or a start's arrival has none; a re-centre to the chain
 * plans none more): the count asserted is the sum where every phase's is known. `read`: the checks are the venues'
 * reads (false: their reads failed and the checks are as journaled, which R.extras fails on its own: a fact not shown
 * is then not A5's failure too). `credited`: transfers still in flight in the journal whose credit their destination
 * already shows (evidence.ts creditedInFlight), with how: each is "credited, the journal not final yet", judged on what
 * the venues' record shows it delivered (its fee within its quote), and not verified without such a record.
 */
export function assertTransfers(ev: StageEvidence, checks: readonly TransferCheck[], expected: { count?: number; directions: string[] }, read = true, credited: ReadonlyMap<string, string> = new Map()): AssertionResult {
  const steps = bridgeSteps(ev.episodes);
  const problems: string[] = [];
  const named = new Map<string, string>();
  for (const s of steps) {
    if (s.transferIds.length > 1) problems.push(`bridge step ${s.episode}:${s.index} adopted ${s.transferIds.length} transfers`);
    for (const id of s.transferIds) named.set(id, `${s.episode}:${s.index}`);
  }
  const moved = ev.transfers.filter((t) => !(t.transfer.status === "failed" && !t.transfer.sourceTx && !t.transfer.sourceMoved));
  // The stage's setup transfer (lfa bridge) is the operator's, outside every episode: counted apart.
  const setups = new Set(ev.phases.map((p) => p.setupTransfer).filter((x): x is string => x !== undefined));
  const ofEpisodes = moved.filter((t) => named.has(t.transfer.id));
  const strays = moved.filter((t) => !named.has(t.transfer.id) && !setups.has(t.transfer.id));
  const setupCount = setups.size;
  if (strays.length > 0) problems.push(`${strays.length} transfer(s) no bridge step names: ${strays.map((t) => t.transfer.id).join(", ")}`);
  if (expected.count !== undefined && ofEpisodes.length !== expected.count) problems.push(`${ofEpisodes.length} transfer(s) by the engine, expected ${expected.count}`);
  for (const [i, dir] of expected.directions.entries()) {
    const t = ofEpisodes[i];
    if (t && t.transfer.direction !== dir) problems.push(`transfer ${t.transfer.id} went ${t.transfer.direction}, expected ${dir}`);
  }
  for (const s of steps) {
    const t = ofEpisodes.find((x) => s.transferIds.includes(x.transfer.id));
    if (!t) continue;
    const amount = Number(formatUnits(t.transfer.amount, 6));
    // What the engine sent (its key's usd) is the transfer, to the cent; against the plan's step ± 2%, except where
    // the engine sends what its borrow or its shrink's keep staged, capped at the target LTV on the fresh oracle
    // (principle 3: the shrink repaid its swap's minimum, not its proceeds, so the room under the LTV is that much less)
    // and, for a keep, at its quote's minimum less the least repay (executor.ts keepTerms: a pure rise's k ≈ x less the
    // sale's slippage and costs).
    const sent = s.keys.find((k) => k.kind === "bridge" && Math.abs(k.usd - amount) <= 0.01);
    if (!sent) problems.push(`transfer ${t.transfer.id}: ${amount.toFixed(2)} USD, not what its bridge step sent (${s.keys.map((k) => (k.kind === "bridge" ? k.usd.toFixed(2) : "?")).join(", ")})`);
    const ep = ev.episodes.find((x) => x.id === s.episode);
    const staged = ep ? stagedOnChain(ep) : 0;
    const capped = amount < s.target.usd && staged > 0 && Math.abs(amount - staged) <= 0.02;
    if (Math.abs(amount - s.target.usd) > 0.02 * s.target.usd + 0.01 && s.target.usd > 0 && !capped) problems.push(`transfer ${t.transfer.id}: ${amount.toFixed(2)} USD against its step's ${s.target.usd.toFixed(2)} (± 2%)`);
  }
  // Arrived, the fee within its quote, a withdrawal's debit: what the venues show (check/position.ts A5). A fact of an
  // arrived transfer the venues did not show (a credit not found, a mint to no one, a debit not in the ledger) is no
  // pass here, as `check` reports it: A5 is what the run of record proves of each transfer.
  const mine = checks.filter((c) => moved.some((t) => t.transfer.id === c.transfer.id));
  // In flight in the journal, its credit already on its destination (the bridge journals an arrival only once its own
  // source reports it: Iris ≈ 10 s after Hyperliquid's credit): not "in flight", and not passed on nothing either.
  const early = mine.filter((c) => c.transfer.status !== "arrived" && c.transfer.status !== "failed" && !c.transfer.note?.includes("CHECK MANUALLY") && credited.has(c.transfer.id));
  const final = mine.filter((c) => !early.includes(c));
  const venue = final.length > 0 ? checkTransfers({ transfers: final }) : undefined;
  if (venue?.status === "fail") problems.push(venue.detail);
  for (const c of early) {
    const amount = Number(formatUnits(c.transfer.amount, 6));
    const fee = Number(formatUnits(c.transfer.fee, 6));
    const what = `${c.transfer.id} is credited (${credited.get(c.transfer.id)}), the journal not final yet (${c.transfer.status})`;
    if (c.receivedUsd === undefined) {
      if (read) problems.push(`${what}, and no record of the venues' shows what it delivered: not verified`);
    } else if (amount - c.receivedUsd > fee + 1e-6) problems.push(`${what}: ${c.receivedUsd.toFixed(2)} received of ${amount.toFixed(2)}, a fee of ${(amount - c.receivedUsd).toFixed(2)} over its quote's ${fee.toFixed(2)}`);
  }
  const unverified = mine.flatMap((c) => [
    ...(c.transfer.status === "arrived" && c.receivedUsd === undefined ? [`${c.transfer.id}: what its destination received`] : []),
    ...(c.transfer.direction === "fromHyperCore" && c.transfer.status !== "failed" && !c.hlDebit ? [`${c.transfer.id}: Hyperliquid's debit`] : []),
  ]);
  if (read && unverified.length > 0) problems.push(`not shown by the venues: ${unverified.join("; ")}`);
  for (const t of moved) {
    if (t.transfer.direction === "fromHyperCore" && t.sourceDebitUsd > HL_WITHDRAW_RESERVE_USD + 1e-9) problems.push(`transfer ${t.transfer.id}: Hyperliquid debited ${t.sourceDebitUsd} on top of the amount (at most ${HL_WITHDRAW_RESERVE_USD})`);
  }
  if (moved.length === 0 && (expected.count ?? 0) === 0) return result("A5", problems.length === 0, problems.join("; ") || "no transfer, as planned");
  const status = (t: (typeof moved)[number]) => (early.some((c) => c.transfer.id === t.transfer.id) ? `credited on its destination, the journal not final yet: ${t.transfer.status}` : t.transfer.status);
  const detail = `${ofEpisodes.length} by the engine${setupCount ? ` + ${setupCount} setup` : ""}: ${moved.map((t) => `${t.transfer.id} ${t.transfer.direction} ${formatUnits(t.transfer.amount, 6)} (fee ≤ ${formatUnits(t.transfer.fee, 6)}, ${status(t)}${t.arrivedAt ? ` in ${((t.arrivedAt - t.startedAt) / 1000).toFixed(0)} s` : ""})`).join("; ")}${venue ? ` · ${venue.detail}` : ""}${early.length ? ` · ${early.map((c) => `${c.transfer.id}: ${credited.get(c.transfer.id)}${c.receivedUsd !== undefined ? ` (${c.receivedUsd.toFixed(2)} of ${formatUnits(c.transfer.amount, 6)} received, fee ≤ ${formatUnits(c.transfer.fee, 6)})` : ""}`).join("; ")}` : ""}`;
  return result("A5", problems.length === 0, problems.length ? `${problems.join("; ")} · ${detail}` : detail);
}

/** A confirmed resizeLong that moved the long by less than this (USD at its oracle) supplied or did nothing: no swap. */
const SUPPLY_ONLY_USD = 2;

/**
 * A6 on the resizes the stage signed: each quote's router allow-listed (the executor calls only such), `via` one of
 * `via` (live: the service, or the in-process library when it is down; a fork's scripted router), and the least
 * output within maxOracleDeviationBps of the input's oracle value. With the executor's history (live, a fork), its
 * routers and approvals too.
 */
export function assertSwaps(ev: StageEvidence, o: { allowList: readonly string[]; via: readonly string[]; maxOracleDeviationBps: number; collateralDecimals: number; loanDecimals: number; oracle: number; executor?: ExecutorCheck; recorded?: boolean }): AssertionResult {
  const problems: string[] = [];
  const lines: string[] = [];
  // Each confirmed resize of the long that traded was quoted and signed through the recording resizer (one record per
  // prepare: a retried step may have more): fewer records than such resizes is a resize no quote of which was seen. A
  // resize that only supplied the wallet's collateral, or did nothing, swaps nothing: one that moved the long by more
  // than SUPPLY_ONLY_USD at its oracle (A8 allows ≤ 1000 sats in the wallet, ≈ $1) traded.
  // The long after the step: its done's observation, else (a done journaled after a restart observes nothing) the next step's reading.
  const after = (ep: EpisodeState, index: number, observed?: number) => observed ?? ep.steps.find((x) => x.index > index && x.intents[0]?.pre.collateral !== undefined)?.intents[0]!.pre.collateral;
  const traded = stepsOf(ev, "resizeLong").filter(({ ep, s }) => {
    const pre = s.intents[0]!.pre.collateral;
    const post = s.done && after(ep, s.index, s.done.observed.collateral);
    return s.done !== undefined && pre !== undefined && post !== undefined && Math.abs(post - pre) * s.done.prices.oracle > SUPPLY_ONLY_USD;
  });
  // A supervised daemon phase's resizes (L5's `lfa run`) were quoted in a process that records none: the executor's
  // history judges them where it can be read.
  const daemonEpisodes = new Set(ev.phases.filter((p) => p.unrecorded).flatMap((p) => p.episodes));
  const byDaemon = traded.filter(({ ep }) => daemonEpisodes.has(ep.id)).length;
  const resized = traded.length - byDaemon;
  if (o.recorded && resized > ev.swaps.length) problems.push(`${resized} resizeLong confirmed, ${ev.swaps.length} quote(s) recorded: a resize confirmed without a synthetic quote`);
  const max = o.maxOracleDeviationBps / 10_000;
  const allowed = (r: string) => o.allowList.some((x) => x.toLowerCase() === r.toLowerCase());
  for (const r of ev.swaps) {
    const qs = quotesOf(r);
    if (qs.length === 0) continue;
    for (const q of qs) {
      if (!allowed(q.router)) problems.push(`${r.kind}: router ${q.router} is not allow-listed`);
      if (q.spender.toLowerCase() !== q.router.toLowerCase()) problems.push(`${r.kind}: spender ${q.spender} is not the router ${q.router}`);
      if (!o.via.includes(q.via)) problems.push(`${r.kind}: quoted via ${q.via}, expected ${o.via.join(" or ")}`);
    }
    const min = qs.reduce((a, q) => a + q.minAmountOut, 0n);
    // A grow buys collateral with loan tokens, a shrink sells it: both legs valued at the oracle.
    const inputUsd = r.kind === "grow" ? Number(formatUnits(r.input, o.loanDecimals)) : Number(formatUnits(r.input, o.collateralDecimals)) * o.oracle;
    const minUsd = r.kind === "grow" ? Number(formatUnits(min, o.collateralDecimals)) * o.oracle : Number(formatUnits(min, o.loanDecimals));
    const under = inputUsd > 0 ? 1 - minUsd / inputUsd : 0;
    if (under > max + 1e-9) problems.push(`${r.kind}: the least output is ${pp(under)} under its input's oracle value (at most ${pp(max)})`);
    lines.push(`${r.kind} via ${qs.map((q) => `${q.aggregator} (${q.via})`).join(", ")}, min ${pp(under)} under the oracle`);
  }
  const executor = o.executor ? checkSwaps({ executor: o.executor, maxOracleDeviationBps: o.maxOracleDeviationBps }) : undefined;
  if (executor?.status === "fail") problems.push(executor.detail);
  // On a venue that records its swaps, lfa run's resizes pass only where the executor's history judged them: read, and
  // holding a priced call for each (its routers and its minimum against the oracle); never on nothing seen.
  if (byDaemon > 0 && o.recorded) {
    const priced = o.executor ? o.executor.calls.filter((c) => !c.unpriced).length : 0;
    if (!o.executor) problems.push(`${byDaemon} resize(s) by lfa run (it records no quote) not judged: the executor's history could not be read`);
    else if (priced < byDaemon) problems.push(`${byDaemon} resize(s) by lfa run (it records no quote), ${priced} priced executor call(s) in the stage's blocks: a resize the executor's history did not judge`);
    else lines.push(`${byDaemon} resize(s) by lfa run (it records no quote): judged on the executor's history (${priced} priced call(s))`);
  }
  if (lines.length === 0 && !executor && problems.length === 0) return na("A6", traded.length > 0 && !o.recorded ? `${traded.length} resizeLong confirmed; this venue does not record its swaps (sim-world's actions hard-wire paperResizer): not judged` : "no swap quoted in this stage");
  const detail = [...lines, ...(executor ? [executor.detail] : [])].join("; ") || "no quote";
  return result("A6", problems.length === 0, problems.length ? `${problems.join("; ")} · ${detail}` : detail);
}

const BASE_KINDS = new Set(["resizeLong", "borrow", "repay"]);
const HL_KINDS = new Set(["resizeShort", "addMargin", "removeMargin"]);

/**
 * A7 on the trail: within each plan (an episode's entries between two plans), no Hyperliquid action (intent) before
 * every Base step's keys of that plan recorded so far are settled, with an initial emergency margin top-up allowed.
 * A prefunded forward grow instead requires every predecessor in its explicitly serial plan to be complete.
 */
export function assertOrder(trail: readonly TrailEntry[], episodes: readonly EpisodeState[]): AssertionResult {
  const problems: string[] = [];
  let checked = 0;
  for (const ep of episodes) {
    const es = trail.filter((e) => e.episode === ep.id);
    // Plans in journal order: the planned one, each replanned, each L2 recovery's steps.
    const original = es[0]?.data.plan as EpisodePlan | undefined;
    let plan = { kind: original?.kind ?? ep.planKind, base: 0, size: original?.steps.length ?? 0, prefunded: !!original && prefundedShortIndex(original) >= 0 };
    const completed = new Set<number>();
    const serialIntents = new Map<number, { count: number; unsettled: Set<number> }>();
    let openBase = new Set<string>();
    let seenHl = false;
    for (const e of es) {
      if (e.phase === "replanned" || (e.phase === "recovery" && e.data.steps)) {
        const steps = (e.phase === "replanned" ? (e.data.plan as EpisodePlan) : { steps: e.data.steps as EpisodePlan["steps"], kind: "hedge" as const });
        plan = { kind: steps.kind, base: plan.base + plan.size, size: steps.steps.length, prefunded: prefundedShortIndex(steps) >= 0 };
        openBase = new Set();
        seenHl = false;
        continue;
      }
      if (e.index === undefined) continue;
      if (plan.prefunded && e.phase === "settled" && (e.data.status === "applied" || e.data.status === "none"))
        serialIntents.get(e.index)?.unsettled.delete(Number(e.data.intent));
      if (e.phase === "done") {
        if (plan.prefunded && serialIntents.get(e.index)?.unsettled.size)
          problems.push(`${ep.id} step ${e.index}: prefunded growth completed before its intents settled`);
        completed.add(e.index);
      }
      if (e.phase === "intent") {
        const i = e.data as StepIntent;
        const kind = i.target.kind;
        if (plan.prefunded) {
          const keys = serialIntents.get(e.index) ?? { count: 0, unsettled: new Set<number>() };
          keys.unsettled.add(keys.count++); serialIntents.set(e.index, keys);
          checked++;
          for (let prior = plan.base; prior < e.index; prior++)
            if (!completed.has(prior)) problems.push(`${ep.id} step ${e.index} (${kind}): prefunded growth acted before step ${prior} completed`);
          continue;
        }
        const key = `${e.index}:${JSON.stringify(i.key)}`;
        if (BASE_KINDS.has(kind) || (kind === "bridge" && i.target.kind === "bridge" && (i.target as { direction: string }).direction === "toHyperCore")) {
          if (seenHl && BASE_KINDS.has(kind)) problems.push(`${ep.id} step ${e.index} (${kind}): a Base step after a Hyperliquid action of its plan`);
          openBase.add(key);
        } else if (HL_KINDS.has(kind)) {
          const freeMarginFirst = plan.kind === "emergency" && e.index === plan.base && kind === "addMargin";
          if (!freeMarginFirst) {
            checked++;
            if (openBase.size > 0) problems.push(`${ep.id} step ${e.index} (${kind}): a Hyperliquid action before the plan's Base step(s) settled`);
            seenHl = true;
          }
        }
      } else if (e.phase === "settled") {
        for (const k of [...openBase]) if (k.startsWith(`${e.index}:`)) openBase.delete(k);
      }
    }
  }
  if (checked === 0 && problems.length === 0) return na("A7", "no Hyperliquid action after a Base step");
  return result("A7", problems.length === 0, problems.join("; ") || `${checked} action(s) checked against their plan's settlement dependencies`);
}

/** A8. `holdings`: the executor's balances (absent: not read); `flat`: no position (the USDC on each venue is all there is). */
export function assertClean(ev: StageEvidence, o: { collateralDecimals: number; holdings?: { executorUsdc: number; executorCollateral: number } }): AssertionResult {
  const s = ev.after.policy;
  const problems: string[] = [];
  const notes: string[] = [];
  if (o.holdings) {
    if (o.holdings.executorUsdc > 0 || o.holdings.executorCollateral > 0) problems.push(`the executor holds ${o.holdings.executorUsdc} USDC and ${o.holdings.executorCollateral} collateral`);
    else notes.push("executor empty");
  } else notes.push("executor not read");
  const sats = (s.walletCollateral ?? 0) * 10 ** o.collateralDecimals;
  if (sats > 1000 + 1e-6) problems.push(`the wallet holds ${sats.toFixed(0)} base units of collateral (at most 1000)`);
  const open = s.collateral > 0 || s.short > 0;
  if (open) {
    if (ev.after.balances.walletUsdc > 5) problems.push(`${ev.after.balances.walletUsdc.toFixed(2)} USDC unstaged in the wallet (at most 5)`);
    const free = ev.after.balances.hyperliquid.withdrawable + ev.after.balances.hyperliquid.spotUsdc;
    if (free > 5) problems.push(`${free.toFixed(2)} USDC free on Hyperliquid beside the short (at most 5)`);
  }
  const keysOpen = ev.episodes.flatMap((ep) => ep.open);
  if (keysOpen.length > 0) problems.push(`${keysOpen.length} key(s) open`);
  if (ev.episodes.some((ep) => !ep.end)) problems.push(`episode(s) left open: ${ev.episodes.filter((ep) => !ep.end).map((ep) => ep.id).join(", ")}`);
  // One transaction per nonce: no two keys at one nonce both applied.
  const applied = new Map<number, number>();
  for (const ep of ev.episodes) {
    for (const st of ep.steps) {
      for (const x of st.settled) {
        const k = st.intents[x.intent]?.key;
        if (x.status === "applied" && k?.kind === "baseTx") applied.set(k.nonce, (applied.get(k.nonce) ?? 0) + 1);
      }
    }
  }
  const doubled = [...applied].filter(([, n]) => n > 1);
  if (doubled.length > 0) problems.push(`nonce(s) applied twice: ${doubled.map(([n]) => n).join(", ")}`);
  notes.push(`${applied.size} nonce(s), one transaction each`);
  return result("A8", problems.length === 0, [...problems, ...notes].join("; "));
}

/** A9: the stage's loss within its fees and the price risk of its unhedged windows; the run's within maxSpendUsd. */
export function assertLoss(ev: StageEvidence, o: { stage: Spend; cumulative: Spend; estimateUsd: number; maxSpendUsd: number; maxNetDeltaRatio: number }): AssertionResult {
  const windows = stageWindows(ev, o.maxNetDeltaRatio);
  const risk = windows.reduce((a, w) => a + w.notionalUsd * w.move, 0);
  const allowed = 1.5 * o.estimateUsd + risk + 0.5;
  const ok = o.stage.lossUsd <= allowed + 1e-9 && o.cumulative.lossUsd <= o.maxSpendUsd + 1e-9;
  return result(
    "A9",
    ok,
    `stage loss ${o.stage.lossUsd.toFixed(2)} USD (costed ${o.stage.costedUsd.toFixed(2)}) ≤ 1.5 × ${o.estimateUsd.toFixed(2)} + ${risk.toFixed(2)} of unhedged price risk + 0.50 = ${allowed.toFixed(2)}; cumulative loss ${o.cumulative.lossUsd.toFixed(2)} (costed ${o.cumulative.costedUsd.toFixed(2)}) ≤ ${o.maxSpendUsd}`,
  );
}

/**
 * A10: every phase's plan check passed before it acted, the first episode it began was planned as predicted (its shape:
 * samePlanShape, a shrink that keeps as the shrink and its borrow), and it began no other but what a transfer its
 * episodes sent brings, begun after it arrived (FOLLOW_UPS per transfer: its arrival, and the re-centre that finishes a
 * relever once its margin landed, policy.ts): an unplanned second re-centre that bridges nothing is caught by no other
 * assertion (A9's estimate grows with what was traded, A5 counts transfers only).
 */
export function assertPlans(ev: StageEvidence): AssertionResult {
  const problems: string[] = [];
  const lines: string[] = [];
  for (const p of ev.phases) {
    if (p.outcome === "skipped") {
      lines.push(`${p.name}: skipped (${p.trigger})`);
      continue;
    }
    if (!p.check || !p.predicted) {
      problems.push(`${p.name}: no plan check`);
      continue;
    }
    if (!p.check.ok) problems.push(`${p.name}: ${p.check.problems.join("; ")}`);
    const first = ev.episodes.find((ep) => p.episodes.includes(ep.id));
    const planned = first && plannedPlan(first, ev.trail);
    if (planned && !samePlanShape(planned, p.predicted)) {
      problems.push(`${p.name}: the engine planned ${planned.kind}${planned.cause ? `/${planned.cause}` : ""} (${stepLabels(planned.steps).join(", ")}), not the plan checked (${p.check.steps.join(", ")})`);
    }
    const extra = beyondPlan(ev, p.episodes);
    if (extra.length > 0) problems.push(`${p.name}: ${extra.length} episode(s) beyond its plan (not the arrival of a transfer it sent): ${extra.map((ep) => `${ep.id} ${ep.planKind}${ep.plan.cause ? `/${ep.plan.cause}` : ""}`).join(", ")}`);
    lines.push(`${p.name}: ${p.predicted.kind}${p.predicted.cause ? `/${p.predicted.cause}` : ""} [${p.check.steps.join(", ")}] · ${p.check.transfer.reason}`);
  }
  return result("A10", problems.length === 0, [...problems, ...lines].join(" · "));
}

/**
 * Episodes a transfer's arrival may bring: its arrival (planArrival) and, for a relever whose long could grow only as
 * far as its short could follow, the re-centre that finishes it once the margin has landed (policy.ts recentre).
 */
const FOLLOW_UPS = 2;

/** A phase's episodes after its first that no transfer its episodes sent brought (FOLLOW_UPS per transfer, each begun after it arrived). */
function beyondPlan(ev: StageEvidence, ids: readonly string[]): EpisodeState[] {
  const eps = ev.episodes.filter((ep) => ids.includes(ep.id));
  const sent = new Set(bridgeSteps(eps).flatMap((s) => s.transferIds));
  const arrivals = ev.transfers.filter((t) => sent.has(t.transfer.id) && t.arrivedSeq !== undefined).flatMap((t) => Array<number>(FOLLOW_UPS).fill(t.arrivedSeq!));
  const began = (ep: EpisodeState) => ev.trail.find((e) => e.episode === ep.id && e.phase === "planned")?.seq ?? Infinity;
  const extra: EpisodeState[] = [];
  for (const ep of eps.slice(1)) {
    const at = arrivals.findIndex((a) => a < began(ep));
    if (at >= 0) arrivals.splice(at, 1);
    else extra.push(ep);
  }
  return extra;
}

/** An episode's plan as first planned (its `planned` entry). */
function plannedPlan(ep: EpisodeState, trail: readonly TrailEntry[]): EpisodePlan | undefined {
  return trail.find((e) => e.episode === ep.id && e.phase === "planned")?.data.plan as EpisodePlan | undefined;
}

/** A11 (see the module comment); `maxRetries` is engine.maxRetries. */
export function assertFaults(ev: StageEvidence, maxRetries: number): AssertionResult {
  const problems: string[] = [];
  const lines: string[] = [];
  for (const p of ev.phases) {
    const fired = firings(ev.trail).filter((f) => p.episodes.includes(f.episode));
    if (!p.drill) {
      if (fired.length > 0) problems.push(`${p.name}: ${fired.length} fault(s) fired with none armed`);
      continue;
    }
    for (const spec of parseFaults(p.drill)) {
      const here = fired.filter((f) => f.point === spec.point && f.kind === spec.kind);
      const rung = spec.until === undefined ? undefined : spec.until === "recovery" ? 1 : RECOVERY_LEVELS.indexOf(spec.until);
      const recovered = rung === undefined ? undefined : ev.trail.find((e) => e.phase === "recovery" && p.episodes.includes(e.episode) && RECOVERY_LEVELS.indexOf(e.data.level as (typeof RECOVERY_LEVELS)[number]) >= rung);
      // A `reject until` fires at each attempt of its step until the rung: 1 + maxRetries, or fewer when the unhedged
      // budget took the rung early (refusals()).
      const want = spec.until ? refusals(here.length, 1 + maxRetries, String(recovered?.data.reason ?? "").startsWith(UNHEDGED_BUDGET)) : { ok: here.length === (spec.times ?? 1), says: `expected ${spec.times ?? 1}` };
      if (!want.ok) problems.push(`${p.name}: ${spec.kind}@${spec.point} fired ${here.length} time(s), ${want.says}`);
      if (spec.until) {
        if (!recovered) problems.push(`${p.name}: ${spec.kind}@${spec.point} until ${spec.until}: no recovery past it was journaled`);
        else if (here.some((f) => f.seq > recovered.seq)) problems.push(`${p.name}: ${spec.kind}@${spec.point} fired after its recovery (${recovered.data.level}): not disarmed`);
      }
      lines.push(`${spec.kind}@${spec.point}${spec.until ? ` until ${spec.until}` : spec.times ? ` ×${spec.times}` : ""}: ${here.length}`);
    }
  }
  for (const ep of ev.episodes) {
    // The engine's own rule (episode.ts endingFault): the failure whose rung started the rewind, else the last one.
    const drilled = endingFault(ep) !== undefined;
    if (ep.end === "aborted" && ep.endedBy !== "operator") {
      problems.push(`${ep.id} ended aborted${drilled ? " though a drill caused it (not aborted:drill: the breakers would count it)" : ", not by a drill"}: ${ep.recoveries.at(-1)?.reason ?? ""}`);
    }
    if (ep.end === "aborted:drill" && !drilled) problems.push(`${ep.id} ended aborted:drill, but the failure that ended it hit no armed fault`);
  }
  if (lines.length === 0 && problems.length === 0) return na("A11", "no drill armed, none fired");
  return result("A11", problems.length === 0, [...problems, ...lines].join("; "));
}

// ── Stage checks ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The time bounds of the stage checks (K9). "live" (the live venues; sim-world, whose simulated clock runs at live
 * speed): the plan's, for Base's 2 s blocks: an emergency's legs within 60 s of its plan, L4's net long within 30 s, an
 * unhedged window within engine.maxUnhedgedSeconds (60). "fork" (a rehearsal: `lfa acceptance --rehearse`, the
 * rehearsal before every `--execute`, the fork twins): anvil fetches remote state for every block and each real
 * route's swap, so the same steps take minutes (L6's emergency 134–151 s on the real-route twin, even run alone; L1's
 * window 112 s): every one of those bounds is FORK_TIME_BOUND_SECONDS (the rehearsal's engine.maxUnhedgedSeconds too:
 * config.ts rehearsalConfigs). The measured time is always in the check's detail, with the bound it was judged by.
 */
export type TimingMode = "live" | "fork";
export const FORK_TIME_BOUND_SECONDS = REHEARSAL_MAX_UNHEDGED_SECONDS;
/** A bound of `liveSeconds` in `mode`, and how the detail names it. */
export function timeBound(mode: TimingMode | undefined, liveSeconds: number): { seconds: number; says: string } {
  // A bound the fork's does not widen (a rehearsal judged under rehearsalConfigs, whose maxUnhedgedSeconds is already
  // the fork's) is said plainly: never "300 s live".
  if (mode !== "fork" || liveSeconds >= FORK_TIME_BOUND_SECONDS) return { seconds: liveSeconds, says: `at most ${liveSeconds} s` };
  const seconds = Math.max(liveSeconds, FORK_TIME_BOUND_SECONDS);
  return { seconds, says: `at most ${seconds} s on a fork, ${liveSeconds} s live` };
}

export interface StageCheckInput {
  /** Which time bounds judge the stage (see TimingMode; default "live"). */
  timing?: TimingMode;
  stage: StageSpec;
  ev: StageEvidence;
  /** The base config's targets (the defaults). */
  targets: Targets;
  engine: EngineConfig;
  acceptance: AcceptanceConfig;
  maxNetDeltaRatio: number;
  holdings?: { executorUsdc: number; executorCollateral: number };
  cumulative: Spend;
  /** The targets each phase ran under. */
  phaseTargets: Targets[];
}

const doneEntries = (ev: StageEvidence, episode: string) => ev.trail.filter((e) => e.episode === episode && e.phase === "done");
/** The step kind of a trail entry's step (its intent's target; one target per step, whatever its attempts). */
const stepKind = (trail: readonly TrailEntry[], e: Pick<TrailEntry, "episode" | "index">) => (trail.find((i) => i.phase === "intent" && i.episode === e.episode && i.index === e.index)?.data as StepIntent | undefined)?.target.kind;

/** The stage's own conditions (StageSpec.checks), each `<stage>.<check>`. */
export function stageChecks(c: StageCheckInput): AssertionResult[] {
  return c.stage.checks.flatMap((k) => {
    const id = `${c.stage.id}.${k}`;
    try {
      return CHECKS[k](c, id);
    } catch (err) {
      return [result(id, false, `could not be judged: ${(err as Error).message}`)];
    }
  });
}

/**
 * The most a consolidating close (L8) may leave on Hyperliquid: planFlat withdraws all but HL_WITHDRAW_RESERVE_USD
 * ($1.01: Hyperliquid's $1 fee and HyperEVM's gas), in whole cents, and Hyperliquid may charge only the gas (the
 * mainnet ledger, 2026-10-15: $1.002189 on the account's first withdrawal, $0.001631 on the next), leaving ≈ $1.008
 * plus up to a cent of rounding: the reserve and a cent.
 */
export const CLOSED_HL_MAX_USD = HL_WITHDRAW_RESERVE_USD + 0.01;

const CHECKS: Record<StageCheck, (c: StageCheckInput, id: string) => AssertionResult | AssertionResult[]> = {
  transferWithin120s(c, id) {
    const t = c.ev.transfers.find((x) => x.arrivedAt !== undefined);
    const planned = c.ev.phases[0]?.check?.transfer;
    if (!t && planned?.expect === "none") return na(id, `no transfer planned (${planned.reason})`);
    if (!t) return result(id, false, "no transfer arrived");
    const s = (t.arrivedAt! - t.startedAt) / 1000;
    return result(id, s <= 120, `transfer ${t.transfer.id} arrived in ${s.toFixed(0)} s (at most 120)`);
  },
  longConfirmed(c, id) {
    const grown = stepsOf(c.ev, "resizeLong").find(({ s }) => s.done && (s.done.observed.collateral ?? 0) > 0);
    return result(id, grown !== undefined, grown ? `the long opened (${grown.s.done!.observed.collateral} collateral) and was confirmed` : "no resizeLong confirmed with collateral");
  },
  shortAttempts(c, id) {
    const want = 1 + c.engine.maxRetries;
    const refused = stepsOf(c.ev, "resizeShort").map(({ ep, s }) => ({ n: s.failed.filter((f) => f.class === "refused").length, cut: budgetCut(ep, s.index) }));
    const most = refused.reduce((a, x) => (x.n > a.n ? x : a), { n: 0, cut: false });
    const r = refusals(most.n, want, most.cut);
    return result(id, r.ok, `the short refused ${most.n} time(s) (${r.says})`);
  },
  flatAfterRewind(c, id) {
    const l4 = c.ev.episodes.some((ep) => ep.recoveries.some((r) => r.level === "L4"));
    const s = c.ev.after.policy;
    const flat = s.collateral === 0 && s.debt < 0.01 && s.short === 0;
    return result(id, l4 && flat, `${l4 ? "L4 took the start to flat" : "no L4"}; ${flat ? "idle: no collateral, debt or short" : `left ${s.collateral} collateral, ${s.debt} debt, ${s.short} short`}`);
  },
  unhedgedWithinLimit(c, id) {
    const w = stageWindows(c.ev, c.maxNetDeltaRatio);
    const longest = Math.max(0, ...w.map((x) => x.seconds));
    const b = timeBound(c.timing, c.engine.maxUnhedgedSeconds);
    return result(id, longest <= b.seconds, `longest unhedged window ${longest.toFixed(0)} s (${b.says}: engine.maxUnhedgedSeconds ${c.engine.maxUnhedgedSeconds}) over ${w.length} window(s)`);
  },
  splitAfterStart(c, id) {
    const b = c.ev.after.balances;
    const hl = b.hyperliquid.withdrawable + b.hyperliquid.spotUsdc;
    const share = b.walletUsdc / (b.walletUsdc + hl);
    return result(id, Math.abs(share - c.targets.lendingShare) <= CHECK_TOLERANCE.share, `Base ${b.walletUsdc.toFixed(2)} · Hyperliquid ${hl.toFixed(2)} USDC: Base's share ${pp(share)} (the split's ${pp(c.targets.lendingShare)} ± ${pp(CHECK_TOLERANCE.share)})`);
  },
  arrivalThenOpen(c, id) {
    const t = c.ev.transfers.find((x) => x.arrivedSeq !== undefined && c.ev.episodes.some((ep) => ep.steps.some((s) => s.done?.transferId === x.transfer.id)));
    if (!t) return result(id, false, "no transfer of the start arrived");
    const long = c.ev.trail.find((e) => e.phase === "settled" && e.data.status === "applied" && e.seq > t.arrivedSeq! && stepKind(c.ev.trail, e) === "resizeLong");
    const short = c.ev.trail.find((e) => e.phase === "intent" && (e.data as StepIntent).target.kind === "resizeShort" && e.seq > t.arrivedSeq!);
    const ok = long !== undefined && short !== undefined && long.seq < short.seq;
    return result(id, ok, ok ? `arrival (seq ${t.arrivedSeq}) → the long's receipt (seq ${long!.seq}) → the short (seq ${short!.seq})` : "the arrival, the long's receipt and the short not in that order");
  },
  leverageSetting(c, id) {
    const s = c.ev.after.policy;
    return result(id, s.perpLeverage === c.targets.perpLeverage, `Hyperliquid's setting ${s.perpLeverage ?? "none"}x (R0b: max(ceil(1 / m_t), 10) = ${c.targets.perpLeverage}x)`);
  },
  restartFollowedTransfer(c, id) {
    const killed = firings(c.ev.trail).filter((f) => f.kind === "kill");
    if (killed.length === 0) return na(id, "no kill drill fired (run with --drill)");
    const restarts = c.ev.phases.reduce((a, p) => a + p.restarts.length, 0);
    const steps = stepsOf(c.ev, "bridge");
    const one = steps.every(({ s }) => new Set(s.settled.map((x) => ("transferId" in x ? x.transferId : undefined)).filter(Boolean)).size <= 1);
    const completed = c.ev.episodes.filter((ep) => steps.some((x) => x.ep.id === ep.id)).every((ep) => ep.end === "completed");
    return result(id, restarts >= 1 && one && completed, `${restarts} restart(s) with the same config hash; ${one ? "each bridge step one transfer, never resent" : "a bridge step adopted two transfers"}; ${completed ? "its episode completed" : "its episode did not complete"}`);
  },
  bumpedGrowRefused(c, id) {
    const bumped = firings(c.ev.trail).find((f) => f.kind === "minOutBump");
    if (!bumped) return na(id, "no minOutBump drill fired (run with --drill)");
    const ep = c.ev.episodes.find((x) => x.id === bumped.episode)!;
    const st = ep.steps.find((s) => s.index === bumped.step)!;
    const refused = st.failed.some((f) => f.attempt === bumped.attempt && f.class === "refused");
    const retried = st.done !== undefined && st.intents.some((i) => i.attempt > bumped.attempt);
    return result(id, refused && retried, `${refused ? "the bumped grow was refused in simulation (class refused)" : "the bumped grow was not refused"}; ${retried ? "the L0 retry grew the long" : "no later attempt grew it"}`);
  },
  netLongWithin30s(c, id) {
    if (c.ev.episodes.length === 0) return na(id, "no episode: nothing to judge");
    const w = stageWindows(c.ev, c.maxNetDeltaRatio).filter((x) => x.netLong);
    const longest = Math.max(0, ...w.map((x) => x.seconds));
    const b = timeBound(c.timing, 30);
    return result(id, longest <= b.seconds, `longest net-long window ${longest.toFixed(0)} s (${b.says})`);
  },
  imageState(c, id) {
    const p = c.ev.phases[0];
    if (!p?.after || p.goal.kind !== "image" || p.goal.image.kind !== "drop") return result(id, false, "no image phase");
    const f = p.goal.image.fraction;
    const t = c.phaseTargets[0]!;
    const b = p.before.policy;
    const ltv = b.debt / (b.collateral * b.oracle);
    const m = b.margin / (b.short * b.mark);
    const want = { lending: 1 - ltv / (1 - f) / t.lltv, perp: ((m + f) / (1 - f) - t.maintenanceMargin) / (1 + t.maintenanceMargin) };
    const d = distances({ ...p.after.policy, inFlight: false }, t);
    const ok = Math.abs(d.lending - want.lending) <= 0.005 && Math.abs(d.perp - want.perp) <= 0.005;
    return result(id, ok, `after image(${f}): d_L ${pp(d.lending)} (the drop's ${pp(want.lending)}), d_P ${pp(d.perp)} (${pp(want.perp)}), each ± 0.5 pp`);
  },
  emergencyAtTrigger(c, id) {
    const i = c.ev.phases.findIndex((p) => p.predicted?.kind === "emergency");
    const p = c.ev.phases[i];
    if (!p?.after) return result(id, false, "no emergency phase ran");
    const t = c.phaseTargets[i]!;
    const ep = c.ev.episodes.find((x) => p.episodes.includes(x.id) && x.planKind === "emergency");
    const done = ep ? doneEntries(c.ev, ep.id).at(-1) : undefined;
    const at = (done?.data as StepDone | undefined)?.prices ?? p.after.prices;
    const legs = legsAt({ ...p.after.policy, lot: p.after.lot }, at);
    const d = distances({ ...legs, inFlight: false }, t);
    const lending = p.predicted!.cause === "lending";
    const got = lending ? d.lending : d.perp;
    const trigger = lending ? t.lending.trigger : t.perp.trigger;
    // The plan's bound: the trigger less A1's or A2's tolerance below it.
    const tol = lending ? CHECK_TOLERANCE.lending : CHECK_TOLERANCE.perp.below;
    const label = `${lending ? "d_L" : "d_P"} at the journaled ${lending ? `oracle ${at.oracle.toFixed(2)}` : `mark ${at.mark}`}`;
    const out = [result(id, got >= trigger - tol - 1e-9, `${label} ${pp(got)} (at least the trigger ${pp(trigger)} − ${pp(tol)})`)];
    // The perp's cut re-adds the margin it released less ADVERSE_MOVE of the reduced notional (policy.ts perpSteps keeps
    // that room free against the mark rising first) and the reduction's taker fee: judged apart, as `.room`.
    const cut = ep?.steps.find((x) => x.intents[0]?.target.kind === "resizeShort" && x.done);
    const reduced = cut ? Math.max(0, (cut.intents[0]!.pre.short ?? 0) - (cut.done!.observed.short ?? 0)) * at.mark : 0;
    if (!lending && legs.short > 0 && reduced > 0) {
      const kept = reduced * (ADVERSE_MOVE + TAKER_FEE);
      out.push(roomResult(`${id}.room`, got, trigger - tol, kept / (legs.short * at.mark) / (1 + t.maintenanceMargin), kept, label));
    }
    return out;
  },
  emergencyWithin60s(c, id) {
    const ep = c.ev.episodes.find((x) => x.planKind === "emergency");
    if (!ep) return result(id, false, "no emergency episode");
    const planned = c.ev.trail.find((e) => e.episode === ep.id && e.phase === "planned")!.at;
    const legs = doneEntries(c.ev, ep.id).filter((e) => ["resizeLong", "resizeShort"].includes(stepKind(c.ev.trail, e) ?? ""));
    const last = legs.at(-1)?.at;
    if (last === undefined) return result(id, false, "neither leg resized");
    const s = (last - planned) / 1000;
    const b = timeBound(c.timing, 60);
    return result(id, s <= b.seconds, `${s.toFixed(0)} s from the plan to both legs (${b.says})`);
  },
  hedgedAfterEveryGroup(c, id) {
    const ticks = c.ev.phases.flatMap((p) => p.ticks.filter((t) => t.status === "ran" || t.status === "ended"));
    if (ticks.length === 0) return na(id, "no group ran: nothing to judge");
    const off = ticks.filter((t) => t.netDeltaUsd > t.toleranceUsd + 1e-9);
    return result(id, off.length === 0, off.length ? `unhedged after ${off.length} group(s): ${off.map((t) => `${t.netDeltaUsd.toFixed(2)} > ${t.toleranceUsd.toFixed(2)}`).join(", ")}` : `hedged after each of ${ticks.length} group(s)`);
  },
  freeMarginFirst(c, id) {
    const ep = c.ev.episodes.find((x) => x.planKind === "emergency" && x.plan.cause === "perp");
    if (!ep) return result(id, false, "no perp emergency episode");
    const es = c.ev.trail.filter((e) => e.episode === ep.id);
    const baseReceipt = es.find((e) => e.phase === "settled" && BASE_KINDS.has(stepKind(es, e) ?? ""));
    const hlBefore = es.filter((e) => e.phase === "intent" && HL_KINDS.has((e.data as StepIntent).target.kind) && (!baseReceipt || e.seq < baseReceipt.seq));
    const ok = hlBefore.length === 1 && (hlBefore[0]!.data as StepIntent).target.kind === "addMargin" && hlBefore[0]!.index === 0;
    return result(id, ok, `Hyperliquid actions before the first Base receipt: ${hlBefore.map((e) => (e.data as StepIntent).target.kind).join(", ") || "none"} (expected only the free-margin addMargin, step 0)`);
  },
  localUnstaged(c, id) {
    const ep = c.ev.episodes.find((x) => x.recoveries.some((r) => r.level === "L3"));
    if (!ep) return result(id, false, "no L3 (local) recovery");
    // What was staged for the refused bridge: kept by the rise's shrink (resizeLong.keep, one transaction) or borrowed
    // after it, as each applied key journaled it.
    const stagedUsd = stagedOnChain(ep);
    const how = ep.steps.some((s) => s.done && s.intents[0]?.target.kind === "resizeLong" && (s.intents[0].target.keep ?? 0) > 0) ? "kept by the shrink" : "borrowed";
    const repaid = ep.steps.filter((s) => s.intents[0]?.target.kind === "repay" && s.done).reduce((a, s) => a + ((s.intents[0]!.pre.debt ?? 0) - (s.done!.observed.debt ?? 0)), 0);
    const shrank = ep.steps.some((s) => s.intents[0]?.target.kind === "resizeLong" && s.done);
    const sent = c.ev.transfers.some((t) => !(t.transfer.status === "failed" && !t.transfer.sourceTx && !t.transfer.sourceMoved));
    const staged = ep.staged.chainUsd + ep.staged.hlUsd;
    // The staged USDC repaid in full; local may repay more, the wallet's idle USDC when the stage began (policy.ts
    // repayIdle), never less, and never more than that idle USDC (both within 2% of what was staged and 2 cents).
    const idle = c.ev.before.policy.wallet;
    const slack = 0.02 * stagedUsd + 0.02;
    const more = repaid - stagedUsd;
    const ok = shrank && stagedUsd > 0 && more >= -slack && more <= idle + slack && !sent && staged < 0.01;
    const extra = more > 0.005 ? `; ${more.toFixed(2)} more${more > idle + slack ? `, past the wallet's idle ${idle.toFixed(2)}` : ` (the wallet held ${idle.toFixed(2)} idle)`}` : "";
    return result(id, ok, `${shrank ? "shrank" : "did not shrink"}; staged ${stagedUsd.toFixed(2)} (${how}), local repaid ${repaid.toFixed(2)} (the staged USDC, and at most the wallet's idle USDC more, within 2%${extra}); ${sent ? "a transfer moved" : "no transfer"}; staged left ${staged.toFixed(2)}`);
  },
  bridgeAttempts(c, id) {
    const want = 1 + c.engine.maxRetries;
    const refused = stepsOf(c.ev, "bridge").map(({ ep, s }) => ({ n: s.failed.filter((f) => f.class === "refused").length, cut: budgetCut(ep, s.index) }));
    const most = refused.reduce((a, x) => (x.n > a.n ? x : a), { n: 0, cut: false });
    const r = refusals(most.n, want, most.cut);
    return result(id, r.ok, `the bridge refused ${most.n} time(s) (${r.says})`);
  },
  l2ShrankLong(c, id) {
    const ep = c.ev.episodes.find((x) => x.recoveries.some((r) => r.level === "L2"));
    if (!ep) return result(id, false, "no L2 recovery");
    const l2 = ep.recoveries.find((r) => r.level === "L2")!;
    const shrink = l2.steps?.find((s) => s.kind === "resizeLong");
    const failedShort = c.ev.trail.find((e) => e.episode === ep.id && e.phase === "failed" && stepKind(c.ev.trail, e) === "resizeShort");
    const shrunk = c.ev.trail.filter((e) => e.episode === ep.id && e.phase === "done").find((e) => e.seq > (failedShort?.seq ?? 0) && stepKind(c.ev.trail, e) === "resizeLong");
    const s = failedShort && shrunk ? (shrunk.at - failedShort.at) / 1000 : Infinity;
    const b = timeBound(c.timing, c.engine.maxUnhedgedSeconds);
    return result(id, shrink !== undefined && s <= b.seconds, `L2 ${shrink ? `shrank the long back to ${shrink.collateral}` : "planned no resizeLong"} ${Number.isFinite(s) ? `${s.toFixed(0)} s after the short first failed` : "(not done)"} (${b.says})`);
  },
  nextTickCompletes(c, id) {
    const p = c.ev.phases[1];
    const eps = p ? c.ev.episodes.filter((ep) => p.episodes.includes(ep.id)) : [];
    const ok = eps.length > 0 && eps.every((ep) => ep.end === "completed");
    return result(id, ok, ok ? `the relever completed once the fault disarmed (${eps.map((ep) => ep.id).join(", ")})` : `after the fault: ${eps.map((ep) => `${ep.id} ${ep.end ?? "open"}`).join(", ") || "no episode"}`);
  },
  withdrawalArrived(c, id) {
    const named = new Set(stepsOf(c.ev, "bridge").flatMap(({ s }) => s.settled.map((x) => ("transferId" in x ? x.transferId : undefined)).filter((x): x is string => x !== undefined)));
    const t = c.ev.transfers.find((x) => x.transfer.direction === "fromHyperCore" && named.has(x.transfer.id));
    if (!t) return result(id, false, "no withdrawal by a bridge step of the stage");
    return result(id, t.transfer.status === "arrived", `withdrawal ${t.transfer.id} of ${formatUnits(t.transfer.amount, 6)} USDC Hyperliquid → the chain: ${t.transfer.status}${t.arrivedAt !== undefined ? ` in ${((t.arrivedAt - t.startedAt) / 1000).toFixed(0)} s` : ""}`);
  },
  repaidOnArrival(c, id) {
    const t = c.ev.transfers.find((x) => x.transfer.direction === "fromHyperCore" && x.arrivedSeq !== undefined);
    if (!t) return result(id, false, "no withdrawal arrived");
    const repay = c.ev.trail.find((e) => e.phase === "done" && e.seq > t.arrivedSeq! && stepKind(c.ev.trail, e) === "repay");
    const repaid = repay ? ((c.ev.trail.find((i) => i.phase === "intent" && i.episode === repay.episode && i.index === repay.index)!.data as StepIntent).pre.debt ?? 0) - ((repay.data as StepDone).observed.debt ?? 0) : 0;
    return result(id, repay !== undefined && repaid > 0, repay ? `the arrival (seq ${t.arrivedSeq}) repaid ${repaid.toFixed(2)} USD of debt (seq ${repay.seq})` : `no repay confirmed after the arrival (seq ${t.arrivedSeq})`);
  },
  closedClean(c, id) {
    const s = c.ev.after.policy;
    const hl = c.ev.after.balances.hyperliquid.withdrawable + c.ev.after.balances.hyperliquid.spotUsdc;
    const empty = !c.holdings || (c.holdings.executorUsdc === 0 && c.holdings.executorCollateral === 0);
    const ok = s.collateral === 0 && s.debt < 0.01 && s.short === 0 && empty && hl <= CLOSED_HL_MAX_USD + 1e-9 && c.cumulative.usd <= c.acceptance.maxSpendUsd;
    return result(id, ok, `collateral ${s.collateral}, debt ${s.debt.toFixed(2)}, short ${s.short}; executor ${c.holdings ? (empty ? "empty" : "not empty") : "not read"}; Hyperliquid ${hl.toFixed(3)} USDC (at most ${CLOSED_HL_MAX_USD.toFixed(2)}: the ${HL_WITHDRAW_RESERVE_USD.toFixed(2)} the consolidating close keeps for its withdrawal's fee, and a cent); cumulative spend ${c.cumulative.usd.toFixed(2)} (at most ${c.acceptance.maxSpendUsd})`);
  },
};

/** Every assertion that applies to a stage (A1–A11, then its own checks), in order. */
export function assertStage(o: {
  stage: StageSpec;
  ev: StageEvidence;
  /** The targets of the config the last phase ran under (A1, A2, A4 and A1L, A2L). */
  endTargets: Targets;
  endConfig: Config;
  transferChecks: readonly TransferCheck[];
  /** The transfer checks are the venues' reads (false: as journaled, their reads failed: R.extras). */
  transfersRead?: boolean;
  /** Transfers in flight in the journal whose credit their destination already shows (evidence.ts creditedInFlight). */
  credited?: ReadonlyMap<string, string>;
  expectedTransfers: { count?: number; directions: string[] };
  swaps: Parameters<typeof assertSwaps>[1];
  holdings?: { executorUsdc: number; executorCollateral: number };
  spend: { stage: Spend; cumulative: Spend; estimateUsd: number };
  check: Omit<StageCheckInput, "stage" | "ev" | "cumulative" | "holdings">;
}): AssertionResult[] {
  const { stage, ev } = o;
  const s = { ...ev.after.policy, lot: ev.after.lot };
  const out: AssertionResult[] = [];
  const at = ev.finalPrices;
  // What the last phase's plan kept off the margin (see assertTargets): its transfers' route fees, its reductions' room.
  const last = ev.phases.filter((p) => p.outcome !== "skipped").at(-1);
  const fees = ev.transfers
    .filter((t) => t.transfer.direction === "toHyperCore" && t.arrivedSeq !== undefined && last && t.seq > last.fromSeq && !ev.phases.some((p) => p.setupTransfer === t.transfer.id))
    .reduce((a, t) => a + Number(formatUnits(t.transfer.fee, 6)), 0);
  const kept = last ? reductionsKept(ev, last.episodes) : 0;
  const perpFeeUsd = fees + kept;
  if (stage.endAt === "last" && at) out.push(...assertTargets(s, at, o.endTargets, { ...(o.endConfig.capital.maxEquityUsd !== undefined && { maxEquityUsd: o.endConfig.capital.maxEquityUsd }), perpFeeUsd }));
  else if (stage.endAt === "last") out.push(na("A1", "no step journaled prices"), na("A2", "no step journaled prices"), na("A4", "no step journaled prices"));
  else out.push(...["A1", "A2", "A4"].map((id) => na(id, stage.endAt === "flat" ? "flat: no position" : "not judged at the targets: this stage ends off them by design (a partial rewind, or a resize under Hyperliquid's minimum)")));
  if (stage.endAt !== "flat") out.push(...assertLive(s, o.endTargets, at?.mark));
  out.push(assertHedge(s, o.endConfig.monitor.maxNetDeltaRatio));
  out.push(assertTransfers(ev, o.transferChecks, o.expectedTransfers, o.transfersRead ?? true, o.credited));
  out.push(assertSwaps(ev, o.swaps));
  out.push(assertOrder(ev.trail, ev.episodes));
  out.push(assertClean(ev, { collateralDecimals: o.swaps.collateralDecimals, ...(o.holdings && { holdings: o.holdings }) }));
  out.push(assertLoss(ev, { stage: o.spend.stage, cumulative: o.spend.cumulative, estimateUsd: o.spend.estimateUsd, maxSpendUsd: o.check.acceptance.maxSpendUsd, maxNetDeltaRatio: o.endConfig.monitor.maxNetDeltaRatio }));
  out.push(assertPlans(ev));
  out.push(assertFaults(ev, o.check.engine.maxRetries));
  out.push(...stageChecks({ ...o.check, stage, ev, cumulative: o.spend.cumulative, ...(o.holdings && { holdings: o.holdings }) }));
  return out;
}

/** The stage passed: no assertion failed (a waived one is not a failure). */
export const passed = (rs: readonly AssertionResult[]) => rs.every((r) => r.status !== "fail");

/**
 * Waive the failures `waive` lists (a capital profile's: id → why) where their `.room` result passed: each kept with
 * its strict detail, status "waived" and the reason. Nothing else changes.
 */
export function applyWaivers(rs: readonly AssertionResult[], waive: Readonly<Record<string, string>> = {}): AssertionResult[] {
  return rs.map((r) => {
    const why = waive[r.id];
    const room = rs.find((x) => x.id === `${r.id}.room`);
    return r.status === "fail" && why && room?.status === "pass" ? { ...r, status: "waived", detail: `${r.detail} · WAIVED (${why}; ${room.id} passed)` } : r;
  });
}
