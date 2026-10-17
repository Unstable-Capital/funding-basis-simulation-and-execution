import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Write `text` to `path` atomically: its directory made, a temp file beside it (`<path>.<pid>.tmp`) written (fsynced
 * first with `fsync`: a crash between the write and the rename then loses nothing), then renamed over it. A reader
 * never sees half of it.
 */
export function writeAtomic(path: string, text: string, o: { fsync?: boolean } = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    if (o.fsync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
