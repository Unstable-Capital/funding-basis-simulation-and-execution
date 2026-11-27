/**
 * `lfa acceptance --plan`: what a run would do, read-only, for the R4 audit (SERVICE-PLAN P8b): the configs and the
 * derived targets, the balances read now and BTC's move in the hour, each selected stage (its phases, triggers by the
 * method, drills, the plan each phase must make, whether it can run at this capital, its cost, whether it starts only at
 * rest), what the first stage would settle first under the defaults and its predicted plan from the balances now, the
 * abort paths, and the spend estimate against the cap.
 */
import type { EngineSnapshot } from "../engine/types.ts";
import { distances, rebalancePolicy } from "../rebalance/policy.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import type { Journal } from "../state/journal.ts";
import { pp as pct } from "./assertions.ts";
import type { RunConfigs } from "./config.ts";
import { checkPlan, expectTransfer, predictPlan, type ExpectedPlan } from "./expect.ts";
import { pendingSettle, planLine, SETTLE_EPISODES } from "./preconditions.ts";
import type { CapitalProfile } from "./profiles.ts";
import { equityOf, flattenReserve, limitDetail, spendLimit, worstCloseUsd } from "./spend.ts";
import type { PhaseContext, StageSpec, TriggerMethod } from "./stages.ts";
import { startRebalances } from "../engine/safe.ts";
import { EpisodeLog } from "../engine/episode.ts";

const usd = (x: number) => `$${x.toFixed(2)}`;

const describe = (e: ExpectedPlan) =>
  `${e.kind}${e.cause ? `/${e.cause}` : ""} [${(e.steps.length ? e.steps : (e.byDirection?.toHyperCore ?? [])).join(", ")}]${e.withKeptReduction ? ` or, with retained proceeds, [${e.withKeptReduction.join(", ")}]` : ""}${e.withPrefundedGrowth ? ` or, with locally funded growth, [${e.withPrefundedGrowth.join(", ")}]` : ""}${e.localMarginRelease ? " or, for funded bridge-free growth, [repay?, removeMargin, resizeLong, resizeShort]" : ""}${e.noTransfer ? ` or, with no transfer, [${e.noTransfer.join(", ")}]` : ""} · transfer: ${typeof e.transfer === "object" ? `always ${e.transfer.fixed}` : e.transfer === "excess" ? "by the excess (the direction rule)" : e.transfer === "start" ? "by the split's gap" : e.transfer === "consolidate" ? "Hyperliquid's USDC, if over minTransferUsd" : "none"}${e.staged ? "; one to Hyperliquid staged by a borrow, or kept by the shrink (one transaction: its close keeps k ≤ the transfer, by its quote, and the bridge sends k)" : ""}`;

/** A phase's goal kind without a reading (the goals depend on it only for an image's size). */
function goalKind(ph: StageSpec["phases"][number]): string {
  const probe = { method: "plan", profile: { imageFreeUsd: 1 }, configs: { acceptance: { imageDrop: 0.05 } } } as unknown as PhaseContext;
  try {
    return ph.goal(probe).kind;
  } catch {
    return "(goal)";
  }
}

export interface PreviewInput {
  configs: RunConfigs;
  profile: CapitalProfile;
  method: TriggerMethod;
  stages: readonly StageSpec[];
  /** The balances now (absent: not readable, e.g. no Hyperliquid key). */
  snap?: EngineSnapshot;
  targets: Targets;
  /** The hedge coin's maximum leverage on Hyperliquid (an overlay's targets are derived with it). */
  maxLeverage: number;
  btcMove1h?: number;
  journal?: Journal;
  /** What the live runs so far spent (the authorisation across runs, maxTotalSpendUsd: N4); default none. */
  priorUsd?: number;
}

export function previewLines(p: PreviewInput): string[] {
  const { configs, profile, targets: t } = p;
  const c = configs.base;
  const a = configs.acceptance;
  const out: string[] = [];
  out.push(`Acceptance plan: ${p.stages.length} stage(s), method ${p.method}, capital profile $${profile.name} (sized for ≈ ${usd(profile.equityUsd)})`);
  out.push(`  config: bridge ${c.bridge.mode} (minTransferUsd ${c.bridge.minTransferUsd}, fee cap ${c.bridge.maxFeeUsd} USD + ${c.bridge.maxFeeBps} bps) · capital minNotionalUsd ${c.capital.minNotionalUsd}, minGasEth ${c.capital.minGasEth} · slippage ${c.execution.slippageBps} bps, oracle bound ${c.execution.maxOracleDeviationBps} bps`);
  out.push(`  engine: maxUnhedgedSeconds ${c.engine.maxUnhedgedSeconds}, maxRetries ${c.engine.maxRetries}, maxReplans ${c.engine.maxReplans}, gasCapGwei ${c.engine.gasCapGwei}, breakers ${c.engine.maxEpisodeCostUsd} per episode / ${c.engine.maxDailyCostUsd} a day`);
  // The flatten reserve at the profile's full position (both legs at its equity × the defaults' leverage), and now.
  const sized = worstCloseUsd(profile.equityUsd * t.leverage, profile.equityUsd * t.leverage, c.execution.slippageBps);
  const full = { priorUsd: p.priorUsd ?? 0, reserveUsd: Math.max(a.flattenReserveUsd, sized) };
  out.push(`  acceptance: spend cap ${a.maxSpendUsd} USD a run, ${a.maxTotalSpendUsd} authorised across runs (maxTotalSpendUsd${p.priorUsd !== undefined ? `; the runs so far spent ${p.priorUsd.toFixed(2)}` : ""}); flatten reserve max(${a.flattenReserveUsd}, a close at the full ${c.execution.slippageBps} bps slippage under the swap's own ≈ 6 bps on the larger of the position and the run's full one: ≈ ${sized.toFixed(2)} at the profile's ≈ ${usd(profile.equityUsd * t.leverage)} per leg): stop and flatten at ${limitDetail(a, { ...full, sizedAt: "at the profile's full size" })}; image drop ${pct(a.imageDrop)}, stage deadline ${a.stageDeadlineSeconds} s, no stage after BTC moved ${pct(a.maxBtcMove1h)} in an hour`);
  out.push(`  targets (the defaults): lending ${pct(t.lending.trigger)} → ${pct(t.lending.target)} (emergency ${pct(t.lending.emergency)}), perp ${pct(t.perp.trigger)} → ${pct(t.perp.target)} (emergency ${pct(t.perp.emergency)}) · LTV ${pct(t.targetLtv)}, m_t ${pct(t.perpMarginRatio)}, leverage ${t.leverage.toFixed(2)}x, Base share ${pct(t.lendingShare)}, Hyperliquid ${t.perpLeverage}x`);
  for (const n of profile.notes) out.push(`  note: ${n}`);
  for (const [id, why] of Object.entries(profile.waive ?? {})) out.push(`  waives ${id} where ${id}.room passes (recorded "waived", never "pass"; SERVICE-PLAN P8c allows it at this reduced size only): ${why}`);
  for (const g of profile.gaps ?? []) out.push(`  NOT PROVEN at $${profile.name}: ${g}`);
  if (p.snap) {
    const s = p.snap.policy;
    const b = p.snap.balances;
    const d = distances(s, t);
    out.push(`Now: Base ${b.walletUsdc.toFixed(2)} USDC, ${b.walletEth} ETH · Hyperliquid ${(b.hyperliquid.withdrawable + b.hyperliquid.spotUsdc).toFixed(2)} USDC free · ${s.collateral > 0 || s.short > 0 ? `long ${s.collateral} (debt ${s.debt.toFixed(2)}), short ${s.short} (margin ${s.margin.toFixed(2)}): d_L ${pct(d.lending)}, d_P ${pct(d.perp)}` : "no position"} · mark ${s.mark}, oracle ${s.oracle.toFixed(2)}${p.btcMove1h !== undefined ? ` · BTC moved ${Number.isFinite(p.btcMove1h) ? pct(p.btcMove1h) : "(unreadable)"} in the hour` : ""}`);
  } else out.push("Now: the balances were not read (mode live, STRATEGY_ADDRESS, HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY are needed): the stages only");
  let cost = 0;
  // The first stage that acts gets its first phase predicted from the balances now.
  const first = p.stages.find((x) => x.phases.length > 0 && !profile.cannot[x.id]);
  for (const s of p.stages) {
    const cannot = profile.cannot[s.id];
    const estimate = profile.costs?.[s.id] ?? s.costUsd;
    if (!cannot) cost += estimate;
    out.push(`${s.id} ${s.title} — proves requirement(s) ${s.proves.join(", ")}; from ${s.from}${cannot ? ` — CANNOT RUN at $${profile.name}: ${cannot}` : ` — ≈ ${usd(estimate)}`}`);
    if (s.readOnly) out.push("    checks only: the signer is the account's own key, the balances within the profile's bounds, idle, no key open, the lock free, the executor verified, swap-service /health, Iris, CCTP fast quotes both ways within the caps, Hyperliquid's mark within 0.5% of the oracle");
    if (s.startsAtRest) out.push(`    starts only at rest (P.rest: goal run under the defaults plans nothing; what it plans is settled first, under the defaults): ${s.startsAtRest}`);
    // The first stage, from the balances now: what it would settle first under the defaults (harness.ts settlePending;
    // read-only here: predicted, nothing settled), and so whether its first phase can be predicted from them.
    const settle = s === first && !cannot && p.snap !== undefined && p.journal !== undefined && s.from === "hedged" && p.snap.policy.collateral > 0 && p.snap.policy.short > 0 ? pendingSettle(s, p.snap, { config: c, targets: t, journal: p.journal }) : undefined;
    if (s === first && s.startsAtRest && !settle && p.snap !== undefined && p.journal !== undefined && s.from === "hedged" && p.snap.policy.collateral > 0) out.push("    now: at rest (goal run under the defaults plans nothing): nothing to settle first");
    if (settle) {
      out.push(`    now: ${settle.what}`);
      out.push(
        settle.settles
          ? `    settles that first under the defaults (a child per episode, goal run until it ends${s.startsAtRest ? `, until goal run plans nothing: at most ${SETTLE_EPISODES} episodes, within the stage deadline` : ""}; its spend the run's, under its cap, not the stage's evidence), then the preconditions again${s.startsAtRest ? " (P.rest)" : ""}`
          : `    not settled first (goal run plans ${planLine(settle.plan)}: ${s.startsAtRest ? "the watcher's to act on; P.state or P.rest refuses the stage" : "the stage's plan check decides"})`,
      );
    }
    for (const [j, ph] of s.phases.entries()) {
      // Triggers and goals computed from the reading only where it is the stage's starting state (idle or hedged).
      const open = p.snap !== undefined && p.snap.policy.collateral > 0 && p.snap.policy.short > 0;
      const fits = p.snap !== undefined && (s.from === "hedged") === open;
      const ctx: PhaseContext | undefined = fits ? { method: p.method, profile, configs, snap: p.snap!, targets: t, policy: rebalancePolicy(c, t), maxLeverage: p.maxLeverage } : undefined;
      const trigger = ph.trigger ? (ctx ? ph.trigger(ctx).note : "(computed from the reading at the stage)") : "the defaults";
      const goal = ctx ? ph.goal(ctx).kind : goalKind(ph);
      out.push(`    ${j + 1}. ${ph.name}: goal ${goal} · ${trigger}${ph.setup ? ` · setup: lfa bridge --to ${ph.setup({ profile } as PhaseContext).bridge.to} --usd ${ph.setup({ profile } as PhaseContext).bridge.usd}` : ""}${ph.drill ? ` · drill ${ph.drill.spec}${ph.drill.required ? " (needs --drill)" : " (with --drill)"}` : ""}`);
      out.push(`       expect ${describe(ph.expect({ method: p.method }))}; ends ${ph.outcome}`);
      // The first stage's first phase, predicted from the balances now when they are its starting state.
      const predict = s === first && j === 0 && p.journal !== undefined;
      if (predict && !ctx) out.push(`       now: the balances are not this stage's starting state (${s.from})`);
      if (predict && ctx && settle?.settles) out.push("       now: not predicted from the balances now: the settle moves the position first");
      if (predict && ctx && !settle?.settles) {
        const trig = ph.trigger?.(ctx);
        if (trig?.skip) out.push(`       now: skipped (${trig.skip})`);
        else {
          const config = configs.with(trig?.overlay);
          const targets = deriveTargets(config.rebalance, t.lltv, p.maxLeverage);
          const policy = rebalancePolicy(config, targets);
          const goalNow = ph.goal(ctx);
          const plan = predictPlan(goalNow, p.snap!, { config, targets, policy, journal: p.journal! });
          const transfer = expectTransfer(ph.expect({ method: p.method }).transfer, p.snap!, { config, targets, policy, rebalance: startRebalances(new EpisodeLog(p.journal!).newestFirst()) });
          const check = checkPlan(ph.expect({ method: p.method }), plan, transfer, { snapshot: p.snap!, policy });
          out.push(`       now: ${planLine(plan)} — ${plan.reason}`);
          out.push(`       plan check now: ${check.ok ? "matches" : `MISMATCH (${check.problems.join("; ")})`} · ${transfer.reason}`);
        }
      }
    }
  }
  out.push(`Abort paths: a precondition that fails refuses the stage (nothing done); a plan that does not match stops the stage before it acts; a stage whose trigger finds nothing to act on is skipped, never passed; a venue failure mid-stage (an engine build, a read, the setup) is retried, then recorded as the stage's failure; a failed stage is recovered (the hedge restore and goal local under the defaults, flat when still unsafe, the hedge restore alone when flat fails) and the run stops (rerun with --from); a reading that never saw both venues is not judged; the stage deadline (${a.stageDeadlineSeconds} s) disarms its reject-until drills and fails it; spend at the run's limit (≈ ${spendLimit(a, full).toFixed(2)} at full size), after any tick or stage, stops the run and flattens (the reserve pays the flatten) and caps it: no stage starts on it again (--new-run --acknowledge-spend), and no run starts once the runs' spend leaves no room under ${a.maxTotalSpendUsd}; a drilled kill restarts the child with the same overlay; live, each phase's child is a process holding the journal (this one never does), L5's re-centre is lfa run itself (stopped with SIGTERM before anything else acts), and lfa run --emergency-only watches the position whenever no child runs (between stages, outliving the invocation, and through the supervisor's reads within a stage: stopped just before each child, started just after it); a supervisor that dies while a child runs leaves its episode to lfa run, which aborts it to local; one that dies while none runs leaves the watcher watching.`);
  const stop = spendLimit(a, full);
  out.push(`Spend estimate: ≈ ${usd(cost)} for the stages that run (cap ${usd(a.maxSpendUsd)}, stop at ≈ ${usd(stop)} at full size)${cost >= stop ? ": OVER the stop — run fewer stages or raise the cap" : ""}`);
  // On the balances now: the reserve a run started now keeps (the position, or its full one on today's equity).
  if (p.snap) {
    const fullLegUsd = equityOf(p.snap) * t.leverage;
    out.push(`  on the balances now: stop at ${limitDetail(a, { priorUsd: p.priorUsd ?? 0, reserveUsd: flattenReserve(a, p.snap, c.execution.slippageBps, { fullLegUsd }), sizedAt: `on the larger of the position now and a full one on today's equity (≈ ${usd(fullLegUsd)} per leg)` })}`);
  }
  return out;
}
