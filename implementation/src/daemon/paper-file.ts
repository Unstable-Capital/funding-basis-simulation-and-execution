/**
 * A paper Hyperliquid kept in a file, for `lfa demo --fork-url` (fork only): the demo's venues must outlive its
 * process, so that a SIGKILL at any point and a restart resume by the journal's keys as a live run does. The anvil fork
 * outlives it by itself (another process); the journal is the demo's own (state/demo/journal.ndjson); this file holds
 * the paper venue and the demo bridge's ledger.
 *
 * - **The venue:** every call on the returned paper is followed by a save of its whole state (an atomic write: a temp
 *   file, fsynced, renamed), before the caller sees the result. A process killed inside a call loses that call whole:
 *   to the restarted process it never reached the venue, which is how Hyperliquid treats a request it never received
 *   (the journaled key then settles by its fence: accepted, nothing landed). Killed after the save, the venue applied
 *   it and the next process finds it there (its nonce used, its order under its cloid), as a lost reply.
 * - **The ledger** (`once`, `forkOnce`): what the demo's fake bridge moves, exactly once per transfer and side across
 *   kills. FakeBridge itself credits again after a crash between its credit and its `arrived` entry, and calls a send
 *   that stopped between its debit and `sent` failed with the debit kept ("fine for tests only", bridge/fake.ts); the
 *   demo bridge (fork.ts) wraps its debit and credit in this ledger and refunds a debit whose transfer never got `sent`.
 *   A paper-side move is recorded in the same atomic write as the venue's state. A fork-side move (a USDC balance
 *   written on anvil) is journaled here `pending` with its before and target balances, then written (absolute, so a
 *   repeat is harmless), then `done`: a process killed between finds it pending and completes or reverts it (resolve).
 *
 * The state is the instance's own data fields (PaperHyperliquid's internals: its market, balances, position, nonce
 * window, orders and processed actions), its faults and clock left out (a demo arms none). A cross-phase request asks
 * perp/paper.ts for its own toJSON / fromJSON; until then test/unit/daemon-paper.test.ts guards the round trip.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { Address } from "viem";
import { PaperHyperliquid } from "../perp/paper.ts";
import type { PerpMarket } from "../perp/venue.ts";

const VERSION = 1;
/** Not state: the fault switches (closures over the instance) and their arming, and the clock (a function). */
const SKIP = new Set(["faults", "armed", "clock"]);

export interface LedgerEntry {
  state: "pending" | "done" | "reverted";
  side: "paper" | "fork";
  /** USDC base units (decimal strings): a fork-side move's balances, before and after. */
  before?: string;
  target?: string;
  /** What it moved, in USDC base units (decimal string). */
  amount: string;
}

interface Saved {
  version: number;
  account: Address;
  market: Omit<PerpMarket, "mid">;
  fields: Record<string, unknown>;
  ledger: Record<string, LedgerEntry>;
}

const replacer = (_k: string, v: unknown) => (v instanceof Set ? { $set: [...v] } : v instanceof Map ? { $map: [...v] } : typeof v === "bigint" ? { $bigint: String(v) } : v);
const reviver = (_k: string, v: unknown) => {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.$set) && Object.keys(o).length === 1) return new Set(o.$set);
    if (Array.isArray(o.$map) && Object.keys(o).length === 1) return new Map(o.$map as [unknown, unknown][]);
    if (typeof o.$bigint === "string" && Object.keys(o).length === 1) return BigInt(o.$bigint);
  }
  return v;
};

/** The paper venue's data fields (see the module comment). */
export function paperState(p: PaperHyperliquid): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (!SKIP.has(k) && typeof v !== "function") out[k] = v;
  return out;
}

/** A new paper venue on `account` and `market` with `fields` (paperState's) put back. */
export function restorePaper(account: Address, market: Omit<PerpMarket, "mid">, fields: Record<string, unknown>): PaperHyperliquid {
  const p = new PaperHyperliquid(account, market, 0);
  Object.assign(p, fields);
  return p;
}

/** Serialize and parse as the file does (a test round-trips through it). */
export const encodeState = (fields: Record<string, unknown>) => JSON.stringify(fields, replacer);
export const decodeState = (text: string) => JSON.parse(text, reviver) as Record<string, unknown>;

export interface PaperFile {
  /** The venue: every call saved before it returns (see the module comment). */
  readonly paper: PaperHyperliquid;
  readonly path: string;
  /** Whether the file existed when it was opened (a resumed demo). */
  readonly resumed: boolean;
  readonly ledger: Readonly<Record<string, LedgerEntry>>;
  /** Run a paper-side move once per id, recorded in the same write as its effect; false when it ran before. */
  once(id: string, amount: bigint, f: (paper: PaperHyperliquid) => void): boolean;
  /**
   * A fork-side balance move once per id: `read` the balance, journal pending with before and target (before + delta),
   * `write(target)`, done. A pending entry from a killed process is completed with its own target.
   */
  forkOnce(id: string, delta: bigint, read: () => Promise<bigint>, write: (target: bigint) => Promise<void>): Promise<boolean>;
  /** A pending fork-side move put back to its `before` (its transfer never left): reverted. */
  revert(id: string, write: (before: bigint) => Promise<void>): Promise<void>;
  save(): void;
}

/**
 * Open (or create, with `fresh()`) the paper venue kept at `path`. `fresh` gives the account, the market and the free
 * USDC of a new one; it is not called when the file exists.
 */
export async function openPaperFile(path: string, fresh: () => Promise<{ account: Address; market: Omit<PerpMarket, "mid">; usdc: number }>): Promise<PaperFile> {
  let saved: Saved;
  const resumed = existsSync(path);
  if (resumed) {
    saved = JSON.parse(readFileSync(path, "utf8"), reviver) as Saved;
    if (saved.version !== VERSION) throw new Error(`${path}: version ${saved.version}, expected ${VERSION}`);
  } else {
    const f = await fresh();
    const p = new PaperHyperliquid(f.account, f.market, f.usdc);
    saved = { version: VERSION, account: f.account, market: f.market, fields: paperState(p), ledger: {} };
  }
  const target = restorePaper(saved.account, saved.market, saved.fields);
  const ledger: Record<string, LedgerEntry> = saved.ledger;
  let written: string | undefined;

  const save = () => {
    const text = JSON.stringify({ version: VERSION, account: saved.account, market: saved.market, fields: paperState(target), ledger } satisfies Saved, replacer);
    if (text === written) return;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    written = text;
  };

  // Every method call, sync or async, is followed by a save before its result reaches the caller.
  const paper = new Proxy(target, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t) as unknown;
      if (typeof v !== "function" || prop === "constructor") return v;
      return (...args: unknown[]) => {
        let r: unknown;
        try {
          r = (v as (...a: unknown[]) => unknown).apply(t, args);
        } catch (err) {
          save();
          throw err;
        }
        if (r instanceof Promise) return r.finally(save);
        save();
        return r;
      };
    },
  });
  save();

  return {
    paper,
    path,
    resumed,
    ledger,
    once(id, amount, f) {
      if (ledger[id]) return false;
      f(target);
      ledger[id] = { state: "done", side: "paper", amount: String(amount) };
      save();
      return true;
    },
    async forkOnce(id, delta, read, write) {
      const e = ledger[id];
      if (e?.state === "done" || e?.state === "reverted") return false;
      let to: bigint;
      if (e?.state === "pending") to = BigInt(e.target!);
      else {
        const before = await read();
        to = before + delta;
        if (to < 0n) throw new Error(`fake bridge: the wallet holds ${before} USDC base units, cannot send ${-delta}`);
        ledger[id] = { state: "pending", side: "fork", before: String(before), target: String(to), amount: String(delta < 0n ? -delta : delta) };
        save();
      }
      await write(to);
      ledger[id] = { ...ledger[id]!, state: "done" };
      save();
      return true;
    },
    async revert(id, write) {
      const e = ledger[id];
      if (!e || e.state !== "pending" || e.before === undefined) return;
      await write(BigInt(e.before));
      ledger[id] = { ...e, state: "reverted" };
      save();
    },
    save,
  };
}
