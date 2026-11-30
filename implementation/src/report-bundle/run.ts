/** One keyless evidence workflow; no execution, wallet, configuration loader or writer ownership. */
import type { Address } from "viem";
import { collectHistoricalNavCredits, type CreditHistoryReads } from "../nav-credit-history/collect.ts";
import { readNavHistory } from "../engine/nav-credit-history.ts";
import type { NavRecoveryProof } from "../health-report/nav-recovery.ts";
import { foldJournalActions, type JournalEntry } from "../state/journal.ts";
import { randomUUID } from "node:crypto";
import { collectRunEvidence, type ReadSources as EconomicSources } from "../run-evidence/collect.ts";
import { runSnapshot, LIMITS as ECON_LIMITS, type Network } from "../run-evidence/model.ts";
import { collectExecutionGaps, type ReadSources as GapSources } from "../execution-gaps/collect.ts";
import { candidates, journalSnapshot, LIMITS as GAP_LIMITS } from "../execution-gaps/model.ts";
import { readGapCache, economicAgreement } from "../execution-gaps/cache.ts";
import { reportMarkdown } from "../execution-gaps/io.ts";
import { buildHealthReport, healthMarkdown } from "../health-report/report.ts";
import { bridgesOf, sampleOf, type Window } from "../health-report/model.ts";
import { decodeTelemetry } from "../health-report/telemetry.ts";
import { collectWalletAccounting } from "../wallet-accounting/collect.ts";
import type { WalletReads } from "../wallet-accounting/source.ts";
import { BundleDirectory, jsonBytes, type SavedFile } from "./files.ts";
import { freezeInputs, type Checkpoint } from "./checkpoint.ts";

export interface BundleOptions {
  journal: string; logs: string; output: string; account: string; evmAccount: string; network: Network; window: Window;
  gapCache?: string; gapCacheSha256?: string;
  navCache?: string; navCacheSha256?: string;
  collectorMs?: number; build?: string; supervisorMs?: number;
  /** Aggregate logical file-byte ceiling, including failed temporary publications. */
  maxBytes?: number;
}
export interface Sources { economics: EconomicSources; gaps: GapSources; nav?: CreditHistoryReads; wallet?: WalletReads }
type Status = { status: "complete" | "partial" | "failed" | "skipped"; reason?: string; elapsedMs: number; requests?: number; decodedResponseBytes?: number; files: SavedFile[] };
/** No arbitrary strings enter public artifacts. All source errors are mapped at their phase boundary. */
export async function generateBundle(o: BundleOptions, sources: Sources) {
  o = Object.freeze({ journal: o.journal, logs: o.logs, output: o.output, account: o.account, evmAccount: o.evmAccount, network: o.network,
    gapCache: o.gapCache, gapCacheSha256: o.gapCacheSha256, navCache: o.navCache, navCacheSha256: o.navCacheSha256,
    window: Object.freeze({ since: o.window.since, until: o.window.until }), collectorMs: o.collectorMs, build: o.build, supervisorMs: o.supervisorMs, maxBytes: o.maxBytes });
  const started = performance.now(), now = Date.now(), totalMs = o.collectorMs ?? 120_000;
  if (![o.account, o.evmAccount].every(x => /^0x[a-f0-9]{40}$/i.test(x)) || !["mainnet", "testnet"].includes(o.network) ||
    !Number.isSafeInteger(o.window.since) || !Number.isSafeInteger(o.window.until) || o.window.since < 0 || o.window.until < o.window.since || o.window.until > now || o.window.until - o.window.since > ECON_LIMITS.windowMs ||
    !Number.isSafeInteger(totalMs) || totalMs < 1 || totalMs > 120_000 || o.supervisorMs !== undefined && (!Number.isSafeInteger(o.supervisorMs) || o.supervisorMs < 1 || o.supervisorMs > 300_000) ||
    o.maxBytes !== undefined && (!Number.isSafeInteger(o.maxBytes) || o.maxBytes < 16 << 20 || o.maxBytes > 1024 ** 3) || o.build !== undefined && !/^(?:source|unknown|[a-f0-9]{7,40}(?:-dirty)?)$/.test(o.build)) throw new Error("invalid_bundle_options");
  const output = new BundleDirectory(o.output, o.maxBytes, o.maxBytes === undefined ? 0 : (8 << 20) + 4096), bundleId = randomUUID();
  const identity = { account: o.account.toLowerCase(), evmAccount: o.evmAccount.toLowerCase(), network: o.network };
  const request = { schema: "lfa-report-request.v1", bundleId, reason: "manual", requestedAt: new Date(now).toISOString(), window: o.window, ...identity,
    tool: { version: "1", build: o.build ?? "source", node: process.version }, limits: { bundleBytes: o.maxBytes ?? null, journalBytes: 64 << 20, collectorMs: totalMs, supervisorMs: o.supervisorMs ?? null, economicsRequests: ECON_LIMITS.requests, economicsResponseBytes: ECON_LIMITS.responseBudgetBytes, gapsRequests: GAP_LIMITS.requests, transactions: 500, orders: 500, gapActions: 500, logFiles: 40, logBytes: 512 << 20, logRows: 500_000 } };
  let checkpoint: Checkpoint | undefined, economicReport: Awaited<ReturnType<typeof collectRunEvidence>> | undefined, gapReport: Awaited<ReturnType<typeof collectExecutionGaps>> | undefined;
  let economics: Status = { status: "skipped", reason: "checkpoint_unavailable", elapsedMs: 0, files: [] }, gaps: Status = { ...economics, files: [] }, health: Status = { ...economics, files: [] };
  const issues: string[] = [], files: SavedFile[] = [];
  try {
    files.push(output.write("request.json", jsonBytes(request)));
    try { checkpoint = freezeInputs(o, output); files.push(...checkpoint.files); issues.push(...checkpoint.issues); }
    catch { issues.push("checkpoint_failed"); }
    if (checkpoint) {
      const c = checkpoint, context = { bundleId, checkpointSha256: c.journal.sha256, throughSeq: c.cutoff.throughSeq, inventorySha256: c.inventorySha256 };
      const check = (j: { sha256: string; throughSeq: number; episodes: readonly string[] }) => {
        if (j.sha256 !== context.checkpointSha256 || j.throughSeq !== context.throughSeq || JSON.stringify(j.episodes) !== JSON.stringify(c.inventory.scope.episodes)) throw new Error("collector_checkpoint_mismatch");
      };
      let start = performance.now();
      try {
        const snapshot = await runSnapshot(c.journalPath, { since: o.window.since, until: o.window.until, inventory: c.inventory.scope }, { ...identity, now });
        check(snapshot);
        const report = await collectRunEvidence(snapshot, sources.economics, { ...identity, now, totalMs }); check(report.journal);
        if (sources.wallet && identity.network === "mainnet" && identity.account === identity.evmAccount) {
          // Preserve the full configured gap-collector allowance and time to seal after this optional supplement.
          const remaining = Math.floor((o.supervisorMs ?? 300_000) - (performance.now() - started) - totalMs - 15_000);
          if (remaining > 0) try {
            const samples = decodeTelemetry(c.logs.flatMap(f => f.rows)).rows.flatMap(r => sampleOf(r) ?? []);
            report.walletAccounting = await collectWalletAccounting(report, samples, bridgesOf(c.journal.rows, o.window), sources.wallet,
              AbortSignal.timeout(Math.min(totalMs, remaining, 40_000)));
          } catch { issues.push("wallet_accounting_failed"); } else issues.push("wallet_accounting_deadline");
        }
        const saved = output.write("run-evidence.json", jsonBytes({ ...report, bundle: context }), ECON_LIMITS.reportBytes);
        economicReport = report; files.push(saved);
        economics = { status: report.summary.unresolved || report.summary.budgetExhausted ? "partial" : "complete", ...(report.summary.unresolved || report.summary.budgetExhausted ? { reason: report.summary.budgetExhausted ? "collection_budget_exhausted" : "evidence_unresolved" } : {}), elapsedMs: performance.now() - start, requests: report.summary.readCalls, decodedResponseBytes: report.summary.decodedResponseBytes, files: [saved] };
      } catch { economics = { status: "failed", reason: "economics_collection_failed", elapsedMs: performance.now() - start, files: [] }; }
      start = performance.now();
      try {
        const snapshot = journalSnapshot(c.journalPath, { episodes: c.inventory.scope.episodes });
        check({ ...snapshot, episodes: snapshot.episodes.map(x => x.state.id) });
        const selected = await candidates(snapshot, identity);
        const cachedActions = readGapCache(o.gapCache, o.gapCacheSha256, c.journalPath, snapshot, selected, identity, now);
        const cached = cachedActions.size ? { sha256: o.gapCacheSha256!, actions: cachedActions } : undefined;
        const report = await collectExecutionGaps(snapshot, selected, sources.gaps, { ...identity, now, totalMs, cached, agreesWithEconomics: economicReport && economicAgreement(economicReport) }); check(report.journal);
        const bytes = jsonBytes({ ...report, bundle: context }), markdown = Buffer.from(reportMarkdown(report));
        if (bytes.length + markdown.length > GAP_LIMITS.reportBytes) throw new Error("gap_output_limit");
        const saved = output.write("execution-gaps.json", bytes, GAP_LIMITS.reportBytes);
        const md = output.write("execution-gaps.md", markdown, GAP_LIMITS.reportBytes);
        gapReport = report; files.push(saved, md);
        gaps = { status: report.summary.unresolvedActions || report.summary.budgetExhausted ? "partial" : "complete", ...(report.summary.unresolvedActions || report.summary.budgetExhausted ? { reason: report.summary.budgetExhausted ? "collection_budget_exhausted" : "evidence_unresolved" } : {}), elapsedMs: performance.now() - start, requests: report.summary.requests, files: [saved, md] };
      } catch { gaps = { status: "failed", reason: "gap_collection_failed", elapsedMs: performance.now() - start, files: [] }; }
      let navRecovery: NavRecoveryProof | undefined;
      // Spend only the remaining worker allowance, reserving time for the health report and durable manifest.
      const remaining = Math.floor((o.supervisorMs ?? 300_000) - (performance.now() - started) - 15_000);
      if (sources.nav && !c.cutoff.ambiguousSuffix && !c.issues.includes("journal_torn_tail") && identity.network === "mainnet" && identity.account === identity.evmAccount &&
          remaining > 0 && c.logs.some(l => l.rows.some(r => r.event === "telemetry.snapshot" &&
            (r.strategyNav as { deferred?: unknown } | undefined)?.deferred))) {
        try {
          const actions = foldJournalActions(c.journal.rows as unknown as JournalEntry[]);
          const previous = readNavHistory(o.navCache, o.navCacheSha256, identity.account);
          const history = await collectHistoricalNavCredits(actions, identity.account as Address, sources.nav,
            AbortSignal.timeout(Math.min(totalMs, remaining, 45_000)), previous);
          files.push(output.write("nav-credit-history.json", jsonBytes(history), 8 << 20));
          navRecovery = { actions, history };
        } catch { issues.push("nav_credit_recovery_unavailable"); }
      }
      start = performance.now();
      try {
        const provenance = (s: Status) => { const f = s.files[0]; return f && { sha256: f.sha256, bytes: f.bytes, basis: "file-bytes" as const }; };
        const report = buildHealthReport({ journal: c.journal, logs: c.logs, window: o.window, generatedAt: now, navRecovery, economics: economicReport, executionGaps: gapReport, evidenceProvenance: { economics: provenance(economics), executionGaps: provenance(gaps) } });
        for (const issue of [...new Set(issues)]) report.findings.push({ severity: "attention", code: `bundle_${issue}`, message: "Bundle capture is incomplete or qualified; inspect manifest.json." });
        for (const [name, s] of Object.entries({ economics, gaps })) if (s.status !== "complete") report.findings.push({ severity: "attention", code: `bundle_${name}_${s.status}`, message: "Required evidence collection is incomplete; inspect manifest.json." });
        if (report.findings.some(f => f.severity === "attention")) report.summary.verdict = "attention";
        const bytes = jsonBytes({ ...report, bundle: context }), markdown = Buffer.from(healthMarkdown(report));
        if (bytes.length + markdown.length > 64 << 20) throw new Error("health_output_limit");
        const saved = output.write("health-report.json", bytes);
        const md = output.write("health-report.md", markdown);
        files.push(saved, md); health = { status: report.summary.verdict === "attention" ? "partial" : "complete", elapsedMs: performance.now() - start, files: [saved, md] };
      } catch { health = { status: "failed", reason: "health_generation_failed", elapsedMs: performance.now() - start, files: [] }; }
    }
    const collectors = { economics, gaps, health };
    const outcome = !checkpoint || health.status === "failed" ? "error" : issues.length || Object.values(collectors).some(s => s.status !== "complete") ? "attention" : "complete";
    const manifest = { ...request, schema: "lfa-report-bundle.v1", schemaVersion: 1, completedAt: new Date().toISOString(), outcome, qualification: "generation-only; not a funded-stage qualification", issues: [...new Set(issues)],
      checkpoint: checkpoint && { sha256: checkpoint.journal.sha256, ...checkpoint.cutoff, inventorySha256: checkpoint.inventorySha256, episodes: checkpoint.inventory.scope.episodes, bridges: checkpoint.inventory.scope.bridges }, collectors, files };
    // Manifest + marker are the final durable publications. Without a valid marker this directory is incomplete.
    const saved = output.write("manifest.json", jsonBytes(manifest));
    output.write("complete.json", jsonBytes({ schema: "lfa-report-completion.v1", bundleId, manifestSha256: saved.sha256, outcome }));
    return { bundleId, outcome, manifestSha256: saved.sha256, output: o.output };
  } finally { output.close(); }
}
