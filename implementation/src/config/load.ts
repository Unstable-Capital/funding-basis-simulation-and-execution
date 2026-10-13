import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { configSchema, envSchema, type Config, type Env, type MarketConfig } from "./schema.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep-merge plain objects; arrays and scalars in `override` replace those in `base`. */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isObject(base) || !isObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = k in base ? deepMerge(base[k], v) : v;
  return out;
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
}

export function parseConfig(raw: unknown): Config {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid config:\n${formatIssues(parsed.error)}`);
  return parsed.data;
}

export function parseEnv(raw: NodeJS.ProcessEnv): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid environment:\n${formatIssues(parsed.error)}`);
  return parsed.data;
}

/**
 * Load config/default.json, overlaid by config/local.json when present, and the environment
 * (from .env when present; variables already set in the shell win).
 */
export function loadConfig(root = ROOT): { config: Config; env: Env } {
  const envFile = join(root, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  let raw = readJson(join(root, "config/default.json"));
  const local = join(root, "config/local.json");
  if (existsSync(local)) raw = deepMerge(raw, readJson(local));

  return { config: parseConfig(raw), env: parseEnv(process.env) };
}

/** The lending market to trade. Placeholder for market selection: returns the configured default. */
export function selectMarket(config: Config): { key: string; market: MarketConfig } {
  const key = config.strategy.market;
  const market = config.markets[key];
  if (!market) throw new Error(`unknown market "${key}"`);
  return { key, market };
}

export function resolvePath(path: string, root = ROOT): string {
  return resolve(root, path);
}
