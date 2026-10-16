import { UnconfirmedTransactionError } from "../chain/send.ts";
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

/** The long's close was confirmed, yet a read of the position still shows collateral or debt: the short must stay. */
export class LongStillOpenError extends Error {}

/** What a chain-first close does on the venues; closePosition (cli/lifecycle.ts) wires them, tests fake them. */
export interface CloseSteps {
  /**
   * Close the long and resolve once its receipt is in; false when there is none. Throws, nothing more done, when the
   * close is refused (a wallet transaction still pending, its quote or re-quote fails a check, its simulation reverts)
   * or is not confirmed.
   */
  closeLong(): Promise<boolean>;
  /**
   * Once the long's close is confirmed: read the position back, record and report it. A read that shows the long still
   * there (LongStillOpenError) stops the buy-back: the short stays, hedging what is left. Any other failure (a read, a
   * write) does not undo the close, so it is logged and the buy-back goes ahead.
   */
  afterLong?(): Promise<void>;
  /** Buy back whatever short the account holds (reduce-only); null when there is none. */
  closeShort(): Promise<Fill | null>;
}

/**
 * Close both legs chain first (decision 5, principle 5; flat's order): the long's close confirmed on the chain, and
 * only then the short bought back. A long close that fails leaves the short in place, so the position stays hedged
 * (and the error says so); once its receipt is in, the long counts as closed whatever follows, and a buy-back that
 * fails then says UNHEDGED.
 */
export async function closeChainFirst(steps: CloseSteps, log: (line: string) => void = (line) => console.log(line)): Promise<{ long: boolean; short: Fill | null }> {
  let long: boolean;
  try {
    long = await steps.closeLong();
  } catch (err) {
    // Sent but not confirmed, the close may still land (then the short is all that is left, to be bought back): a
    // second close must wait for its outcome (decision 5: an unknown outcome is never resent).
    if (err instanceof UnconfirmedTransactionError) {
      throw new Error(
        `the long's close was sent but not confirmed and may still land, so the short was left in place: wait until that transaction is mined or dropped, then run the close again (it closes what is left): ${err.message}`,
        { cause: err },
      );
    }
    throw new Error(`closing the long failed, so the short was left in place (the position is still hedged): ${(err as Error).message}`, { cause: err });
  }
  if (long && steps.afterLong) {
    try {
      await steps.afterLong();
    } catch (err) {
      if (err instanceof LongStillOpenError) {
        throw new Error(`${err.message}, so the short was left in place (the position is still hedged): check \`npm run status\`, then run the close again`, { cause: err });
      }
      log(`  The long's close is confirmed, but reading or recording it afterwards failed (${(err as Error).message}): buying back the short.`);
    }
  }
  try {
    return { long, short: await steps.closeShort() };
  } catch (err) {
    if (!long) throw err;
    throw new Error(`UNHEDGED — the long is closed but buying back the short failed; run the close again (it closes what is left): ${(err as Error).message}`, { cause: err });
  }
}
