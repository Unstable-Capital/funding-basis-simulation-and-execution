import { isAddressEqual, keccak256, stringToHex, type Address, type Hex } from "viem";
import { RECOVERY_LEVELS, type RecoveryLevel, type SignedHlAction } from "../engine/types.ts";
import { classifyRefusal, fenceResult, HlTransportError, type HlOrderStatus, type HlReply, type HlState, type KeyedHyperliquid, type KeyedOrder, type OrderReply, type SignedSend } from "./keyed.ts";
import { lotOf, maintenanceMargin, MIN_ORDER_USD, removalFloor, TAKER_FEE, wholeLots, type Fill, type HyperliquidAccount, type PerpMarket, type PerpOrder, type PerpTrader, type PerpVenue } from "./venue.ts";

interface Position {
  /** Signed size in coins; negative for a short. */
  size: number;
  entry: number;
  /** Isolated margin deposited, without unrealized PnL: rawUsd + size × entry. */
  margin: number;
  /** Same sign as Hyperliquid cumFunding.sinceOpen: paid positive, received negative; missing in older saved states. */
  fundingSinceOpen?: number;
}

/** An order as Hyperliquid records it under its cloid, refused ones included. */
interface OrderRecord {
  oid: number;
  cloid: Hex | null;
  side: "buy" | "sell";
  origSize: number;
  filled: number;
  avgPrice: number;
  status: string;
  timestamp: number;
  /** orderStatus shows it from then on (a fault can delay it). */
  visibleAt: number;
}

/** One action the venue processed, for tests: its nonce, type, and whether it was accepted. */
export interface ProcessedAction {
  nonce: number;
  type: string;
  at: number;
  ok: boolean;
  error?: string;
  /** Orders: the cloid, the limit price and what filled; margin moves: the amount. */
  cloid?: Hex | null;
  limitPrice?: string;
  filled?: number;
  usd?: number;
}

/** A venue reply as Hyperliquid's /exchange answers: `{status: "ok"}` or `{status: "err", response}`. */
type Reply = { ok: true; fill?: Fill & { oid: number } } | { ok: false; error: string };

/** What the paper venue's faults do to the next requests (SERVICE-PLAN P5b; sim-world arms them). */
export interface PaperFaults {
  /** The next `n` (1) new orders, margin and leverage moves are refused by the venue (their nonces consumed). */
  rejectNext(n?: number): void;
  /** Every new order, margin and leverage move is refused until reached() reports this rung ("recovery": past L0), or clear(). */
  rejectUntil(point: "recovery" | RecoveryLevel): void;
  /** The engine reached `level`: disarms a rejectUntil waiting for it. */
  reached(level: RecoveryLevel): void;
  /** The next order fills only this share of its lots (whole lots, rounded down; none: refused as unmatched). */
  partialFill(r: number): void;
  /** The next request is processed, then its response is lost (HlTransportError); an order's record shows `visibleAfterMs` later. */
  timeoutAfterApply(o?: { visibleAfterMs?: number }): void;
  /**
   * The next request is lost before it reaches the venue (HlTransportError). With `deliverAt` (a time, or one derived
   * from the signed payload) it arrives then, processed as of that time; an order's record shows `visibleAfterMs` later.
   * With `resends`, every re-submission of that payload (resubmit, the same nonce) is lost too until it expires.
   */
  timeoutBeforeApply(o?: { deliverAt?: number | ((s: SignedHlAction) => number); visibleAfterMs?: number; resends?: boolean }): void;
  /** Every request, reads included, fails (HlTransportError) until up() or clear(). */
  down(): void;
  up(): void;
  clear(): void;
}

export interface PaperOptions {
  /** The local clock: nonces signed here and the requests' times. Default Date.now. */
  now?: () => number;
  /** How far the local clock runs ahead of the venue's, which judges `expiresAfter` and nonces (ms); default 0. */
  skewMs?: number;
}

const DAY = 86_400_000;
/** Hyperliquid's nonce upper bound: its now + 1 day − 120.5 s (HL-RULES.md). */
const NONCE_AHEAD = DAY - 120_500;
/** Nonces at or above the smallest of the signer's 100 highest are accepted (if unused). */
const NONCE_WINDOW = 100;

/**
 * A paper Hyperliquid for fork runs and tests (Hyperliquid itself cannot be forked): one account, one perp market,
 * the mark set by the caller with `setMark`. It follows Hyperliquid's isolated-margin rules as R0b measured them on
 * testnet (test/testnet/HL-RULES.md; test/paper-rules.test.ts mirrors each row):
 *
 * - The coin's setting starts at Hyperliquid's default, cross 20x (or the max, if lower); an `updateLeverage` with
 *   `isCross: false` makes it isolated. A position takes the setting's type, and the type cannot change while one is
 *   open. Margin is modelled as isolated only: a cross position is margined like an isolated one but reported as
 *   cross (so a caller that opened one by mistake can see it), and refuses isolated-margin moves.
 * - Leverage is a whole number from 1 to the max. Raising it on an open position keeps the margin; lowering it needs
 *   the margin already on the position (unrealized PnL included) ≥ notional / new leverage.
 * - IOC orders fill at the mid (the book; the mark unless set apart) when their limit allows, in whole lots. Growing a
 *   position takes size × (mark / leverage + the fill's distance below (a sell) or above (a buy) the mark) of free
 *   USDC, so a new short holds notional at the mark / leverage − fee; it fills only the lots free USDC covers and is
 *   refused when none. Reducing by a share k, at fill price P, takes the fee off the margin, then releases k of the
 *   margin at P (realized PnL included). The taker fee comes out of the position's margin.
 * - Every order is worth at least $10 at the mark, reduce-only ones included, except one for at least the whole
 *   remaining size (an oversized reduce-only order fills only the position, never flips it).
 * - Margin can be removed only while the margin with unrealized PnL stays ≥ max(notional / leverage, 10% of notional):
 *   unrealized profit is removable.
 * - Liquidated when equity (margin + unrealized PnL) falls below mm × notional (mm = 1 / (2 × max leverage)); the
 *   position and its margin are lost, as simulated. Hourly funding (payFunding) goes into the position's margin:
 *   −size × the oracle price (the mark unless set apart with setOracle) × the rate, and into the funding ledger.
 *
 * Every action goes through one /exchange pipeline, as signed payloads with a nonce and an `expiresAfter`: a used
 * nonce is refused as a duplicate (whatever the payload), a nonce over now + 1 day or under the smallest of the 100
 * highest is refused (a seen nonce stays used), an expired action is refused and burns its nonce, orders are recorded
 * under their cloid (not unique: orderStatus shows the latest), and a noop takes its nonce. Faults (PaperFaults) act on
 * that pipeline. The PerpTrader methods sign their own payloads and throw the venue's refusal.
 */
export class PaperHyperliquid implements PerpTrader, KeyedHyperliquid {
  readonly network = "paper";
  private market: PerpMarket;
  private free: number;
  private spot = 0;
  private abstraction = "default";
  /** Hyperliquid's default for a new asset is cross 20x (or the max, if lower). */
  private setting: { type: "isolated" | "cross"; value: number };
  private position: Position | null = null;
  /** The oracle price funding is paid at; the mark while unset. */
  private oracle?: number;
  /** userFunding: each payment into the position, at the venue's time. */
  private readonly fundings: { at: number; usdc: number }[] = [];
  private readonly clock: () => number;
  private readonly skewMs: number;

  // The /exchange pipeline.
  private lastNonce = 0;
  private readonly used = new Set<number>();
  /** The highest nonces (ascending), at most NONCE_WINDOW. */
  private readonly highest: number[] = [];
  private nextOid = 1;
  private readonly orders: OrderRecord[] = [];
  private readonly inTransit: { signed: SignedHlAction; deliverAt: number; visibleAfterMs: number }[] = [];
  /** Nonces whose re-submissions are lost until their expiresAfter (timeoutBeforeApply `resends`). */
  private readonly lostResends = new Map<number, number>();
  /** Every action processed, in order. */
  readonly processed: ProcessedAction[] = [];

  private armed = PaperHyperliquid.unarmed();

  readonly faults: PaperFaults = {
    rejectNext: (n = 1) => {
      if (!(Number.isInteger(n) && n > 0)) throw new Error(`paper Hyperliquid: rejectNext needs a positive count, not ${n}`);
      this.armed.reject += n;
    },
    rejectUntil: (point) => void (this.armed.rejectUntil = point === "recovery" ? 1 : RECOVERY_LEVELS.indexOf(point)),
    reached: (level) => {
      if (this.armed.rejectUntil !== undefined && RECOVERY_LEVELS.indexOf(level) >= this.armed.rejectUntil) this.armed.rejectUntil = undefined;
    },
    partialFill: (r) => {
      if (!(r >= 0 && r < 1)) throw new Error(`paper Hyperliquid: a partial fill is a share in [0, 1), not ${r}`);
      this.armed.partial = r;
    },
    timeoutAfterApply: (o = {}) => void (this.armed.after = { visibleAfterMs: o.visibleAfterMs ?? 0 }),
    timeoutBeforeApply: (o = {}) => void (this.armed.before = { deliverAt: o.deliverAt, visibleAfterMs: o.visibleAfterMs ?? 0, resends: o.resends ?? false }),
    down: () => void (this.armed.down = true),
    up: () => void (this.armed.down = false),
    clear: () => void (this.armed = PaperHyperliquid.unarmed()),
  };

  private static unarmed() {
    return {
      reject: 0,
      rejectUntil: undefined as number | undefined,
      partial: undefined as number | undefined,
      after: undefined as { visibleAfterMs: number } | undefined,
      before: undefined as { deliverAt?: number | ((s: SignedHlAction) => number); visibleAfterMs: number; resends: boolean } | undefined,
      down: false,
      /** Order records of the request being processed show this long after it. */
      visibleAfterMs: 0,
    };
  }

  constructor(
    readonly account: Address,
    market: Omit<PerpMarket, "mid">,
    usdc = 0,
    o: PaperOptions = {},
  ) {
    this.market = { ...market, mid: market.mark };
    this.free = usdc;
    this.setting = { type: "cross", value: Math.min(20, market.maxLeverage) };
    this.clock = o.now ?? Date.now;
    this.skewMs = o.skewMs ?? 0;
  }

  /**
   * A paper copy of a live account's `coin` market and position: the mark and mid, free and spot USDC, the position's
   * size, entry and margin (marginUsed + size × (entry − mark): its deposit), and its leverage setting (type and value).
   * Other coins' positions are not copied; a cross position cannot be (its margin is the whole account).
   */
  static async fromAccount(real: PerpVenue & { account: Address; readState?: KeyedHyperliquid["readState"] }, coin: string, o: PaperOptions = {}): Promise<PaperHyperliquid> {
    const [market, account] = await Promise.all([real.readMarket(coin), real.readAccount(real.account)]);
    const paper = new PaperHyperliquid(real.account, market, account.withdrawable, o);
    paper.market = { ...market };
    paper.spot = account.spotUsdc;
    paper.abstraction = account.abstraction;
    const p = account.positions.find((x) => x.coin === coin && x.size !== 0);
    if (p) {
      if (p.leverage.type !== "isolated") throw new Error(`the ${coin} position is cross-margined; the paper venue is isolated only`);
      paper.setting = { ...p.leverage };
      paper.position = { size: p.size, entry: p.entryPrice, margin: p.marginUsed + p.size * (p.entryPrice - market.mark), ...(Number.isFinite(p.fundingSinceOpen) && { fundingSinceOpen: p.fundingSinceOpen }) };
    } else if (real.readState) {
      // Without a position the setting is read on its own (a keyed trader can).
      paper.setting = { ...(await real.readState(coin)).leverage };
    }
    return paper;
  }

  /** Test control: the clock the paper venue's nonces and `expiresAfter` are taken from (ms). */
  now(): number {
    return this.clock();
  }

  /** The venue's own clock. */
  private hlNow(): number {
    return this.clock() - this.skewMs;
  }

  // ── Reads ──────────────────────────────────────────────────────────────────────────────────────────────────────

  async readMarket(coin: string): Promise<PerpMarket> {
    this.reach();
    if (coin !== this.market.coin) throw new Error(`Hyperliquid has no perp market for ${coin}`);
    return { ...this.market };
  }

  async readAccount(user: Address): Promise<HyperliquidAccount> {
    this.reach();
    if (!isAddressEqual(user, this.account)) return { abstraction: "default", perpEquity: 0, withdrawable: 0, spotUsdc: 0, positions: [] };
    const p = this.position;
    const positions = p
      ? [{ coin: this.market.coin, size: p.size, entryPrice: p.entry, liquidationPrice: this.liquidationPrice(p), marginUsed: this.equity(p), leverage: { ...this.setting }, ...(p.fundingSinceOpen !== undefined && { fundingSinceOpen: p.fundingSinceOpen }) }]
      : [];
    return { abstraction: this.abstraction, perpEquity: this.free + (p ? this.equity(p) : 0), withdrawable: this.free, spotUsdc: this.spot, positions };
  }

  async readState(coin: string): Promise<HlState> {
    const account = await this.readAccount(this.account);
    if (coin !== this.market.coin) throw new Error(`Hyperliquid has no perp market for ${coin}`);
    const p = this.position;
    return {
      account,
      position: p ? { size: p.size, entryPrice: p.entry, rawMargin: this.raw(p), margin: this.equity(p), liquidationPrice: this.liquidationPrice(p) } : null,
      leverage: { ...this.setting },
    };
  }

  /** Test control: the coin's rawUsd (0 without a position). */
  async rawMargin(coin: string): Promise<number> {
    return (await this.readState(coin)).position?.rawMargin ?? 0;
  }

  async fundingSince(coin: string, since: number): Promise<number> {
    this.reach();
    if (coin !== this.market.coin) return 0;
    return this.fundings.filter((f) => f.at >= since).reduce((a, f) => a + f.usdc, 0);
  }

  async clockSkew(): Promise<number> {
    this.reach();
    return this.skewMs;
  }

  async orderStatus(cloid: Hex): Promise<HlOrderStatus> {
    this.reach();
    const now = this.hlNow();
    const o = this.orders.findLast((x) => x.cloid?.toLowerCase() === cloid.toLowerCase() && x.visibleAt <= now);
    if (!o) return { status: "unknownOid" };
    return { status: "order", oid: o.oid, cloid: o.cloid, side: o.side, origSize: o.origSize, filled: o.filled, venueStatus: o.status, timestamp: o.timestamp, orderTimestamp: o.timestamp };
  }

  async checkSigner(): Promise<{ apiWallet: boolean }> {
    this.reach();
    return { apiWallet: false };
  }

  // ── PerpTrader: sign and send, throwing the venue's refusal ────────────────────────────────────────────────────

  async order(o: PerpOrder, reduceOnly = false): Promise<Fill> {
    const r = await this.exchange(this.sign(orderAction({ ...o, reduceOnly }), this.clock() + 30_000), true);
    if (!r.ok) throw new Error(r.error);
    return { size: r.fill!.size, avgPrice: r.fill!.avgPrice };
  }

  async updateLeverage(asset: number, leverage: number): Promise<void> {
    const r = await this.exchange(this.sign({ type: "updateLeverage", asset, isCross: false, leverage }, this.clock() + 30_000), true);
    if (!r.ok) throw new Error(r.error);
  }

  async updateIsolatedMargin(asset: number, usd: number): Promise<void> {
    const r = await this.exchange(this.sign(marginAction(asset, false, usd), this.clock() + 30_000), true);
    if (!r.ok) throw new Error(r.error);
  }

  async transferToPerp(usd: number): Promise<void> {
    this.reach();
    // In micro-USDC, as Hyperliquid counts it: a balance a float hair under the amount (10000 − 6659.1) holds it.
    if (!(usd > 0 && Math.round(usd * 1e6) <= Math.round(this.spot * 1e6))) throw new Error(`Insufficient spot balance to transfer ${usd} USDC.`);
    this.spot = Math.max(0, this.spot - usd);
    this.free += usd;
  }

  // ── Keyed (perp/keyed.ts) ──────────────────────────────────────────────────────────────────────────────────────

  async placeOrder(o: KeyedOrder): Promise<OrderReply> {
    const signed = this.sign(orderAction(o), o.expiresAfter);
    await o.keep?.(structuredClone(signed));
    const r = await this.exchange(signed, true);
    return r.ok ? { status: "filled", ...r.fill! } : { status: "refused", error: r.error };
  }

  async sendMargin(p: { asset: number; isBuy: boolean; usd: number }, o: SignedSend): Promise<HlReply> {
    const signed = this.sign(marginAction(p.asset, p.isBuy, p.usd), o.expiresAfter);
    await o.beforeSend(structuredClone(signed));
    return replyOf(await this.exchange(signed, true));
  }

  async sendLeverage(p: { asset: number; leverage: number }, o: SignedSend): Promise<HlReply> {
    const signed = this.sign({ type: "updateLeverage", asset: p.asset, isCross: false, leverage: p.leverage }, o.expiresAfter);
    await o.beforeSend(structuredClone(signed));
    return replyOf(await this.exchange(signed, true));
  }

  async resubmit(signed: SignedHlAction): Promise<HlReply> {
    return replyOf(await this.exchange(structuredClone(signed), false));
  }

  async fence(nonce: number): Promise<"accepted" | "duplicate" | "tooLow"> {
    return fenceResult(replyOf(await this.exchange(this.sign({ type: "noop" }, this.clock() + 30_000, nonce), false)));
  }

  // ── Test controls ──────────────────────────────────────────────────────────────────────────────────────────────

  /** The oracle price funding is paid at; undefined: the mark. */
  setOracle(price?: number): void {
    this.oracle = price;
  }

  /** The market's current (forecast) hourly funding rate, as readMarket reports it. */
  setFundingRate(rate: number): void {
    this.market = { ...this.market, fundingRateHourly: rate };
  }

  /** Move the mark (and the mid: the book, where IOC orders fill; `mid` sets it apart); liquidates below maintenance margin. */
  setMark(mark: number, mid = mark): void {
    this.market = { ...this.market, mark, mid };
    const p = this.position;
    if (p && this.equity(p) < this.maintenance(p)) this.position = null;
  }

  /** One hourly funding payment at `rate` (default: the market's current rate): −size × the oracle price × rate. */
  payFunding(rate = this.market.fundingRateHourly, price = this.oracle ?? this.market.mark): void {
    if (!this.position) return;
    const usdc = -this.position.size * price * rate;
    this.position.margin += usdc;
    if (this.position.fundingSinceOpen !== undefined) this.position.fundingSinceOpen -= usdc;
    this.fundings.push({ at: this.hlNow(), usdc });
  }

  /** Credit USDC to the account (a deposit or a bridged transfer arriving), to perps or spot. */
  credit(usd: number, to: "perp" | "spot" = "perp"): void {
    if (to === "perp") this.free += usd;
    else this.spot += usd;
  }

  /** Take USDC out of the free perp balance (a withdrawal, e.g. a bridged transfer leaving). */
  withdraw(usd: number): void {
    // Margin moves are whole micro-USDC: within one of what is free, all of it goes.
    if (!(usd > 0 && usd <= this.free + 1e-6)) throw new Error(`Insufficient balance to withdraw ${usd} USDC.`);
    this.free = Math.max(0, this.free - usd);
  }

  // ── The /exchange pipeline ─────────────────────────────────────────────────────────────────────────────────────

  /** Signs as the account would (a stand-in signature, checked on receipt); its nonce from this venue's clock, never repeated. */
  private sign(action: Record<string, unknown>, expiresAfter: number, nonce?: number): SignedHlAction {
    if (nonce === undefined) nonce = this.lastNonce = Math.max(this.clock(), this.lastNonce + 1);
    return { action, nonce, expiresAfter, signature: signatureOf(action, nonce, expiresAfter) };
  }

  /** Reads and requests fail while the venue is down; payloads in transit whose time came are delivered first. */
  private reach(): void {
    this.deliver();
    if (this.armed.down) throw new HlTransportError("paper Hyperliquid is down");
  }

  private deliver(): void {
    const now = this.clock();
    for (let i = 0; i < this.inTransit.length; ) {
      const t = this.inTransit[i]!;
      if (t.deliverAt > now) {
        i++;
        continue;
      }
      this.inTransit.splice(i, 1);
      this.process(t.signed, t.deliverAt - this.skewMs, t.visibleAfterMs, true);
    }
  }

  /** One /exchange request: lost on the way (a fault), processed, and its reply lost (a fault). */
  private async exchange(signed: SignedHlAction, fresh: boolean): Promise<Reply> {
    this.reach();
    const lostUntil = fresh ? undefined : this.lostResends.get(signed.nonce);
    if (lostUntil !== undefined && this.clock() <= lostUntil) throw new HlTransportError("paper Hyperliquid: the re-submission was lost before it reached the venue");
    const before = this.armed.before;
    if (before) {
      this.armed.before = undefined;
      if (before.resends) this.lostResends.set(signed.nonce, signed.expiresAfter);
      const at = typeof before.deliverAt === "function" ? before.deliverAt(signed) : before.deliverAt;
      if (at !== undefined) this.inTransit.push({ signed: structuredClone(signed), deliverAt: at, visibleAfterMs: before.visibleAfterMs });
      throw new HlTransportError("paper Hyperliquid: the request was lost before it reached the venue");
    }
    const after = this.armed.after;
    this.armed.after = undefined;
    const reply = this.process(signed, this.hlNow(), after?.visibleAfterMs ?? 0, fresh);
    if (after) throw new HlTransportError("paper Hyperliquid: the response was lost");
    return reply;
  }

  /** Hyperliquid's handling of a signed action at time `at`. */
  private process(signed: SignedHlAction, at: number, visibleAfterMs: number, fresh: boolean): Reply {
    const { action, nonce, expiresAfter } = signed;
    const type = String(action.type);
    const done = (r: Reply, extra: Partial<ProcessedAction> = {}): Reply => {
      this.processed.push({ nonce, type, at, ok: r.ok, ...(r.ok ? {} : { error: r.error }), ...extra });
      return r;
    };
    if (signed.signature.r !== signatureOf(action, nonce, expiresAfter).r) return done({ ok: false, error: `User or API Wallet ${keccak256(signed.signature.r).slice(0, 42)} does not exist.` });
    if (this.used.has(nonce)) return done({ ok: false, error: `Invalid nonce: duplicate nonce ${nonce}` });
    if (nonce > at + NONCE_AHEAD) return done({ ok: false, error: `Invalid nonce: nonce too high ${nonce} > ${at + NONCE_AHEAD}` });
    const smallest = this.highest.length >= NONCE_WINDOW ? this.highest[0]! : -Infinity;
    this.useNonce(nonce);
    if (nonce < smallest) return done({ ok: false, error: `Invalid nonce: nonce too low ${nonce} < ${smallest}` });
    const order = type === "order" ? (action.orders as { c?: Hex; p: string }[])[0] : undefined;
    const tags = order ? { cloid: order.c ?? null, limitPrice: order.p } : {};
    if (expiresAfter < at) return done({ ok: false, error: "Action already expired" }, tags);
    this.armed.visibleAfterMs = visibleAfterMs;
    if (fresh && type !== "noop" && (this.armed.reject > 0 || this.armed.rejectUntil !== undefined)) {
      if (this.armed.reject > 0) this.armed.reject--;
      const error = "paper Hyperliquid: refused (armed fault)";
      if (type === "order") this.record(action, at, 0, 0, "rejected");
      return done({ ok: false, error }, tags);
    }
    switch (type) {
      case "noop":
        return done({ ok: true });
      case "order": {
        const r = this.applyOrder(action, at);
        return done(r, { ...tags, filled: r.ok ? r.fill!.size : 0 });
      }
      case "updateIsolatedMargin": {
        const usd = Number(action.ntli) / 1e6;
        const error = this.applyMargin(Number(action.asset), usd);
        return done(error ? { ok: false, error } : { ok: true }, { usd });
      }
      case "updateLeverage": {
        const error = this.applyLeverage(Number(action.asset), Number(action.leverage), action.isCross === true);
        return done(error ? { ok: false, error } : { ok: true });
      }
      default:
        return done({ ok: false, error: `paper Hyperliquid: unsupported action ${type}` });
    }
  }

  private useNonce(nonce: number): void {
    this.used.add(nonce);
    if (this.highest.length >= NONCE_WINDOW && nonce < this.highest[0]!) return;
    const i = this.highest.findIndex((n) => n > nonce);
    this.highest.splice(i < 0 ? this.highest.length : i, 0, nonce);
    if (this.highest.length > NONCE_WINDOW) this.highest.shift();
  }

  private record(action: Record<string, unknown>, at: number, filled: number, avgPrice: number, status: string): number {
    const o = (action.orders as { b: boolean; s: string; c?: Hex }[])[0]!;
    const oid = this.nextOid++;
    this.orders.push({ oid, cloid: o.c ?? null, side: o.b ? "buy" : "sell", origSize: Number(o.s), filled, avgPrice, status, timestamp: at, visibleAt: at + this.armed.visibleAfterMs });
    return oid;
  }

  private applyOrder(action: Record<string, unknown>, at: number): Reply {
    const o = (action.orders as { a: number; b: boolean; p: string; s: string; r: boolean }[])[0]!;
    const { mark, mid, szDecimals } = this.market;
    const refuse = (error: string, status?: string): Reply => {
      if (status) this.record(action, at, 0, 0, status);
      return { ok: false, error };
    };
    if (o.a !== this.market.asset) return refuse(`unknown asset ${o.a}`);
    const lot = lotOf(szDecimals);
    const lots = Math.round(Number(o.s) / lot);
    if (!(lots > 0) || Math.abs(lots * lot - Number(o.s)) > lot * 1e-6) return refuse(`Order has invalid size ${o.s}`);
    if (!validPrice(o.p, szDecimals)) return refuse(`Order has invalid price ${o.p}`, "tickRejected");
    const dir = o.b ? 1 : -1;
    // IOC: fills at the book (the mid) when the limit allows it.
    if (dir > 0 ? Number(o.p) < mid : Number(o.p) > mid) return refuse("Order could not immediately match against any resting orders.", "iocCancelRejected");
    const held = this.position?.size ?? 0;
    const heldLots = Math.round(Math.abs(held) / lot);
    // Lots that reduce the current position, then lots that grow one (on the other side after a flip).
    let reducing = Math.sign(held) === -dir ? Math.min(lots, heldLots) : 0;
    if (o.r && reducing === 0) return refuse("Reduce only order would increase position.", "reduceOnlyRejected");
    let growing = o.r ? 0 : lots - reducing;
    // $10 minimum at the mark, reduce-only included, except an order for at least the whole remaining position (an
    // oversized reduce-only fills only the position; a plain one must be exactly its size, or it would open a dust flip).
    const closesAll = heldLots > 0 && reducing === heldLots && (o.r || growing === 0);
    if (lots * lot * mark < MIN_ORDER_USD && !closesAll) return refuse(`Order must have minimum value of $${MIN_ORDER_USD}.`, "minTradeNtlRejected");
    const share = this.armed.partial;
    if (share !== undefined) {
      const fillable = Math.floor(lots * share + 1e-9);
      this.armed.partial = undefined;
      reducing = Math.min(reducing, fillable);
      growing = Math.min(growing, fillable - reducing);
      if (reducing + growing === 0) return refuse("Order could not immediately match against any resting orders.", "iocCancelRejected");
    }
    // Growth takes, per lot, mark / leverage plus the fill's distance on the wrong side of the mark.
    const perLot = lot * (mark / this.setting.value + dir * (mid - mark));
    if (growing > 0) growing = Math.min(growing, Math.floor(this.free / perLot + 1e-9));
    if (growing === 0 && reducing === 0) return refuse("Insufficient margin to place order.", "perpMarginRejected");
    // Sizes as the decimals Hyperliquid deals in (lots × 10^−szDecimals is not exact in binary floating point, and
    // Node 22 and 24 even round 10 ** −5 differently): a full fill moves exactly the margin its order size implies.
    if (reducing > 0) this.reduce(wholeLots(reducing * lot, szDecimals), mid);
    if (growing > 0) this.grow(dir * wholeLots(growing * lot, szDecimals), mid);
    const size = wholeLots((reducing + growing) * lot, szDecimals);
    // Hyperliquid reports an IOC cut short by free USDC as "filled" (measured); one cut short by the book (a
    // partialFill fault) as "canceled" (not measured).
    const oid = this.record(action, at, size, mid, share !== undefined ? "canceled" : "filled");
    return { ok: true, fill: { size, avgPrice: mid, oid } };
  }

  private applyLeverage(asset: number, leverage: number, isCross: boolean): string | undefined {
    if (asset !== this.market.asset) return `unknown asset ${asset}`;
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > this.market.maxLeverage) return `Invalid leverage value ${leverage}`;
    const p = this.position;
    const type = isCross ? "cross" : "isolated";
    // Not measured: the paper venue keeps a position's margin type for its life.
    if (p && type !== this.setting.type) return "Cannot switch leverage type with open position.";
    if (p && leverage < this.setting.value && this.equity(p) < this.notional(p) / leverage) {
      return "Isolated position does not have sufficient margin available to decrease leverage. To decrease leverage, add margin to the position.";
    }
    this.setting = { type, value: leverage };
  }

  private applyMargin(asset: number, usd: number): string | undefined {
    if (asset !== this.market.asset) return `unknown asset ${asset}`;
    const p = this.position;
    if (!p) return "Cannot update margin for empty position.";
    if (this.setting.type === "cross") return "Cannot update margin for cross position.";
    // Amounts are whole micro-USDC (ntli): an add rounded up within a micro-USDC of what is free takes all of it.
    if (usd > 0 && usd > this.free + 1e-6) return "Insufficient margin to add to the position.";
    // The floor counts the margin with unrealized PnL: unrealized profit is removable.
    if (usd < 0 && this.equity(p) + usd < removalFloor(this.notional(p), this.setting.value)) return "Position does not have sufficient margin for reduction.";
    p.margin += usd;
    this.free = Math.max(0, this.free - usd);
  }

  private grow(size: number, fill: number) {
    const { mark, szDecimals } = this.market;
    const p = (this.position ??= { size: 0, entry: fill, margin: 0, fundingSinceOpen: 0 });
    // Margined at the mark, plus what the fill was on the wrong side of it.
    const take = Math.abs(size) * (mark / this.setting.value + Math.sign(size) * (fill - mark));
    this.free -= take;
    p.margin += take - Math.abs(size) * fill * TAKER_FEE;
    p.entry = (Math.abs(p.size) * p.entry + Math.abs(size) * fill) / (Math.abs(p.size) + Math.abs(size));
    p.size = wholeLots(p.size + size, szDecimals);
  }

  private reduce(size: number, fill: number) {
    const { szDecimals } = this.market;
    const p = this.position!;
    const share = size / Math.abs(p.size);
    p.margin -= size * fill * TAKER_FEE;
    const released = p.margin * share;
    p.margin -= released;
    this.free += released + size * (fill - p.entry) * Math.sign(p.size);
    p.size = wholeLots(p.size - size * Math.sign(p.size), szDecimals);
    if (p.size === 0) {
      this.free += p.margin;
      this.position = null;
    }
  }

  private notional = (p: Position) => Math.abs(p.size) * this.market.mark;
  private equity = (p: Position) => p.margin + p.size * (this.market.mark - p.entry);
  /** Hyperliquid's rawUsd: equity − size × mark. */
  private raw = (p: Position) => p.margin - p.size * p.entry;
  private maintenance = (p: Position) => this.notional(p) * maintenanceMargin(this.market.maxLeverage);

  /** Hyperliquid's formula: price − side × margin_available / size / (1 − mm × side), margin_available = equity − maintenance. */
  private liquidationPrice(p: Position): number {
    const side = Math.sign(p.size);
    const mm = maintenanceMargin(this.market.maxLeverage);
    return Math.max(0, this.market.mark - (side * (this.equity(p) - this.maintenance(p))) / Math.abs(p.size) / (1 - mm * side));
  }
}

const orderAction = (o: Pick<KeyedOrder, "asset" | "side" | "size" | "limitPrice" | "reduceOnly"> & { cloid?: Hex }) => ({
  type: "order",
  orders: [{ a: o.asset, b: o.side === "buy", p: o.limitPrice, s: o.size, r: o.reduceOnly, t: { limit: { tif: "Ioc" } }, ...(o.cloid ? { c: o.cloid } : {}) }],
  grouping: "na",
});

const marginAction = (asset: number, isBuy: boolean, usd: number) => ({ type: "updateIsolatedMargin", asset, isBuy, ntli: Math.round(usd * 1e6) });

/** The paper's stand-in signature: a hash of exactly what was signed, so a changed payload no longer matches it. */
function signatureOf(action: unknown, nonce: number, expiresAfter: number): SignedHlAction["signature"] {
  const r = keccak256(stringToHex(JSON.stringify({ action, nonce, expiresAfter })));
  return { r, s: keccak256(r), v: 27 };
}

/** A positive marker of this stand-in's synthetic payload, never inferred from the process's selected mode. */
export function isPaperSignedAction(signed: SignedHlAction | undefined): boolean {
  if (!signed) return false;
  const expected = signatureOf(signed.action, signed.nonce, signed.expiresAfter);
  return signed.signature.r === expected.r && signed.signature.s === expected.s && signed.signature.v === expected.v;
}

const replyOf = (r: Reply): HlReply => (r.ok ? { status: "ok" } : classifyRefusal(r.error));


/** At most 5 significant figures and 6 − szDecimals decimals; whole numbers always pass. */
function validPrice(price: string, szDecimals: number): boolean {
  const n = Number(price);
  if (!(n > 0)) return false;
  if (Number.isInteger(n)) return true;
  const [whole = "", decimals = ""] = String(n).split(".");
  return decimals.length <= 6 - szDecimals && (whole.replace(/^0+/, "") + decimals).replace(/^0+/, "").length <= 5;
}
