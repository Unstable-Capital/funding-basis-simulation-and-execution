import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { getWalletAddress } from "@nktkas/hyperliquid/signing";
import { privateKeyToAccount } from "viem/accounts";
import { isAddressEqual, type Address } from "viem";
import { hlNonceManager } from "./nonce.ts";
import type { Fill, HyperliquidAccount, PerpMarket, PerpOrder, PerpTrader, PerpVenue } from "./venue.ts";

export type HyperliquidNetwork = "mainnet" | "testnet";

const transport = (network: HyperliquidNetwork) => new HttpTransport({ isTestnet: network === "testnet" });

/** Hyperliquid (via `@nktkas/hyperliquid`): market and account reads. */
export class HyperliquidVenue implements PerpVenue {
  constructor(
    readonly network: HyperliquidNetwork,
    protected readonly info: InfoClient = new InfoClient({ transport: transport(network) }),
  ) {}

  async readMarket(coin: string): Promise<PerpMarket> {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    const asset = meta.universe.findIndex((u) => u.name === coin);
    const spec = meta.universe[asset];
    const ctx = ctxs[asset];
    // The book's mid; the mark when one side of the book is empty.
    const mid = Number(ctx?.midPx ?? ctx?.markPx);
    if (!spec || !ctx || spec.isDelisted || !Number.isFinite(mid)) throw new Error(`Hyperliquid has no perp market for ${coin}`);
    return { coin, asset, mid, mark: Number(ctx.markPx), fundingRateHourly: Number(ctx.funding), maxLeverage: spec.maxLeverage, szDecimals: spec.szDecimals };
  }

  async readAccount(user: Address): Promise<HyperliquidAccount> {
    const [abstraction, perp, spot] = await Promise.all([
      this.info.userAbstraction({ user }),
      this.info.clearinghouseState({ user }),
      this.info.spotClearinghouseState({ user }),
    ]);
    const usdc = spot.balances.find((b) => b.coin === "USDC");
    return {
      abstraction,
      perpEquity: Number(perp.marginSummary.accountValue),
      withdrawable: Number(perp.withdrawable),
      // Negative under portfolio margin when USDC is borrowed.
      spotUsdc: usdc ? Math.max(0, Number(usdc.total) - Number(usdc.hold)) : 0,
      positions: perp.assetPositions.map(({ position: p }) => ({
        coin: p.coin,
        size: Number(p.szi),
        entryPrice: Number(p.entryPx),
        liquidationPrice: p.liquidationPx === null ? null : Number(p.liquidationPx),
        // Isolated: rawUsd + szi × mark, the position's margin with unrealized PnL.
        marginUsed: Number(p.marginUsed),
        leverage: { type: p.leverage.type, value: p.leverage.value },
      })),
    };
  }
}

/** Trades Hyperliquid for `account`, signed by `exchange`'s key: the account's own, or an API wallet approved for it. */
export class HyperliquidTrader extends HyperliquidVenue implements PerpTrader {
  constructor(
    network: HyperliquidNetwork,
    readonly account: Address,
    private readonly exchange: ExchangeClient,
    info?: InfoClient,
  ) {
    super(network, info);
  }

  /** Signed with `key`, its nonces from the process's one allocator (perp/nonce.ts). */
  static fromKey(network: HyperliquidNetwork, account: Address, key: `0x${string}`): HyperliquidTrader {
    return new HyperliquidTrader(network, account, new ExchangeClient({ transport: transport(network), wallet: privateKeyToAccount(key), nonceManager: hlNonceManager }));
  }

  /** Orders are placed for the address that signs them, or for its master when the signer is an API wallet. */
  async checkSigner(): Promise<{ apiWallet: boolean }> {
    const signer = await getWalletAddress(this.exchange.config_.wallet);
    if (isAddressEqual(signer, this.account)) return { apiWallet: false };
    const role = await this.info.userRole({ user: signer });
    if (role.role === "agent" && isAddressEqual(role.data.user, this.account)) return { apiWallet: true };
    throw new Error(`Hyperliquid signer ${signer} is neither ${this.account} nor an API wallet approved for it (role: ${role.role})`);
  }

  async order(o: PerpOrder, reduceOnly = false): Promise<Fill> {
    const res = await this.exchange.order({
      orders: [{ a: o.asset, b: o.side === "buy", p: o.limitPrice, s: o.size, r: reduceOnly, t: { limit: { tif: "Ioc" } } }],
      grouping: "na",
    });
    const status = res.response.data.statuses[0];
    if (typeof status === "object" && "filled" in status) return { size: Number(status.filled.totalSz), avgPrice: Number(status.filled.avgPx) };
    throw new Error(`unexpected status for IOC ${o.side} of ${o.size} ${o.coin}: ${JSON.stringify(status)}`);
  }

  async updateLeverage(asset: number, leverage: number): Promise<void> {
    await this.exchange.updateLeverage({ asset, isCross: false, leverage });
  }

  async updateIsolatedMargin(asset: number, usd: number): Promise<void> {
    // isBuy is the position's side: the strategy's positions are shorts. The amount is in millionths of USDC.
    await this.exchange.updateIsolatedMargin({ asset, isBuy: false, ntli: Math.round(usd * 1e6) });
  }

  async transferToPerp(usd: number): Promise<void> {
    await this.exchange.usdClassTransfer({ amount: usd.toFixed(2), toPerp: true });
  }
}
