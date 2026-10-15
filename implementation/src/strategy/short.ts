import { freePerpUsdc } from "../capital/deposits.ts";
import { planPerpOrder, TAKER_FEE, type Fill, type HyperliquidAccount, type PerpOrder, type PerpTrader, type PerpVenue } from "../perp/venue.ts";
import { shortMargin } from "./targets.ts";

export interface ShortPlan {
  order: PerpOrder;
  /** Isolated leverage setting. */
  leverage: number;
  /** Isolated margin over notional the short is topped up to (m_t). */
  marginRatio: number;
  /** Free USDC the short needs, with headroom (strategy/targets.ts shortMargin). */
  marginUsd: number;
}

/**
 * Size an isolated short of `size` coins at whole-number `leverage` (no higher than the asset allows), to be topped
 * up to `marginRatio` × notional of margin. Opening takes notional / leverage, so a leverage capped below
 * 1 / marginRatio leaves more than that.
 */
export async function planShort(venue: PerpVenue, p: { coin: string; size: number; leverage: number; marginRatio: number; slippageBps: number }): Promise<ShortPlan> {
  const order = await planPerpOrder(venue, { ...p, side: "sell" });
  if (!Number.isInteger(p.leverage) || p.leverage < 1 || p.leverage > order.maxLeverage) {
    throw new Error(`leverage ${p.leverage} must be a whole number from 1 to ${order.maxLeverage} on ${p.coin}`);
  }
  return { order, leverage: p.leverage, marginRatio: p.marginRatio, marginUsd: shortMargin(order.notionalUsd, p.marginRatio, p.leverage) };
}

/** USDC that can go into an isolated position now: under a standard account only perps' own, not spot's. */
export const perpUsable = (a: HyperliquidAccount) => (a.abstraction === "unifiedAccount" ? freePerpUsdc(a) : a.withdrawable);

/**
 * What opening a short of `marginUsd` needs from the account, checked without sending anything: the signer
 * trades this account, the account holds no position in the coin, does not use portfolio margin and has the
 * USDC (`minimumUsd`, when given, is all it must have; the rest is moved if there). Returns how much spot USDC a
 * standard account must move to perps first (that transfer needs the account's own key; an API wallet cannot sign
 * it, so then this throws unless perps already hold the minimum).
 */
export async function checkShortAccount(trader: PerpTrader, p: { coin: string; marginUsd: number; minimumUsd?: number }): Promise<{ transfer: number }> {
  const [{ apiWallet }, a] = await Promise.all([trader.checkSigner(), trader.readAccount(trader.account)]);
  if (a.positions.some((x) => x.coin === p.coin && x.size !== 0)) throw new Error(`the Hyperliquid account already has a ${p.coin} position`);
  if (a.abstraction === "portfolioMargin") throw new Error("the Hyperliquid account uses portfolio margin; switch it to a unified or standard account");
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

/**
 * Add isolated margin to the `coin` short until it holds `marginRatio` × notional at the mark (its margin counts
 * unrealized PnL), as far as the account's free USDC goes: `missing` is what it could not add. Never removes margin.
 * Returns the margin afterwards and the notional; throws without a short.
 */
export async function topUpShortMargin(trader: PerpTrader, p: { coin: string; marginRatio: number }): Promise<{ margin: number; notional: number; missing: number }> {
  const [account, market] = await Promise.all([trader.readAccount(trader.account), trader.readMarket(p.coin)]);
  const short = account.positions.find((x) => x.coin === p.coin && x.size < 0);
  if (!short) throw new Error(`no ${p.coin} short to add margin to`);
  const notional = -short.size * market.mark;
  // Whole cents: the need rounded up, what is free rounded down.
  const need = Math.max(0, Math.ceil((p.marginRatio * notional - short.marginUsed) * 100) / 100);
  const add = Math.min(need, Math.floor(perpUsable(account) * 100) / 100);
  if (add > 0) await trader.updateIsolatedMargin(market.asset, add);
  return { margin: short.marginUsed + Math.max(0, add), notional, missing: need - Math.max(0, add) };
}

export interface ShortResult extends ShortPlan {
  filled: Fill;
  /** The short's isolated margin after the top-up, its notional at the mark, and the top-up free USDC did not cover. */
  margin: number;
  notional: number;
  missing: number;
}

/**
 * Open an isolated short of `size` coins: after {@link checkShortAccount} and any transfer it asks for, set the
 * leverage, sell IOC, then top the margin up to `marginRatio` × notional. Only a short that cannot fill is refused
 * (the order's initial margin and fee): the caller checks the full `marginUsd` before opening the long, and once the
 * long is open a margin a little under target beats unwinding it.
 */
export async function openShort(trader: PerpTrader, p: { coin: string; size: number; leverage: number; marginRatio: number; slippageBps: number }): Promise<ShortResult> {
  const plan = await planShort(trader, p);
  const minimumUsd = plan.order.notionalUsd * (1 / plan.leverage + TAKER_FEE);
  const { transfer } = await checkShortAccount(trader, { coin: p.coin, marginUsd: plan.marginUsd, minimumUsd });
  if (transfer > 0) await trader.transferToPerp(transfer);
  await trader.updateLeverage(plan.order.asset, plan.leverage);
  const filled = await trader.order(plan.order);
  return { ...plan, filled, ...(await topUpShortMargin(trader, p)) };
}

/**
 * Buy back the whole `coin` short (reduce-only IOC). Returns null when there is no short; throws if part of
 * it is still open afterwards (a partial fill), so callers never treat a remaining short as closed.
 */
export async function closeShort(trader: PerpTrader, p: { coin: string; slippageBps: number }): Promise<Fill | null> {
  const short = async () => (await trader.readAccount(trader.account)).positions.find((x) => x.coin === p.coin && x.size < 0);
  const [position] = await Promise.all([short(), trader.checkSigner()]);
  if (!position) return null;
  const fill = await trader.order(await planPerpOrder(trader, { coin: p.coin, size: -position.size, slippageBps: p.slippageBps, side: "buy" }), true);
  const left = await short();
  if (left) throw new Error(`bought back ${fill.size} ${p.coin} but ${-left.size} of the short is still open`);
  return fill;
}
