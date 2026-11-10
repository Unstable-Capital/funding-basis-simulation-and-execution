import { constants, closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { createHash } from "node:crypto";
import { LIMITS, readLines } from "./model.ts";
import { healthMarkdown, type HealthReport } from "./report.ts";

export function readLogDirectory(path: string) {
  const files = readdirSync(path).filter(x => /^\d{4}-\d\d-\d\d\.ndjson$/.test(x)).sort();
  if (files.length > LIMITS.logFiles) throw new Error("too_many_log_files_select_a_smaller_directory");
  let size = 0;
  return files.map(f => { const full = join(path, f); size += statSync(full).size; if (size > LIMITS.totalBytes) throw new Error("logs_too_large"); return readLines(full); });
}
export function readEvidence(path: string) {
  if (statSync(path).size > LIMITS.inputBytes) throw new Error("evidence_too_large");
  const bytes = readFileSync(path);
  if (bytes.length > LIMITS.inputBytes) throw new Error("evidence_too_large");
  return { value: JSON.parse(bytes.toString("utf8")) as unknown, provenance: { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, basis: "file-bytes" as const } };
}

/** Exclusive private outputs: source journals and prior reports cannot be overwritten. */
export function writeHealthReport(output: string, report: HealthReport) {
  if (!isAbsolute(output)) throw new Error("absolute_new_output_directory_required");
  const dir = resolve(output), json = JSON.stringify(report, null, 2) + "\n", markdown = healthMarkdown(report);
  if (Buffer.byteLength(json) + Buffer.byteLength(markdown) > LIMITS.outputBytes) throw new Error("report_too_large_select_shorter_window");
  for (let p = dirname(dir);;) {
    const s = lstatSync(p);
    if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("unsafe_output_parent");
    if (p === parse(p).root) break;
    p = dirname(p);
  }
  mkdirSync(dir, { mode: 0o700 });
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fchmodSync(fd, 0o700);
    const write = (name: string, body: string) => {
      const path = join(dir, name), file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(file, 0o600); writeFileSync(file, body); fsyncSync(file); } finally { closeSync(file); }
      return path;
    };
    const saved = { json: write("health-report.json", json), markdown: write("health-report.md", markdown) };
    fsyncSync(fd); return saved;
  } finally { closeSync(fd); }
}
