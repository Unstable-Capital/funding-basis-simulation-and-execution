/** Strict canonical-json-v1, raw artifact digests, UTC timestamps and exact USD guard arithmetic. */
import { createHash } from "node:crypto";
import { types } from "node:util";

/** JSON.stringify escapes valid strings; reject lone surrogates instead of hashing their escaped spelling. */
function jsonString(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError("canonical-json-v1: unpaired surrogate");
    } else if (c >= 0xdc00 && c <= 0xdfff) throw new TypeError("canonical-json-v1: unpaired surrogate");
  }
  return JSON.stringify(value);
}

/**
 * Own, enumerable data properties only: accessors and invisible properties are not JSON data. Inspect descriptors
 * without invoking getters or toJSON. Arrays additionally require exactly their dense indices and built-in length.
 */
function dataValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
    throw new TypeError("canonical-json-v1: expected an enumerable data property");
  }
  return descriptor.value;
}

/**
 * Safe integers only; plain records (including null-prototype records) and dense ordinary arrays. Key order is
 * ascending UTF-16 code units, including numeric-looking keys. Array order and Unicode spelling are preserved.
 * Nothing is excluded automatically: event callers must omit only their envelope's eventSha256 before hashing.
 */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  const encode = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "string") return jsonString(v);
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") {
      if (!Number.isSafeInteger(v) || Object.is(v, -0)) throw new TypeError("canonical-json-v1: expected a safe integer, excluding negative zero");
      return JSON.stringify(v);
    }
    if (typeof v !== "object") throw new TypeError("canonical-json-v1: unsupported JSON value");
    if (types.isProxy(v)) throw new TypeError("canonical-json-v1: proxies are not JSON data");
    if (ancestors.has(v)) throw new TypeError("canonical-json-v1: cycle");
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
      throw new TypeError("canonical-json-v1: expected a plain record or array");
    }
    ancestors.add(v);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(v);
      const keys = Reflect.ownKeys(descriptors);
      if (keys.some(k => typeof k !== "string")) throw new TypeError("canonical-json-v1: symbol properties are not JSON data");
      if (array) {
        // This check rejects sparse arrays before walking a potentially enormous declared length.
        if (keys.length !== v.length + 1) throw new TypeError("canonical-json-v1: expected dense array indices only");
        const items: string[] = [];
        for (let i = 0; i < v.length; i++) items.push(encode(dataValue(descriptors[String(i)])));
        return `[${items.join(",")}]`;
      }
      const fields = (keys as string[]).sort().map(k => `${jsonString(k)}:${encode(dataValue(descriptors[k]))}`);
      return `{${fields.join(",")}}`;
    } finally {
      ancestors.delete(v);
    }
  };
  return encode(value);
}

/** SHA-256 of canonical-json-v1 UTF-8, with no whitespace, newline, BOM or implicit field exclusion. */
export const digest = (value: unknown): string => fileDigest(canonicalJson(value));

/** SHA-256 of the exact bytes supplied; strings are encoded as UTF-8, without JSON encoding or normalization. */
export function fileDigest(bytes: string | Uint8Array): string {
  if (typeof bytes !== "string" && !types.isUint8Array(bytes)) throw new TypeError("fileDigest: expected a string or Uint8Array");
  return createHash("sha256").update(bytes).digest("hex");
}

/** Strict four-digit-year UTC with milliseconds; reject Date.parse's calendar normalization and other spellings. */
export function parseUtc(value: unknown): number {
  if (typeof value !== "string" || value.length !== 24 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new TypeError("UTC: expected YYYY-MM-DDTHH:mm:ss.sssZ");
  }
  const at = Date.parse(value);
  if (!Number.isSafeInteger(at) || new Date(at).toISOString() !== value) throw new TypeError("UTC: invalid calendar timestamp");
  return at;
}

const USD_DECIMALS = 18;
const USD_SCALE = 10n ** BigInt(USD_DECIMALS);
const MAX_USD_LENGTH = 96;

/** Round decimal dollars toward +Infinity at 18 decimal places, without converting amounts to Number. */
function parseUsd(value: string, signed: boolean): bigint {
  if (typeof value !== "string" || value.length > MAX_USD_LENGTH) throw new TypeError("USD: expected a decimal string of at most 96 characters");
  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  // Exact match also excludes a final newline, which JavaScript's $ anchor alone permits.
  if (!match || match[0] !== value || (!signed && match[1] === "-")) throw new TypeError("USD: invalid decimal string");
  const fraction = match[3] ?? "";
  const truncated = BigInt(match[2]!) * USD_SCALE + BigInt(fraction.slice(0, USD_DECIMALS).padEnd(USD_DECIMALS, "0"));
  if (match[1] === "-") return -truncated;
  return truncated + (/[1-9]/.test(fraction.slice(USD_DECIMALS)) ? 1n : 0n);
}

/** Nonnegative USD liability rounded upward to 18-place integer units. Keep original source strings separately. */
export const usd = (value: string): bigint => parseUsd(value, false);

/** Signed drawdown in 18-place integer units, rounded toward +Infinity (negative sub-unit values become zero). */
export const signedUsd = (value: string): bigint => parseUsd(value, true);

/** Canonical decimal dollars from 18-place integer units: no exponent, leading/trailing zeroes or negative zero. */
export function usdString(value: bigint): string {
  if (typeof value !== "bigint") throw new TypeError("usdString: expected bigint units");
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / USD_SCALE;
  const fraction = (absolute % USD_SCALE).toString().padStart(USD_DECIMALS, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
