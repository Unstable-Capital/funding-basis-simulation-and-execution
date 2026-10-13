import type { Band, Health } from "./health.ts";
import type { Severity } from "./alerts.ts";

const RANK: Record<Band, number> = { ok: 0, warn: 1, rebalance: 2, emergency: 3 };
const SEVERITY: Record<Band, Severity> = { ok: "info", warn: "warn", rebalance: "warn", emergency: "critical" };

export interface Alert {
  severity: Severity;
  text: string;
}

/** What the monitor remembers between readings, to alert on changes instead of every tick. */
export interface MonitorMemory {
  band: Band;
  deltaBreached: boolean;
  failures: number;
}

export const initialMemory = (): MonitorMemory => ({ band: "ok", deltaBreached: false, failures: 0 });

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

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
  return { alerts, next: { band: h.band, deltaBreached, failures: 0 } };
}

/** Count a failed reading; alert once when the count reaches `threshold`. */
export function recordFailure(prev: MonitorMemory, error: string, threshold: number): { alerts: Alert[]; next: MonitorMemory } {
  const failures = prev.failures + 1;
  const alerts: Alert[] = failures === threshold ? [{ severity: "critical", text: `monitor cannot read the position (${failures} attempts): ${error}` }] : [];
  return { alerts, next: { ...prev, failures } };
}
