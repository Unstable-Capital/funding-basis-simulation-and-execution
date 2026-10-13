import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseEther, toHex, type Address, type PublicClient } from "viem";
import { mainnet } from "viem/chains";

/** USDC (FiatToken) stores balances in mapping slot 9; used only to fund rehearsal accounts on a fork. */
const USDC_BALANCE_SLOT = 9n;

/** Start anvil (ANVIL_BIN or ~/.foundry/bin/anvil) forking `forkUrl` on a random port; resolves once it answers RPC. */
async function startAnvil(forkUrl: string): Promise<{ url: string; stop: () => void }> {
  const local = join(homedir(), ".foundry/bin/anvil");
  const bin = process.env.ANVIL_BIN ?? (existsSync(local) ? local : undefined);
  if (!bin) throw new Error("anvil not found (set ANVIL_BIN or install Foundry to ~/.foundry/bin)");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const proc = spawn(bin, ["--accounts", "0", "--fork-url", forkUrl, "--port", String(port), "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 2000 }) });
  // Generous: anvil fetches fork state on start, and several test files start one at once.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      await client.getChainId();
      return { url, stop: () => proc.kill("SIGTERM") };
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  proc.kill("SIGKILL");
  throw new Error("anvil did not start within 90s");
}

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
    /** anvil's own actions (balances, storage, impersonation, time). */
    test,
    stop: anvil.stop,
    /** Give the impersonated account ETH for gas and `usdc` base units of USDC. */
    async fund(usdcToken: Address, usdc: bigint, eth = parseEther("1")) {
      await test.setBalance({ address: user, value: eth });
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user, USDC_BALANCE_SLOT]));
      await test.setStorageAt({ address: usdcToken, index: slot, value: toHex(usdc, { size: 32 }) });
    },
  };
}
