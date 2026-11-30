import { ARRIVAL_CASH_KIND, validArrivalCashRecord } from "../engine/arrival-cash-record.ts";
import { auditEvidenceCoverage } from "../health-report/evidence-coverage.ts";
import { readLines, timestamp, type InputFile, type Window } from "../health-report/model.ts";
import { boundedRows, capture, jsonBytes, logFiles, sha256, type BundleDirectory, type Captured, type SavedFile } from "./files.ts";
import { join } from "node:path";

export interface Checkpoint {
  journal: InputFile; logs: InputFile[]; journalPath: string;
  inventory: ReturnType<typeof auditEvidenceCoverage>; inventorySha256: string;
  files: (SavedFile & { source?: Captured["source"] })[];
  cutoff: { throughSeq: number; excludedRows: number; excludedBytes: number; clockRegressions: number; ambiguousSuffix: boolean };
  issues: string[];
}
export function freezeInputs(o: { journal: string; logs: string; window: Window; account: string; network: string }, dir: BundleDirectory): Checkpoint {
  const files: Checkpoint["files"] = [], issues: string[] = [];
  const raw = capture(o.journal, 64 << 20); let end = 0, seq = 0, selectedEnd = 0, selectedSeq = 0, stopped = false, regressions = 0, lastAt = 0, ambiguous = false;
  const metadataIds = new Set<string>();
  while (end < raw.bytes.length) {
    if (seq >= 500_000) throw new Error("journal_row_limit");
    const next = raw.bytes.indexOf(10, end) + 1;
    const r = JSON.parse(raw.bytes.subarray(end, next - 1).toString("utf8"));
    const at = timestamp(r.at);
    if (r.seq !== ++seq || at === undefined || !/^[A-Za-z0-9_.:-]{1,180}$/.test(r.id) || !["episode", "bridge", "hlIdentity", "hlKeyIdentity", "engineFailure", "bridge-command", "startup", "threshold-sequence", ARRIVAL_CASH_KIND].includes(r.kind) || typeof r.step !== "string" || !r.data || typeof r.data !== "object" || Array.isArray(r.data)) throw new Error("invalid_checkpoint_journal");
    if (r.kind === ARRIVAL_CASH_KIND) {
      if (!validArrivalCashRecord(r) || metadataIds.has(r.id)) throw new Error("invalid_arrival_cash_record");
      metadataIds.add(r.id);
    }
    if (r.kind === "hlIdentity" || r.kind === "hlKeyIdentity") {
      const d = r.data;
      if (r.final !== true || r.step !== "bound" || d.version !== 1 || d.network !== o.network || typeof d.account !== "string" || d.account.toLowerCase() !== o.account.toLowerCase() || !/^0x[a-f0-9]{40}$/i.test(d.signer) || metadataIds.has(r.id) ||
        (r.kind === "hlIdentity" ? r.id !== "hl-identity-v1" : !/^[a-f0-9]{64}$/.test(d.keyDigest) || r.id !== `hl-key-v1-${d.keyDigest}`)) throw new Error("invalid_identity_metadata");
      metadataIds.add(r.id);
    }
    // Keep orchestration/control history verbatim. Its economic completeness is not established by this inventory.
    if (at >= o.window.since && at <= o.window.until &&
        ["engineFailure", "bridge-command", "startup", "threshold-sequence"].includes(r.kind) &&
        !issues.includes("journal_control_history_unclassified")) issues.push("journal_control_history_unclassified");
    if (at < lastAt) regressions++; lastAt = at;
    if (at > o.window.until) stopped = true;
    else if (stopped) ambiguous = true;
    if (!stopped) { selectedEnd = next; selectedSeq = seq; }
    end = next;
  }
  const checkpoint = raw.bytes.subarray(0, selectedEnd);
  files.push({ ...dir.write("journal.ndjson", checkpoint), source: raw.source });
  if (raw.source.tornTailBytes) issues.push("journal_torn_tail");
  if (regressions) issues.push("journal_clock_regression");
  if (stopped) issues.push("journal_suffix_excluded");
  const journalPath = join(dir.path, "journal.ndjson"), journal = readLines(journalPath);
  const inventory = auditEvidenceCoverage(journal.rows, o.window);
  if (inventory.scope.episodes.length > 500 || inventory.scope.bridges.length > 500) throw new Error("inventory_limit");
  const inventoryBytes = jsonBytes(inventory), inventorySha256 = sha256(inventoryBytes);
  files.push(dir.write("inventory.json", inventoryBytes, 8 << 20));
  const logs: InputFile[] = []; let logBytes = 0, logRows = 0;
  try {
    for (const [i, path] of logFiles(o.logs).entries()) {
      const captured = capture(path, 128 << 20); logBytes += captured.source.observedBytes;
      if (logBytes > 512 * 1024 * 1024) throw new Error("log_limit");
      const rows = boundedRows(captured.bytes, 500_000 - logRows);
      const file = dir.write(`telemetry-${i}.ndjson`, captured.bytes, 128 << 20);
      files.push({ ...file, source: captured.source });
      const input: InputFile = { sha256: file.sha256, bytes: captured.bytes.length, completeBytes: captured.bytes.length, tornTailBytes: 0, rows }; logRows += rows.length;
      logs.push(input);
      if (!issues.includes("unjournaled_executor_setup") && rows.some(r => {
        const at = timestamp(r.ts);
        return r.event === "funded.executor_setup" && at !== undefined && at >= o.window.since && at <= o.window.until;
      })) issues.push("unjournaled_executor_setup");
      if (captured.source.tornTailBytes) issues.push("telemetry_torn_tail");
    }
  } catch { issues.push("telemetry_capture_failed"); }
  return { journal, journalPath, logs, inventory, inventorySha256, files,
    cutoff: { throughSeq: selectedSeq, excludedRows: seq - selectedSeq, excludedBytes: raw.bytes.length - checkpoint.length, clockRegressions: regressions, ambiguousSuffix: ambiguous }, issues };
}
