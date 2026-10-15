import { pct } from "../format.ts";
import { RANK, type Band, type Health } from "./health.ts";
import type { Severity } from "./alerts.ts";

const SEVERITY: Record<Band, Severity> = { ok: "info", rebalance: "warn", emergency: "critical" };

export interface Alert {
  severity: Severity;
  text: string;
}

/** What the monitor remembers between readings, to alert on changes instead of every tick. */
export interface MonitorMemory {
  band: Band;
  deltaBreached: boolean;
  markInsideTrigger: boolean;
  failures: number;
}

export const initialMemory = (): MonitorMemory => ({ band: "ok", deltaBreached: false, markInsideTrigger: false, failures: 0 });

/** Alerts for a new reading, and the memory to carry forward. Limits are `config.monitor`'s. */
export function evaluate(
  prev: MonitorMemory,
  h: Health,
  { maxNetDeltaRatio, failuresBeforeAlert }: { maxNetDeltaRatio: number; failuresBeforeAlert: number },
): { alerts: Alert[]; next: MonitorMemory } {
  const alerts: Alert[] = [];
  if (prev.failures >= failuresBeforeAlert) alerts.push({ severity: "info", text: `monitor reading again after ${prev.failures} failed attempts` });
  if (RANK[h.band] > RANK[prev.band]) {
    alerts.push({ severity: SEVERITY[h.band], text: `${h.band.toUpperCase()}: ${h.tightestLeg} leg has ${pct(h.room)} price move left before liquidation` });
  } else if (RANK[h.band] < RANK[prev.band]) {
    alerts.push({ severity: "info", text: `recovered to ${h.band}: ${pct(h.room)} price room on the ${h.tightestLeg} leg` });
  }
  const deltaBreached = Math.abs(h.netDeltaRatio) > maxNetDeltaRatio;
  if (deltaBreached && !prev.deltaBreached) {
    alerts.push({ severity: "warn", text: `hedge off by ${pct(Math.abs(h.netDeltaRatio))} of the position (${Math.abs(h.netDelta).toFixed(4)} coins net ${h.netDelta > 0 ? "long" : "short"})` });
  } else if (!deltaBreached && prev.deltaBreached) {
    alerts.push({ severity: "info", text: `hedge back within ${pct(maxNetDeltaRatio)}` });
  }
  // The oracle decides liquidation and rebalancing; the mark only warns of where a lagging oracle is heading.
  if (h.markInsideTrigger && !prev.markInsideTrigger) {
    alerts.push({ severity: "warn", text: `at the perp mark the long has ${pct(h.longMarkRoom)} price room, inside its trigger; the Morpho oracle (${pct(h.longRoom)}) has not followed yet` });
  } else if (!h.markInsideTrigger && prev.markInsideTrigger) {
    alerts.push({ severity: "info", text: `mark warning cleared: the long has ${pct(h.longMarkRoom)} price room at the mark, ${pct(h.longRoom)} at the oracle` });
  }
  return { alerts, next: { band: h.band, deltaBreached, markInsideTrigger: h.markInsideTrigger, failures: 0 } };
}

/** Count a failed reading; alert once when the count reaches `threshold`. */
export function recordFailure(prev: MonitorMemory, error: string, threshold: number): { alerts: Alert[]; next: MonitorMemory } {
  const failures = prev.failures + 1;
  const alerts: Alert[] = failures === threshold ? [{ severity: "critical", text: `monitor cannot read the position (${failures} attempts): ${error}` }] : [];
  return { alerts, next: { ...prev, failures } };
}
