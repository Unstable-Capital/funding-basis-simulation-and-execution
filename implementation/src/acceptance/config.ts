/**
 * The configs an acceptance run acts under (SERVICE-PLAN P8a1, "Capital, config and spend"). The base is the data
 * directory's layering as loadConfig makes it (config/default.json, config/local.json, $LFA_CONFIG: for the run of
 * record config/acceptance.live.json), plus the capital profile's overrides (profiles.ts). It is kept unparsed, so
 * that a stage's overlay merges into the same JSON the daemon reads, and every stage config is parsed (and hashed)
 * the same way each time it is built:
 * - a child restarted with the same overlay gets the same configHash, so it resumes its episode;
 * - the daemon's config (the base, no overlay) has another hash, so an episode a dead parent left is aborted to local.
 * Overlays exist only here (a supervised child's `--overlay <file>`, P8a2): `lfa run` refuses them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import DEFAULT_CONFIG from "../../config/default.json" with { type: "json" };
import { deepMerge, parseConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import type { AcceptanceConfig } from "../engine/types.ts";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The data directory's config as loadConfig layers it, unparsed, with `extra` (a profile's overrides) merged last. */
export function rawConfig(dir: string, extra?: object, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  let raw: unknown = structuredClone(DEFAULT_CONFIG);
  const local = join(dir, "config/local.json");
  if (existsSync(local)) raw = deepMerge(raw, JSON.parse(readFileSync(local, "utf8")));
  if (env.LFA_CONFIG) raw = deepMerge(raw, JSON.parse(readFileSync(env.LFA_CONFIG, "utf8")));
  if (extra) raw = deepMerge(raw, extra);
  if (!isObject(raw)) throw new Error("the config is not a JSON object");
  return raw;
}

export interface RunConfigs {
  /** The unparsed base every stage overlay is merged into. */
  readonly raw: Record<string, unknown>;
  /** The base parsed: the defaults the stages return to (and the daemon runs under). */
  readonly base: Config;
  /** The run's `acceptance` block (spend cap, flatten reserve, image drop, stage deadline, BTC move). */
  readonly acceptance: AcceptanceConfig;
  /** The traded market's key in `markets` (where a rebalance overlay goes). */
  readonly market: string;
  /** A stage's effective config: the base with `overlay` merged in, parsed (the same object for the same overlay). */
  with(overlay?: object): Config;
}

/** The run's configs over `raw` (see the module comment); refuses a base without an `acceptance` block. */
export function runConfigs(raw: Record<string, unknown>): RunConfigs {
  const base = parseConfig(raw);
  if (!base.acceptance) throw new Error("the acceptance run needs the config's `acceptance` block: set LFA_CONFIG=config/acceptance.live.json (or another config carrying it)");
  const cache = new Map<string, Config>();
  const acceptance = base.acceptance;
  return {
    raw,
    base,
    acceptance,
    market: base.strategy.market,
    with(overlay) {
      if (!overlay || Object.keys(overlay).length === 0) return base;
      const key = JSON.stringify(overlay);
      let c = cache.get(key);
      if (!c) {
        c = parseConfig(deepMerge(raw, overlay));
        cache.set(key, c);
      }
      return c;
    },
  };
}

/** engine.maxUnhedgedSeconds a fork rehearsal runs under, at least (see rehearsalConfigs). */
export const REHEARSAL_MAX_UNHEDGED_SECONDS = 300;

/**
 * A fork rehearsal's configs (`lfa acceptance --rehearse`, and the rehearsal before every `--execute`): the run's, with
 * engine.maxUnhedgedSeconds at least REHEARSAL_MAX_UNHEDGED_SECONDS rather than the live 60. On a fresh fork each real
 * route's quote check and simulation fetch the pools' state from the archive RPC, a minute or two per swap (seconds
 * live; L1's window was 112 s on the real-route twin), so a window that holds a swap would fail its check there, and
 * the engine's L2→L5 escalation (an L0 retry past l2Since + maxUnhedgedSeconds halts) would stop what the live run
 * completes in seconds. The setting is the engine's, not only the judging threshold: the rehearsal does not exercise
 * the 60 s escalation (the scripted twin and the unit tests do). The live stages keep the run's own configs; the
 * rehearsal's journal is thrown away, so its config hash matters to nothing live.
 */
export function rehearsalConfigs(c: RunConfigs): RunConfigs {
  const seconds = Math.max(c.base.engine.maxUnhedgedSeconds, REHEARSAL_MAX_UNHEDGED_SECONDS);
  return runConfigs(deepMerge(c.raw, { engine: { maxUnhedgedSeconds: seconds } }) as Record<string, unknown>);
}

/** The rebalance overlay of the traded market: a side's trigger and gap (its emergency re-derived unless given), or `relever`. */
export function rebalanceOverlay(market: string, r: { lending?: SideOverlay; perp?: SideOverlay; relever?: number }): object {
  return { markets: { [market]: { rebalance: { ...(r.lending && { lending: r.lending }), ...(r.perp && { perp: r.perp }), ...(r.relever !== undefined && { relever: r.relever }) } } } };
}
export type SideOverlay = { trigger: number; gap: number; emergency?: number };
