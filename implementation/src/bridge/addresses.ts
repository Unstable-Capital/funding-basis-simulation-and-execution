import type { Address } from "viem";

/**
 * Contract addresses and endpoints the bridge depends on, pinned per network and EVM chain. A wrong
 * `CctpForwarder` as the burn's mintRecipient/destinationCaller, or a wrong Across handler, loses the funds, so
 * nothing here is configurable; test/bridge.test.ts asserts every value. Sources (checked 2026-10-15):
 *
 * - CCTP V2 contracts and domains: https://developers.circle.com/cctp/references/contract-addresses and
 *   https://developers.circle.com/cctp/concepts/supported-chains-and-domains (Ethereum and Base: standard, fast and
 *   forwarding supported as sources; HyperEVM: domain 19)
 * - CctpForwarder / CoreDepositWallet: https://developers.circle.com/cctp/references/hypercore-contract-addresses
 * - USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
 * - Iris hosts: https://developers.circle.com/cctp/references/technical-guide#api-service-hosts
 * - Across SpokePools (chains 1 and 8453) and HyperliquidDepositHandler (chain 999): across-protocol/contracts,
 *   broadcast/deployed-addresses.json; HyperCore chain id 1337 and its USDC-PERPS token: Across /swap/tokens and
 *   https://docs.across.to/introduction/hypercore
 */
export type BridgeNetwork = "mainnet" | "testnet";
/** The EVM chain on the other side of HyperCore: Base for the cbBTC/USDC market, Ethereum as a second source. */
export type EvmChain = "base" | "ethereum";

export interface CctpChain {
  key: EvmChain;
  name: string;
  chainId: number;
  /** CCTP domain id. */
  domain: number;
  usdc: Address;
  tokenMessenger: Address;
  messageTransmitter: Address;
}

export interface BridgeAddresses {
  /** Circle's attestation (Iris) API. */
  iris: string;
  /** The EVM chain the strategy wallet bridges from and to. */
  evm: CctpChain;
  /** HyperEVM, where CCTP mints and burns for HyperCore. Read only: we never send transactions there. */
  hyperEvm: Omit<CctpChain, "key"> & { cctpForwarder: Address; coreDepositWallet: Address; rpcUrl: string };
  /** Across has no documented testnet route to HyperCore. */
  across?: {
    api: string;
    /** The SpokePool on `evm`. */
    spokePool: Address;
    /** Across fills HyperCore deposits on HyperEVM through this handler, which credits the user's HyperCore account. */
    hyperliquidDepositHandler: Address;
    /** Across's chain id for HyperCore (its token list) and for HyperEVM (where the deposit is filled). */
    hyperCoreChainId: number;
    hyperEvmChainId: number;
    /** Across's HyperCore token for USDC in the perps balance ("USDC-PERPS"). */
    hyperCorePerpsUsdc: Address;
  };
}

// TokenMessengerV2 and MessageTransmitterV2 share one address on every mainnet chain, and another on testnets.
const MAINNET_CCTP = { tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d", messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64" } as const;
const TESTNET_CCTP = { tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA", messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" } as const;

export const CCTP_CHAINS: Record<BridgeNetwork, Record<EvmChain, CctpChain>> = {
  mainnet: {
    base: { key: "base", name: "Base", chainId: 8453, domain: 6, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", ...MAINNET_CCTP },
    ethereum: { key: "ethereum", name: "Ethereum", chainId: 1, domain: 0, usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", ...MAINNET_CCTP },
  },
  testnet: {
    base: { key: "base", name: "Base Sepolia", chainId: 84532, domain: 6, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", ...TESTNET_CCTP },
    ethereum: { key: "ethereum", name: "Ethereum Sepolia", chainId: 11155111, domain: 0, usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", ...TESTNET_CCTP },
  },
};

const HYPER_EVM: Record<BridgeNetwork, BridgeAddresses["hyperEvm"]> = {
  mainnet: {
    name: "HyperEVM",
    chainId: 999,
    domain: 19,
    usdc: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
    ...MAINNET_CCTP,
    cctpForwarder: "0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757",
    coreDepositWallet: "0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24",
    rpcUrl: "https://rpc.hyperliquid.xyz/evm",
  },
  testnet: {
    name: "HyperEVM Testnet",
    chainId: 998,
    domain: 19,
    usdc: "0x2B3370eE501B4a559b57D449569354196457D8Ab",
    ...TESTNET_CCTP,
    cctpForwarder: "0x02e39ECb8368b41bF68FF99ff351aC9864e5E2a2",
    coreDepositWallet: "0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206",
    rpcUrl: "https://rpc.hyperliquid-testnet.xyz/evm",
  },
};

const ACROSS_SPOKE_POOLS: Partial<Record<EvmChain, Address>> = {
  base: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64",
  ethereum: "0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5",
};

/** Everything a bridge between `chain` and HyperCore needs on `network`. */
export function bridgeAddresses(network: BridgeNetwork, chain: EvmChain): BridgeAddresses {
  const spokePool = network === "mainnet" ? ACROSS_SPOKE_POOLS[chain] : undefined;
  return {
    iris: network === "mainnet" ? "https://iris-api.circle.com" : "https://iris-api-sandbox.circle.com",
    evm: CCTP_CHAINS[network][chain],
    hyperEvm: HYPER_EVM[network],
    across: spokePool && {
      api: "https://app.across.to/api",
      spokePool,
      hyperliquidDepositHandler: "0xbFB53E9C8acCe6D6aC54885A8e33A7Aec95427D5",
      hyperCoreChainId: 1337,
      hyperEvmChainId: 999,
      hyperCorePerpsUsdc: "0x2100000000000000000000000000000000000000",
    },
  };
}
