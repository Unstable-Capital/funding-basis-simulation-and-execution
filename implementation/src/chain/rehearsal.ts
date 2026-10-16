import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseEther, toHex, type Address, type Chain, type PublicClient } from "viem";

/** USDC (FiatToken) stores balances in mapping slot 9, on Ethereum and on Base; used only to fund rehearsal accounts on a fork. */
const USDC_BALANCE_SLOT = 9n;

/** A port no process listens on right now, from the OS (a random one could be another anvil's, which would answer for ours). */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Start anvil (ANVIL_BIN or ~/.foundry/bin/anvil) forking `forkUrl` on a free port; resolves once it answers RPC. */
export async function startAnvil(forkUrl: string): Promise<{ url: string; stop: () => void }> {
  const local = join(homedir(), ".foundry/bin/anvil");
  const bin = process.env.ANVIL_BIN ?? (existsSync(local) ? local : undefined);
  if (!bin) throw new Error("anvil not found (set ANVIL_BIN or install Foundry to ~/.foundry/bin)");
  const port = await freePort();
  // --no-rate-limit: anvil otherwise throttles the forked RPC (330 compute units/s), which makes Base forks crawl.
  const proc = spawn(bin, ["--accounts", "0", "--fork-url", forkUrl, "--no-rate-limit", "--port", String(port), "--silent"], { stdio: "ignore" });
  let exitCode: number | null = null;
  proc.once("exit", (code) => (exitCode = code ?? -1));
  const url = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 2000 }) });
  // Generous: anvil fetches fork state on start, and several test files start one at once.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    // E.g. the fork RPC refused, or the port was taken after all (the fork URL stays out of the message: it holds keys).
    if (exitCode !== null) throw new Error(`anvil exited (code ${exitCode}) before answering on port ${port}`);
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
 * A local anvil fork of `chain` (from `forkUrl`) where `user` is impersonated: transactions are sent as `user`
 * without its key, so a real wallet's actions can be rehearsed against real state with nothing reaching the chain.
 */
export async function startRehearsal(forkUrl: string, user: Address, chain: Chain) {
  const anvil = await startAnvil(forkUrl);
  // A fresh fork fetches every storage slot a call touches from the forked RPC: a swap through many pools can take
  // tens of seconds on a remote endpoint.
  const transport = http(anvil.url, { timeout: 180_000 });
  const client = createPublicClient({ chain, transport }) as PublicClient;
  const test = createTestClient({ chain, mode: "anvil", transport });
  // Each block one block time after the last, from the fork head, instead of on the wall clock: cold fork state can
  // make a send take a minute or more, and aggregator calldata (ParaSwap's especially) reverts when included minutes
  // after its quote. Live, it is sent within seconds of its quote (see Call.refresh).
  await test.setBlockTimestampInterval({ interval: Math.round((chain.blockTime ?? 12_000) / 1000) });
  await test.impersonateAccount({ address: user });
  const wallet = createWalletClient({ account: user, chain, transport });
  return {
    /** The fork's RPC (a local anvil), for a client of its own (the engine's local signer, cli/venue.ts). */
    url: anvil.url,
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
