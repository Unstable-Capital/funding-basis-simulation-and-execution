/**
 * Where the strategy's files live: the data directory (config/local.json, .env, state/, logs/) and the binding of
 * each strategy wallet to one of them. Node built-ins only, so that the swap-service binary bundles no config schema.
 */
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The implementation directory, found from this file's place in the source tree (src/config/data-dir.ts) when
 * running from source; "" in a bundled binary, which has no source tree (scripts/build.mjs defines import.meta.url
 * away).
 */
const sourceUrl: string | undefined = import.meta.url;
export const ROOT = sourceUrl ? resolve(dirname(fileURLToPath(sourceUrl)), "../..") : "";

/** An XDG base directory: `$name` when absolute (the spec says to ignore a relative one), else ~/`fallback`. */
const xdgDir = (env: NodeJS.ProcessEnv, name: string, fallback: string) => {
  const value = env[name];
  return value && isAbsolute(value) ? value : join(homedir(), fallback);
};

/**
 * The data directory: config/local.json, .env, and the relative paths of config.paths (state/, logs/). In order:
 * `--data-dir` (see takeDataDirFlag) or LFA_DATA_DIR, which must be absolute (systemd expands no ~ in an
 * EnvironmentFile, and a relative path would follow the working directory); from source (`root`), the
 * implementation directory (today's layout: nothing moves); in a binary, $XDG_DATA_HOME/lfa (~/.local/share/lfa).
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env, root = ROOT): string {
  const set = env.LFA_DATA_DIR;
  if (set) {
    if (!isAbsolute(set)) throw new Error(`LFA_DATA_DIR must be an absolute path, not "${set}" (nothing expands ~ or $HOME in it)`);
    return resolve(set);
  }
  return root || join(xdgDir(env, "XDG_DATA_HOME", ".local/share"), "lfa");
}

/** `dir` if it is an existing directory: a missing or mistyped one is refused, not created and run on empty. */
export function existingDataDir(dir: string): string {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`data directory ${dir} does not exist: create it (with its .env), or correct --data-dir / LFA_DATA_DIR`);
  return dir;
}

/**
 * Take `--data-dir <dir>` (or `--data-dir=<dir>`) out of `argv`, anywhere after the script, and set LFA_DATA_DIR to
 * it, resolved against the working directory, so that every command accepts the flag and its own option parsing
 * never sees it.
 */
export function takeDataDirFlag(argv: string[] = process.argv): void {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") return;
    if (arg !== "--data-dir" && !arg.startsWith("--data-dir=")) continue;
    const value = arg === "--data-dir" ? argv[i + 1] : arg.slice("--data-dir=".length);
    if (!value || value.startsWith("--")) throw new Error("--data-dir needs a directory");
    process.env.LFA_DATA_DIR = resolve(value);
    argv.splice(i, arg === "--data-dir" ? 2 : 1);
    i--;
  }
}

/*
 * Each strategy wallet has exactly one data directory: its state (the executor, the stage) and its journal (bridge
 * transfers in flight) are there, and another directory with the same keys knows neither, so a live run from it would
 * deploy a second executor or miss a transfer. The binding is kept outside every data directory, in
 * $XDG_STATE_HOME/lfa/<address>.json (~/.local/state/lfa), and written by the wallet's first live run.
 */
const bindingFile = (wallet: string, env: NodeJS.ProcessEnv) => join(xdgDir(env, "XDG_STATE_HOME", ".local/state"), "lfa", `${wallet}.json`);
const readBinding = (file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { dataDir: string }).dataDir : undefined);

/** The data directory `wallet` (checksummed) is bound to, when that is not `dir`. */
export function boundElsewhere(wallet: string, dir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const bound = readBinding(bindingFile(wallet, env));
  return bound !== undefined && bound !== realpathSync(dir) ? bound : undefined;
}

/**
 * Bind `wallet` (checksummed) to the existing directory `dir` for a live run: on the wallet's first, or with
 * `rebind`. Refuses any other directory than the bound one. Returns the binding file, and whether this call wrote it
 * (with the directory it replaced).
 */
export function bindWallet(wallet: string, dir: string, { rebind = false, env = process.env }: { rebind?: boolean; env?: NodeJS.ProcessEnv } = {}): { file: string; changed: boolean; previous?: string } {
  const file = bindingFile(wallet, env);
  const real = realpathSync(dir);
  const bound = readBinding(file);
  if (bound === real) return { file, changed: false };
  if (bound !== undefined && !rebind) {
    throw new Error(`strategy wallet ${wallet} belongs to the data directory ${bound} (${file}): run from there, or move its state/ here and pass --rebind`);
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ dataDir: real, boundAt: new Date().toISOString() })}\n`);
  try {
    // A first binding is linked into place, so that of two first runs at once only one binds; a rebinding replaces.
    if (bound === undefined) linkSync(tmp, file);
    else renameSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return bindWallet(wallet, dir, { env });
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
  return { file, changed: true, previous: bound };
}
