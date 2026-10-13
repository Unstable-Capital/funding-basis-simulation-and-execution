import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import type { Address } from "viem";
import { createExchangeClient, createInfoClient, type HyperliquidNetwork } from "../perp/hyperliquid.ts";
import type { openContext } from "./context.ts";

type Context = Awaited<ReturnType<typeof openContext>>;

export interface HedgeVenue {
  network: HyperliquidNetwork;
  info: InfoClient;
  /** Null when orders are only planned and printed, not sent. */
  exchange: ExchangeClient | null;
  account?: Address;
}

/**
 * Where the short goes for this run. Live runs trade on mainnet. Rehearsals (the long on a mainnet fork)
 * trade on Hyperliquid testnet when the config selects testnet and a signer key is set; otherwise the
 * short is only planned, since Hyperliquid itself cannot be forked. A rehearsal never trades mainnet.
 */
export function hedgeVenue(ctx: Context, live: boolean): HedgeVenue {
  const account = ctx.env.HL_ACCOUNT_ADDRESS;
  const key = ctx.env.HL_SIGNER_PRIVATE_KEY;
  if (live) {
    if (!account || !key) throw new Error("live trading needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY");
    // A testnet config may carry a testnet key; never let it trade mainnet.
    if (ctx.config.hyperliquid.network !== "mainnet") throw new Error('live trading needs hyperliquid.network "mainnet"');
    return { network: "mainnet", info: createInfoClient("mainnet"), exchange: createExchangeClient("mainnet", key), account };
  }
  const network = ctx.config.hyperliquid.network;
  const trade = network === "testnet" && account && key;
  return { network, info: createInfoClient(network), exchange: trade ? createExchangeClient(network, key) : null, account };
}
