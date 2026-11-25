import type { StepRecord } from "../engine/episode.ts";
import { decodeBaseTx } from "../engine/expect.ts";
import { ackFillPrice } from "../exec/hl-keys.ts";

type Side = "buy" | "sell";

function appliedKeys(steps: readonly StepRecord[], attempt?: number) {
  return steps.flatMap(step => step.settled.flatMap(s => {
    const intent = step.intents[s.intent];
    if (!intent || s.status !== "applied" || (attempt !== undefined && intent.attempt !== attempt)) return [];
    return [{ key: intent.key, settlement: s }];
  }));
}

export function receiptLines(step: StepRecord, attempt?: number): string[] {
  return appliedKeys([step], attempt).flatMap(({ key, settlement }) => {
    if (key.kind !== "baseTx") return [];
    let role = key.cancelOf ? "nonce cancellation" : "transaction";
    if (!key.cancelOf) {
      try {
        const { fn } = decodeBaseTx(key.raw);
        if (fn !== "other") role = fn;
      } catch { /* A historical key may have no decodable calldata. The hash still identifies its receipt. */ }
    }
    const receipt = settlement.by === "engine" && settlement.block !== undefined ? `receipt block ${settlement.block}` : "receipt block unavailable";
    return [`  ${role}: ${receipt} (tx ${key.hash})`];
  });
}

interface SideFills {
  side: Side;
  size?: number;
  price?: number;
  // The original order quantity is unambiguous for a single order. Retries may request only its remainder.
  requested?: number;
}

export function shortFills(steps: readonly StepRecord[], attempt?: number): SideFills[] {
  const orders = appliedKeys(steps, attempt).flatMap(({ key, settlement }) => {
    if (key.kind !== "hlOrder") return [];
    const requested = Number(key.size);
    const filled = settlement.by === "engine" ? settlement.filled : undefined;
    const size = filled !== undefined && filled > 0 && Number.isFinite(requested) && filled <= requested ? filled : undefined;
    const price = size === undefined ? undefined : ackFillPrice(key, settlement.note, size);
    return [{ side: key.side, size, price, requested }];
  });
  return (["buy", "sell"] as const).flatMap(side => {
    const matching = orders.filter(order => order.side === side);
    if (!matching.length) return [];
    const size = matching.every(o => o.size !== undefined) ? matching.reduce((sum, o) => sum + o.size!, 0) : undefined;
    const price = size !== undefined && matching.every(o => o.price !== undefined) ? matching.reduce((sum, o) => sum + o.size! * o.price!, 0) / size : undefined;
    return [{ side, size, price, requested: matching.length === 1 ? matching[0]!.requested : undefined }];
  });
}

export function fillText(f: SideFills, coin: string, showRequested = false): string {
  const action = f.side === "sell" ? "sold" : "bought back";
  const amount = f.size === undefined ? "quantity unavailable" : `${Number(f.size.toFixed(8))}${showRequested && f.requested !== undefined ? ` of ${f.requested}` : ""} ${coin}`;
  const price = f.price === undefined ? ", fill price unavailable" : ` at ${Number(f.price.toFixed(8))}`;
  return `${action} ${amount}${price}`;
}
