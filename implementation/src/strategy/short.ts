import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { getWalletAddress } from "@nktkas/hyperliquid/signing";
import { isAddressEqual, type Address } from "viem";
import { freePerpUsdc } from "../capital/deposits.ts";
import { readAccount } from "../perp/hyperliquid.ts";
import { planPerpOrder, sendPerpOrder, type Fill, type PerpOrder } from "../perp/short.ts";

/** Margin headroom over the order's initial margin, for fees and the mark moving before the fill. */
const MARGIN_BUFFER = 1.02;

/** Isolated margin for a short of `notionalUsd` at `leverage`, with headroom. */
export const shortMargin = (notionalUsd: number, leverage: number) => (notionalUsd / leverage) * MARGIN_BUFFER;

export interface ShortPlan {
  order: PerpOrder;
  leverage: number;
  /** Isolated margin the short needs, with headroom. */
  marginUsd: number;
}

/** Size an isolated short of `size` coins at whole-number `leverage` (no higher than the asset allows). */
export async function planShort(info: InfoClient, p: { coin: string; size: number; leverage: number; slippageBps: number }): Promise<ShortPlan> {
  const order = await planPerpOrder(info, { ...p, side: "sell" });
  if (!Number.isInteger(p.leverage) || p.leverage < 1 || p.leverage > order.maxLeverage) {
    throw new Error(`leverage ${p.leverage} must be a whole number from 1 to ${order.maxLeverage} on ${p.coin}`);
  }
  return { order, leverage: p.leverage, marginUsd: shortMargin(order.notionalUsd, p.leverage) };
}

/**
 * Orders are placed for the address that signs them, or for its master when the signer is an API wallet.
 * Refuse a signer that would trade some other account than `account`. Returns whether it is an API wallet.
 */
async function checkSigner(exchange: ExchangeClient, info: InfoClient, account: Address): Promise<{ apiWallet: boolean }> {
  const signer = await getWalletAddress(exchange.config_.wallet);
  if (isAddressEqual(signer, account)) return { apiWallet: false };
  const role = await info.userRole({ user: signer });
  if (role.role === "agent" && isAddressEqual(role.data.user, account)) return { apiWallet: true };
  throw new Error(`Hyperliquid signer ${signer} is neither ${account} nor an API wallet approved for it (role: ${role.role})`);
}

/**
 * What opening a short of `marginUsd` needs from the account, checked without sending anything: the signer
 * trades this account, the account holds no position in the coin, does not use portfolio margin and has the
 * USDC. Returns how much spot USDC a standard account must move to perps first (that transfer needs the
 * account's own key; an API wallet cannot sign it, so then this throws).
 */
export async function checkShortAccount(exchange: ExchangeClient, info: InfoClient, account: Address, p: { coin: string; marginUsd: number }): Promise<{ transfer: number }> {
  const [{ apiWallet }, a] = await Promise.all([checkSigner(exchange, info, account), readAccount(info, account)]);
  if (a.positions.some((x) => x.coin === p.coin && x.size !== 0)) throw new Error(`the Hyperliquid account already has a ${p.coin} position`);
  if (a.abstraction === "portfolioMargin") throw new Error("the Hyperliquid account uses portfolio margin; switch it to a unified or standard account");
  if (freePerpUsdc(a) < p.marginUsd) throw new Error(`Hyperliquid has ${freePerpUsdc(a).toFixed(2)} USDC free, the ${p.coin} short needs ${p.marginUsd.toFixed(2)}`);
  // Under a unified account the spot balance margins perps directly; a standard one needs it moved.
  const transfer = a.abstraction !== "unifiedAccount" && a.withdrawable < p.marginUsd ? Math.ceil((p.marginUsd - a.withdrawable) * 100) / 100 : 0;
  if (transfer > 0 && apiWallet) throw new Error(`move ${transfer.toFixed(2)} USDC from spot to perps on Hyperliquid first: an API wallet cannot transfer`);
  return { transfer };
}

export interface ShortResult extends ShortPlan {
  filled: Fill;
}

/** Open an isolated short of `size` coins with an IOC sell, after {@link checkShortAccount} and any transfer it asks for. */
export async function openShort(
  exchange: ExchangeClient,
  info: InfoClient,
  account: Address,
  p: { coin: string; size: number; leverage: number; slippageBps: number },
): Promise<ShortResult> {
  const plan = await planShort(info, p);
  const { transfer } = await checkShortAccount(exchange, info, account, { coin: p.coin, marginUsd: plan.marginUsd });
  if (transfer > 0) await exchange.usdClassTransfer({ amount: transfer.toFixed(2), toPerp: true });
  await exchange.updateLeverage({ asset: plan.order.asset, isCross: false, leverage: plan.leverage });
  return { ...plan, filled: await sendPerpOrder(exchange, plan.order) };
}

/**
 * Buy back the whole `coin` short (reduce-only IOC). Returns null when there is no short; throws if part of
 * it is still open afterwards (a partial fill), so callers never treat a remaining short as closed.
 */
export async function closeShort(
  exchange: ExchangeClient,
  info: InfoClient,
  account: Address,
  p: { coin: string; slippageBps: number },
): Promise<Fill | null> {
  const short = async () => (await readAccount(info, account)).positions.find((x) => x.coin === p.coin && x.size < 0);
  const [position] = await Promise.all([short(), checkSigner(exchange, info, account)]);
  if (!position) return null;
  const fill = await sendPerpOrder(exchange, await planPerpOrder(info, { coin: p.coin, size: -position.size, slippageBps: p.slippageBps, side: "buy" }), true);
  const left = await short();
  if (left) throw new Error(`bought back ${fill.size} ${p.coin} but ${-left.size} of the short is still open`);
  return fill;
}
