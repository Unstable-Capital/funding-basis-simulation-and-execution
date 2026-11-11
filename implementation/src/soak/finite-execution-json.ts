/** Embedded private execution values only; never the signed venue wire payload or ledger contract encoding. */
import { types } from "node:util";

const PREFIX = "finite-execution-json.v1\n", TAG = "$finiteBigint";
const MAX_BYTES = 2 << 20, MAX_NODES = 100000, MAX_DEPTH = 64, MAX_INTEGER = 2n ** 256n - 1n;
const invalid = (): never => { throw Error("finite-execution-json:invalid-value"); };
const check = (ok: unknown): void => { if (!ok) invalid(); };
const decimal = (value: unknown): bigint => {
  check(typeof value === "string" && value.length <= 79 && /^(0|-?[1-9][0-9]*)$/.test(value));
  const result = BigInt(value as string); check(result >= -MAX_INTEGER && result <= MAX_INTEGER); return result;
};

/** Capture data properties without invoking getters, toJSON, proxies or prototype setters. */
function transform(input: unknown, mode: "encode" | "tagged" | "legacy"): { value: unknown; tagged: boolean } {
  let nodes = 0, stringUnits = 0, tagged = false;
  const active = new Set<object>();
  const visit = (v: unknown, depth: number): unknown => {
    check(++nodes <= MAX_NODES && depth <= MAX_DEPTH);
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : null; // Existing JSON semantics, including flat healthFactor.
    if (typeof v === "string") { stringUnits += v.length; check(stringUnits <= MAX_BYTES); return v; }
    if (typeof v === "bigint") {
      check(mode === "encode" && v >= -MAX_INTEGER && v <= MAX_INTEGER); tagged = true; return { [TAG]: String(v) };
    }
    check(v !== null && typeof v === "object" && !types.isProxy(v));
    const object = v as object, array = Array.isArray(object), proto = Object.getPrototypeOf(object);
    check(array ? proto === Array.prototype : proto === Object.prototype || proto === null);
    check(!active.has(object)); active.add(object);
    try {
      const keys = Reflect.ownKeys(object); check(keys.length <= MAX_NODES);
      const entries: [string, unknown][] = [];
      for (const key of keys) {
        check(typeof key === "string"); if (array && key === "length") continue;
        const d = Object.getOwnPropertyDescriptor(object, key)!;
        check(d.enumerable && "value" in d);
        stringUnits += (key as string).length; check(stringUnits <= MAX_BYTES);
        entries.push([key as string, d.value]);
      }
      if (!array && mode !== "legacy" && entries.some(([key]) => key === TAG)) {
        check(mode === "tagged" && entries.length === 1); return decimal(entries[0]![1]);
      }
      if (array) {
        const length = (object as unknown[]).length; check(length <= MAX_NODES);
        check(entries.every(([key]) => /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < length));
        const values = new Map(entries);
        return Array.from({ length }, (_, i) => visit(values.get(String(i)) ?? null, depth + 1));
      }
      return Object.fromEntries(entries.filter(([, value]) => value !== undefined).map(([key, value]) => [key, visit(value, depth + 1)]));
    } finally { active.delete(object); }
  };
  return { value: visit(input, 0), tagged };
}

/** Bigint-free supported values retain JSON.stringify bytes and property order. Tagged strings have an explicit prefix. */
export function encodeExecutionJson(value: unknown): string {
  try {
    const captured = transform(value, "encode"), json = JSON.stringify(captured.value);
    check(typeof json === "string"); const result = (captured.tagged ? PREFIX : "") + json;
    check(Buffer.byteLength(result, "utf8") <= MAX_BYTES); return result;
  } catch { return invalid(); }
}

/** Legacy JSON objects with the reserved property remain ordinary objects; only prefixed records decode integer tags. */
export function decodeExecutionJson<T = unknown>(text: string): T {
  try {
    check(typeof text === "string" && Buffer.byteLength(text, "utf8") <= MAX_BYTES);
    const tagged = text.startsWith(PREFIX), raw = JSON.parse(tagged ? text.slice(PREFIX.length) : text);
    return transform(raw, tagged ? "tagged" : "legacy").value as T;
  } catch { return invalid(); }
}
