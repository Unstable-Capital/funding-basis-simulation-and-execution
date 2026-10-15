import type { Fill } from "../perp/venue.ts";

/** A short that fills less than this share of the long's exposure is unwound with the long. */
export const MIN_FILL_RATIO = 0.95;

/**
 * Open both legs in order: the long first (the slower, on-chain leg), then a short sized to its exposure.
 * If the short fails or fills less than MIN_FILL_RATIO of the target, unwind whatever was opened, so the
 * position never stays one-sided without an error saying so.
 */
export interface HedgedSteps {
  /** Returns the hedge-coin exposure the long opened. */
  openLong(): Promise<{ exposure: number }>;
  /** Returns what was actually shorted. */
  openShort(size: number): Promise<Fill>;
  /** Close whatever short the account holds (a no-op without one). */
  closeShort(): Promise<void>;
  closeLong(): Promise<void>;
}

export async function openHedged(steps: HedgedSteps): Promise<{ exposure: number; short: Fill }> {
  const { exposure } = await steps.openLong();
  let short: Fill;
  try {
    short = await steps.openShort(exposure);
  } catch (err) {
    // The order may have (partly) filled even though the call failed, e.g. on a timeout: always close.
    await unwind(steps, err);
    throw new Error(`short failed, position unwound: ${(err as Error).message}`);
  }
  if (short.size < exposure * MIN_FILL_RATIO) {
    await unwind(steps);
    throw new Error(`short filled ${short.size} of ${exposure}; position unwound`);
  }
  return { exposure, short };
}

/**
 * Close the short, then the long. If the short cannot be closed (or its state cannot be read) the long
 * stays open, since closing it could leave a naked short; either way the error says UNHEDGED.
 */
async function unwind(steps: HedgedSteps, cause?: unknown) {
  const fail = (what: string, e: Error) => {
    const why = cause instanceof Error ? ` after: ${cause.message}` : "";
    return new Error(`UNHEDGED — manual action needed. ${what} (${e.message})${why}`);
  };
  try {
    await steps.closeShort();
  } catch (e) {
    throw fail("Closing the short failed; the long was left open", e as Error);
  }
  try {
    await steps.closeLong();
  } catch (e) {
    throw fail("The short is closed but closing the long failed", e as Error);
  }
}
