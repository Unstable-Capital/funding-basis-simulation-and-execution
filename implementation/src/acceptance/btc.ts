/**
 * How far the hedge coin moved in the last hour (the precondition before every stage: under acceptance.maxBtcMove1h,
 * 1.5%): the range of Hyperliquid's 1-minute candles over the hour, max(high) / min(low) − 1. The range, not the
 * change from the hour's open, so that a move out and back still counts. Hyperliquid's info API sometimes answers in
 * more than 10 s from this server: one retry; a reading that still fails is NaN, which no stage starts on.
 */
import type { InfoClient } from "@nktkas/hyperliquid";

export type Candle = { h: string; l: string };

/** max(high) / min(low) − 1 over the candles; NaN for none. */
export function candleRange(candles: readonly Candle[]): number {
  if (candles.length === 0) return Number.NaN;
  const hi = Math.max(...candles.map((c) => Number(c.h)));
  const lo = Math.min(...candles.map((c) => Number(c.l)));
  return lo > 0 ? hi / lo - 1 : Number.NaN;
}

/** The coin's move over the hour before `now` on Hyperliquid (see the module comment). */
export async function hourMove(info: Pick<InfoClient, "candleSnapshot">, coin: string, now: () => number = Date.now): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t = now();
      return candleRange(await info.candleSnapshot({ coin, interval: "1m", startTime: t - 3_600_000, endTime: t }));
    } catch {
      // Retried once; NaN after that (the precondition then fails, naming it).
    }
  }
  return Number.NaN;
}
