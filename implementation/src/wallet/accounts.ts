import { getAddress, type Address } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Env } from "../config/schema.ts";

export interface StrategyWallet {
  address: Address;
  /** Present only when a private key is configured; read-only otherwise. */
  signer?: PrivateKeyAccount;
}

/**
 * Resolve the strategy wallet from STRATEGY_PRIVATE_KEY and/or STRATEGY_ADDRESS.
 * With both set they must match. The key itself is never logged or returned in plain form.
 */
export function loadStrategyWallet(env: Env): StrategyWallet | undefined {
  const signer = env.STRATEGY_PRIVATE_KEY ? privateKeyToAccount(env.STRATEGY_PRIVATE_KEY as `0x${string}`) : undefined;
  const configured = env.STRATEGY_ADDRESS ? getAddress(env.STRATEGY_ADDRESS) : undefined;
  if (signer && configured && signer.address !== configured) {
    throw new Error(`STRATEGY_ADDRESS ${configured} does not match the address of STRATEGY_PRIVATE_KEY (${signer.address})`);
  }
  const address = signer?.address ?? configured;
  return address ? { address, signer } : undefined;
}

export function loadHyperliquidAccount(env: Env): Address | undefined {
  return env.HL_ACCOUNT_ADDRESS ? getAddress(env.HL_ACCOUNT_ADDRESS) : undefined;
}
