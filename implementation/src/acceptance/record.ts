/**
 * The run's records (SERVICE-PLAN P8a1 step 7): one JSON file per stage, logs/acceptance-<ts>/Lk.json, with its
 * preconditions, phases (trigger, overlay and its config hash, drill, the plan predicted and checked, the outcome,
 * restarts), assertions, attempts, latencies, transfers, fees and spend, prices (journaled, before, after, ΔP), the
 * unhedged windows and the swaps; and run.json, the run's summary. Written as each stage ends, so a reviewer reads a
 * stage's report before the next is run (`--only`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toJson } from "../log/logger.ts";

/** logs/acceptance-<ts> under `logsDir` (`label`: e.g. "rehearsal", kept apart from the live run's). */
export function recordDir(logsDir: string, at: number, label?: string): string {
  const ts = new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  return join(logsDir, `acceptance-${ts}${label ? `-${label}` : ""}`);
}

/** Write `<dir>/<name>.json` (bigints as decimal strings); returns its path. */
export function writeRecord(dir: string, name: string, record: unknown): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(JSON.parse(toJson(record)), null, 2)}\n`);
  return path;
}
