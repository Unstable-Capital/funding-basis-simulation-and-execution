import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http } from "viem";

export function anvilBin(): string | undefined {
  const local = join(homedir(), ".foundry/bin/anvil");
  return process.env.ANVIL_BIN ?? (existsSync(local) ? local : undefined);
}

/** Start anvil forking `forkUrl` on a random port; resolves once it answers RPC. */
export async function startAnvil(forkUrl: string): Promise<{ url: string; stop: () => void }> {
  const bin = anvilBin();
  if (!bin) throw new Error("anvil not found (set ANVIL_BIN or install Foundry to ~/.foundry/bin)");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const proc: ChildProcess = spawn(bin, ["--fork-url", forkUrl, "--port", String(port), "--silent"], {
    stdio: "ignore",
  });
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
