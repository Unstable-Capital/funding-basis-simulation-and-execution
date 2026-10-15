import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import DEFAULT_CONFIG from "../../config/default.json" with { type: "json" };
import { configSchema, envSchema, type ChainConfig, type Config, type Env, type MarketConfig } from "./schema.ts";

/**
 * The implementation directory, found from this file's place in the source tree (src/config/load.ts) when running
 * from source; "" in a bundled binary, which has no source tree (scripts/build.mjs defines import.meta.url away).
 */
const sourceUrl: string | undefined = import.meta.url;
export const ROOT = sourceUrl ? resolve(dirname(fileURLToPath(sourceUrl)), "../..") : "";

/**
 * The data directory: config/local.json, .env, and the relative paths of config.paths (state/, logs/). In order:
 * `--data-dir` (see takeDataDirFlag) or LFA_DATA_DIR; from source, the implementation directory (today's layout:
 * nothing moves); in a binary, $XDG_DATA_HOME/lfa (~/.local/share/lfa).
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LFA_DATA_DIR) return resolve(env.LFA_DATA_DIR);
  if (ROOT) return ROOT;
  return join(env.XDG_DATA_HOME || join(homedir(), ".local/share"), "lfa");
}

/**
 * Take `--data-dir <dir>` (or `--data-dir=<dir>`) out of `argv`, anywhere after the script, and set LFA_DATA_DIR to
 * it, so that every command accepts the flag and its own option parsing never sees it.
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

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deep-merge plain objects; arrays and scalars in `override` replace those in `base`. */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isObject(base) || !isObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = deepMerge(base[k], v);
  return out;
}

function parse<T extends z.ZodType>(schema: T, raw: unknown, what: string): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
  throw new Error(`Invalid ${what}:\n${issues.join("\n")}`);
}

export const parseConfig = (raw: unknown): Config => parse(configSchema, raw, "config");
export const parseEnv = (raw: NodeJS.ProcessEnv): Env => parse(envSchema, raw, "environment");

/**
 * Load the defaults (config/default.json, built in), overlaid by the data directory's config/local.json, then
 * $LFA_CONFIG when present, then `override`, and the environment (from the data directory's .env when present;
 * variables already set in the shell win).
 */
export function loadConfig(root = dataDir(), override?: unknown): { config: Config; env: Env } {
  const envFile = join(root, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  let raw: unknown = structuredClone(DEFAULT_CONFIG);
  const local = join(root, "config/local.json");
  if (existsSync(local)) raw = deepMerge(raw, readJson(local));
  // One more override file, e.g. for a test run: LFA_CONFIG=/path/to/override.json.
  if (process.env.LFA_CONFIG) raw = deepMerge(raw, readJson(process.env.LFA_CONFIG));
  if (override) raw = deepMerge(raw, override);

  return { config: parseConfig(raw), env: parseEnv(process.env) };
}

/** The lending market to trade and its chain. Placeholder for market selection: returns the configured default. */
export function selectMarket(config: Config): { key: string; market: MarketConfig; chain: ChainConfig } {
  const key = config.strategy.market;
  const market = config.markets[key];
  if (!market) throw new Error(`unknown market "${key}"`);
  return { key, market, chain: config.chains[market.chain]! };
}

/** The chain's RPC URLs, from the environment variable its config names; throws when it is unset. */
export function rpcUrls(env: Env, chain: ChainConfig): string[] {
  const urls = env[chain.rpcEnv];
  if (!urls?.length) throw new Error(`set ${chain.rpcEnv} to at least one RPC URL for chain ${chain.chainId}`);
  return urls;
}
