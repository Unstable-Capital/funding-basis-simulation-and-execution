/** Pure exact account-effect comparison. Callers separately authenticate sources, ACK and chronology. */
import { configHash, type ActionKey } from "../engine/types.ts";
import type { HlAccountObservation } from "./hl-account-source.ts";
import { exact } from "./hl-account-decode.ts";

type SetupKey = Extract<ActionKey, { kind: "hlMargin" | "hlLeverage" }>;
export function hlSetupEffectMatches(before: HlAccountObservation, after: HlAccountObservation, key: SetupKey,
  options: { requireTransition?: boolean } = {}): boolean {
  try {
    if (before.account !== after.account || before.coin !== after.coin || before.network !== after.network ||
      before.asset !== after.asset || before.dex !== after.dex || before.policySha256 !== after.policySha256 ||
      before.facts.role !== after.facts.role || before.facts.abstraction !== after.facts.abstraction ||
      configHash(before.facts.spot) !== configHash(after.facts.spot) || !key.signed) return false;
    const b = before.facts.initial.assetPositions[0]?.position, a = after.facts.initial.assetPositions[0]?.position;
    const move = key.kind === "hlMargin" ? BigInt(key.signed.action.ntli as number) * 10n ** 24n : 0n;
    if (exact(after.facts.initial.crossMarginSummary.totalRawUsd) - exact(before.facts.initial.crossMarginSummary.totalRawUsd) !== -move ||
      after.reading.state.leverage.type !== "isolated" ||
      after.reading.state.leverage.value !== (key.kind === "hlLeverage" ? key.leverage : before.reading.state.leverage.value)) return false;
    if (options.requireTransition && (key.kind === "hlMargin" ? move === 0n :
      before.reading.state.leverage.type === "isolated" && before.reading.state.leverage.value === key.leverage)) return false;
    if (!b || !a) return !b && !a && key.kind === "hlLeverage";
    if (b.leverage.type !== "isolated" || a.leverage.type !== "isolated" || a.coin !== b.coin ||
      exact(a.szi) !== exact(b.szi) || exact(a.entryPx) !== exact(b.entryPx)) return false;
    const funding = exact(a.cumFunding.sinceOpen) - exact(b.cumFunding.sinceOpen);
    return ["allTime", "sinceChange"].every(k => exact(a.cumFunding[k as "allTime"]) - exact(b.cumFunding[k as "allTime"]) === funding) &&
      exact(a.leverage.rawUsd) - exact(b.leverage.rawUsd) + funding === move;
  } catch { return false; }
}
