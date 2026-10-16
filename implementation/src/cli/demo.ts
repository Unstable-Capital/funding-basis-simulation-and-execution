/**
 * `lfa demo` (fork only): the integrated scenario, start → BTC −5% → +5% → close, on an anvil fork with the fork price
 * kit, through the engine, the commands' wiring and the daemon's loop (src/daemon/demo.ts). Nothing leaves the fork:
 * the short is a paper Hyperliquid and the bridge the fake one at the real routes' fees. Needs anvil (ANVIL_BIN or
 * ~/.foundry/bin/anvil) and the market chain's RPC (BASE_RPC_URLS), whose state it forks.
 *
 * `--fork-url <url>` runs it on an existing anvil fork of the market's chain and makes it resumable: killed at any
 * point, `lfa demo --fork-url <url>` again (same data directory) resumes where it stopped. A writer then: refused while
 * another process holds the data directory's journal.
 *
 *   lfa demo --data-dir /tmp/lfa-demo                       # mode fork (the default config's)
 *   lfa demo --fund 2000 --fund-hyperliquid 300 --move 0.05
 *   lfa demo --fork-url http://127.0.0.1:8545 --data-dir /tmp/lfa-demo
 */
import { parseArgs } from "node:util";
import { runDemo } from "../daemon/demo.ts";
import { openContext, runCli } from "./context.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { fund: { type: "string" }, "fund-hyperliquid": { type: "string" }, move: { type: "string" }, "fork-url": { type: "string" }, "bridge-delay": { type: "string" } },
    strict: true,
  });
  const num = (name: string, v: string | undefined) => {
    if (v === undefined) return undefined;
    const x = Number(v);
    if (!(x >= 0 && Number.isFinite(x))) throw new Error(`--${name} takes a number, not "${v}"`);
    return x;
  };
  if (process.env.LFA_FAULTS || process.argv.includes("--drill")) throw new Error("lfa demo arms no drills (LFA_FAULTS, --drill): the engine's fault matrix and the fork suites drill");
  const ctx = await openContext();
  const fundUsd = num("fund", values.fund);
  const fundPerpUsd = num("fund-hyperliquid", values["fund-hyperliquid"]);
  const move = num("move", values.move);
  const bridgeDelay = num("bridge-delay", values["bridge-delay"]);
  await runDemo(ctx, {
    ...(fundUsd !== undefined && { fundUsd }),
    ...(fundPerpUsd !== undefined && { fundPerpUsd }),
    ...(move !== undefined && { move }),
    ...(values["fork-url"] && { forkUrl: values["fork-url"] }),
    ...(bridgeDelay !== undefined && { bridgeDelayMs: bridgeDelay * 1000 }),
  });
});
