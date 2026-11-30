import { formatUnits, parseUnits } from "viem";
import { z } from "zod";
import { fixed, hash } from "./oracle.ts";
import type { WalletReads } from "./source.ts";

const stamp = z.number().int().nonnegative().safe();
const fee = z.strictObject({ hash, timeMs: stamp, currency: z.literal("USDC"), amount: fixed });
export const sendFeesSchema = z.strictObject({
  startTime: stamp,
  endTime: stamp,
  coverage: z.enum(["reported-window", "partial", "unavailable"]),
  fees: z.array(fee).max(499),
  reportedUsdc: fixed.optional(),
  uncertainSends: stamp,
});

/** The window subtotal survives a missing oracle price or a separate wallet reconciliation failure. */
export async function collectSendFees(
  reads: WalletReads,
  user: string,
  startTime: number,
  endTime: number,
  signal: AbortSignal,
) {
  const result: z.infer<typeof sendFeesSchema> = {
    startTime,
    endTime,
    coverage: "unavailable",
    fees: [],
    uncertainSends: 0,
  };
  try {
    const raw = await reads.history("userNonFundingLedgerUpdates", user, startTime, endTime, signal);
    if (!Array.isArray(raw) || raw.length >= 500) return result;
    const seen = new Set<string>();
    let sum = 0n;
    for (const item of raw) {
      const row = z
        .object({ hash, time: stamp, delta: z.object({ type: z.string().min(1).max(80) }).passthrough() })
        .safeParse(item);
      if (!row.success || row.data.time < startTime || row.data.time > endTime || seen.has(row.data.hash)) {
        // A duplicate or conflicting wallet identity cannot contribute even a partial positive fee.
        return { ...result, fees: [], uncertainSends: 1 };
      }
      const { delta, time, hash: id } = row.data;
      seen.add(id);
      if (delta.type !== "send") continue;
      if (typeof delta.user !== "string" || !/^0x[0-9a-f]{40}$/i.test(delta.user)) {
        result.uncertainSends++;
        continue;
      }
      if (delta.user.toLowerCase() !== user) continue;
      if (typeof delta.fee !== "string" || !/^\d{1,18}(\.\d{1,8})?$/.test(delta.fee)) {
        result.uncertainSends++;
        continue;
      }
      const units = parseUnits(delta.fee, 8);
      if (
        (units && delta.feeToken !== "USDC") ||
        typeof delta.nativeTokenFee !== "string" ||
        !/^0(\.0+)?$/.test(delta.nativeTokenFee)
      ) {
        result.uncertainSends++;
        continue;
      }
      result.fees.push({ hash: id, timeMs: time, currency: "USDC", amount: formatUnits(units, 8) });
      sum += units;
    }
    result.reportedUsdc = formatUnits(sum, 8);
    result.coverage = result.uncertainSends ? "partial" : "reported-window";
  } catch {
    /* Public service unavailable. Never materialize a zero subtotal on failure. */
  }
  return result;
}
