/** Keyless historical/post-run evidence. Deliberately does not call openContext or loadConfig. */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import DEFAULT_CONFIG from "../../config/default.json" with { type: "json" };
import { deepMerge, parseConfig } from "../config/load.ts";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { collectExecutionGaps } from "../execution-gaps/collect.ts";
import { publicReadSources, writeGapReport } from "../execution-gaps/io.ts";
import { candidates, journalSnapshot, type Network } from "../execution-gaps/model.ts";
import { installProxyFromEnv } from "../net/proxy.ts";

async function main() {
  takeDataDirFlag();
  const { values } = parseArgs({ options: { journal: { type: "string" }, account: { type: "string" }, "evm-account": { type: "string" }, network: { type: "string" }, episode: { type: "string", multiple: true }, since: { type: "string" }, until: { type: "string" }, output: { type: "string" } }, strict: true, allowPositionals: false });
  const account = values.account ?? process.env.HL_ACCOUNT_ADDRESS;
  const evmAccount = values["evm-account"] ?? process.env.STRATEGY_ADDRESS ?? account;
  if (!account || !/^0x[0-9a-f]{40}$/i.test(account) || !evmAccount || !/^0x[0-9a-f]{40}$/i.test(evmAccount)) throw new Error("invalid_public_account");
  if (values.network !== "mainnet" && values.network !== "testnet") throw new Error("explicit_network_required");
  const network: Network = values.network;
  if (!values.output) throw new Error("new_output_directory_required");
  const date = (s: string | undefined) => { if (s === undefined) return undefined; if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s) || !Number.isFinite(Date.parse(s))) throw new Error("invalid_utc_time"); return Date.parse(s); };
  const since = date(values.since); const until = date(values.until);
  if (since !== undefined && until !== undefined && since > until) throw new Error("invalid_time_range");
  let raw: unknown = DEFAULT_CONFIG;
  let journal = values.journal;
  if (!journal) {
    const dir = existingDataDir(dataDir()), local = join(dir, "config/local.json");
    if (existsSync(local)) raw = deepMerge(raw, JSON.parse(readFileSync(local, "utf8")));
    if (process.env.LFA_CONFIG) raw = deepMerge(raw, JSON.parse(readFileSync(process.env.LFA_CONFIG, "utf8")));
    journal = resolve(dir, parseConfig(raw).paths.journal);
  }
  const config = parseConfig(raw);
  const snapshot = journalSnapshot(journal, { episodes: values.episode, since, until });
  const selected = await candidates(snapshot, { account, evmAccount, network });
  const rpcs = new Map<number, string[]>();
  for (const chain of Object.values(config.chains)) {
    const urls = process.env[chain.rpcEnv]?.split(",").map(x => x.trim()).filter(Boolean) ?? [];
    for (const url of urls) { const u = new URL(url); if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("invalid_rpc_protocol"); }
    if (urls.length) rpcs.set(chain.chainId, urls);
  }
  installProxyFromEnv();
  const report = await collectExecutionGaps(snapshot, selected, publicReadSources(rpcs, network), { account, evmAccount, network });
  const saved = writeGapReport(values.output, report);
  console.log(`Execution evidence: ${report.summary.verifiedActions} verified actions, ${report.summary.unresolvedActions} unresolved actions; ${report.summary.verifiedIntervals} verified paired intervals.`);
  console.log(`JSON: ${saved.json}\nMarkdown: ${saved.markdown}`);
  if (report.summary.unresolvedActions > 0) process.exitCode = 2;
}

// Parsing errors, signed-history errors and provider errors must never print raw keys, payloads or RPC URLs.
main().catch(() => { console.error("execution-gaps: report could not be completed. Check public account/network, config, journal, RPC environment and a new absolute output directory. No action was submitted."); process.exitCode = 1; });
