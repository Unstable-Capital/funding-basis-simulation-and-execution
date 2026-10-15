/**
 * One exclusive lock on the shared venues: every worktree's testnet and mainnet suites trade the same Hyperliquid
 * testnet account and the same live wallet, so two suites at once would trade each other's positions and race for
 * each other's nonces. A suite takes it in before() and releases it in after(); a second suite waits for it.
 *
 * A kernel lock: a child util-linux `flock` holds ~/.lfa/venue.lock for as long as its stdin stays open. Releasing
 * closes stdin, and so does this process's death, SIGKILL included, so a lock is never stale and never taken over.
 * The file (never removed) names the holder for waiters.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VENUE_LOCK_PATH = join(homedir(), ".lfa", "venue.lock");

export interface VenueLock {
  readonly path: string;
  /** Let go of the lock; resolves once it is free. Idempotent; this process's exit releases it too. */
  release(): Promise<void>;
}

export interface VenueLockOptions {
  path?: string;
  /** Who holds it, shown to waiters: the test file by default. */
  label?: string;
  /** How long to wait for another holder (default 45 min: a testnet bridge suite runs up to ~30 min). */
  timeoutMs?: number;
  log?: (line: string) => void;
}

export function acquireVenueLock({
  path = VENUE_LOCK_PATH,
  label = process.argv[1] ?? "unknown",
  timeoutMs = 45 * 60_000,
  log = (line) => console.log(line),
}: VenueLockOptions = {}): Promise<VenueLock> {
  mkdirSync(dirname(path), { recursive: true });
  const holder = () => {
    try {
      return readFileSync(path, "utf8").trim() || "another process";
    } catch {
      return "another process";
    }
  };
  // The shell says "locked" once flock holds the lock, then waits for stdin to close.
  const child = spawn("flock", ["--exclusive", "--wait", String(timeoutMs / 1000), path, "-c", "echo locked; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  return new Promise<VenueLock>((resolve, reject) => {
    const waiting = setTimeout(() => log(`  waiting for the venue lock ${path}, held by ${holder()}`), 500);
    child.once("error", (err) => {
      clearTimeout(waiting);
      reject(err);
    });
    child.once("exit", (code) => {
      // Once held, this only follows release().
      clearTimeout(waiting);
      reject(new Error(code === 1 && !stderr ? `venue lock ${path} is held by ${holder()}; gave up after ${Math.round(timeoutMs / 1000)} s` : `flock on ${path} exited with ${code}: ${stderr.trim()}`));
    });
    child.stdout.once("data", () => {
      clearTimeout(waiting);
      writeFileSync(path, `pid ${process.pid} (${label}) since ${new Date().toISOString()}\n`);
      // Held: the lock must not keep this process alive, and its exit, however it comes, frees the lock.
      for (const handle of [child, child.stdin, child.stdout, child.stderr]) (handle as { unref?: () => void }).unref?.();
      let released: Promise<void> | undefined;
      resolve({
        path,
        release: () =>
          (released ??= (async () => {
            writeFileSync(path, ""); // while still held, so it never blanks the next holder's name
            child.ref(); // keeps this process up until the lock is free
            child.stdin.end();
            await exited;
          })()),
      });
    });
  });
}
