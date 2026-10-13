import type { PublicClient } from "viem";
import type { MarketConfig } from "../config/schema.ts";
import { MorphoBlueMarket } from "./morpho/adapter.ts";
import type { LendingMarket } from "./types.ts";

export type { Call, LendingMarket, MarketSnapshot, PositionSnapshot } from "./types.ts";

/** Build the adapter for a configured market. New protocols plug in here. */
export function createLendingMarket(key: string, config: MarketConfig, client: PublicClient): LendingMarket {
  switch (config.protocol) {
    case "morpho-blue":
      return new MorphoBlueMarket(key, config, client);
  }
}
