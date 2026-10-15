/**
 * Read-only position checks A1–A6 (src/check/position.ts) at the prices read now: both legs at their targets (A1, A2),
 * hedged (A3), the capital split and leverage (A4), the bridge journal's transfers (A5), and the executor's routers
 * since its deployment and its swaps over the last day of blocks (A6). Sends nothing and takes no lock, so it runs
 * beside any other command. Exits 1 when a check fails.
 *
 *   npm run check
 *   npm run check -- --since 2026-10-15T12:00:00Z    # only transfers started since then
 *   npm run check -- --from-block 36500000           # the executor's calls from that block
 *   npm run check -- --json
 */
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { parseArgs } from "node:util";
import type { Address } from "viem";
import { evaluateChecks } from "../check/position.ts";
import { readCheckInput } from "../check/read.ts";
import { toJson } from "../log/logger.ts";
import { Journal } from "../state/journal.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { openContext, runCli } from "./context.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { since: { type: "string" }, "from-block": { type: "string" }, json: { type: "boolean", default: false } } });
  const since = values.since === undefined ? undefined : new Date(values.since);
  if (since && Number.isNaN(since.getTime())) throw new Error(`--since takes an ISO time, not ${values.since}`);
  const fromBlock = values["from-block"] === undefined ? undefined : BigInt(values["from-block"]);
  const ctx = await openContext();
  const wallet = loadStrategyWallet(ctx.env);
  const hlAccount = ctx.env.HL_ACCOUNT_ADDRESS;
  if (!wallet) throw new Error("set STRATEGY_ADDRESS: the checks read the strategy wallet's position");
  if (!hlAccount) throw new Error("set HL_ACCOUNT_ADDRESS: the checks read the Hyperliquid account's short");
  const journal = new Journal(ctx.path(ctx.config.paths.journal), { readOnly: true });
  const state = ctx.store.load();
  const executor = state.executor as Address | undefined;
  const executorBlock = state.executorBlock !== undefined ? BigInt(state.executorBlock) : undefined;
  // Hyperliquid's ledger (a withdrawal's debit, a deposit's credit) for the real bridge's transfers.
  const hlInfo = ctx.config.mode === "live" ? new InfoClient({ transport: new HttpTransport() }) : undefined;
  const input = await readCheckInput({
    config: ctx.config, market: ctx.market, client: ctx.chain.client, lending: ctx.lending, perp: ctx.perp, user: wallet.address, hlAccount, journal,
    ...(executor && { executor }), ...(executorBlock !== undefined && { executorBlock }), ...(since && { since }), ...(fromBlock !== undefined && { fromBlock }), ...(hlInfo && { hlInfo }),
  });
  const results = evaluateChecks(input);
  ctx.log.info("check", { results });
  if (values.json) console.log(toJson({ results }));
  else {
    const s = input.legs;
    console.log(`Long ${s.collateral} ${ctx.market.collateral.symbol} · ${s.debt.toFixed(2)} ${ctx.market.loan.symbol} debt · short ${s.short} ${ctx.market.hedge.coin} (margin ${s.margin.toFixed(2)}, free ${s.freeMargin.toFixed(2)}) · wallet ${s.wallet.toFixed(2)} USDC · oracle ${s.oracle.toFixed(2)} · mark ${s.mark}`);
    for (const r of results) console.log(`${r.id} ${r.status.padEnd(4)} ${r.detail}`);
  }
  if (results.some((r) => r.status === "fail")) process.exitCode = 1;
});
