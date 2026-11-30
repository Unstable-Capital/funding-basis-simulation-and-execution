import { z } from "zod";

const usd = z.number().finite();
const gates = {
  candidateUsd: usd, minimumUsd: usd.nonnegative(), feeThresholdUsd: usd,
  belowMinimum: z.boolean(), feeNotCovered: z.boolean(),
};

/** Signed snapshot bounds before any bridge transaction or route quote. Negative room means a shortfall. */
export const bridgeSuppressionSchema = z.discriminatedUnion("direction", [
  z.strictObject({ direction: z.literal("toHyperCore"), equitySurplusUsd: usd, oracleHeadroomUsd: usd, ...gates }),
  z.strictObject({ direction: z.literal("fromHyperCore"), withdrawableUsd: usd, reserveUsd: usd.nonnegative(), ...gates }),
]);
export type BridgeSuppression = z.infer<typeof bridgeSuppressionSchema>;

export function bridgeSuppressionText(b: BridgeSuppression): string {
  const bounds = b.direction === "toHyperCore"
    ? `Base equity surplus ${b.equitySurplusUsd.toFixed(6)}, oracle headroom ${b.oracleHeadroomUsd.toFixed(6)}`
    : `Hyperliquid withdrawable ${b.withdrawableUsd.toFixed(6)}, withdrawal reserve ${b.reserveUsd.toFixed(6)}`;
  return `bridge candidate ${b.candidateUsd.toFixed(6)} USDC (${bounds}, minimum ${b.minimumUsd.toFixed(6)}, fee threshold ${b.feeThresholdUsd.toFixed(6)})`;
}
