/**
 * The Hyperliquid account checks a start and an open make before anything is sent. The short itself is opened,
 * resized and closed only by the engine's journaled actions (exec/actions.ts ensureShort, on the keyed trader): P6's
 * single-leg executors (openShort, closeShort, topUpShortMargin) went with P6b's one execution path.
 */
import { freePerpUsdc } from "../capital/deposits.ts";
import type { HyperliquidAccount, PerpTrader } from "../perp/venue.ts";

/** USDC that can go into an isolated position now: under a standard account only perps' own, not spot's. */
export const perpUsable = (a: HyperliquidAccount) => (a.abstraction === "unifiedAccount" ? freePerpUsdc(a) : a.withdrawable);

/**
 * What the account the short goes on must be before a start sends anything (a transfer, the long): no position in
 * `coin` (the engine would read one as the strategy's own short, unhedged, and buy it back) and no portfolio margin.
 */
export function checkHedgeAccount(a: Pick<HyperliquidAccount, "positions" | "abstraction">, coin: string): void {
  if (a.positions.some((x) => x.coin === coin && x.size !== 0)) throw new Error(`the Hyperliquid account already has a ${coin} position`);
  if (a.abstraction === "portfolioMargin") throw new Error("the Hyperliquid account uses portfolio margin; switch it to a unified or standard account");
}

/**
 * What opening a short of `marginUsd` needs from the account, checked without sending anything: the signer
 * trades this account, the account holds no position in the coin, does not use portfolio margin and has the
 * USDC (`minimumUsd`, when given, is all it must have; the rest is moved if there). Returns how much spot USDC a
 * standard account must move to perps first (that transfer needs the account's own key; an API wallet cannot sign
 * it, so then this throws unless perps already hold the minimum).
 */
export async function checkShortAccount(trader: Pick<PerpTrader, "account" | "checkSigner" | "readAccount">, p: { coin: string; marginUsd: number; minimumUsd?: number }): Promise<{ transfer: number }> {
  const [{ apiWallet }, a] = await Promise.all([trader.checkSigner(), trader.readAccount(trader.account)]);
  checkHedgeAccount(a, p.coin);
  const need = p.minimumUsd ?? p.marginUsd;
  if (freePerpUsdc(a) < need) throw new Error(`Hyperliquid has ${freePerpUsdc(a).toFixed(2)} USDC free, the ${p.coin} short needs ${need.toFixed(2)}`);
  // Under a unified account the spot balance margins perps directly; a standard one needs it moved.
  if (a.abstraction === "unifiedAccount" || a.withdrawable >= p.marginUsd) return { transfer: 0 };
  if (apiWallet) {
    if (a.withdrawable >= need) return { transfer: 0 };
    throw new Error(`move ${(Math.ceil((need - a.withdrawable) * 100) / 100).toFixed(2)} USDC from spot to perps on Hyperliquid first: an API wallet cannot transfer`);
  }
  // Whole cents: the missing margin rounded up, but no more than spot holds.
  return { transfer: Math.min(Math.ceil((p.marginUsd - a.withdrawable) * 100), Math.floor(a.spotUsdc * 100)) / 100 };
}
