import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseEther, toHex, type Address, type PublicClient } from "viem";
import { mainnet } from "viem/chains";
import { startAnvil } from "./anvil.ts";

/** USDC (FiatToken) stores balances in mapping slot 9; used only to fund rehearsal accounts on a fork. */
const USDC_BALANCE_SLOT = 9n;

/**
 * A local anvil fork of mainnet where `user` is impersonated: transactions are sent as `user` without
 * its key, so a real wallet's actions can be rehearsed against real state with nothing reaching the chain.
 */
export async function startRehearsal(forkUrl: string, user: Address) {
  const anvil = await startAnvil(forkUrl);
  const transport = http(anvil.url);
  const client = createPublicClient({ chain: mainnet, transport }) as PublicClient;
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport });
  await test.impersonateAccount({ address: user });
  const wallet = createWalletClient({ account: user, chain: mainnet, transport });
  return {
    client,
    wallet,
    stop: anvil.stop,
    /** Give the impersonated account ETH for gas and `usdc` base units of USDC. */
    async fund(usdcToken: Address, usdc: bigint, eth = parseEther("1")) {
      await test.setBalance({ address: user, value: eth });
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user, USDC_BALANCE_SLOT]));
      await test.setStorageAt({ address: usdcToken, index: slot, value: toHex(usdc, { size: 32 }) });
    },
  };
}
