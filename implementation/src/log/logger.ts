import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;
export type Logger = ReturnType<typeof createLogger>;

/** JSON.stringify that writes bigint as a decimal string and Error as {name, message}. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Error) return { name: v.name, message: v.message };
    return v;
  });
}

/**
 * Structured logger: one JSON object per line on stdout, also appended to <dir>/<UTC date>.ndjson
 * when a directory is given.
 */
export function createLogger(opts: { dir?: string; level?: Level; stdout?: boolean } = {}) {
  const min = ORDER[opts.level ?? "info"];
  if (opts.dir) mkdirSync(opts.dir, { recursive: true });

  const write = (level: Level) => (event: string, fields: Fields = {}) => {
    if (ORDER[level] < min) return;
    const ts = new Date().toISOString();
    const line = `${toJson({ ts, level, event, ...fields })}\n`;
    if (opts.stdout !== false) process.stdout.write(line);
    if (opts.dir) appendFileSync(join(opts.dir, `${ts.slice(0, 10)}.ndjson`), line);
  };

  return { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error") };
}
