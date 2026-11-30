/** Integrity check, not a proof of truthful providers, finality or safe trading. */
import { foldJournalActions, type JournalEntry } from "../state/journal.ts";
import { parseNavHistory } from "../engine/nav-credit-history.ts";
import type { NavRecoveryProof } from "../health-report/nav-recovery.ts";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { boundedRows, capture, jsonBytes, sha256, type SavedFile } from "./files.ts";
import { auditEvidenceCoverage } from "../health-report/evidence-coverage.ts";
import { buildHealthReport } from "../health-report/report.ts";
import type { InputFile } from "../health-report/model.ts";
export function verifyBundle(path: string) {
  const check = (v: unknown) => { if (!v) throw new Error("incomplete_or_changed_bundle"); };
  const exact = (name: string, max: number) => { const c = capture(join(path, name), max); check(c.source.tornTailBytes === 0); return c.bytes; };
  const markerBytes = exact("complete.json", 4096);
  const manifestBytes = exact("manifest.json", 8 << 20);
  const marker = JSON.parse(markerBytes.toString()), manifest = JSON.parse(manifestBytes.toString());
  check(marker.schema === "lfa-report-completion.v1" && manifest.schema === "lfa-report-bundle.v1" && marker.manifestSha256 === sha256(manifestBytes) && marker.bundleId === manifest.bundleId && marker.outcome === manifest.outcome);
  check(["complete", "attention", "error"].includes(manifest.outcome) && Array.isArray(manifest.files) && manifest.files.length <= 50);
  const files = new Map<string, SavedFile>(), contents = new Map<string, Buffer>();
  let logBytes = 0, logCount = 0, gapBytes = 0, healthBytes = 0;
  for (const file of manifest.files) {
    check(typeof file.name === "string" && /^(?:request\.json|inventory\.json|journal\.ndjson|telemetry-\d{1,2}\.ndjson|nav-credit-history\.json|run-evidence\.json|execution-gaps\.(?:json|md)|health-report\.(?:json|md))$/.test(file.name) && !files.has(file.name) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= 128 << 20 && /^[a-f0-9]{64}$/.test(file.sha256));
    if (file.name.startsWith("telemetry-")) { logBytes += file.bytes; logCount++; check(logBytes <= 512 << 20 && logCount <= 40); }
    else if (file.name.startsWith("health-report.")) { healthBytes += file.bytes; check(healthBytes <= 64 << 20); }
    else if (file.name.startsWith("execution-gaps.")) { gapBytes += file.bytes; check(gapBytes <= 8 << 20); }
    else check(file.bytes <= (file.name === "journal.ndjson" ? 64 << 20 : file.name === "request.json" ? 64 << 10 : 8 << 20));
    const captured = capture(join(path, file.name), 128 << 20);
    check(captured.source.tornTailBytes === 0 && captured.bytes.length === file.bytes && sha256(captured.bytes) === file.sha256);
    files.set(file.name, file);
    contents.set(file.name, captured.bytes);
  }
  check(files.has("request.json"));
  const parsed = (name: string) => JSON.parse(contents.get(name)!.toString());
  const request = parsed("request.json");
  check(request.schema === "lfa-report-request.v1" && /^[a-f0-9-]{36}$/.test(request.bundleId));
  for (const key of ["bundleId", "reason", "requestedAt", "window", "account", "evmAccount", "network", "tool", "limits"]) check(isDeepStrictEqual(request[key], manifest[key]));
  check([manifest.account, manifest.evmAccount].every(x => typeof x === "string" && /^0x[a-f0-9]{40}$/.test(x)) && ["mainnet", "testnet"].includes(manifest.network));
  check(Array.isArray(manifest.issues) && manifest.issues.every((s: unknown) => typeof s === "string" && /^[a-z_]{1,80}$/.test(s)));
  const reports: Record<string, any> = {};
  if (manifest.checkpoint) {
    check(files.get("journal.ndjson")?.sha256 === manifest.checkpoint.sha256 && files.get("inventory.json")?.sha256 === manifest.checkpoint.inventorySha256);
    for (const name of ["run-evidence.json", "execution-gaps.json", "health-report.json"]) if (files.has(name)) {
      const report = parsed(name); reports[name] = report;
      check(report.bundle?.bundleId === manifest.bundleId && report.bundle.checkpointSha256 === manifest.checkpoint.sha256 && report.bundle.throughSeq === manifest.checkpoint.throughSeq && report.bundle.inventorySha256 === manifest.checkpoint.inventorySha256);
      if (name !== "health-report.json") {
        check(report.schemaVersion === 1 && report.journal?.sha256 === manifest.checkpoint.sha256 && report.journal.throughSeq === manifest.checkpoint.throughSeq && isDeepStrictEqual(report.journal.episodes, manifest.checkpoint.episodes));
        for (const key of ["account", "evmAccount", "network"]) check(report[key] === manifest[key]);
        if (name === "run-evidence.json") check(isDeepStrictEqual(report.journal.window, { startTime: manifest.window.since, endTime: manifest.window.until }));
      } else check(report.schemaVersion === 1 && isDeepStrictEqual(report.window, { since: new Date(manifest.window.since).toISOString(), until: new Date(manifest.window.until).toISOString() }) && report.provenance?.journal?.sha256 === manifest.checkpoint.sha256);
    }
  } else check(manifest.outcome === "error");
  const expected = { economics: ["run-evidence.json"], gaps: ["execution-gaps.json", "execution-gaps.md"], health: ["health-report.json", "health-report.md"] };
  for (const key of ["economics", "gaps", "health"] as const) {
    const c = manifest.collectors?.[key]; check(c && ["complete", "partial", "failed", "skipped"].includes(c.status) && Array.isArray(c.files));
    for (const f of c.files) check(files.get(f.name)?.sha256 === f.sha256 && files.get(f.name)?.bytes === f.bytes);
    if (c.status === "complete" || c.status === "partial") {
      check(isDeepStrictEqual(c.files.map((f: SavedFile) => f.name).sort(), [...expected[key]].sort()));
      const report = reports[expected[key][0]!]; check(report?.summary);
      const partial = key === "health" ? report.summary.verdict === "attention" : key === "economics" ? report.summary.unresolved > 0 || report.summary.budgetExhausted : report.summary.unresolvedActions > 0 || report.summary.budgetExhausted;
      check(c.status === (partial ? "partial" : "complete"));
    } else check(c.files.length === 0 && expected[key].every(name => !files.has(name)));
    if (manifest.outcome === "complete") check(c.status === "complete");
  }
  if (manifest.checkpoint) {
    const input = (name: string, maxRows = 500_000): InputFile => {
      const bytes = contents.get(name)!;
      return { sha256: sha256(bytes), bytes: bytes.length, completeBytes: bytes.length, tornTailBytes: 0, rows: boundedRows(bytes, maxRows) };
    };
    const journal = input("journal.ndjson"), inventory = auditEvidenceCoverage(journal.rows, manifest.window);
    check(journal.rows.length === manifest.checkpoint.throughSeq && sha256(jsonBytes(inventory)) === manifest.checkpoint.inventorySha256 && isDeepStrictEqual(inventory.scope.episodes, manifest.checkpoint.episodes) && isDeepStrictEqual(inventory.scope.bridges, manifest.checkpoint.bridges));
    if (reports["health-report.json"]) {
      let remaining = 500_000;
      const logs = [...files.keys()].filter(n => n.startsWith("telemetry-")).map(name => { const result = input(name, remaining); remaining -= result.rows.length; return result; });
      let navRecovery: NavRecoveryProof | undefined;
      if (files.has("nav-credit-history.json")) {
        const history = parseNavHistory(parsed("nav-credit-history.json"), manifest.account);
        check(history && !manifest.checkpoint.ambiguousSuffix && !manifest.issues.includes("journal_torn_tail") && manifest.network === "mainnet" && manifest.account === manifest.evmAccount && history.throughSeq === manifest.checkpoint.throughSeq);
        navRecovery = { history: history!, actions: foldJournalActions(journal.rows as unknown as JournalEntry[]) };
      }
      const replay = buildHealthReport({ journal, logs, navRecovery, window: manifest.window, economics: reports["run-evidence.json"], executionGaps: reports["execution-gaps.json"] });
      if (reports["run-evidence.json"]?.walletAccounting !== undefined || reports["health-report.json"].walletAccounting !== undefined) {
        const published = reports["health-report.json"];
        check(isDeepStrictEqual(replay.walletAccounting, published.walletAccounting));
        // A contradictory supplement is retained as dated source evidence. The health projection must decline it
        // and report the same attention finding on replay. Other valid receipt and fill economics remain usable.
        if (!replay.walletAccounting) {
          check(reports["run-evidence.json"]?.walletAccounting !== undefined &&
            replay.findings.some(f => f.code === "wallet_accounting_partial" && f.severity === "attention") &&
            published.findings?.some((f: { code?: string; severity?: string }) => f.code === "wallet_accounting_partial" && f.severity === "attention"));
        }
        // JSON omits optional undefined fields retained in the in-memory projection.
        check(isDeepStrictEqual(JSON.parse(JSON.stringify(replay.receiptCosts)), reports["health-report.json"].receiptCosts));
      }
      const diagnostics = reports["health-report.json"].observationDiagnostics;
      if (diagnostics !== undefined) check(isDeepStrictEqual(diagnostics, replay.observationDiagnostics));
      const supplemental = reports["health-report.json"].strategyNav?.supplemental;
      if (supplemental !== undefined || navRecovery) check(isDeepStrictEqual(supplemental, replay.strategyNav.supplemental));
      if (replay.summary.verdict === "attention" || manifest.issues.length || manifest.collectors.economics.status !== "complete" || manifest.collectors.gaps.status !== "complete") check(manifest.collectors.health.status === "partial");
    }
  }
  const expectedOutcome = !manifest.checkpoint || manifest.collectors.health.status === "failed" ? "error" : manifest.issues.length || Object.values(manifest.collectors).some((c: any) => c.status !== "complete") ? "attention" : "complete";
  check(manifest.outcome === expectedOutcome);
  return { bundleId: String(manifest.bundleId), outcome: manifest.outcome as "complete" | "attention" | "error", manifestSha256: marker.manifestSha256 as string };
}
