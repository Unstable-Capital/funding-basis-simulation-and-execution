/**
 * Settle an action key the engine could not (L5), as the operator (cli/resolve-keys.ts). With no flag it lists the
 * open keys of every episode in the data directory's journal, what each is, and the exact commands: it only reads,
 * so it runs beside `lfa run`. `--applied <ref>` or `--none <ref>` with `--note <why>` journals the operator's
 * settlement of that key (`<episode>:<step>:<intent>`), after checking the venue does not contradict it (a Base tx by
 * TxLane's own nonce lookup: --none only once its nonce is used and its own transaction did not mine; an HL key --none
 * only past its settle horizon; a bridge key by the transfer the engine adopts for it). It is a writer: refused while
 * another process (`lfa run`) holds the journal.
 * The engine then goes on: a halted episode with no key left open ends `aborted` on its next tick.
 *
 *   npm run resolve
 *   npm run resolve -- --none episode-20261016T101500Z-3f9a1c:2:0 --note "nonce 41 used by the cancel 0xab…; no fill"
 */
import { parseArgs } from "node:util";
import { bridgeRouteFor } from "../bridge/types.ts";
import { createPinnedReader, errorLine } from "../chain/rpc.ts";
import type { EvmChain } from "../bridge/addresses.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { Journal } from "../state/journal.ts";
import { openContext, runCli } from "./context.ts";
import { listOpenKeys, resolveKey } from "./resolve-keys.ts";
import { HyperliquidTrader } from "../perp/hyperliquid.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { applied: { type: "string" }, none: { type: "string" }, note: { type: "string" } } });
  const ctx = await openContext();
  const path = ctx.path(ctx.config.paths.journal);

  if (values.applied === undefined && values.none === undefined) {
    const journal = new Journal(path, { readOnly: true });
    const lines = listOpenKeys(journal);
    const log = new EpisodeLog(journal);
    for (const id of log.openIds()) {
      const ep = log.load(id);
      console.log(`Episode ${id} (${ep.goal.kind}: ${ep.plan.kind})${ep.halted ? `: halted, ${ep.halted.reason}` : ""}`);
    }
    if (lines.length === 0) return void console.log("No open keys: nothing to resolve.");
    for (const l of lines) {
      console.log(`\n${l.ref}: ${l.what} (since ${l.open.since}, attempt ${l.open.attempt})`);
      for (const c of l.commands) console.log(`  ${c}`);
    }
    console.log("\nCheck what the venue shows first: the engine settles each key by itself once it can; settle by hand only what it cannot.");
    return;
  }
  if (values.applied !== undefined && values.none !== undefined) throw new Error("give one of --applied <ref> and --none <ref>");
  if (!values.note?.trim()) throw new Error("--note <why> is required: what the venue shows that settles the key");
  const [status, ref] = values.applied !== undefined ? (["applied", values.applied] as const) : (["none", values.none!] as const);

  let journal: Journal;
  try {
    journal = new Journal(path);
  } catch (err) {
    throw new Error(`lfa resolve writes the journal, and another process holds it (\`lfa run\`?): stop it first, then settle (${errorLine(err)})`);
  }
  try {
    // TxLane's reader: the chain's healthy RPCs, each its own client (a Base tx's nonce and receipts read on one).
    const reader = createPinnedReader(ctx.chain.healthy.map((e) => e.url), ctx.chainCfg.chainId);
    const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
    const hlIdentity = account && key ? await HyperliquidTrader.fromKey(ctx.config.mode === "testnet" ? "testnet" : "mainnet", account, key).journalIdentity() : undefined;
    const s = await resolveKey(journal, ref, status, values.note, {
      requireHlIdentity: true,
      ...(hlIdentity && { hlIdentity }),
      base: { reader, client: ctx.chain.client, chain: ctx.market.chain as EvmChain },
      route: { chain: ctx.market.chain, network: bridgeRouteFor(ctx.config.mode) },
    });
    console.log(`Settled ${ref} ${s.status} (by the operator): ${s.note}${"block" in s && s.block !== undefined ? ` (block ${s.block})` : ""}${"transferId" in s && s.transferId ? ` (transfer ${s.transferId})` : ""}`);
    const left = listOpenKeys(journal);
    console.log(left.length === 0 ? "No key is open now: the engine ends a halted episode aborted on its next tick." : `Still open: ${left.map((l) => l.ref).join(", ")}`);
    ctx.log.info("resolve", { ref, status: s.status, note: s.note });
  } finally {
    journal.close();
  }
});
