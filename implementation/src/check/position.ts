/**
 * The position checks A1–A6 (SERVICE-PLAN.md, P8c "Assertions after every stage") from venue quantities, the bridge
 * journal and the executor's on-chain history: `lfa check` (`npm run check`) prints them read-only at the prices read
 * now, and P8a evaluates them after each stage at the prices journaled for the episode's final step. Pure: the reads
 * are check/read.ts.
 *
 * - A1 lending distance d_L (oracle) = target ± 0.6 pp; A2 perp distance d_P (mark) = target −0.5 / +1.5 pp.
 * - A3 hedge: |Q·r − S| × mark ≤ max(maxNetDeltaRatio × N, $10 + 1 lot) (the policy's and isSafe's tolerance).
 * - A4 lending share of total equity = the derived share ± 3 pp, leverage = target ± 4%; under capital.maxEquityUsd
 *   the wallet's stablecoins count only up to the cap, as the policy counts them (countedWallet).
 * - A5 transfers (the bridge journal): each arrived, none in flight or held for a manual check, the fee within its
 *   quote (when the arrival is readable), and a withdrawal's Hyperliquid debit = the amount plus a fee of at most
 *   HL_WITHDRAW_RESERVE_USD: Hyperliquid's $1 and HyperEVM's gas (mainnet ledger, 2026-10-15: $1.002189 on the
 *   account's first withdrawal, $0.001631 on the next; the debit can exceed $1 by the gas, and the $1 is not charged
 *   on every withdrawal).
 * - A6 swaps: every router the executor allows (its RouterSet events since its deployment) is an aggregator's, every
 *   approval it gave in the window went to one (or to Morpho), each swap it ran in the window went through an allowed
 *   router, and each one's minimum out stayed within maxOracleDeviationBps of its input's oracle value.
 */
import { HL_WITHDRAW_GAS_MAX_USD, HL_WITHDRAW_RESERVE_USD } from "../bridge/hypercore.ts";
import type { Transfer } from "../bridge/types.ts";
import { pct, usd } from "../format.ts";
import { countedWallet, distances, hedgeToleranceUsd, type PolicyState } from "../rebalance/policy.ts";
import type { Targets } from "../strategy/targets.ts";

export type CheckId = "A1" | "A2" | "A3" | "A4" | "A5" | "A6";

export interface CheckResult {
  id: CheckId;
  /** "n/a": nothing to check (no position, no transfer, no swap). */
  status: "pass" | "fail" | "n/a";
  detail: string;
}

/** Tolerances of the acceptance assertions (SERVICE-PLAN.md P8c). */
export const CHECK_TOLERANCE = {
  /** A5: a withdrawal's ledger fee may exceed HL_WITHDRAW_FEE_USD by HyperEVM's gas, this much at most. */
  withdrawGasUsd: HL_WITHDRAW_GAS_MAX_USD,
  /** A1: d_L within ± this of its target. */
  lending: 0.006,
  /** A2: d_P within −below / +above of its target. */
  perp: { below: 0.005, above: 0.015 },
  /** A4: the lending share within ± this, leverage within ± this share of its target. */
  share: 0.03,
  leverage: 0.04,
} as const;

/** One journaled transfer and what the venues show of it. */
export interface TransferCheck {
  transfer: Transfer;
  /** USDC the destination received (a withdrawal's mint to the wallet, a deposit's credit), when it could be read. */
  receivedUsd?: number;
  /** A withdrawal's Hyperliquid ledger entry (its nonce's): the amount sent and the fee debited on top. */
  hlDebit?: { amountUsd: number; feeUsd: number };
}

/** One call the executor ran (from its transactions), as A6 judges it. */
export interface ExecutorCall {
  tx: string;
  fn: "open" | "close" | "swap";
  routers: string[];
  /** The least output the call accepts, and what its input was worth at the oracle (stablecoins 1:1), in the same unit. */
  minOut: number;
  inputValue: number;
  /** The oracle could not be read at the call's block (no archive state): its minimum is not judged. */
  unpriced?: boolean;
}

export interface ExecutorCheck {
  executor: string;
  /** The aggregator routers of the chain (routersFor), plus any test router a fork allows (MockRouter). */
  allowList: string[];
  /** Routers the executor's RouterSet events since its deployment left allowed. */
  allowed: string[];
  /** Spenders of every approval the executor gave (Approval events, owner = executor, value > 0). */
  approved: string[];
  calls: ExecutorCall[];
  /** Blocks scanned, for the report: the allow list from `since` (at or before its deployment), the calls from `fromBlock`. */
  since: bigint;
  fromBlock: bigint;
  toBlock: bigint;
}

export interface CheckInput {
  /** Both legs as the policy reads them (with the hedge coin's lot). */
  legs: Omit<PolicyState, "inFlight"> & { lot: number };
  targets: Targets;
  maxNetDeltaRatio: number;
  maxOracleDeviationBps: number;
  /** capital.maxEquityUsd: the wallet's stablecoins beyond it are idle by design (start left them), out of A4. */
  maxEquityUsd?: number;
  transfers: TransferCheck[];
  /** Absent: no executor recorded, A6 is n/a. */
  executor?: ExecutorCheck;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const within = (list: string[], x: string) => list.some((y) => same(x, y));

/** Every check, in order. */
export function evaluateChecks(c: CheckInput): CheckResult[] {
  return [checkLending(c), checkPerp(c), checkHedge(c), checkShares(c), checkTransfers(c), checkSwaps(c)];
}

export function checkLending(c: Pick<CheckInput, "legs" | "targets">): CheckResult {
  const { legs: s, targets: t } = c;
  if (!(s.collateral > 0)) return { id: "A1", status: "n/a", detail: "no long" };
  const d = distances({ ...s, inFlight: false }, t).lending;
  const ok = Math.abs(d - t.lending.target) <= CHECK_TOLERANCE.lending + 1e-12;
  return { id: "A1", status: ok ? "pass" : "fail", detail: `d_L ${pct(d)} at the oracle ${s.oracle.toFixed(2)} (target ${pct(t.lending.target)} ± ${pct(CHECK_TOLERANCE.lending)})` };
}

export function checkPerp(c: Pick<CheckInput, "legs" | "targets">): CheckResult {
  const { legs: s, targets: t } = c;
  if (!(s.short > 0)) return { id: "A2", status: "n/a", detail: "no short" };
  const d = distances({ ...s, inFlight: false }, t).perp;
  const { below, above } = CHECK_TOLERANCE.perp;
  const ok = d >= t.perp.target - below - 1e-12 && d <= t.perp.target + above + 1e-12;
  return { id: "A2", status: ok ? "pass" : "fail", detail: `d_P ${pct(d)} at the mark ${s.mark} (target ${pct(t.perp.target)} −${pct(below)} / +${pct(above)})` };
}

export function checkHedge(c: Pick<CheckInput, "legs" | "maxNetDeltaRatio">): CheckResult {
  const s = c.legs;
  const off = Math.abs(s.collateral * s.ratio - s.short) * s.mark;
  const tolerance = hedgeToleranceUsd(s, c.maxNetDeltaRatio);
  if (!(s.collateral > 0) && !(s.short > 0)) return { id: "A3", status: "n/a", detail: "no position" };
  return {
    id: "A3",
    status: off <= tolerance ? "pass" : "fail",
    detail: `|Q·r − S| × mark = ${usd(off)} (long ${(s.collateral * s.ratio).toFixed(6)} vs short ${s.short.toFixed(6)}), tolerance ${usd(tolerance)}`,
  };
}

export function checkShares(c: Pick<CheckInput, "legs" | "targets" | "maxEquityUsd">): CheckResult {
  const { legs: s, targets: t } = c;
  if (!(s.collateral > 0)) return { id: "A4", status: "n/a", detail: "no long" };
  const px = s.mark * s.ratio;
  const lending = s.collateral * px - s.debt;
  const wallet = countedWallet(s, c.maxEquityUsd);
  const total = lending + s.margin + s.freeMargin + wallet;
  const share = lending / total;
  const leverage = (s.collateral * px) / total;
  const ok = Math.abs(share - t.lendingShare) <= CHECK_TOLERANCE.share + 1e-12 && Math.abs(leverage / t.leverage - 1) <= CHECK_TOLERANCE.leverage + 1e-12;
  const idle = s.wallet - wallet > 0.005 ? ` (${usd(s.wallet - wallet)} in the wallet left out: idle under capital.maxEquityUsd)` : "";
  return {
    id: "A4",
    status: ok ? "pass" : "fail",
    detail: `lending share ${pct(share)} (target ${pct(t.lendingShare)} ± ${pct(CHECK_TOLERANCE.share)}) · leverage ${leverage.toFixed(2)}x (target ${t.leverage.toFixed(2)}x ± ${pct(CHECK_TOLERANCE.leverage)}) on ${usd(total)}${idle}`,
  };
}

export function checkTransfers(c: Pick<CheckInput, "transfers">): CheckResult {
  if (c.transfers.length === 0) return { id: "A5", status: "n/a", detail: "no transfer in the bridge journal" };
  const problems: string[] = [];
  const unread: string[] = [];
  for (const { transfer: t, receivedUsd, hlDebit } of c.transfers) {
    const amount = Number(t.amount) / 1e6;
    const fee = Number(t.fee) / 1e6;
    if (t.note?.includes("CHECK MANUALLY")) problems.push(`${t.id}: ${t.note}`);
    else if (t.status === "failed") problems.push(`${t.id} failed: ${t.note ?? "no reason recorded"}`);
    else if (t.status !== "arrived") problems.push(`${t.id} is in flight (${t.status})`);
    if (t.status === "arrived") {
      if (receivedUsd === undefined) unread.push(`${t.id} received`);
      else if (amount - receivedUsd > fee + 1e-6) problems.push(`${t.id}: ${usd(receivedUsd)} received of ${usd(amount)}, a fee of ${usd(amount - receivedUsd)} over its quote's ${usd(fee)}`);
    }
    if (t.direction === "fromHyperCore" && t.status !== "failed") {
      if (!hlDebit) unread.push(`${t.id} Hyperliquid debit`);
      else if (Math.abs(hlDebit.amountUsd - amount) > 1e-6 || hlDebit.feeUsd > HL_WITHDRAW_RESERVE_USD + 1e-9) {
        problems.push(`${t.id}: Hyperliquid debited ${usd(hlDebit.amountUsd)} + ${usd(hlDebit.feeUsd)} for a withdrawal of ${usd(amount)} (expected the amount + at most ${usd(HL_WITHDRAW_RESERVE_USD)})`);
      }
    }
  }
  const counted = `${c.transfers.length} transfer${c.transfers.length === 1 ? "" : "s"}`;
  const notRead = unread.length ? `; not readable: ${unread.join(", ")}` : "";
  if (problems.length) return { id: "A5", status: "fail", detail: `${counted}: ${problems.join("; ")}${notRead}` };
  return { id: "A5", status: "pass", detail: `${counted}, every one arrived within its quote's fee, withdrawals debited the amount + at most ${usd(HL_WITHDRAW_RESERVE_USD)}${notRead}` };
}

export function checkSwaps(c: Pick<CheckInput, "executor" | "maxOracleDeviationBps">): CheckResult {
  const e = c.executor;
  if (!e) return { id: "A6", status: "n/a", detail: "no executor recorded" };
  const problems: string[] = [];
  for (const r of e.allowed) if (!within(e.allowList, r)) problems.push(`router ${r} allowed but not an aggregator's`);
  for (const a of e.approved) if (!within(e.allowList, a)) problems.push(`an approval to ${a}, not an allowed router`);
  const max = c.maxOracleDeviationBps / 10_000;
  let unpriced = 0;
  for (const call of e.calls) {
    for (const r of call.routers) if (!within(e.allowList, r)) problems.push(`${call.fn} ${call.tx} swapped through ${r}, not an allowed router`);
    if (call.unpriced) unpriced++;
    else if (call.inputValue > 0 && 1 - call.minOut / call.inputValue > max + 1e-9) {
      problems.push(`${call.fn} ${call.tx} accepted ${pct(1 - call.minOut / call.inputValue)} under its input's oracle value (at most ${pct(max)})`);
    }
  }
  const scope = `routers allowed since block ${e.since}, ${e.calls.length} executor call${e.calls.length === 1 ? "" : "s"} in blocks ${e.fromBlock}–${e.toBlock}`;
  const note = unpriced ? `; ${unpriced} not priced (no oracle state at their block)` : "";
  if (problems.length) return { id: "A6", status: "fail", detail: `${scope}: ${problems.join("; ")}` };
  return { id: "A6", status: "pass", detail: `${scope}: only aggregator routers allowed and approved, every minimum within ${pct(max)} of the oracle${note}` };
}
