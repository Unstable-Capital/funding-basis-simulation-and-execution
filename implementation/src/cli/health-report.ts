/** Offline only: never loads .env, creates a wallet, takes the writer lock, or queries a venue. */
import { parseArgs } from "node:util";
import { readLines, timestamp } from "../health-report/model.ts";
import { buildHealthReport } from "../health-report/report.ts";
import { readEvidence, readLogDirectory, writeHealthReport } from "../health-report/io.ts";

function main() {
  const { values: v } = parseArgs({ options: { journal: { type: "string" }, "logs-dir": { type: "string" }, since: { type: "string" }, until: { type: "string" }, "execution-gaps": { type: "string" }, economics: { type: "string" }, output: { type: "string" }, "max-sample-gap-seconds": { type: "string" } }, strict: true, allowPositionals: false });
  const since = timestamp(v.since), until = timestamp(v.until);
  if (!v.journal || !v.output || since === undefined || until === undefined || since > until) throw new Error("journal_output_and_explicit_utc_window_required");
  const maxSampleGapMs = v["max-sample-gap-seconds"] === undefined ? 60_000 : Number(v["max-sample-gap-seconds"]) * 1000;
  const gaps = v["execution-gaps"] ? readEvidence(v["execution-gaps"]) : undefined;
  const economics = v.economics ? readEvidence(v.economics) : undefined;
  const report = buildHealthReport({ journal: readLines(v.journal), logs: v["logs-dir"] ? readLogDirectory(v["logs-dir"]) : [], window: { since, until }, maxSampleGapMs,
    executionGaps: gaps?.value, economics: economics?.value, evidenceProvenance: { executionGaps: gaps?.provenance, economics: economics?.provenance } });
  const saved = writeHealthReport(v.output, report);
  console.log(`Health report: ${report.summary.verdict}; ${report.summary.episodes} episodes, ${report.summary.failureEvents} failures, ${report.summary.unresolvedKeys} unresolved keys.\nJSON: ${saved.json}\nMarkdown: ${saved.markdown}`);
  if (report.findings.some(f => f.severity === "attention")) process.exitCode = 2;
}
try { main(); } catch { console.error("health-report: could not complete. Supply readable journal/log/evidence files, an explicit UTC time window, and a new absolute output directory. No action was submitted."); process.exitCode = 1; }
