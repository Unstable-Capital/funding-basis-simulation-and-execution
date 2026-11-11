/** Pure plan/witness consistency. The owning registrar must separately authenticate sources, receipts and permits. */
import { formatUnits } from "viem";
import type { Config } from "../config/schema.ts";
import { fold, openIntents } from "../engine/episode.ts";
import { expectedPost, stagedAfter, stepProgress } from "../engine/expect.ts";
import type { GroupAdmissionRequest } from "../engine/group-admission.ts";
import { exposure, onLots, unhedged } from "../engine/safe.ts";
import { configHash, EXECUTION, type ActionKey, type EpisodeEntry } from "../engine/types.ts";
import { checkHlSizingAction, type HlActionSizing } from "../exec/hl-sizing.ts";
import { casMismatches, fundingPayment, hlLegs, hoursCrossed, preOf } from "../exec/snapshot.ts";
import type { PreparedHlRequest } from "../perp/preparation.ts";
import { lotOf, MIN_ORDER_USD } from "../perp/venue.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import type { BaseExposureObservation } from "./base-exposure.ts";

type HlKey = Extract<ActionKey, { kind: "hlOrder" | "hlMargin" | "hlLeverage" }>;
export interface PreparedHlPlanContext {
  /** Capture these from the same bootstrap that supplies Engine.targets; a later reading cannot replace them. */
  engineTargets: Targets;
  engineMaxLeverage: number;
  /** Resolve these from the shared original reservation, not from the exposure object itself. */
  groupId: string;
  allocationId: string;
  /** Base and Hyperliquid owners can differ; capture this from the manifest's EVM identity. */
  baseAccount: string;
  baseExposure?: BaseExposureObservation;
  /** Supplied only after the exact key has been durably recorded. */
  key?: HlKey;
}
const check = (x: unknown): void => { if (!x) throw Error("finite-hl:plan-mismatch"); };
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
const uint = (x: number) => Number.isSafeInteger(x) && x >= 0;

export function checkPreparedHlPlan(r: PreparedHlRequest, a: GroupAdmissionRequest, entries: readonly EpisodeEntry[], c: PreparedHlPlanContext): void {
  checkPlan(r, a, entries, c, false);
}

/** Flat-only consistency; the registrar must separately authenticate stopped-program authority and every source. */
export function checkPreparedHlCleanup(r: PreparedHlRequest, a: GroupAdmissionRequest, entries: readonly EpisodeEntry[], c: PreparedHlPlanContext): void {
  checkPlan(r, a, entries, c, true);
}

function checkPlan(r: PreparedHlRequest, a: GroupAdmissionRequest, entries: readonly EpisodeEntry[], c: PreparedHlPlanContext, cleanup: boolean): void {
  const { requestSha256: rh, ...rb } = r, { requestSha256: ah, ...ab } = a;
  check(rh === configHash(rb) && ah === configHash(ab) && r.schemaVersion === 1 && r.kind === "prepared-hl-request.v1" &&
    a.schemaVersion === 1 && a.kind === "engine-group-admission.v1");
  const ep = a.episode, o = r.origin, step = a.next.step, snap = a.snapshot, s = snap.policy;
  check(uint(a.journalSequence) && entries.every((e, i) => e.id === ep.id && (i === 0 || e.seq > entries[i - 1]!.seq)));
  check(same(ep, fold(entries.filter(e => e.seq <= a.journalSequence))) && ep.configHash === configHash(ep.config));
  check(!ep.end && !ep.halted && !ep.unplanned);
  if (cleanup) {
    check(ep.plan.kind === "flat" && ep.goal.kind === "flat" && (ep.goal.consolidate === undefined || ep.goal.consolidate === false) &&
      ep.plan.steps.every(x => x.kind === "resizeLong" ? x.collateral === 0 && !x.keep : x.kind === "resizeShort" && x.size === 0));
    const position = snap.balances.lendingPosition;
    check(position && position.collateral === 0n && position.debt === 0n && position.borrowShares === 0n &&
      s.collateral === 0 && s.debt === 0 && s.walletCollateral === 0 && !s.cross &&
      step.kind === "resizeShort" && step.size === 0 && r.action.type === "order");
  } else check(["start", "recentre", "hedge"].includes(ep.plan.kind) && ["start", "run"].includes(ep.goal.kind));
  check(ep.plan.steps.every(x => x.kind !== "bridge") && ep.staged.chainUsd === 0 && ep.staged.hlUsd === 0 &&
    snap.staged.chainUsd === 0 && snap.staged.hlUsd === 0 && !s.inFlight && snap.inFlight.length === 0 && !snap.down.base && !snap.down.hl);
  check(o.episode === ep.id && o.step === a.next.index && o.attempt === a.next.attempt && o.operation === step.kind &&
    same(step, ep.plan.steps[o.step - ep.planBase]) && ["resizeShort", "addMargin", "removeMargin"].includes(step.kind));
  check(ep.steps.every(x => openIntents(x).length === 0));
  const prior = ep.steps.find(x => x.index === o.step);
  check(!prior?.done && o.attempt === Math.max(-1, ...prior?.intents.map(x => x.attempt) ?? [],
    ...prior?.failed.map(x => x.attempt) ?? [], ...prior?.faults.map(x => x.attempt) ?? []) + 1);
  check(r.sizing); if (!r.sizing) throw Error("finite-hl:plan-mismatch");
  const v = checkHlSizingAction(r.sizing, r.action, o), initial = v.initial, pre = preOf(snap);
  const cfg = ep.config as Config, m = cfg.markets[cfg.strategy.market]!;
  check(m && initial.market.coin === m.hedge.coin && uint(c.engineMaxLeverage) && c.engineMaxLeverage > 0 &&
    same(c.engineTargets, deriveTargets(m.rebalance, m.lltv, c.engineMaxLeverage)));
  // The restricted profile refuses a changed market leverage cap; it never substitutes later Actions targets for Engine's.
  check(v.decisions.every(d => d.reading.market.maxLeverage === c.engineMaxLeverage));
  const t = deriveTargets(m.rebalance, m.lltv, initial.market.maxLeverage);
  check(same(v.targets, { openingLeverage: t.perpLeverage, maintenanceMargin: t.maintenanceMargin, perpTrigger: t.perp.trigger }) &&
    same(v.context.pre, pre) && uint(snap.hlAt!) && v.context.hlAt === snap.hlAt && initial.at >= snap.hlAt! &&
    (cleanup ? v.context.slippageFrom === "context" && EXECUTION.buyBackSlippageBps.some(bps => bps === v.context.slippageBps)
      : v.context.slippageFrom === "config" && v.context.slippageBps === cfg.execution.slippageBps) &&
    v.context.credit.wallet === 0 && v.context.credit.freeMargin === 0 &&
    v.context.rawFundingSlack === fundingPayment(initial) * hoursCrossed(snap.hlAt!, initial.at) && snap.lot === lotOf(initial.market.szDecimals));
  check(casMismatches(pre, hlLegs(initial), { lot: snap.lot, rawSlack: v.context.rawFundingSlack }).length === 0);
  if (cleanup) {
    const decision = v.decisions[0]!.decision, positions = initial.state.account.positions;
    check(same(v.target, { kind: "short", size: 0 }) && initial.state.position && initial.state.position.size < 0 &&
      initial.state.leverage.type === "isolated" && v.decisions.length === 1 && decision.kind === "order" &&
      decision.side === "buy" && decision.reduceOnly && positions.length === 1 && positions[0]!.coin === m.hedge.coin &&
      positions[0]!.size === initial.state.position!.size && positions[0]!.leverage.type === "isolated");
  }
  const done = stepProgress(prior);
  if (step.kind === "resizeShort") {
    const b = c.baseExposure; check(b); if (!b) throw Error("finite-hl:plan-mismatch");
    if (cleanup) check(b.positionCollateralUnits === "0" && b.walletCollateralUnits === "0" && b.borrowSharesUnits === "0");
    const { sha256, ...body } = b;
    check(b.schemaVersion === 1 && b.kind === "finite-base-exposure.v1" && sha256 === configHash(body) &&
      b.groupId === c.groupId && b.allocationId === c.allocationId && b.admissionRequestSha256 === a.requestSha256 &&
      b.chainId === 8453 && /^0x[0-9a-f]{40}$/i.test(c.baseAccount) && b.account.toLowerCase() === c.baseAccount.toLowerCase() && b.marketId.toLowerCase() === m.marketId?.toLowerCase() &&
      b.block.number === String(snap.prices.block) && b.collateralDecimals === m.collateral.decimals &&
      /^(0|[1-9][0-9]{0,77})$/.test(b.positionCollateralUnits) && /^(0|[1-9][0-9]{0,77})$/.test(b.walletCollateralUnits) &&
      Number(formatUnits(BigInt(b.positionCollateralUnits), b.collateralDecimals)) === s.collateral &&
      Number(formatUnits(BigInt(b.walletCollateralUnits), b.collateralDecimals)) === (s.walletCollateral ?? 0) &&
      b.ratio === String(s.ratio) && b.hedgeExposure === String(exposure(s)));
    const size = ep.plan.kind === "start" && step.size > 0 && s.collateral > 0 ? onLots(exposure(s), snap.lot, Math.floor) : step.size;
    check(same(v.target, { kind: "short", size }));
    const rest = Math.abs(size - Math.max(0, s.short));
    check(!(size > 0 && rest > 0 && rest * s.mark < MIN_ORDER_USD && !unhedged(s, cfg.monitor.maxNetDeltaRatio)));
  } else if (step.kind === "addMargin" || step.kind === "removeMargin") {
    const remaining = step.usd - done.usd;
    const need = ep.plan.kind === "start" ? Math.max(0, c.engineTargets.perpMarginRatio * s.short * s.mark - s.margin) : Infinity;
    const usd = step.kind === "addMargin" ? Math.min(remaining, need, Math.max(0, s.freeMargin)) : remaining;
    check(usd >= .01 && (step.kind !== "addMargin" || s.short > 0));
    check(same(v.target, { kind: "margin", rawMargin: snap.rawMargin + (step.kind === "addMargin" ? usd : -usd) }));
  }
  // Only this attempt's sequential prerequisite intents and their applied settlements may follow its admission.
  // Index/receipt authenticity and source-qualified readback effects are the registrar's separate responsibility.
  const suffix = entries.filter(e => e.seq > a.journalSequence), ordinal = v.decisions.length - 1;
  check(suffix.length === ordinal * 2 + (c.key ? 1 : 0));
  for (let i = 0; i < ordinal + (c.key ? 1 : 0); i++) {
    const e = suffix[i * 2]!; check(e.phase === "intent" && e.index === o.step);
    if (e.phase !== "intent") throw Error("finite-hl:plan-mismatch");
    const k = e.data.key, d = v.decisions[i]!, reading = d.reading;
    check(k.kind === "hlOrder" || k.kind === "hlMargin" || k.kind === "hlLeverage");
    if (k.kind !== "hlOrder" && k.kind !== "hlMargin" && k.kind !== "hlLeverage") throw Error("finite-hl:plan-mismatch");
    check(k.signed); if (!k.signed) throw Error("finite-hl:plan-mismatch");
    const prefix: HlActionSizing = { ...v, decisions: v.decisions.slice(0, i + 1) };
    checkHlSizingAction(prefix, k.signed.action, o);
    if (d.decision.kind === "leverage") check(k.kind === "hlLeverage" && k.leverage === d.decision.leverage && k.pre.leverage === reading.state.leverage.value);
    else if (d.decision.kind === "margin") check(k.kind === "hlMargin" && k.usd === d.decision.usd && k.pre.rawMargin === reading.state.position?.rawMargin);
    else {
      const order = k.signed.action.orders as { c: string; b: boolean; s: string; r: boolean }[];
      check(k.kind === "hlOrder" && k.cloid === order[0]!.c && k.side === (order[0]!.b ? "buy" : "sell") &&
        k.size === order[0]!.s && k.reduceOnly === order[0]!.r && k.expiresAfter === k.signed.expiresAfter);
    }
    check(e.data.attempt === o.attempt && same(e.data.target, step) && same(e.data.pre, pre) &&
      e.data.preRead?.base === true && e.data.preRead.hl === true && same(e.data.preRead.prices, snap.prices) &&
      same(e.data.expectedPost, expectedPost(k, pre, m)) && same(e.data.staged, stagedAfter(k, fold(entries.filter(x => x.seq < e.seq)), o.step, step, m)));
    if (i < ordinal) {
      const settled = suffix[i * 2 + 1]!;
      check(k.kind !== "hlOrder" && settled.phase === "settled" && settled.index === o.step);
      if (settled.phase !== "settled") throw Error("finite-hl:plan-mismatch");
      check(settled.data.intent === (prior?.intents.length ?? 0) + i && settled.data.status === "applied" && settled.data.by === "engine");
    } else check(same(k, c.key) && k.signed.nonce === r.nonce && k.signed.expiresAfter === r.expiresAfter && same(k.signed.action, r.action));
  }
  fold(entries); // Reject inconsistent journals as well as extra/reordered phases.
}
