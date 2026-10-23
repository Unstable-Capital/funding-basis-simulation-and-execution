/** Read-only deterministic failure inspection, or one journaled backoff acknowledgement. No credentials or RPC. */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import DEFAULT_CONFIG from "../../config/default.json" with { type: "json" };
import { deepMerge, parseConfig } from "../config/load.ts";
import { dataDir, existingDataDir } from "../config/data-dir.ts";
import { acknowledgeFailure, failureHolds } from "../engine/failures.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { breaker, inWindow } from "../engine/safe.ts";
import { Journal } from "../state/journal.ts";
import { runCli } from "./context.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { ack: { type: "string" }, note: { type: "string" } } });
  if (values.note && !values.ack) throw new Error("--note requires --ack <token>");
  const dir = existingDataDir(dataDir());
  // Load config only: inspection/acknowledgement must not require or read the data directory's private .env.
  let raw: unknown = DEFAULT_CONFIG;
  const local = join(dir, "config/local.json");
  if (existsSync(local)) raw = deepMerge(raw, JSON.parse(readFileSync(local, "utf8")));
  // A requested override is mandatory, as in loadConfig: a typo must not select the default journal instead.
  if (process.env.LFA_CONFIG) raw = deepMerge(raw, JSON.parse(readFileSync(process.env.LFA_CONFIG, "utf8")));
  const config = parseConfig(raw);
  const journal = new Journal(resolve(dir, config.paths.journal), { readOnly: values.ack === undefined });
  try {
    const log = new EpisodeLog(journal);
    const now = journal.time();
    const hard = breaker(inWindow(log.newestFirst(), now), config.engine, now);
    if (values.ack !== undefined) {
      if (hard) throw new Error(`acknowledgement cannot clear the existing breaker: ${hard}`);
      const h = acknowledgeFailure(journal, config.strategy.market, values.ack, values.note ?? "");
      console.warn(`Acknowledged ${h.code} hold at journal seq ${h.seq}. One matching normal plan may retry; existing breakers, retry budgets, gas/no-progress limits and open-key reservations remain in force.`);
      return;
    }
    if (hard) console.log(`Existing breaker (cannot acknowledge here): ${hard}`);
    const open = log.openIds();
    if (open.length > 0) console.log(`Open episodes: ${open.join(", ")}; acknowledgement never unhalts them or resolves their keys.`);
    const holds = failureHolds(journal, config.strategy.market);
    if (holds.length === 0) console.log("No deterministic failure holds.");
    for (const h of holds) {
      console.log(`${h.code}: ${h.prefix.join(" → ")}, generation ${h.seq}, strike ${h.strikes}, backoff until ${new Date(h.until).toISOString()}${now >= h.until ? " (elapsed)" : ""}`);
      if (h.acknowledged) console.log(h.retryEpisode ? `  Acknowledged retry assigned to ${h.retryEpisode} plan at seq ${h.retryPlanSeq}.` : "  One acknowledged matching retry is available.");
      else if (now < h.until) console.log(`  lfa failures --ack ${h.token} --note "<what was found or fixed>"`);
    }
  } finally { journal.close(); }
});
