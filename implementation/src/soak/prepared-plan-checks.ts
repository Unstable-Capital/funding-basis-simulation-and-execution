/** Match a prepared call to the actual per-attempt admission, never the group's older first snapshot. */
import type { Config } from "../config/schema.ts";
import { parseUnits } from "viem";
import { fold } from "../engine/episode.ts";
import { stepProgress, expectedPost, stagedAfter } from "../engine/expect.ts";
import { configHash, type EpisodeEntry } from "../engine/types.ts";
import type { GroupAdmissionRequest } from "../engine/group-admission.ts";
import { preOf } from "../exec/snapshot.ts";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import type { BaseTxKey } from "../chain/txlane.ts";
const check = (x: unknown): void => { if (!x) throw Error("finite-base:plan-mismatch"); };
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
export function checkPreparedPlan(r: PreparedEvmRequest, admission: GroupAdmissionRequest, entries: readonly EpisodeEntry[], key?: BaseTxKey): void {
  checkPlan(r, admission, entries, key, false);
}
/** Narrow full-loan close only; calldata/funding, original source and execution authority are checked separately. */
export function checkPreparedCleanupPlan(r: PreparedEvmRequest, admission: GroupAdmissionRequest, entries: readonly EpisodeEntry[], key?: BaseTxKey): void {
  checkPlan(r, admission, entries, key, true);
}
function checkPlan(r: PreparedEvmRequest, admission: GroupAdmissionRequest, entries: readonly EpisodeEntry[], key: BaseTxKey | undefined, cleanup: boolean): void {
  const { requestSha256, ...body } = admission; check(configHash(body) === requestSha256);
  const ep = admission.episode, o = r.origin, next = admission.next;
  check(o.episode === ep.id && o.step === next.index && o.attempt === next.attempt && o.operation === next.step.kind &&
    Number.isSafeInteger(o.ordinal) && o.ordinal! >= 0 && Number.isSafeInteger(o.total) && o.total! > o.ordinal! && o.total! <= 64);
  check(same(ep, fold(entries.filter(e => e.seq <= admission.journalSequence))));
  check(same(next.step, ep.plan.steps[o.step - ep.planBase]));
  const existing = ep.steps.find(s => s.index === o.step);
  const expectedAttempt = Math.max(-1, ...existing?.intents.map(x => x.attempt) ?? [], ...existing?.failed.map(x => x.attempt) ?? [], ...existing?.faults.map(x => x.attempt) ?? []) + 1;
  check(o.attempt === expectedAttempt);
  const s = admission.snapshot.policy, pre = preOf(admission.snapshot), cfg = ep.config as Config, m = cfg.markets[cfg.strategy.market]!;
  const L = m.lltv * (1 - m.rebalance.lending.target), sizing = r.builder?.sizing, step = next.step, done = stepProgress(existing);
  const u = (x: number, d: number) => { check(Number.isFinite(x) && x >= 0); return String(parseUnits(x.toFixed(d), d)); };
  check(sizing && sizing.sourceBlock >= admission.snapshot.prices.block! && !admission.snapshot.down.base && !admission.snapshot.down.hl);
  if (cleanup) {
    check(ep.goal.kind === "flat" && ep.goal.consolidate !== true && ep.plan.kind === "flat" && step.kind === "resizeLong" && step.collateral === 0 &&
      !done.swapped && ep.staged.chainUsd === 0 && ep.staged.hlUsd === 0 && sizing?.kind === "base-flat-sizing.v1");
    if (sizing?.kind !== "base-flat-sizing.v1") throw Error("finite-base:plan-mismatch");
    const raw = admission.snapshot.balances.lendingPosition, terms = r.builder!.terms;
    check(raw && typeof raw.collateral === "bigint" && typeof raw.debt === "bigint" && typeof raw.borrowShares === "bigint" &&
      raw.collateral > 0n && raw.debt > 0n && raw.borrowShares > 0n && s.walletCollateral === 0 &&
      sizing.positionCollateral === String(raw.collateral) && sizing.borrowShares === String(raw.borrowShares) && BigInt(sizing.debt) > 0n &&
      sizing.walletCollateral === "0" && sizing.walletSale === "0" && sizing.fullRepaymentRequired === null &&
      (o.total === 1 || o.total === 2) &&
      (terms.kind === "morpho-authorization" ? o.ordinal === 0 && o.total === 2 : terms.kind === "executor-close" && o.ordinal === o.total! - 1));
  } else if (sizing?.kind === "long-sizing.v1") {
    check(step.kind === "resizeLong" && !done.swapped); if (step.kind !== "resizeLong") throw Error();
    const equity = ep.goal.kind === "start" ? Math.max(0, Math.min((pre.wallet ?? 0) - ep.staged.chainUsd, (step.collateral - s.collateral) * s.oracle * (1 - L))) : 0;
    check(sizing.targetCollateral === u(step.collateral, m.collateral.decimals) && sizing.targetEquity === u(equity, m.loan.decimals));
  } else {
    check(sizing?.kind === "debt-sizing.v1" && (step.kind === "borrow" || step.kind === "repay"));
    if (!sizing || sizing.kind !== "debt-sizing.v1" || (step.kind !== "borrow" && step.kind !== "repay")) throw Error();
    const want = step.usd - done.usd; let target: number;
    if (step.kind === "borrow") { const room = L * s.collateral * s.oracle - s.debt, amount = room < want - .01 ? room : want; check(amount >= .01); target = s.debt + amount; }
    else { check(want >= .01 && s.debt > 0); const all = want >= s.debt - .01 && (pre.wallet ?? 0) >= s.debt * (1 + 1e-4) + .01;
      target = all ? 0 : Math.max(.01, s.debt - Math.min(want, pre.wallet ?? 0)); }
    check(sizing.targetDebt === u(target, m.loan.decimals) && sizing.sourceDebtFrom === "context" && sizing.sourceDebt === u(pre.debt!, m.loan.decimals));
  }
  if (key) {
    const found = entries.filter(e => e.phase === "intent" && e.data.key.kind === "baseTx" && e.data.key.hash === key.hash);
    check(found.length === 1); const intent = found[0]!; if (intent.phase !== "intent") throw Error();
    check(intent.seq > admission.journalSequence && intent.index === o.step && intent.data.attempt === o.attempt &&
      same(intent.data.key, key) && same(intent.data.target, step) && same(intent.data.pre, pre) &&
      intent.data.preRead?.base === true && intent.data.preRead.hl === true && same(intent.data.preRead.prices, admission.snapshot.prices) &&
      same(intent.data.expectedPost, expectedPost(key, pre, m)) && same(intent.data.staged, stagedAfter(key, fold(entries.filter(e => e.seq < intent.seq)), o.step, step, m)));
  }
}
