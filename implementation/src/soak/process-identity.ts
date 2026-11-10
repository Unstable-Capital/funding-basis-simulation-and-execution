/** Current Linux process identity only. Not a lock, a stale-owner reclaimer or a submission permit. */
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, readlinkSync, readSync } from "node:fs";
import { boundedCanonicalJson } from "./contracts.ts";
import type { ProcessIdentity } from "./types.ts";

const processRunId = randomUUID();
let captured: ProcessIdentity | undefined;
const fail = (): never => { throw new Error("soak ownership: current-process-identity-unverified"); };

function smallKernelFile(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(4097), size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size === 0 || size > 4096) return fail();
    return buffer.subarray(0, size).toString("utf8");
  } catch { return fail(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function startOf(stat: string, pid: number): string {
  // comm may contain spaces and parentheses. Field 3 starts after its final ')'; field 22 is index 19 there.
  const end = stat.lastIndexOf(")"), fields = stat.slice(end + 1).trim().split(/\s+/);
  const start = fields[19];
  if (!stat.startsWith(`${pid} (`) || end < 0 || !start || !/^(0|[1-9][0-9]*)$/.test(start)) return fail();
  return start;
}

function kernelIdentity(): ProcessIdentity {
  if (process.platform !== "linux") return fail();
  const pid = process.pid;
  // A foreign proc mount can use different PID numbers; never mistake its numeric entry for this process.
  try { if (readlinkSync("/proc/self") !== String(pid)) return fail(); } catch { return fail(); }
  const startIdentity = startOf(smallKernelFile(`/proc/${pid}/stat`), pid);
  if (startOf(smallKernelFile("/proc/self/stat"), pid) !== startIdentity) return fail();
  const bootId = smallKernelFile("/proc/sys/kernel/random/boot_id").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(bootId)) return fail();
  return { pid, startIdentity, bootId, processRunId };
}

/** Token is application-local evidence, not a kernel-readable attribute or a secret credential. */
export function currentProcessIdentity(): ProcessIdentity {
  const actual = kernelIdentity();
  if (captured && boundedCanonicalJson(actual) !== boundedCanonicalJson(captured)) return fail();
  captured ??= actual;
  return { ...captured };
}

/** Every call rereads the current kernel identity; callers must separately verify held journal/ledger/store locks. */
export function assertCurrentProcessIdentity(expected: ProcessIdentity): void {
  let detached: string;
  try { detached = boundedCanonicalJson(expected); } catch { return fail(); }
  if (detached !== boundedCanonicalJson(currentProcessIdentity())) fail();
}
