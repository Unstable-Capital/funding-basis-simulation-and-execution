/**
 * The keyed Hyperliquid API the execution engine acts through (SERVICE-PLAN decision 5, keys "HL order" and "HL margin
 * or leverage move", as R0b measured them in test/testnet/HL-RULES.md):
 *
 * - an IOC order carries a client order id (`cloid`) and an `expiresAfter`, and is found again by `orderStatus(cloid)`;
 *   cloids are not unique on Hyperliquid, so the caller signs one order per cloid and never re-places under an old one;
 * - a margin or leverage move hands its exact signed payload (nonce, `expiresAfter`, signature) to the caller's
 *   `beforeSend`, which journals it, before the payload goes out; throwing there stops the send;
 * - `resubmit` sends a journaled payload again byte for byte: Hyperliquid refuses a used nonce ("duplicate nonce"),
 *   so it executes at most once, and a duplicate reply means processed (executed, refused or expired), not succeeded;
 *   an order's signed payload reaches the caller's `keep` the same way, for a re-send when its reply is lost;
 * - `fence(nonce)` sends a noop with a lost action's nonce: accepted means that action never landed and now never
 *   will; duplicate means its nonce was consumed; too low means it was never seen and can no longer land.
 *
 * Hyperliquid implements it (perp/hyperliquid.ts HyperliquidTrader) and so does the paper venue (perp/paper.ts).
 */
import type { HlPreparationOrigin } from "./preparation.ts";
import type { HlActionSizing } from "../exec/hl-sizing.ts";
import type { HlReading } from "../exec/snapshot.ts";
import type { Address, Hex } from "viem";
import type { SignedHlAction } from "../engine/types.ts";
import type { HyperliquidAccount, PerpTrader } from "./venue.ts";

/** The coin's position as the engine reads it. */
export interface KeyedPosition {
  /** Signed size in coins: negative for a short. */
  size: number;
  entryPrice: number;
  /**
   * Hyperliquid's `leverage.rawUsd`: the isolated margin without unrealized PnL. A margin move changes it by exactly its
   * amount; a fill, a fee or hourly funding changes it too; the mark does not.
   */
  rawMargin: number;
  /** `marginUsed` = rawMargin + size × mark: the isolated margin with unrealized PnL (what the removal floor counts). */
  margin: number;
  liquidationPrice: number | null;
}

/** One read of the account and the coin. */
export interface HlState {
  /** Venue timestamp of the exact clearinghouseState response carrying account.perpEquity. */
  clearinghouseUtcMs?: number;
  account: HyperliquidAccount;
  /** The coin's position, or null. */
  position: KeyedPosition | null;
  /** The coin's leverage setting, with or without a position. */
  leverage: { type: "isolated" | "cross"; value: number };
}

/** An order found by its cloid (the latest one placed under it: cloids are not unique). */
export type HlOrderStatus =
  | { status: "unknownOid" }
  | {
      status: "order";
      oid: number;
      cloid: Hex | null;
      side: "buy" | "sell";
      origSize: number;
      /** What of origSize traded: origSize − the size left (an IOC's rest is cancelled). */
      filled: number;
      /**
       * Hyperliquid's processing status: filled, canceled, iocCancelRejected, minTradeNtlRejected, … "filled" does not
       * mean all of origSize: an IOC cut short by free USDC reads "filled" (measured).
       */
      venueStatus: string;
      /** Terminal/status update time in venue milliseconds. */
      timestamp: number;
      /** Creation time, distinct from later status updates. Older adapters may omit it. */
      orderTimestamp?: number;
    };

/** The venue's answer to a signed action. */
export type HlReply =
  | { status: "ok" }
  /** `Invalid nonce: duplicate nonce …`: the nonce was used before; the action was processed (executed, refused or expired). */
  | { status: "duplicate"; error: string }
  /** Refused, its nonce consumed: `Action already expired` (`expired`), or the venue's reason (insufficient margin, …). */
  | { status: "refused"; error: string; expired?: boolean }
  /** `nonce too low`: below the signer's 100 highest and never seen; it can no longer land. */
  | { status: "tooLow"; error: string };

export interface KeyedOrder {
  preparationOrigin?: HlPreparationOrigin;
  preparationSizing?: HlActionSizing;
  asset: number;
  side: "buy" | "sell";
  /** Coins, formatted to the lot (formatSize). */
  size: string;
  /** IOC limit price, formatted (formatPrice). */
  limitPrice: string;
  reduceOnly: boolean;
  cloid: Hex;
  expiresAfter: number;
  /**
   * Receives the exact signed order before it is sent (throwing stops the send); a trader that cannot hand it over
   * refuses the order. The engine journals it as the order's key. When the reply is lost the caller re-sends these
   * bytes with `resubmit` until it gets an answer or the order expires: Hyperliquid refuses a reused nonce, so the
   * order is placed at most once, and "duplicate nonce" means the first one was processed. The cloid alone does not
   * protect against a double order (cloids are not unique on Hyperliquid); only the nonce does.
   */
  keep?: (signed: SignedHlAction) => void | Promise<void>;
}

export type OrderReply = { status: "filled"; size: number; avgPrice: number; oid: number } | { status: "refused"; error: string };

/** A request that may or may not have reached the venue (a timeout, a dropped connection, Hyperliquid down): settle it by its key. */
export class HlTransportError extends Error {}

/** Receives the exact signed payload before it is sent; throwing stops the send, so nothing reaches the venue. */
export type BeforeSend = (signed: SignedHlAction) => void | Promise<void>;

export interface SignedSend {
  preparationOrigin?: HlPreparationOrigin;
  preparationSizing?: HlActionSizing;
  expiresAfter: number;
  beforeSend: BeforeSend;
}

/** Public identity of the account and the exact signer whose nonce lane fences a signed action. */
export interface HlIdentity {
  network: "mainnet" | "testnet";
  account: Address;
  signer: Address;
}

export interface KeyedHyperliquid extends PerpTrader {
  /** Optional combined owned reading for the finite profile. Its source reference still needs registrar verification. */
  readForPreparation?(coin: string): Promise<HlReading>;
  /** Real traders expose this local identity. Paper/test stand-ins have no remote account or signing credentials. */
  journalIdentity?(): Promise<HlIdentity>;
  readState(coin: string): Promise<HlState>;
  /**
   * Funding settled into the coin's position since `since` (ms), in USDC: + received, − paid (Hyperliquid's userFunding
   * ledger, which shows an hour's entry ~20 s after it settled into rawUsd).
   */
  fundingSince(coin: string, since: number): Promise<number>;
  /**
   * How far the local clock runs ahead of Hyperliquid's, which judges `expiresAfter` (ms; negative: behind), at most:
   * a measurement may overstate it, never understate it.
   */
  clockSkew(): Promise<number>;
  orderStatus(cloid: Hex): Promise<HlOrderStatus>;
  /** One IOC order: what filled, or the venue's refusal. Throws HlTransportError when the outcome is unknown. */
  placeOrder(o: KeyedOrder): Promise<OrderReply>;
  /** Add (> 0) or remove (< 0) `usd` of isolated margin (micro-USDC exact). Throws HlTransportError when the outcome is unknown. */
  sendMargin(p: { asset: number; isBuy: boolean; usd: number }, o: SignedSend): Promise<HlReply>;
  /** Set the coin's isolated leverage. Throws HlTransportError when the outcome is unknown. */
  sendLeverage(p: { asset: number; leverage: number }, o: SignedSend): Promise<HlReply>;
  /** The journaled payload again, byte for byte. Throws HlTransportError when the outcome is unknown. */
  resubmit(signed: SignedHlAction): Promise<HlReply>;
  /** A noop at `nonce`. Throws HlTransportError when the outcome is unknown, and on any other answer. */
  fence(nonce: number): Promise<"accepted" | "duplicate" | "tooLow">;
}

const DUPLICATE = /Invalid nonce: duplicate nonce/;
const TOO_LOW = /Invalid nonce: nonce too low/;
const EXPIRED = /Action already expired/;

/** A refusal's text (Hyperliquid's, verbatim) as an HlReply. */
export function classifyRefusal(error: string): Exclude<HlReply, { status: "ok" }> {
  if (DUPLICATE.test(error)) return { status: "duplicate", error };
  if (TOO_LOW.test(error)) return { status: "tooLow", error };
  if (EXPIRED.test(error)) return { status: "refused", error, expired: true };
  return { status: "refused", error };
}

/** A fence's reply, or a throw for an answer that settles nothing. */
export function fenceResult(r: HlReply): "accepted" | "duplicate" | "tooLow" {
  if (r.status === "ok") return "accepted";
  if (r.status === "duplicate" || r.status === "tooLow") return r.status;
  throw new Error(`noop fence refused: ${r.error}`);
}
