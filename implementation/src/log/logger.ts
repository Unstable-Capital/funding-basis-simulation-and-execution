import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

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
 * when a directory is given. Never throws on a failed file write.
 */
export function createLogger(opts: { dir?: string; stdout?: boolean } = {}) {
  if (opts.dir) mkdirSync(opts.dir, { recursive: true });

  const write = (level: "info" | "warn" | "error") => (event: string, fields: Fields = {}) => {
    const ts = new Date().toISOString();
    const line = `${toJson({ ts, level, event, ...fields })}\n`;
    if (opts.stdout !== false) process.stdout.write(line);
    if (!opts.dir) return;
    // A failed write (e.g. a full disk) goes to stderr instead of throwing: logging must not stop the caller.
    try {
      appendFileSync(join(opts.dir, `${ts.slice(0, 10)}.ndjson`), line);
    } catch (err) {
      process.stderr.write(`log write failed (${(err as Error).message}): ${line}`);
    }
  };

  return { info: write("info"), warn: write("warn"), error: write("error") };
}
