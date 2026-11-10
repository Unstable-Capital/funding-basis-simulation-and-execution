/** Explicit public-account evidence only: never openContext/loadConfig, never load .env, never acquire a writer. */
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { collectRunEvidence } from "../run-evidence/collect.ts";
import { publicReadSources, writeRunReport } from "../run-evidence/io.ts";
import { runSnapshot, type Network } from "../run-evidence/model.ts";
import { installProxyFromEnv } from "../net/proxy.ts";

async function main() {
  const { values } = parseArgs({ options: { journal: { type: "string" }, account: { type: "string" }, "evm-account": { type: "string" }, network: { type: "string" }, output: { type: "string" }, episode: { type: "string", multiple: true }, since: { type: "string" }, until: { type: "string" }, "from-seq": { type: "string" }, "to-seq": { type: "string" } }, strict: true, allowPositionals: false });
  const account = values.account; const evmAccount = values["evm-account"];
  if (!account || !/^0x[a-f0-9]{40}$/i.test(account) || !evmAccount || !/^0x[a-f0-9]{40}$/i.test(evmAccount)) throw new Error("explicit_public_accounts_required");
  if (values.network !== "mainnet" && values.network !== "testnet") throw new Error("explicit_network_required");
  const network: Network = values.network;
  if (!values.journal || !isAbsolute(values.journal) || !values.output || !isAbsolute(values.output)) throw new Error("absolute_journal_and_new_output_required");
  if (values.episode && (values.episode.length > 500 || values.episode.some(id => !/^[A-Za-z0-9:_-]{1,128}$/.test(id)))) throw new Error("invalid_episode_selection");
  const date = (s: string | undefined) => { if (s === undefined) return undefined; if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s) || !Number.isFinite(Date.parse(s))) throw new Error("invalid_utc_time"); return Date.parse(s); };
  const seq = (s: string | undefined) => { if (s === undefined) return undefined; if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) throw new Error("invalid_sequence"); return Number(s); };
  const from = seq(values["from-seq"]), to = seq(values["to-seq"]);
  if ((from === undefined) !== (to === undefined)) throw new Error("both_sequence_bounds_required");
  const snapshot = await runSnapshot(values.journal, { episodes: values.episode, since: date(values.since), until: date(values.until), ...(from !== undefined && to !== undefined && { range: { fromSeqExclusive: from, toSeqInclusive: to } }) }, { account, evmAccount, network });
  const rpcs = new Map<number, string[]>();
  for (const [chain, env] of [[1, "ETH_RPC_URLS"], [8453, "BASE_RPC_URLS"], [11155111, "ETH_SEPOLIA_RPC_URLS"], [84532, "BASE_SEPOLIA_RPC_URLS"], [network === "mainnet" ? 999 : 998, "HYPEREVM_RPC_URLS"]] as const) {
    const urls = process.env[env]?.split(",").map(s => s.trim()).filter(Boolean) ?? [];
    for (const value of urls) { const u = new URL(value); if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("invalid_rpc_protocol"); }
    if (urls.length) rpcs.set(chain, urls.slice(0, 3));
  }
  installProxyFromEnv();
  const report = await collectRunEvidence(snapshot, publicReadSources(rpcs, network), { account, evmAccount, network });
  const saved = writeRunReport(values.output, report);
  const receipts = report.coverage.ordinaryReceipts, systems = report.coverage.systemExecutions;
  console.log(`Run evidence: ${receipts.verified}/${receipts.selected} ordinary receipts, ${systems.membershipVerified}/${systems.selected} system memberships (${systems.mintVerified} destination mints verified; ${systems.gasUnknown} system gas costs unknown), ${report.coverage.orders.verified}/${report.coverage.orders.selected} orders; ${report.summary.unresolved} unresolved or qualified evidence items.`);
  console.log(`JSON: ${saved}`);
  if (report.summary.unresolved > 0) process.exitCode = 2;
}
main().catch(() => { console.error("run-evidence: evidence could not be completed. Check explicit journal/accounts/network, bounded selection, public RPC environment and a new absolute output directory. No action was submitted."); process.exitCode = 1; });
