/** Original Base admission arithmetic only. Ownership, signatures and actual receipt costs are separate checks. */
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { configHash } from "../engine/types.ts";
import { checkedBaseFundingPolicy, validateRetainedBaseFundingState, type BaseFundingState } from "./base-funding-state.ts";
import { validateRetainedBaseNativeQuote, type BaseNativeCostPolicy, type BaseNativeQuote } from "./base-native-costs.ts";
import { checkBaseCleanupFunding, type CleanupExecutionLimits } from "./prepared-base-cleanup.ts";
import { checkBaseFunding, preparedBasePolicySchema, type PreparedBasePolicy } from "./prepared-base-checks.ts";
import type { FiniteGroupPolicy } from "./finite-stage-groups.ts";
import { equal } from "./finite-storage-io.ts";
import { parseUtc, usd } from "./primitives.ts";
import type { ChildAllocation, NativeLiability } from "./types.ts";

export interface PreparedBaseEnvelope {
  request: PreparedEvmRequest; native: BaseNativeQuote; funding: BaseFundingState;
  economicUsd: string; ceilingUsd: string; nativeLiabilities: NativeLiability[]; notAfterUtcMs: number;
}
export interface PreparedBaseEnvelopeContext {
  policy: PreparedBasePolicy; nativePolicy: BaseNativeCostPolicy; caps: FiniteGroupPolicy;
  /** The original verified group allocation, not a caller's reconstructed parent residual. */
  allocation: ChildAllocation; groupExpiresAt: string; cleanup?: CleanupExecutionLimits;
}
const check = (ok: unknown): void => { if (!ok) throw Error("finite-base:invalid-retained-envelope"); };

/** No current clock, RPC or dispatch authority. An authenticated admission estimate cannot replace a paid-fee receipt. */
export function checkPreparedBaseEnvelope(input: PreparedBaseEnvelope, context: PreparedBaseEnvelopeContext): { economicUsd: string; lossLoanUnits: string } {
  try {
    const v = structuredClone(input), c = structuredClone(context), r = v.request;
    const p = { ...preparedBasePolicySchema.parse(c.policy), funding: checkedBaseFundingPolicy(c.policy.funding) } as PreparedBasePolicy;
    validateRetainedBaseNativeQuote(r, v.native, c.nativePolicy);
    validateRetainedBaseFundingState(r, v.funding, v.native, p.funding);
    const { sha256: fundingHash, ...funding } = v.funding;
    check(configHash(funding) === fundingHash && v.funding.requestSha256 === r.requestSha256 && v.funding.nativeQuoteSha256 === v.native.sha256 &&
      v.funding.policySha256 === configHash(p.funding) && equal(v.native.block, v.funding.block) &&
      v.native.policySha256 === c.caps.nativePolicySha256 && p.funding.nativePolicySha256 === c.caps.nativePolicySha256);
    check([v.notAfterUtcMs, v.funding.startedAtUtcMs, v.funding.completedAtUtcMs, v.funding.notAfterUtcMs].every(n => Number.isSafeInteger(n) && n >= 0) &&
      v.funding.startedAtUtcMs <= v.funding.completedAtUtcMs && v.funding.completedAtUtcMs < v.notAfterUtcMs &&
      v.notAfterUtcMs <= Math.min(r.deadline, v.native.notAfterUtcMs, v.funding.notAfterUtcMs, parseUtc(c.groupExpiresAt)));
    const economic = c.cleanup ? checkBaseCleanupFunding(r, v.funding, p, c.caps, c.cleanup) : checkBaseFunding(r, v.funding, p, c.caps);
    check(economic.economicUsd === v.economicUsd && v.nativeLiabilities.length === 1 && c.allocation.nativeLiabilities.length === 1);
    const n = v.nativeLiabilities[0]!, parent = c.allocation.nativeLiabilities[0]!;
    check(parent.chainId === 8453 && parent.asset === "ETH" && parent.decimals === 18 && parent.recognizedUnits === "0" &&
      parent.fxCeilingUsdPerToken !== null && usd(parent.fxCeilingUsdPerToken!) > 0n &&
      equal({ ...n, ceilingUnits: parent.ceilingUnits }, parent) && n.ceilingUnits === v.native.allowance.totalWei &&
      BigInt(n.ceilingUnits) <= BigInt(parent.ceilingUnits) && usd(v.native.allowance.fxCeilingUsdPerEth) <= usd(parent.fxCeilingUsdPerToken!) &&
      usd(v.ceilingUsd) === usd(v.economicUsd) + (BigInt(n.ceilingUnits) * usd(parent.fxCeilingUsdPerToken!) + 10n ** 18n - 1n) / 10n ** 18n &&
      c.allocation.ceilingUsd !== null && usd(v.ceilingUsd) <= usd(c.allocation.ceilingUsd!));
    const cap = c.caps.evm;
    check(BigInt(r.gas) <= BigInt(cap.gas) && BigInt(r.maxFeePerGas) <= BigInt(cap.maxFeePerGas) &&
      BigInt(r.maxPriorityFeePerGas) <= BigInt(cap.maxPriorityFeePerGas) && (r.data.length - 2) / 2 <= cap.calldataBytes);
    return economic;
  } catch { throw Error("finite-base:invalid-retained-envelope"); }
}
