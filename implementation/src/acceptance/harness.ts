/**
 * The acceptance harness (SERVICE-PLAN "P8a1 Acceptance harness"): `lfa acceptance` as a supervisor of stages L0–L8.
 * In P8a1 it drives the engine in-process, through P6b's wiring (cli/engine-venue.ts engineVenue, driveGoal, and the
 * commands' runStart and runFlat); P8a2 moves each stage into a child process (`lfa acceptance --child --stage Lk
 * --overlay <file>`), with the same stage data, plan check, assertions and records. For each stage:
 *
 * 1. Preconditions (preconditions.ts): the journal's lock held by this run, no key open, the expected state from the
 *    venue reads and the data directory, spend under maxSpendUsd − flattenReserveUsd, BTC moved < 1.5% in the hour.
 * 2. Each phase: its trigger (stages.ts: an overlay, an image, a fork price move, or the defaults) and its journaled
 *    setup (the operator's `lfa bridge`); then the plan check before acting (expect.ts: kind, cause, step kinds, and the
 *    transfer's direction only when |excess| > minTransferUsd + fees). A mismatch stops the stage before it acts
 *    (`--from Lk` reruns it), recovering whatever an earlier phase left.
 * 3. The phase's goal driven to its end ("the child"): its drill armed only with --drill (loadFaults, the only
 *    production constructor, over LFA_FAULTS set to the phase's spec and this phase's journaled entries, so a restart
 *    re-arms nothing that fired); a drilled kill stops the in-process child, which is rebuilt with the same overlay
 *    (the same config hash: its episode resumes); the stage deadline disarms its `reject until` faults and ends it.
 * 4. Assertions A1–A11 and the stage's own checks, from venue reads at the journaled prices (assertions.ts).
 * 5. The record, logs/acceptance-<ts>/Lk.json (record.ts).
 *
 * A failed stage runs recovery (recover(): the hedge restore and goal local under the defaults, both invariants of
 * the engine; flat when still unsafe), then the run stops; `--from` resumes. Spend is capped: at maxSpendUsd −
 * flattenReserveUsd (checked before every stage and after every tick) the run stops and flattens, which the reserve
 * pays for. A run spans invocations: `--only Lk` continues the latest unfinished run directory (its run.json keeps the
 * run's starting equity and journal position), so the cap counts every stage of the run, reruns included.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatUnits } from "viem";
import type { TransferRequest } from "../bridge/command.ts";
import type { Direction, Transfer } from "../bridge/types.ts";
import type { TransferCheck, ExecutorCheck } from "../check/position.ts";
import { errorLine } from "../chain/rpc.ts";
import { abandonOpen, runFlat, runStart, type CommandVenue } from "../cli/engine-command.ts";
import type { Context } from "../cli/context.ts";
import { driveGoal, episodeEntries } from "../cli/engine-venue.ts";
import { deepMerge, parseConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { isSafe, startRebalances } from "../engine/safe.ts";
import { configHash, NO_FAULTS, type EngineSnapshot, type Faults, type Goal, type ReadFresh, type TickResult } from "../engine/types.ts";
import { isKill } from "../exec/drill.ts";
import { loadFaults } from "../exec/faults.ts";
import { rebalancePolicy } from "../rebalance/policy.ts";
import type { Journal } from "../state/journal.ts";
import type { Targets } from "../strategy/targets.ts";
import { assertStage, passed, type AssertionResult } from "./assertions.ts";
import type { RunConfigs } from "./config.ts";
import {
  attempts,
  episodesSince,
  finalPrices,
  journalSeq,
  latencies,
  quotesOf,
  tickSample,
  trailSince,
  transfersSince,
  unhedgedWindows,
  type PhaseRun,
  type StageEvidence,
  type SwapRecord,
} from "./evidence.ts";
import { checkPlan, expectTransfer, predictPlan } from "./expect.ts";
import { preconditions, preflightChecks, quoteFee } from "./preconditions.ts";
import type { CapitalProfile } from "./profiles.ts";
import { recordDir, writeRecord } from "./record.ts";
import { costed, equityOf, feeEstimate, spendLimit, spendOf, type Spend } from "./spend.ts";
import type { PhaseContext, StagePhase, StageSpec, TriggerMethod } from "./stages.ts";

/** The engine on the venue under one config ("a child"), with what the commands print through. */
export interface StageEngine {
  ev: CommandVenue;
  /** The engine's reading (startReads around the raw one): what the plan check plans from. */
  readFresh: ReadFresh;
  report: Parameters<typeof runFlat>[2];
}

/** What the venue reads for A5, A6 and A8 beyond the engine's reading. */
export interface VenueExtras {
  /** The stage's transfers with what their destinations and Hyperliquid's ledger show (live), or as journaled. */
  transferChecks: TransferCheck[];
  /** The executor's history in the stage's blocks (A6), where it can be read. */
  executor?: ExecutorCheck;
  /** The executor's own balances (A8: it holds nothing between calls). */
  holdings?: { executorUsdc: number; executorCollateral: number };
}

/** Where a run acts: the live venues, a fork rehearsal of them, or (tests) sim-world. */
export interface AcceptanceVenue {
  readonly label: "live" | "rehearsal" | "sim";
  readonly live: boolean;
  /** The data directory's journal (a rehearsal's own): this process its one writer. */
  readonly journal: Journal;
  /** What runStart and runFlat take of the CLI's context. */
  readonly command: Pick<Context, "market" | "key" | "log" | "store" | "env" | "perp">;
  /** The engine under `config` with `faults` ("a child"); `restarted` after a drilled kill: everything in-process rebuilt. Its resizes are recorded in `swaps`. */
  engine(config: Config, faults: Faults, o: { restarted: boolean; swaps: SwapRecord[] }): Promise<StageEngine>;
  /** The operator's transfer (`lfa bridge`), a stage's setup: journaled as a bridge command, followed to its arrival. */
  transfer(se: StageEngine, request: TransferRequest): Promise<{ id: string; transfer?: Transfer }>;
  /** Forks: move every venue's price by `fraction` (the price kit). */
  movePrice?(fraction: number): Promise<void>;
  /** The hedge coin's move over the last hour (max/min − 1 of its 1-minute candles; 0 where nothing moves it but the harness). */
  btcMove1h(): Promise<number>;
  /** L0's probes of the venue itself: the executor verified, the swap service's /health, Iris reachable. */
  probes(se: StageEngine): Promise<AssertionResult[]>;
  extras(se: StageEngine, since: { at: number; block: number }): Promise<VenueExtras>;
  /** What A6 allows: the routers a resize may swap through, and how its quotes may be made (`via`). */
  readonly swapRoutes: { allowList: string[]; via: string[] };
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Between ticks while waiting (driveGoal's pollMs). */
  readonly pollMs: number;
  /** The data directory's logs (records go under it, logs/acceptance-<ts>/). */
  readonly logsDir: string;
}

export interface RunOptions {
  stages: readonly StageSpec[];
  /** --drill: arm each stage's drill (LFA_FAULTS set per phase); without it the drill stages are refused. */
  drill: boolean;
  method: TriggerMethod;
  profile: CapitalProfile;
  /** The process's environment: an LFA_FAULTS of the operator's own is refused (the harness sets each phase's). */
  env: NodeJS.ProcessEnv;
  /** Start a new run even if the latest one is unfinished (default: continue it, so the spend cap spans reruns). */
  newRun?: boolean;
  print?: (line: string) => void;
  /** Each stage's evidence as it is judged (tests, tools). */
  onEvidence?: (stage: StageSpec, ev: StageEvidence, extras: VenueExtras) => void;
}

export type StageStatus = "pass" | "fail" | "skipped" | "refused";

export interface StageRecord {
  stage: string;
  title: string;
  proves: number[];
  status: StageStatus;
  reason?: string;
  method: TriggerMethod;
  profile: string;
  venue: AcceptanceVenue["label"];
  startedAt: string;
  endedAt: string;
  seconds: number;
  preconditions: AssertionResult[];
  phases: ReturnType<typeof phaseRecord>[];
  assertions: AssertionResult[];
  episodes: ReturnType<typeof attempts>;
  latencies: ReturnType<typeof latencies>;
  transfers: { id: string; direction: Direction; amountUsd: number; feeUsd: number; hlFeeUsd: number; status: string; seconds?: number }[];
  fees: { estimateUsd: number; stage: Spend; cumulative: Spend };
  prices: { journaled?: EngineSnapshot["prices"]; before: EngineSnapshot["prices"]; after?: EngineSnapshot["prices"]; deltaP?: number };
  unhedged: ReturnType<typeof unhedgedWindows>;
  swaps: { kind: string; at: string; quotes: { aggregator: string; via: string; router: string; minAmountOut: string }[] }[];
  recovery?: RecoveryRecord;
  record?: string;
}

export interface RecoveryRecord {
  why: string;
  steps: { goal: string; outcome: string; reason: string }[];
  safe: boolean;
  reasons: string[];
}

export interface RunResult {
  dir: string;
  status: "pass" | "fail" | "stopped";
  reason?: string;
  records: StageRecord[];
  spend: Spend;
}

/** A run's anchor, kept in its run.json: the spend cap counts from here, across invocations. */
interface RunAnchor {
  startedAt: number;
  startSeq: number;
  equityUsd: number;
  venue: AcceptanceVenue["label"];
  profile: string;
  method: TriggerMethod;
  stages: { stage: string; status: StageStatus; at: string }[];
  finished?: string;
}

/** The spend cap was reached during a stage: the run stops and flattens. */
export class SpendCapReached extends Error {}

/** In-process restarts after drilled kills, at most (each a new child in P8a2). */
const MAX_RESTARTS = 5;

/** Drills, stages and methods the run refuses before anything is read (see RunOptions). */
export function refusals(o: Pick<RunOptions, "stages" | "drill" | "method" | "env">, venue: Pick<AcceptanceVenue, "movePrice" | "label">): string[] {
  const out: string[] = [];
  if (o.env.LFA_FAULTS) out.push("LFA_FAULTS is set: the harness arms each stage's own drill (with --drill); unset it");
  if (!o.drill) {
    const need = o.stages.filter((s) => s.phases.some((p) => p.drill?.required)).map((s) => s.id);
    if (need.length > 0) out.push(`${need.join(", ")} ${need.length === 1 ? "is a drill" : "are drills"} (a fault armed until recovery): run with --drill`);
  }
  if (o.method === "price" && !venue.movePrice) out.push(`--trigger price moves the price kit: a fork only (mode fork with the scripted price kit), not the ${venue.label} venue`);
  return out;
}

/** Run the selected stages on `venue` (see the module comment). */
export async function runAcceptance(venue: AcceptanceVenue, configs: RunConfigs, o: RunOptions): Promise<RunResult> {
  const print = o.print ?? ((line: string) => console.log(line));
  const refused = refusals(o, venue);
  // The profile's overrides are part of the run's configs (cli/acceptance.ts merges them into the base): refused otherwise.
  if (configHash(parseConfig(deepMerge(configs.raw, o.profile.config))) !== configHash(configs.base)) refused.push(`the run's configs were not built with the $${o.profile.name} profile's overrides`);
  if (refused.length > 0) throw new Error(`acceptance refused: ${refused.join("; ")}`);
  const swaps: SwapRecord[] = [];
  const base = await venue.engine(configs.base, NO_FAULTS, { restarted: false, swaps });
  const read = () => base.ev.readRaw({ staged: NO_STAGED });

  // The run: the latest unfinished one of this venue continued (the spend cap spans --only invocations), else a new one.
  const opened = openRun(venue, o, journalSeq(venue.journal), equityOf(await read()));
  const { dir, anchor } = opened;
  print(`Acceptance ${opened.continued ? "run continued" : "run"}: ${dir} (${venue.label}, method ${o.method}, capital profile $${o.profile.name}; spend cap ${configs.acceptance.maxSpendUsd} USD, flatten reserve ${configs.acceptance.flattenReserveUsd})`);
  const records: StageRecord[] = [];
  const spendNow = (snap: EngineSnapshot): Spend => spendOf(costed(episodesSince(venue.journal, anchor.startSeq), transfersSince(venue.journal, anchor.startSeq)), anchor.equityUsd - equityOf(snap));
  const saveAnchor = () => writeRecord(dir, "run", anchor);

  let status: RunResult["status"] = "pass";
  let reason: string | undefined;
  for (const stage of o.stages) {
    const cannot = o.profile.cannot[stage.id];
    if (cannot) {
      const r: StageRecord = { ...emptyRecord(stage, o, venue, venue.now(), await read()), status: "skipped", reason: `cannot run at $${o.profile.name}: ${cannot}` };
      records.push(r);
      r.record = writeRecord(dir, stage.id, r);
      print(`${stage.id} skipped: ${cannot}`);
      continue;
    }
    print(`\n=== ${stage.id} ${stage.title} ===`);
    let r: StageRecord;
    try {
      r = await runStage({ venue, configs, o, stage, base, swaps, anchor, spendNow, print });
    } catch (err) {
      if (!(err instanceof SpendCapReached)) throw err;
      const flat = await flatten(venue, configs, swaps, print, `the spend cap: ${err.message}`);
      status = "stopped";
      reason = `spend cap reached in ${stage.id}: ${err.message}; flattened (${flat.safe ? "safe" : "NOT safe: see the record"})`;
      const rec: StageRecord = { ...emptyRecord(stage, o, venue, venue.now(), await read()), status: "fail", reason, recovery: flat };
      rec.record = writeRecord(dir, stage.id, rec);
      records.push(rec);
      anchor.stages.push({ stage: stage.id, status: "fail", at: new Date(venue.now()).toISOString() });
      anchor.finished = reason;
      saveAnchor();
      break;
    }
    records.push(r);
    anchor.stages.push({ stage: stage.id, status: r.status, at: r.endedAt });
    r.record = writeRecord(dir, stage.id, r);
    for (const a of [...r.preconditions, ...r.assertions]) if (a.status === "fail") print(`  ✗ ${a.id}: ${a.detail}`);
    print(`${stage.id} ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""} (${r.record})`);
    if (r.status === "pass") {
      if (stage.id === "L8") anchor.finished = "L8 passed: the run is complete";
      saveAnchor();
      const spend = spendNow(await read());
      if (spend.usd >= spendLimit(configs.acceptance)) {
        const flat = await flatten(venue, configs, swaps, print, `spend ${spend.usd.toFixed(2)} USD reached the cap's limit`);
        status = "stopped";
        reason = `spend ${spend.usd.toFixed(2)} USD reached maxSpendUsd − flattenReserveUsd (${spendLimit(configs.acceptance).toFixed(2)}): flattened (${flat.safe ? "safe" : "NOT safe"})`;
        anchor.finished = reason;
        saveAnchor();
        break;
      }
      continue;
    }
    status = r.status === "refused" ? "stopped" : "fail";
    reason = `${stage.id} ${r.status}: ${r.reason ?? "see its record"}; rerun with --from ${stage.id}`;
    saveAnchor();
    break;
  }
  writeRecord(dir, "summary", { status, reason, stages: records.map((r) => ({ stage: r.stage, status: r.status, reason: r.reason, record: r.record })) });
  return { dir, status, ...(reason && { reason }), records, spend: spendNow(await read()) };
}

interface StageDeps {
  venue: AcceptanceVenue;
  configs: RunConfigs;
  o: RunOptions;
  stage: StageSpec;
  base: StageEngine;
  swaps: SwapRecord[];
  anchor: RunAnchor;
  spendNow(snap: EngineSnapshot): Spend;
  print(line: string): void;
}

async function runStage(d: StageDeps): Promise<StageRecord> {
  const { venue, configs, o, stage } = d;
  const startedAt = venue.now();
  const fromSeq = journalSeq(venue.journal);
  const swapsFrom = d.swaps.length;
  const before = await d.base.ev.readRaw({ staged: NO_STAGED });
  const targets = d.base.ev.targets;
  const spendBefore = d.spendNow(before);
  const pre = preconditions({
    stage,
    journal: venue.journal,
    snap: before,
    targets,
    config: configs.base,
    acceptance: configs.acceptance,
    spend: spendBefore,
    btcMove1h: await venue.btcMove1h().catch(() => Number.NaN),
    ...(venue.live && { state: venue.command.store.load() }),
  });
  const rec = (status: StageStatus, extra: Partial<StageRecord> = {}): StageRecord => ({ ...emptyRecord(stage, o, venue, startedAt, before), status, preconditions: pre, ...extra, endedAt: new Date(venue.now()).toISOString(), seconds: (venue.now() - startedAt) / 1000 });
  if (!passed(pre)) return rec("refused", { reason: `preconditions: ${pre.filter((x) => x.status === "fail").map((x) => x.id).join(", ")}` });

  if (stage.readOnly) {
    const checks = [
      ...(await preflightChecks({ snap: before, profile: o.profile, config: configs.base, quote: (usd, dir) => quoteFee(d.base.ev.bridge, usd, dir), signer: () => d.base.ev.hl.checkSigner() })),
      ...(await venue.probes(d.base)),
    ];
    return rec(passed(checks) ? "pass" : "fail", { assertions: checks, ...(passed(checks) ? {} : { reason: `preflight: ${checks.filter((x) => x.status === "fail").map((x) => x.id).join(", ")}` }) });
  }

  const deadline = startedAt + configs.acceptance.stageDeadlineSeconds * 1000;
  const phases: PhaseRun[] = [];
  const phaseTargets: Targets[] = [];
  let endConfig = configs.base;
  const overlaid = (c: Config) => (stage.endAt === "none" ? configs.base : c);
  let failure: string | undefined;
  for (const phase of stage.phases) {
    // The stage deadline ends it between phases too (a phase started past it would still tick once).
    if (venue.now() >= deadline) {
      failure = `the stage deadline (${configs.acceptance.stageDeadlineSeconds} s) passed before "${phase.name}"`;
      break;
    }
    const snap = await d.base.ev.readRaw({ staged: NO_STAGED });
    const c: PhaseContext = { method: o.method, profile: o.profile, configs, snap, targets, policy: rebalancePolicy(configs.base, targets) };
    const trigger = phase.trigger?.(c) ?? { note: "the defaults" };
    const goal = phase.goal(c);
    const config = configs.with(trigger.overlay);
    const run: PhaseRun = {
      name: phase.name,
      goal,
      config,
      configHash: configHash(config),
      ...(trigger.overlay && { overlay: trigger.overlay }),
      trigger: trigger.note,
      ...(trigger.move !== undefined && { move: trigger.move }),
      fromSeq: journalSeq(venue.journal),
      toSeq: journalSeq(venue.journal),
      episodes: [],
      startedAt: venue.now(),
      endedAt: venue.now(),
      ticks: [],
      outcome: "skipped",
      restarts: [],
      before: snap,
    };
    phases.push(run);
    if (trigger.skip) {
      phaseTargets.push(targets);
      run.trigger = `${trigger.note}: skipped (${trigger.skip})`;
      d.print(`  ${phase.name}: skipped (${trigger.skip})`);
      continue;
    }
    const drill = phase.drill && o.drill ? phase.drill.spec : undefined;
    if (drill) run.drill = drill;
    else if (phase.drill) run.undrilled = `${phase.drill.spec} not armed (no --drill)`;
    let faults = phaseFaults(venue.journal, drill, o.drill, run.fromSeq);
    let se = await venue.engine(config, faults, { restarted: false, swaps: d.swaps });
    phaseTargets.push(se.ev.targets);
    endConfig = overlaid(config);
    d.print(`  ${phase.name} — ${trigger.note}${drill ? ` · drill ${drill}` : ""}`);
    // The journaled setup, then the price move (forks), then the plan check before anything acts.
    if (phase.setup) {
      const { bridge } = phase.setup(c);
      const t = await venue.transfer(se, { to: bridge.to, usd: bridge.usd });
      run.setup = `lfa bridge --to ${bridge.to} --usd ${bridge.usd}: ${t.transfer ? `transfer ${t.transfer.id} ${t.transfer.status}` : "nothing sent"}`;
      if (t.transfer) run.setupTransfer = t.transfer.id;
    }
    if (trigger.move !== undefined) await venue.movePrice!(trigger.move);
    const fresh = await se.readFresh({ staged: NO_STAGED, goal });
    const policy = rebalancePolicy(config, se.ev.targets);
    run.predicted = predictPlan(goal, fresh, { config, targets: se.ev.targets, policy, journal: venue.journal });
    const expected = phase.expect(c);
    const transfer = expectTransfer(expected.transfer, fresh, { config, targets: se.ev.targets, policy, rebalance: startRebalances(new EpisodeLog(venue.journal).newestFirst()) });
    run.check = checkPlan(expected, run.predicted, transfer);
    d.print(`    plan: ${run.predicted.kind}${run.predicted.cause ? `/${run.predicted.cause}` : ""} [${run.check.steps.join(", ")}] · ${transfer.reason}${run.check.ok ? "" : ` · MISMATCH: ${run.check.problems.join("; ")}`}`);
    if (!run.check.ok) {
      run.outcome = "mismatch";
      failure = `${phase.name}: the plan did not match before acting (${run.check.problems.join("; ")})`;
      break;
    }
    // The child: the goal driven to its end, restarted with the same overlay after a drilled kill.
    for (let restarts = 0; ; restarts++) {
      try {
        run.outcome = await runGoal({ venue, se, goal, run, deadline, faults, checkSpend: () => checkSpend(d, configs), journal: venue.journal });
        break;
      } catch (err) {
        if (err instanceof SpendCapReached) throw err;
        if (!isKill(err)) {
          run.outcome = "failed";
          run.error = errorLine(err);
          break;
        }
        if (restarts >= MAX_RESTARTS) {
          run.outcome = "failed";
          run.error = `killed ${restarts + 1} times`;
          break;
        }
        run.restarts.push({ at: venue.now(), reason: errorLine(err), configHash: configHash(config) });
        d.print(`    child killed (${errorLine(err)}): restarted with the same overlay (config ${configHash(config).slice(0, 12)})`);
        faults = phaseFaults(venue.journal, drill, o.drill, run.fromSeq);
        se = await venue.engine(config, faults, { restarted: true, swaps: d.swaps });
      }
    }
    run.toSeq = journalSeq(venue.journal);
    run.endedAt = venue.now();
    run.episodes = venue.journal.actions("episode").filter((a) => a.steps[0]!.seq > run.fromSeq && a.steps[0]!.seq <= run.toSeq).map((a) => a.id);
    if (trigger.move !== undefined && trigger.restore) {
      await venue.movePrice!(1 / (1 + trigger.move) - 1);
      run.trigger = `${run.trigger} (price moved back)`;
    }
    run.after = await se.ev.readRaw({ staged: NO_STAGED });
    if (run.outcome !== phase.outcome) {
      failure = `${phase.name}: ended ${run.outcome}${run.error ? ` (${run.error})` : ""}, expected ${phase.outcome}`;
      break;
    }
  }

  // The evidence and the assertions, from the venues and the journal.
  const toSeq = journalSeq(venue.journal);
  const after = await d.base.ev.readRaw({ staged: NO_STAGED });
  const trail = trailSince(venue.journal, fromSeq, toSeq);
  const ev: StageEvidence = {
    phases,
    episodes: episodesSince(venue.journal, fromSeq, toSeq),
    trail,
    transfers: transfersSince(venue.journal, fromSeq, toSeq),
    swaps: d.swaps.slice(swapsFrom),
    before,
    after,
    ...(finalPrices(trail) && { finalPrices: finalPrices(trail)! }),
  };
  const extras = await venue.extras(d.base, { at: startedAt, block: before.prices.block });
  o.onEvidence?.(stage, ev, extras);
  const estimateUsd = feeEstimate(trail, ev.transfers);
  const stageSpend = spendOf(costed(ev.episodes, ev.transfers), equityOf(before) - equityOf(after));
  const cumulative = d.spendNow(after);
  // A partial rewind's end (L7a) is judged under the defaults: its overlay is dropped once local completes.
  const endTargets = stage.endAt === "none" ? targets : (phaseTargets.at(-1) ?? targets);
  const market = configs.base.markets[configs.base.strategy.market]!;
  const assertions = assertStage({
    stage,
    ev,
    endTargets,
    endConfig,
    transferChecks: extras.transferChecks,
    expectedTransfers: expectedTransfers(stage.phases, phases),
    swaps: { allowList: venue.swapRoutes.allowList, via: venue.swapRoutes.via, maxOracleDeviationBps: configs.base.execution.maxOracleDeviationBps, collateralDecimals: market.collateral.decimals, loanDecimals: market.loan.decimals, oracle: (ev.finalPrices ?? after.prices).oracle, ...(extras.executor && { executor: extras.executor }) },
    ...(extras.holdings && { holdings: extras.holdings }),
    spend: { stage: stageSpend, cumulative, estimateUsd },
    check: { targets, engine: configs.base.engine, acceptance: configs.acceptance, maxNetDeltaRatio: configs.base.monitor.maxNetDeltaRatio, phaseTargets },
  });
  const ok = !failure && passed(assertions);
  const record = rec(ok ? "pass" : "fail", {
    ...(failure ? { reason: failure } : ok ? {} : { reason: `assertions failed: ${assertions.filter((a) => a.status === "fail").map((a) => a.id).join(", ")}` }),
    phases: phases.map(phaseRecord),
    assertions,
    episodes: attempts(ev.episodes),
    latencies: latencies(trail),
    transfers: ev.transfers.map((t) => ({
      id: t.transfer.id,
      direction: t.transfer.direction,
      amountUsd: Number(formatUnits(t.transfer.amount, 6)),
      feeUsd: Number(formatUnits(t.transfer.fee, 6)),
      hlFeeUsd: t.sourceDebitUsd,
      status: t.transfer.status,
      ...(t.arrivedAt !== undefined && { seconds: (t.arrivedAt - t.startedAt) / 1000 }),
    })),
    fees: { estimateUsd, stage: stageSpend, cumulative },
    prices: { ...(ev.finalPrices && { journaled: ev.finalPrices }), before: before.prices, after: after.prices, ...(ev.finalPrices && { deltaP: after.prices.mark / ev.finalPrices.mark - 1 }) },
    unhedged: unhedgedWindows(trail, { ratio: before.policy.ratio, lot: before.lot, maxNetDeltaRatio: configs.base.monitor.maxNetDeltaRatio, mark: before.policy.mark }),
    swaps: ev.swaps.map((s) => ({ kind: s.kind, at: new Date(s.at).toISOString(), quotes: quotesOf(s).map((q) => ({ aggregator: q.aggregator, via: q.via, router: q.router, minAmountOut: String(q.minAmountOut) })) })),
  });
  // A stage that stopped part-way after acting is recovered; one whose phases all ended as planned is where it meant
  // to be (an assertion failed): recovered only if unsafe or open.
  if (!ok) record.recovery = await recover(d.venue, configs, d.swaps, d.print, record.reason ?? "failed", failure !== undefined && ev.episodes.length > 0);
  return record;
}

/** The faults of one phase: loadFaults over LFA_FAULTS = its drill and --drill, replaying the phase's journaled firings and recoveries. */
function phaseFaults(journal: Journal, spec: string | undefined, drill: boolean, fromSeq: number): Faults {
  if (!spec) return NO_FAULTS;
  return loadFaults({ LFA_FAULTS: spec }, drill ? ["--drill"] : [], episodeEntries(journal).filter((e) => e.seq > fromSeq));
}

/** Stop the stage when spend reached the cap's limit (costed, from the journal: no read per tick). */
function checkSpend(d: StageDeps, configs: RunConfigs): void {
  const usd = costed(episodesSince(d.venue.journal, d.anchor.startSeq), transfersSince(d.venue.journal, d.anchor.startSeq));
  if (usd >= spendLimit(configs.acceptance)) throw new SpendCapReached(`${usd.toFixed(2)} USD costed since the run started, at maxSpendUsd − flattenReserveUsd (${spendLimit(configs.acceptance).toFixed(2)})`);
}

/** Drive `goal` once on `se` (the in-process child): start and flat through the commands, the rest through driveGoal. */
async function runGoal(x: { venue: AcceptanceVenue; se: StageEngine; goal: Goal; run: PhaseRun; deadline: number; faults: Faults; checkSpend(): void; journal: Journal }): Promise<PhaseRun["outcome"]> {
  const { venue, se, goal, run } = x;
  const opts = { pollMs: venue.pollMs, timeoutMs: Math.max(0, x.deadline - venue.now()), now: () => venue.now(), sleep: (ms: number) => venue.sleep(ms) };
  let expired = false;
  const afterTick = async (t: TickResult) => {
    run.ticks.push(tickSample(t, venue.now()));
    if (!expired && venue.now() >= x.deadline) {
      // The stage deadline disarms its `reject until` faults (decision 5, Fault drills).
      x.faults.expire();
      expired = true;
    }
    await se.report.afterTick(t);
    x.checkSpend();
  };
  const report = { ...se.report, afterTick };
  const failedOutcome = (err: unknown): PhaseRun["outcome"] => {
    if (isKill(err) || err instanceof SpendCapReached) throw err;
    run.error = errorLine(err);
    const last = journalLast(x.journal, run.fromSeq);
    if (last?.end === "aborted" || last?.end === "aborted:drill") return "aborted";
    if (last?.halted && !last.end) return "halted";
    return "failed";
  };
  if (goal.kind === "start") {
    try {
      await runStart(venue.command, se.ev, report, opts);
      return "idle";
    } catch (err) {
      return failedOutcome(err);
    }
  }
  if (goal.kind === "flat") {
    try {
      await runFlat(venue.command, se.ev, report, { ...opts, ...(goal.consolidate && { consolidate: true }) });
      return "idle";
    } catch (err) {
      return failedOutcome(err);
    }
  }
  const r = await driveGoal(se.ev, goal, { ...opts, onTick: afterTick });
  if (r.outcome !== "idle") run.error = r.last.reason;
  return r.outcome;
}

/** The latest episode begun after `fromSeq`, folded. */
function journalLast(journal: Journal, fromSeq: number) {
  const a = journal.actions("episode").filter((x) => x.steps[0]!.seq > fromSeq).at(-1);
  return a ? new EpisodeLog(journal).load(a.id) : undefined;
}

/** The transfers A5 expects of the phases that ran: a direction the plan check asserted, one each; none, none; either: not counted. */
function expectedTransfers(specs: readonly StagePhase[], runs: readonly PhaseRun[]): { count?: number; directions: string[] } {
  let count: number | undefined = 0;
  const directions: string[] = [];
  runs.forEach((r, i) => {
    if (r.outcome === "skipped" || r.outcome === "mismatch" || !r.check) return;
    const spec = specs[i];
    // A drill that refuses the bridge until recovery (L7a) keeps its transfer from going.
    if (spec?.drill && r.drill && /^reject@(?:before:)?bridge/.test(spec.drill.spec)) return;
    const e = r.check.transfer.expect;
    if (e === "either") count = undefined;
    else if (e !== "none") {
      if (count !== undefined) count++;
      directions.push(e);
    }
  });
  return { ...(count !== undefined && { count }), directions };
}

/**
 * After a failed stage (SERVICE-PLAN P8a1, "A failed stage"): under the defaults, the engine's invariants (an
 * emergency, the hedge restore: L2) and goal local (L3: staged USDC repaid, each venue toward its target on its own
 * cash; an episode of the stage's overlay is aborted to local once its keys settle); if that leaves the position unsafe,
 * flat (L4). `partway`: a phase ended other than planned after the stage acted (a mismatch after an image, a halt, a
 * timeout). Not needed otherwise when the position is safe with nothing open (the stage did nothing, or its phases all
 * ended as planned and an assertion failed): then the run only stops.
 */
async function recover(venue: AcceptanceVenue, configs: RunConfigs, swaps: SwapRecord[], print: (line: string) => void, why: string, partway: boolean): Promise<RecoveryRecord> {
  const se = await venue.engine(configs.base, NO_FAULTS, { restarted: false, swaps });
  const steps: RecoveryRecord["steps"] = [];
  const log = new EpisodeLog(venue.journal);
  const verdict = async () => {
    const s = await se.ev.readRaw({ staged: NO_STAGED });
    const open = log.openIds().flatMap((id) => log.load(id).open);
    const unseen = [...(s.down.base ? [`Base: ${s.down.base}`] : []), ...(s.down.hl ? [`Hyperliquid: ${s.down.hl}`] : [])];
    const v = isSafe(s.policy, se.ev.targets, configs.base.monitor.maxNetDeltaRatio, open, unseen);
    return { ...v, episodesOpen: log.openIds().length };
  };
  let v = await verdict();
  if (!partway && v.safe && v.episodesOpen === 0) return { why, steps, safe: true, reasons: ["safe with nothing open, and the stage did not stop part-way: no recovery needed"] };
  print(`  recovery: ${v.reasons.join("; ") || (v.episodesOpen ? `${v.episodesOpen} episode(s) open` : "the stage stopped part-way")}: goal local under the defaults`);
  const opts = { pollMs: venue.pollMs, timeoutMs: configs.acceptance.stageDeadlineSeconds * 1000, now: () => venue.now(), sleep: (ms: number) => venue.sleep(ms) };
  const local = await driveGoal(se.ev, { kind: "local" }, opts);
  steps.push({ goal: "local", outcome: local.outcome, reason: local.last.reason });
  v = await verdict();
  if (!v.safe || v.episodesOpen > 0) {
    print(`  recovery: still unsafe (${v.reasons.join("; ")}): flat`);
    try {
      await runFlat(venue.command, se.ev, se.report, { ...opts, flatten: true });
      steps.push({ goal: "flat", outcome: "idle", reason: "flattened" });
    } catch (err) {
      steps.push({ goal: "flat", outcome: "failed", reason: errorLine(err) });
    }
    v = await verdict();
  }
  return { why, steps, safe: v.safe && v.episodesOpen === 0, reasons: v.reasons };
}

/** The spend cap's flatten: any open episode handed over to flat by the operator, then flat (both legs closed). */
async function flatten(venue: AcceptanceVenue, configs: RunConfigs, swaps: SwapRecord[], print: (line: string) => void, why: string): Promise<RecoveryRecord> {
  print(`Flattening: ${why}`);
  const se = await venue.engine(configs.base, NO_FAULTS, { restarted: false, swaps });
  const opts = { pollMs: venue.pollMs, timeoutMs: configs.acceptance.stageDeadlineSeconds * 1000, now: () => venue.now(), sleep: (ms: number) => venue.sleep(ms) };
  const steps: RecoveryRecord["steps"] = [];
  try {
    await abandonOpen(se.ev, se.report, opts);
    await runFlat(venue.command, se.ev, se.report, opts);
    steps.push({ goal: "flat", outcome: "idle", reason: "flattened" });
  } catch (err) {
    steps.push({ goal: "flat", outcome: "failed", reason: errorLine(err) });
  }
  const s = await se.ev.readRaw({ staged: NO_STAGED });
  const log = new EpisodeLog(venue.journal);
  const v = isSafe(s.policy, se.ev.targets, configs.base.monitor.maxNetDeltaRatio, log.openIds().flatMap((id) => log.load(id).open));
  const flat = !(s.policy.collateral > 0) && !(s.policy.short > 0);
  return { why, steps, safe: v.safe && flat, reasons: [...v.reasons, ...(flat ? ["flat"] : ["a leg is still open"])] };
}

// ── Runs and records ──────────────────────────────────────────────────────────────────────────────────────────────

/** Continue the latest unfinished run of this venue's label (unless newRun), else start one at `seq` and `equityUsd`. */
function openRun(venue: AcceptanceVenue, o: RunOptions, seq: number, equityUsd: number): { dir: string; anchor: RunAnchor; continued: boolean } {
  if (!o.newRun && venue.label === "live" && existsSync(venue.logsDir)) {
    const dirs = readdirSync(venue.logsDir).filter((n) => /^acceptance-\d{8}T\d{6}Z$/.test(n)).sort();
    const last = dirs.at(-1);
    const path = last && join(venue.logsDir, last, "run.json");
    if (path && existsSync(path)) {
      const anchor = JSON.parse(readFileSync(path, "utf8")) as RunAnchor;
      if (!anchor.finished && anchor.profile === o.profile.name) return { dir: join(venue.logsDir, last), anchor, continued: true };
    }
  }
  const at = venue.now();
  const dir = recordDir(venue.logsDir, at, venue.label === "live" ? undefined : venue.label);
  const anchor: RunAnchor = { startedAt: at, startSeq: seq, equityUsd, venue: venue.label, profile: o.profile.name, method: o.method, stages: [] };
  writeRecord(dir, "run", anchor);
  return { dir, anchor, continued: false };
}

function emptyRecord(stage: StageSpec, o: Pick<RunOptions, "method" | "profile">, venue: Pick<AcceptanceVenue, "label" | "now">, startedAt: number, before: EngineSnapshot): StageRecord {
  return {
    stage: stage.id,
    title: stage.title,
    proves: stage.proves,
    status: "skipped",
    method: o.method,
    profile: o.profile.name,
    venue: venue.label,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(startedAt).toISOString(),
    seconds: 0,
    preconditions: [],
    phases: [],
    assertions: [],
    episodes: [],
    latencies: [],
    transfers: [],
    fees: { estimateUsd: 0, stage: spendOf(0, 0), cumulative: spendOf(0, 0) },
    prices: { before: before.prices },
    unhedged: [],
    swaps: [],
  };
}

function phaseRecord(p: PhaseRun) {
  return {
    name: p.name,
    goal: p.goal,
    trigger: p.trigger,
    ...(p.overlay && { overlay: p.overlay }),
    configHash: p.configHash,
    ...(p.move !== undefined && { move: p.move }),
    ...(p.setup && { setup: p.setup }),
    ...(p.drill && { drill: p.drill }),
    ...(p.undrilled && { undrilled: p.undrilled }),
    ...(p.predicted && { predicted: { kind: p.predicted.kind, cause: p.predicted.cause, steps: p.predicted.steps, reason: p.predicted.reason } }),
    ...(p.check && { check: { ok: p.check.ok, problems: p.check.problems, transfer: p.check.transfer } }),
    outcome: p.outcome,
    ...(p.error && { error: p.error }),
    restarts: p.restarts,
    ticks: p.ticks.length,
    episodes: p.episodes,
    seconds: (p.endedAt - p.startedAt) / 1000,
  };
}
