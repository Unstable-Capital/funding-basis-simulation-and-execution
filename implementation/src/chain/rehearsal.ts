import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseEther, toHex, type Address, type Chain, type PublicClient, type TestClient } from "viem";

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

/**
 * Start anvil (ANVIL_BIN or ~/.foundry/bin/anvil) forking `forkUrl`; resolves once it answers RPC. It listens on a port
 * the OS gives it (`--port 0`), read from its "Listening on" line: a port chosen here first (freePort) could be taken
 * by another anvil before ours binds it, and several test files start forks at once.
 */
export async function startAnvil(forkUrl: string): Promise<{ url: string; stop: () => void }> {
  const local = join(homedir(), ".foundry/bin/anvil");
  const bin = process.env.ANVIL_BIN ?? (existsSync(local) ? local : undefined);
  if (!bin) throw new Error("anvil not found (set ANVIL_BIN or install Foundry to ~/.foundry/bin)");
  // --no-rate-limit: anvil otherwise throttles the forked RPC (330 compute units/s), which makes Base forks crawl.
  // Not --silent: that hides the "Listening on" line; what it logs after it is read and dropped.
  const proc = spawn(bin, ["--accounts", "0", "--fork-url", forkUrl, "--no-rate-limit", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
  let exitCode: number | null = null;
  proc.once("exit", (code) => (exitCode = code ?? -1));
  let seen = "";
  let port: number | undefined;
  const listen = (chunk: Buffer) => {
    if (port !== undefined) return;
    // Bounded: the line comes after the banner; nothing past it is kept.
    seen = (seen + chunk.toString("utf8")).slice(-4096);
    const m = /Listening on 127\.0\.0\.1:(\d+)/.exec(seen);
    if (m) port = Number(m[1]);
  };
  proc.stdout.on("data", listen);
  proc.stderr.on("data", listen);
  // Generous: anvil fetches fork state on start, and several test files start one at once.
  const deadline = Date.now() + 90_000;
  let client: PublicClient | undefined;
  while (Date.now() < deadline) {
    // E.g. the fork RPC refused (the fork URL stays out of the message: it holds keys).
    if (exitCode !== null) throw new Error(`anvil exited (code ${exitCode}) before answering`);
    if (port !== undefined) {
      client ??= createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0, timeout: 2000 }) });
      try {
        await client.getChainId();
        return { url: `http://127.0.0.1:${port}`, stop: () => proc.kill("SIGTERM") };
      } catch {
        // not answering yet
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  proc.kill("SIGKILL");
  throw new Error("anvil did not start within 90s");
}

/**
 * Set up a fork for a rehearsal (startRehearsal's own, or an existing one: `lfa demo --fork-url`):
 * - each block one block time after the last, from the fork head, instead of on the wall clock: cold fork state can
 *   make a send take a minute or more, and aggregator calldata (ParaSwap's especially) reverts when included minutes
 *   after its quote. Live, it is sent within seconds of its quote (see Call.refresh);
 * - `user` impersonated (the price kit sends its setRouter as the executor's owner without a key);
 * - one empty block of the fork's own, so its head is not the fork block. anvil fetches the fork block whole from the
 *   upstream RPC (hundreds of transactions, seconds) whenever it is asked for with its transactions, and viem's
 *   waitForTransactionReceipt asks for the head that way while it checks a pending transaction for a replacement,
 *   dropping every new block number it polls meanwhile: when the first transaction (the executor's deploy) mines
 *   during that fetch, its block is never looked at again and, with automine and nothing else sent, the wait times
 *   out at 180 s. On a fork already past its fork block the extra block is only that.
 */
export async function prepareFork(test: Pick<TestClient, "setBlockTimestampInterval" | "impersonateAccount" | "mine">, user: Address, chain: Chain): Promise<void> {
  await test.setBlockTimestampInterval({ interval: Math.round((chain.blockTime ?? 12_000) / 1000) });
  await test.impersonateAccount({ address: user });
  await test.mine({ blocks: 1 });
}

/**
 * A local anvil fork of `chain` (from `forkUrl`: chain/rpc.ts archiveRpc's choice, an endpoint that serves the old
 * state a fork reads) where `user` is impersonated: transactions are sent as `user` without its key, so a real
 * wallet's actions can be rehearsed against real state with nothing reaching the chain. `o.anvil` stands in for
 * startAnvil (tests).
 */
export async function startRehearsal(forkUrl: string, user: Address, chain: Chain, o: { anvil?: (forkUrl: string) => Promise<{ url: string; stop: () => void }> } = {}) {
  const anvil = await (o.anvil ?? startAnvil)(forkUrl);
  // A fresh fork fetches every storage slot a call touches from the forked RPC: a swap through many pools can take
  // tens of seconds on a remote endpoint.
  const transport = http(anvil.url, { timeout: 180_000 });
  const client = createPublicClient({ chain, transport }) as PublicClient;
  const test = createTestClient({ chain, mode: "anvil", transport });
  try {
    await prepareFork(test, user, chain);
  } catch (err) {
    anvil.stop();
    throw err;
  }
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
