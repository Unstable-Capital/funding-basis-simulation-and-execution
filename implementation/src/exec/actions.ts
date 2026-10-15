/**
 * The journaled actions of the engine (engine/types.ts Actions; SERVICE-PLAN decision 5), one per step kind. Each one:
 *
 * 1. reaches its fault points (`before|after:<kind>.<quote|intent|send|sent|confirmed>`, exec/drill.ts);
 * 2. reads its venue fresh and compares it with ctx.pre (compare-and-set): a mismatch returns `stale` having done
 *    nothing. Only fields present in ctx.pre are compared, against the venue's raw reading (wallet and freeMargin with
 *    nothing staged taken out);
 * 3. records each key (ctx.record, fsynced) before its external action, and settles it (ctx.settled) before it
 *    returns a result or throws a known class; a key whose outcome it cannot learn stays open (ActionError "unknown")
 *    for resume() and settle();
 * 4. reads the venue back after the action (Base pinned at the receipt's block, Hyperliquid polled until it shows it).
 *
 * Base steps go through TxLane (chain/txlane.ts) and the LongResizer (executor/executor.ts); Hyperliquid steps through
 * the keyed API (perp/keyed.ts) with the measured rules of test/testnet/HL-RULES.md; bridge steps through the Bridge,
 * whose journal the transfer is adopted from.
 */
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { formatUnits, parseUnits } from "viem";
import { feeCapUsd } from "../bridge/config.ts";
import type { BridgeNetwork, EvmChain } from "../bridge/addresses.ts";
import { BRIDGE_KIND, transferFromJournal, transferOf, TransferInFlightError, type Bridge, type StandIn, type Transfer } from "../bridge/types.ts";
import { errorLine } from "../chain/rpc.ts";
import { TxPendingError, TxRefusedError, type TxLane, type TxPoint } from "../chain/txlane.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import {
  ActionError,
  cloidFor,
  EPISODE_KIND,
  episodeStep,
  EXECUTION,
  stepKey,
  type ActionContext,
  type ActionKey,
  type ActionResult,
  type Actions,
  type FaultPoint,
  type KnownSettlement,
  type LegState,
  type LongResizeContext,
  type LongResizer,
  type OpenAction,
  type Settlement,
} from "../engine/types.ts";
import type { Logger } from "../log/logger.ts";
import { ORACLE_PRICE_SCALE } from "../markets/morpho/math.ts";
import type { Call, LendingMarket } from "../markets/types.ts";
import { HlTransportError, type HlReply, type KeyedHyperliquid, type SignedSend } from "../perp/keyed.ts";
import { MIN_ORDER_USD, removalFloor, TAKER_FEE } from "../perp/venue.ts";
import { ADVERSE_MOVE } from "../rebalance/policy.ts";
import type { Journal } from "../state/journal.ts";
import { buyOracleCheck, sellOracleCheck } from "../strategy/long.ts";
import { bumpMinOut, DrillError, DrillReject, fireFault, isKill, killProcess } from "./drill.ts";
import { awaitHlOrder, lookHlOrder, settleSigned, type HlKeyDeps, type HlOrderKey, type HlSignedKey } from "./hl-keys.ts";
import { baseLegs, hlLegs, hlShows, type BaseReading, type BaseReads, type HlReading } from "./snapshot.ts";

/** The lending leg: TxLane for every transaction, the resize API for the long, borrow and repay calls, pinned reads. */
export interface BaseSide {
  lane: TxLane;
  lending: Pick<LendingMarket, "prepareBorrow" | "prepareRepay">;
  resizer: LongResizer;
  /** What prepareGrow / prepareShrink need: client, market, executor, user (the strategy wallet), swap settings. */
  resize: LongResizeContext;
  reads: BaseReads;
  /** Gas paid (wei) in USD, for costUsd; without it gas counts 0. */
  gasUsd?: (wei: bigint) => number | Promise<number>;
}

/** The bridge, and which of the journal's transfers are its own (transferOf). */
export interface BridgeSide {
  bridge: Bridge;
  route: { chain: EvmChain; network: BridgeNetwork | StandIn };
  /** How long bridgeOnce follows a transfer in flight (TransferInFlightError) before leaving its key open; default 10 min. */
  waitMs?: number;
}

export interface ActionsDeps {
  config: Config;
  market: MarketConfig;
  /** The process's one journal: the episode's intents (bridgeOnce's adoption) and the bridge's transfers. */
  journal: Journal;
  base?: BaseSide;
  hl?: KeyedHyperliquid;
  bridge?: BridgeSide;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Pause between Hyperliquid and bridge polls; default 1 s. */
  pollMs?: number;
  /** A drill's kill (default SIGKILL; sim-world throws SimulatedKill). */
  kill?: (point: FaultPoint) => never;
  log?: Logger;
}

/** A long trade below this is skipped (as the policy's resize: a swap of dust costs more than it moves). */
const MIN_LONG_TRADE_USD = 1;
/** A debt change below a cent is skipped. */
const MIN_DEBT_MOVE_USD = 0.01;
/** A margin change below a cent is skipped. */
const MIN_MARGIN_MOVE_USD = 0.01;
/** Debt grows with interest between the engine's read and the action's: up to 1 bp of it, plus $0.01, still matches. */
const DEBT_DRIFT = 1e-4;
/** Free USDC a growth asks for beyond its margin and slippage: the mark moving before it fills. */
const GROW_HEADROOM = ADVERSE_MOVE;

type HlStepKind = "resizeShort" | "addMargin" | "removeMargin";
type BaseStepKind = "resizeLong" | "borrow" | "repay";

/** The settlement as the journal takes it (knownSettlementSchema is strict). */
const known = (s: KnownSettlement): KnownSettlement =>
  s.status === "applied" ? { status: "applied", note: s.note, ...(s.block !== undefined && { block: s.block }), ...(s.transferId !== undefined && { transferId: s.transferId }) } : { status: "none", note: s.note };
const isKnown = (s: Settlement): s is KnownSettlement => s.status === "applied" || s.status === "none";

/** Where `seen` (the venue now) differs from ctx.pre, field by field; only fields both carry are compared. */
export function casMismatches(pre: LegState, seen: LegState, o: { lot?: number; collateralUnit?: number } = {}): string[] {
  const off: string[] = [];
  const both = <K extends keyof LegState>(k: K) => pre[k] !== undefined && seen[k] !== undefined;
  const diff = (k: keyof LegState) => Math.abs((pre[k] as number) - (seen[k] as number));
  if (both("collateral") && diff("collateral") > (o.collateralUnit ?? 0) / 2 + 1e-12) off.push(`collateral ${seen.collateral} (expected ${pre.collateral})`);
  if (both("short") && diff("short") >= (o.lot ?? 1e-9) / 2) off.push(`short ${seen.short} (expected ${pre.short})`);
  if (both("perpLeverage") && pre.perpLeverage !== seen.perpLeverage) off.push(`leverage ${seen.perpLeverage}x (expected ${pre.perpLeverage}x)`);
  if (both("debt") && (seen.debt! < pre.debt! - 0.01 || seen.debt! > pre.debt! * (1 + DEBT_DRIFT) + 0.01)) off.push(`debt ${seen.debt} (expected ${pre.debt} plus interest)`);
  for (const k of ["rawMargin", "wallet", "freeMargin"] as const) if (both(k) && diff(k) > 0.01) off.push(`${k} ${seen[k]} (expected ${pre[k]})`);
  return off;
}

/** A transfer's key outcome: applied once sent or later (a failure after the burn too), none if it failed before. */
export function transferSettlement(t: Transfer): Settlement {
  if (t.status === "pending") return { status: "pending", note: `transfer ${t.id} still pending${t.note ? ` (${t.note})` : ""}` };
  if (t.status === "failed") {
    if (t.sourceTx || t.hlNonce !== undefined) return { status: "applied", note: `transfer ${t.id} failed after its burn: CHECK MANUALLY (${t.note ?? "no note"})`, transferId: t.id };
    return { status: "none", note: `transfer ${t.id} failed before its burn: nothing was bridged (${t.note ?? "no note"})` };
  }
  return { status: "applied", note: `transfer ${t.id} ${t.status}${t.note ? ` (${t.note})` : ""}`, transferId: t.id };
}

/** The journaled actions over the given venues; a step whose venue is not given throws. */
export function createActions(d: ActionsDeps): Actions {
  return new JournaledActions(d);
}

class JournaledActions implements Actions {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly kill: (point: FaultPoint) => never;
  private readonly coin: string;

  constructor(private readonly d: ActionsDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.kill = d.kill ?? killProcess;
    this.coin = d.market.hedge.coin;
  }

  // ── Bridge ─────────────────────────────────────────────────────────────────────────────────────────────────────

  async quoteBridge(target: { direction: Transfer["direction"]; usd: number }, ctx: Pick<ActionContext, "fault">): Promise<{ feeUsd: number; etaSeconds: number }> {
    try {
      this.fire(ctx, "before:bridge.quote");
      const q = await this.quote(target);
      this.fire(ctx, "after:bridge.quote");
      return { feeUsd: Number(formatUnits(q.fee, 6)), etaSeconds: q.etaSeconds };
    } catch (err) {
      throw this.failure(err);
    }
  }

  async bridgeOnce(target: { direction: Transfer["direction"]; usd: number }, ctx: ActionContext): Promise<ActionResult> {
    const br = this.need(this.d.bridge, "the bridge");
    try {
      // One transfer per step: one that an earlier intent of this step started is adopted, never sent twice.
      const adopted = this.stepTransfer(ctx, target);
      if (adopted) {
        const s = transferSettlement(await br.bridge.status(adopted.id));
        if (s.status !== "applied") throw new ActionError("unknown", `step ${stepKey(ctx.episode, ctx.step)} has transfer ${adopted.id}: ${s.note}`);
        return { kind: "done", observed: {}, prices: { ts: this.now() }, costUsd: 0, transferId: adopted.id };
      }
      this.fire(ctx, "before:bridge.quote");
      const seen = await this.bridgeSource(target.direction);
      const stale = this.stale(ctx, seen);
      if (stale) return stale;
      const q = await this.quote(target);
      this.fire(ctx, "after:bridge.quote");
      const key: ActionKey = { kind: "bridge", stepKey: stepKey(ctx.episode, ctx.step), direction: target.direction, usd: target.usd };
      const feeUsd = Number(formatUnits(q.fee, 6));
      this.fire(ctx, "before:bridge.intent");
      ctx.record(key);
      this.beforeSending(ctx, "bridge", key);
      let t: Transfer;
      try {
        t = await br.bridge.send(q);
      } catch (err) {
        if (isKill(err)) throw err;
        if (!(err instanceof TransferInFlightError)) {
          ctx.settled(key, { status: "none", note: `nothing was bridged: ${errorLine(err)}` });
          throw new ActionError("refused", `bridge send refused: ${errorLine(err)}`, { cause: err });
        }
        t = await this.followTransfer(err.transfer.id, br);
      }
      this.fire(ctx, "after:bridge.send");
      const s = transferSettlement(t);
      if (!isKnown(s)) throw new ActionError("unknown", s.note);
      this.settle1(ctx, "bridge", key, s);
      if (s.status === "none") throw new ActionError("refused", s.note);
      this.fire(ctx, "before:bridge.confirmed");
      const observed = await this.bridgeSource(target.direction).catch(() => ({}));
      this.fire(ctx, "after:bridge.confirmed");
      return { kind: "done", observed, prices: { ts: this.now() }, costUsd: feeUsd, transferId: t.id };
    } catch (err) {
      throw this.failure(err);
    }
  }

  // ── Base ───────────────────────────────────────────────────────────────────────────────────────────────────────

  async ensureLong(target: { collateral: number; equityUsd?: number }, ctx: ActionContext): Promise<ActionResult> {
    const b = this.need(this.d.base, "Base");
    const K = "resizeLong";
    const { collateral: col, loan } = this.d.market;
    try {
      this.fire(ctx, `before:${K}.quote`);
      const r = await this.readBase();
      const stale = this.stale(ctx, baseLegs(r, this.d.market), { collateralUnit: 1 / 10 ** col.decimals });
      if (stale) return stale;
      const want = parseUnits(target.collateral.toFixed(col.decimals), col.decimals);
      const delta = want - r.position.collateral;
      const tradedUsd = Math.abs(Number(formatUnits(delta, col.decimals))) * r.oracle;
      if (delta === 0n || tradedUsd < MIN_LONG_TRADE_USD) return this.baseDone(r);
      let calls: Call[];
      try {
        if (delta > 0n) {
          // At the oracle (Morpho's price, which the quote is checked against): Δq × price, the equity taken first.
          const value = (delta * r.oraclePrice) / ORACLE_PRICE_SCALE;
          const asked = parseUnits(Math.max(0, target.equityUsd ?? 0).toFixed(loan.decimals), loan.decimals);
          const equity = asked < value ? asked : value;
          const debt = value - equity;
          if (debt <= 0n) throw new ActionError("infeasible", `growing the long by ${formatUnits(delta, col.decimals)} ${col.symbol} needs a flash loan; ${formatUnits(equity, loan.decimals)} of equity covers it all`);
          const plan = await b.resizer.prepareGrow({ ...b.resize, debt, equity, check: buyOracleCheck(this.d.config, r.oraclePrice, debt + equity) });
          if (plan.issues.length) throw new ActionError("refused", `grow long refused: ${plan.issues.join("; ")}`);
          calls = plan.calls;
        } else {
          const plan = await b.resizer.prepareShrink({ ...b.resize, position: { collateral: r.position.collateral, debt: r.position.debt }, collateral: -delta, check: sellOracleCheck(this.d.config, r.oraclePrice) });
          calls = plan.calls;
        }
      } catch (err) {
        if (err instanceof ActionError || isKill(err)) throw err;
        throw new ActionError("refused", `resize long not quoted: ${errorLine(err)}`, { cause: err });
      }
      if (this.fire(ctx, `after:${K}.quote`) === "minOutBump") calls = [...calls.slice(0, -1), bumpMinOut(calls.at(-1)!)];
      return await this.sendCalls(K, calls, ctx);
    } catch (err) {
      throw this.failure(err);
    }
  }

  async ensureDebt(target: { debt: number }, ctx: ActionContext): Promise<ActionResult> {
    const b = this.need(this.d.base, "Base");
    const { loan } = this.d.market;
    const user = b.resize.user;
    try {
      const guess: BaseStepKind = ctx.pre.debt !== undefined && target.debt < ctx.pre.debt ? "repay" : "borrow";
      this.fire(ctx, `before:${guess}.quote`);
      const r = await this.readBase();
      const stale = this.stale(ctx, baseLegs(r, this.d.market));
      if (stale) return stale;
      const want = parseUnits(Math.max(0, target.debt).toFixed(loan.decimals), loan.decimals);
      const delta = want - r.position.debt;
      const K: BaseStepKind = delta < 0n ? "repay" : "borrow";
      if (Math.abs(Number(formatUnits(delta, loan.decimals))) < MIN_DEBT_MOVE_USD) return this.baseDone(r);
      let calls: Call[];
      if (K === "borrow") calls = await b.lending.prepareBorrow(user, delta);
      else {
        // To zero by shares (no dust left), pulling up to the debt + 0.1% for interest; otherwise exactly the amount.
        const all = want === 0n;
        const pull = all ? r.position.debt + r.position.debt / 1000n + 1n : -delta;
        if (r.walletLoan < pull) throw new ActionError("infeasible", `repaying ${formatUnits(pull, loan.decimals)} ${loan.symbol} needs it in the wallet, which holds ${formatUnits(r.walletLoan, loan.decimals)}`);
        calls = await b.lending.prepareRepay(user, all ? "all" : -delta);
      }
      this.fire(ctx, `after:${K}.quote`);
      return await this.sendCalls(K, calls, ctx);
    } catch (err) {
      throw this.failure(err);
    }
  }

  // ── Hyperliquid ────────────────────────────────────────────────────────────────────────────────────────────────

  async ensureShort(target: { size: number }, ctx: ActionContext): Promise<ActionResult> {
    const K = "resizeShort";
    try {
      this.fire(ctx, `before:${K}.quote`);
      let r = await this.readHl();
      const lot = 1 / 10 ** r.market.szDecimals;
      this.checkShortable(r);
      const stale = this.stale(ctx, hlLegs(r), { lot });
      if (stale) return stale;
      this.fire(ctx, `after:${K}.quote`);
      const held = hlLegs(r).short!;
      // Whole lots, truncated; nothing to do under one.
      const lots = Math.floor(Math.abs(target.size - held) / lot + 1e-9);
      if (lots === 0) return this.hlDone(r, 0);
      const { mark } = r.market;
      if (target.size < held) {
        // Reduce-only. Every order is ≥ $10, reduce-only too, except one for the whole remaining size.
        const closing = target.size < lot / 2;
        // In decimals: lots × 10^−szDecimals is not exact in binary (1000 × 10 ** −5 formats as 0.00999).
        const size = closing ? held : lots / 10 ** r.market.szDecimals;
        if (!closing && size * mark < MIN_ORDER_USD) {
          throw new ActionError("infeasible", `reducing the short by ${size} ${this.coin} (${(size * mark).toFixed(2)} USD) is under Hyperliquid's $${MIN_ORDER_USD} minimum, which reduce-only orders meet too; only the whole remaining size is exempt`);
        }
        return await this.order(K, { side: "buy", size, reduceOnly: true }, r, ctx);
      }
      const size = lots / 10 ** r.market.szDecimals;
      if (size * mark < MIN_ORDER_USD) throw new ActionError("infeasible", `growing the short by ${size} ${this.coin} (${(size * mark).toFixed(2)} USD) is under Hyperliquid's $${MIN_ORDER_USD} minimum`);
      // A new short opens at the episode's setting; with no position the setting moves freely.
      if (!r.state.position && ctx.pre.perpLeverage !== undefined && r.state.leverage.value !== ctx.pre.perpLeverage) {
        r = await this.setLeverage(K, ctx.pre.perpLeverage, r, ctx);
      }
      // Free USDC for the growth: notional / leverage at the mark, what the fill may sit under the mark, and headroom.
      const limit = Number(this.limitPrice(r, "sell", ctx));
      const need = (lev: number) => size * (mark / lev + Math.max(0, mark - limit)) * (1 + GROW_HEADROOM);
      const free = () => hlLegs(r).freeMargin!;
      if (free() < need(r.state.leverage.value) && r.state.position) {
        // Surplus margin first, down to the removal floor with headroom.
        const move = microUp(Math.min(this.removable(r), need(r.state.leverage.value) - free()));
        if (move >= MIN_MARGIN_MOVE_USD) r = await this.moveMargin(K, -move, r, ctx);
      }
      if (free() < need(r.state.leverage.value)) {
        // Then the setting: the lowest whole leverage at which the order fits (raising keeps the margin).
        for (let lev = r.state.leverage.value + 1; lev <= r.market.maxLeverage; lev++) {
          if (need(lev) <= free()) {
            r = await this.setLeverage(K, lev, r, ctx);
            break;
          }
        }
      }
      // Hyperliquid fills the whole lots free USDC covers: a partial fill is a result, its remainder the next attempt.
      return await this.order(K, { side: "sell", size, reduceOnly: false }, r, ctx);
    } catch (err) {
      throw this.failure(err);
    }
  }

  async ensureMargin(target: { rawMargin: number }, ctx: ActionContext): Promise<ActionResult> {
    try {
      const guess: HlStepKind = ctx.pre.rawMargin !== undefined && target.rawMargin < ctx.pre.rawMargin ? "removeMargin" : "addMargin";
      this.fire(ctx, `before:${guess}.quote`);
      const r = await this.readHl();
      this.checkShortable(r);
      const stale = this.stale(ctx, hlLegs(r), { lot: 1 / 10 ** r.market.szDecimals });
      if (stale) return stale;
      const p = r.state.position;
      if (!p) throw new ActionError("infeasible", `no ${this.coin} position to move margin on`);
      const delta = target.rawMargin - p.rawMargin;
      const K: HlStepKind = delta < 0 ? "removeMargin" : "addMargin";
      if (Math.abs(delta) < MIN_MARGIN_MOVE_USD) return this.hlDone(r, 0);
      this.fire(ctx, `after:${K}.quote`);
      let usd: number;
      if (delta > 0) {
        usd = microDown(Math.min(delta, hlLegs(r).freeMargin!));
        if (usd < MIN_MARGIN_MOVE_USD) throw new ActionError("infeasible", `no free USDC to add (${hlLegs(r).freeMargin} free)`);
      } else {
        // Removals stop at the removal floor, with headroom for the mark moving before the move lands.
        usd = -microDown(Math.min(-delta, this.removable(r)));
        if (-usd < MIN_MARGIN_MOVE_USD) throw new ActionError("infeasible", `the margin is at the removal floor (max(notional / leverage, 10%) with ${ADVERSE_MOVE * 100}% headroom)`);
      }
      const after = await this.moveMargin(K, usd, r, ctx);
      const short = Math.abs(usd) < Math.abs(delta) - MIN_MARGIN_MOVE_USD;
      return { kind: short ? "partial" : "done", observed: hlLegs(after), prices: { mark: after.market.mark, ts: this.now() }, costUsd: 0 };
    } catch (err) {
      throw this.failure(err);
    }
  }

  // ── Resume ─────────────────────────────────────────────────────────────────────────────────────────────────────

  async settle(open: OpenAction, ctx: Pick<ActionContext, "record" | "settled" | "fault" | "urgent">): Promise<Settlement> {
    const key = open.key;
    let s: Settlement;
    switch (key.kind) {
      case "baseTx":
        // TxLane journals what it learns (and records a cancel past the deadline) itself.
        return this.need(this.d.base, "Base").lane.settle(key, ctx);
      case "hlOrder":
        this.need(this.d.hl, "Hyperliquid");
        s = await lookHlOrder(key, this.hlDeps());
        break;
      case "hlMargin":
      case "hlLeverage":
        this.need(this.d.hl, "Hyperliquid");
        s = await settleSigned(key, this.hlDeps());
        break;
      case "bridge": {
        const br = this.need(this.d.bridge, "the bridge");
        const amount = parseUnits(key.usd.toFixed(6), 6);
        const t = this.transfers().find((x) => x.direction === key.direction && x.amount === amount && x.startedAt >= open.since);
        if (!t) s = { status: "none", note: `no ${key.direction} transfer of ${key.usd} USDC started since the intent (${open.since})` };
        else {
          try {
            s = transferSettlement(await br.bridge.status(t.id));
          } catch (err) {
            s = { status: "pending", note: `transfer ${t.id}: status unreadable (${errorLine(err)})` };
          }
        }
        break;
      }
    }
    if (isKnown(s)) ctx.settled(key, known(s));
    return s;
  }

  // ── Base helpers ───────────────────────────────────────────────────────────────────────────────────────────────

  private async readBase(minBlock?: number): Promise<BaseReading> {
    try {
      return await this.need(this.d.base, "Base").reads.read({ minBlock });
    } catch (err) {
      if (err instanceof ActionError) throw err;
      throw new ActionError("transient", `Base unreadable: ${errorLine(err)}`, { cause: err });
    }
  }

  /** Send the calls in order through TxLane, one key each, each settled before the next; then read back at the last receipt's block. */
  private async sendCalls(K: BaseStepKind, calls: Call[], ctx: ActionContext): Promise<ActionResult> {
    const b = this.need(this.d.base, "Base");
    let costWei = 0n;
    let block = 0;
    for (const call of calls) {
      let out;
      try {
        out = await b.lane.send(call, { record: (k) => ctx.record(k), settled: (k, s) => ctx.settled(k, s), urgent: ctx.urgent, at: (p) => this.txPoint(ctx, K, p) });
      } catch (err) {
        if (err instanceof TxRefusedError) throw new ActionError("refused", err.message, { cause: err, costUsd: await this.gas(costWei) });
        if (err instanceof TxPendingError) throw new ActionError("unknown", err.message, { cause: err, costUsd: await this.gas(costWei) });
        throw err;
      }
      costWei += out.costWei;
      if (out.status === "reverted") throw new ActionError("reverted", `${call.description}: reverted (${out.note})`, { costUsd: await this.gas(costWei) });
      if (out.status === "cancelled") throw new ActionError("transient", `${call.description}: never landed (${out.note})`, { costUsd: await this.gas(costWei) });
      block = Number(out.receipt.blockNumber);
    }
    let r: BaseReading | undefined;
    try {
      r = await this.need(this.d.base, "Base").reads.read({ minBlock: block });
    } catch (err) {
      // Every key is settled: the outcome is known, only the read-back failed; the engine's next reading pins at this block.
      this.d.log?.warn("actions.readback", { step: K, block, error: errorLine(err) });
    }
    const costUsd = await this.gas(costWei);
    if (!r) return { kind: "done", observed: {}, prices: { block, ts: this.now() }, costUsd };
    return { kind: "done", observed: baseLegs(r, this.d.market), prices: { oracle: r.oracle, block: r.block, ts: this.now() }, costUsd };
  }

  private baseDone(r: BaseReading): ActionResult {
    return { kind: "done", observed: baseLegs(r, this.d.market), prices: { oracle: r.oracle, block: r.block, ts: this.now() }, costUsd: 0 };
  }

  /** TxLane's boundaries as the step's fault points; `sent` is the broadcast returning. A Base reject only before the intent. */
  private txPoint(ctx: ActionContext, K: BaseStepKind, p: TxPoint): void {
    const [side, phase] = p.split(":") as ["before" | "after", "intent" | "send" | "confirmed"];
    this.fire(ctx, `${side}:${K}.${phase}`, p === "before:intent");
    if (p === "after:send") {
      this.fire(ctx, `before:${K}.sent`, false);
      this.fire(ctx, `after:${K}.sent`, false);
    }
  }

  private async gas(wei: bigint): Promise<number> {
    const f = this.d.base?.gasUsd;
    return f && wei > 0n ? await f(wei) : 0;
  }

  // ── Hyperliquid helpers ────────────────────────────────────────────────────────────────────────────────────────

  private hlDeps(): HlKeyDeps {
    return { hl: this.need(this.d.hl, "Hyperliquid"), coin: this.coin, now: this.now, sleep: this.sleep, pollMs: this.d.pollMs };
  }

  private async readHl(): Promise<HlReading> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    try {
      const [state, market] = await Promise.all([hl.readState(this.coin), hl.readMarket(this.coin)]);
      return { state, market };
    } catch (err) {
      throw new ActionError("transient", `Hyperliquid unreadable: ${errorLine(err)}`, { cause: err });
    }
  }

  /** Poll until Hyperliquid shows `done` (our action), for up to hlReadAfterWriteMs; else the outcome is unknown. */
  private async hlShowing(expect: LegState, done?: (r: HlReading) => boolean): Promise<HlReading> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    const until = this.now() + EXECUTION.hlReadAfterWriteMs;
    let last: HlReading | undefined;
    let why = "";
    for (;;) {
      try {
        const [state, market] = await Promise.all([hl.readState(this.coin), hl.readMarket(this.coin)]);
        last = { state, market };
        const off = hlShows(last, expect);
        if (off.length === 0 && (!done || done(last))) return last;
        why = off.join(", ") || "not shown yet";
      } catch (err) {
        why = `unreadable (${errorLine(err)})`;
      }
      if (this.now() >= until) throw new ActionError("unknown", `Hyperliquid does not show our last action after ${EXECUTION.hlReadAfterWriteMs / 1000} s: ${why}`, last ? { observed: hlLegs(last) } : {});
      await this.sleep(this.d.pollMs ?? 1_000);
    }
  }

  private hlDone(r: HlReading, costUsd: number): ActionResult {
    return { kind: "done", observed: hlLegs(r), prices: { mark: r.market.mark, ts: this.now() }, costUsd };
  }

  private checkShortable(r: HlReading): void {
    const p = r.state.position;
    if (p && p.size > 0) throw new ActionError("infeasible", `the ${this.coin} position is a long (${p.size}): close it by hand`);
    if (p && r.state.leverage.type !== "isolated") throw new ActionError("infeasible", `the ${this.coin} position is cross-margined: make it isolated by hand`);
  }

  /** What margin can come off the short: down to max(N / lev, 10% N) at the mark ADVERSE_MOVE higher, plus the loss getting there. */
  private removable(r: HlReading): number {
    const p = r.state.position;
    if (!p) return 0;
    const size = Math.abs(p.size);
    const moved = r.market.mark * (1 + ADVERSE_MOVE);
    const floor = removalFloor(size * moved, r.state.leverage.value) + size * (moved - r.market.mark);
    return Math.max(0, p.margin - floor);
  }

  private limitPrice(r: HlReading, side: "buy" | "sell", ctx: ActionContext): string {
    const bps = ctx.slippageBps ?? this.d.config.execution.slippageBps;
    // Whole basis points keep the product exact (see planPerpOrder).
    return formatPrice((r.market.mid * (10_000 + (side === "sell" ? -bps : bps))) / 10_000, r.market.szDecimals);
  }

  /** One IOC order under this attempt's cloid, recorded first; a lost reply is followed by its cloid to hlSettleAt. */
  private async order(K: HlStepKind, o: { side: "buy" | "sell"; size: number; reduceOnly: boolean }, r: HlReading, ctx: ActionContext): Promise<ActionResult> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    const cloid = cloidFor(ctx.episode, ctx.step, ctx.attempt);
    // Cloids are not unique on Hyperliquid: an order under a used one trades again. Each attempt signs one order.
    let prior;
    try {
      prior = await hl.orderStatus(cloid);
    } catch (err) {
      throw new ActionError("transient", `Hyperliquid unreadable: ${errorLine(err)}`, { cause: err });
    }
    if (prior.status === "order") throw new ActionError("infeasible", `cloid ${cloid} (attempt ${ctx.attempt}) already names order ${prior.oid}: each attempt needs its own`);
    const size = formatSize(o.size, r.market.szDecimals);
    const limitPrice = this.limitPrice(r, o.side, ctx);
    const expiresAfter = this.now() + EXECUTION.hlExpiresAfterMs;
    const key: HlOrderKey = { kind: "hlOrder", cloid, expiresAfter, side: o.side, size, reduceOnly: o.reduceOnly };
    this.fire(ctx, `before:${K}.intent`);
    ctx.record(key);
    this.beforeSending(ctx, K, key);
    let reply;
    try {
      reply = await hl.placeOrder({ asset: r.market.asset, side: o.side, size, limitPrice, reduceOnly: o.reduceOnly, cloid, expiresAfter });
    } catch (err) {
      if (!(err instanceof HlTransportError)) throw err;
    }
    this.fire(ctx, `after:${K}.send`);
    let filled: number;
    let avgPrice = r.market.mid;
    if (reply?.status === "filled") {
      filled = reply.size;
      avgPrice = reply.avgPrice;
      this.settle1(ctx, K, key, { status: "applied", note: `order ${reply.oid} (${cloid}) filled ${filled} of ${size} at ${avgPrice}` });
    } else if (reply?.status === "refused") {
      this.settle1(ctx, K, key, { status: "none", note: `order ${cloid} refused: ${reply.error}` });
      throw new ActionError("refused", `${o.side} ${size} ${this.coin}: ${reply.error}`);
    } else {
      // The reply was lost: the order is found by its cloid, or never placed once hlSettleAt has passed.
      const s = await awaitHlOrder(key, this.hlDeps());
      if (!isKnown(s)) throw new ActionError("unknown", s.note);
      this.settle1(ctx, K, key, known(s));
      if (s.status === "none") {
        if (s.found) throw new ActionError("refused", s.note);
        throw new ActionError("transient", `${s.note}; the next attempt places it under a new cloid`);
      }
      filled = s.filled ?? 0;
    }
    this.fire(ctx, `before:${K}.confirmed`);
    const held = hlLegs(r).short!;
    const lot = 1 / 10 ** r.market.szDecimals;
    const expect = Math.max(0, roundTo(held + (o.side === "sell" ? filled : -filled), r.market.szDecimals));
    const after = await this.hlShowing({ short: expect });
    this.fire(ctx, `after:${K}.confirmed`);
    const costUsd = filled * avgPrice * TAKER_FEE;
    const full = filled >= Number(size) - lot / 2;
    return { kind: full ? "done" : "partial", observed: hlLegs(after), prices: { mark: after.market.mark, ts: this.now() }, costUsd };
  }

  /** Set the isolated leverage. Never lowers it below what the margin on the position covers (N / new lev). */
  private async setLeverage(K: HlStepKind, leverage: number, r: HlReading, ctx: ActionContext): Promise<HlReading> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    const p = r.state.position;
    const current = r.state.leverage.value;
    if (p && leverage < current) {
      const needed = (Math.abs(p.size) * r.market.mark) / leverage;
      if (p.margin < needed) throw new ActionError("infeasible", `lowering the setting to ${leverage}x needs ${needed.toFixed(2)} of margin on the position, which holds ${p.margin.toFixed(2)}`);
    }
    await this.signed(K, { kind: "hlLeverage", leverage, pre: { leverage: current } }, (s) => hl.sendLeverage({ asset: r.market.asset, leverage }, s), ctx);
    this.fire(ctx, `before:${K}.confirmed`);
    const after = await this.hlShowing({}, (x) => x.state.leverage.value === leverage);
    this.fire(ctx, `after:${K}.confirmed`);
    return after;
  }

  /** Move `usd` of isolated margin (< 0 removes), exact to the micro-USDC; returns the reading that shows it. */
  private async moveMargin(K: HlStepKind, usd: number, r: HlReading, ctx: ActionContext): Promise<HlReading> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    const p = r.state.position!;
    await this.signed(K, { kind: "hlMargin", usd, pre: { rawMargin: p.rawMargin } }, (s) => hl.sendMargin({ asset: r.market.asset, isBuy: p.size > 0, usd }, s), ctx);
    this.fire(ctx, `before:${K}.confirmed`);
    const after = await this.hlShowing({ rawMargin: p.rawMargin + usd });
    this.fire(ctx, `after:${K}.confirmed`);
    return after;
  }

  /**
   * One signed margin or leverage move: its exact payload recorded (ctx.record) inside beforeSend, before it is sent;
   * a lost reply settled by the identical payload or a noop fence (exec/hl-keys.ts). Refused → ActionError("refused").
   */
  private async signed(
    K: HlStepKind,
    base: { kind: "hlMargin"; usd: number; pre: { rawMargin: number } } | { kind: "hlLeverage"; leverage: number; pre: { leverage: number } },
    send: (s: SignedSend) => Promise<HlReply>,
    ctx: ActionContext,
  ): Promise<KnownSettlement> {
    this.fire(ctx, `before:${K}.intent`);
    let key: HlSignedKey | undefined;
    let reply: HlReply | undefined;
    try {
      reply = await send({
        expiresAfter: this.now() + EXECUTION.hlExpiresAfterMs,
        beforeSend: (signed) => {
          key = { ...base, signed } as HlSignedKey;
          ctx.record(key);
          this.beforeSending(ctx, K, key);
        },
      });
    } catch (err) {
      // Not recorded (refused before signing) or stopped before the send: rethrown as is.
      if (!(err instanceof HlTransportError) || !key) throw err;
    }
    if (!key) throw new Error("a signed Hyperliquid action returned without handing over its payload");
    this.fire(ctx, `after:${K}.send`);
    const what = key.kind === "hlMargin" ? `margin move ${key.usd}` : `leverage ${key.leverage}x`;
    let s: Settlement;
    if (reply?.status === "ok") s = { status: "applied", note: `${what} applied (nonce ${key.signed.nonce})` };
    else if (reply?.status === "refused" || reply?.status === "tooLow") s = { status: "none", note: `${what} refused: ${reply.error}` };
    else s = await this.followSigned(key);
    if (!isKnown(s)) throw new ActionError("unknown", s.note);
    this.settle1(ctx, K, key, s);
    if (s.status === "none") throw new ActionError("refused", s.note);
    return s;
  }

  /** A signed move whose reply was lost: re-submit, then fence, until known (or give up: unknown, the key open). */
  private async followSigned(key: HlSignedKey): Promise<Settlement> {
    const giveUp = key.signed.expiresAfter + EXECUTION.hlReadAfterWriteMs * 2 + EXECUTION.hlClockSkewMs;
    for (;;) {
      const s = await settleSigned(key, this.hlDeps());
      if (isKnown(s) || s.status === "unknown" || this.now() >= giveUp) return s;
      await this.sleep(this.d.pollMs ?? 1_000);
    }
  }

  // ── Bridge helpers ─────────────────────────────────────────────────────────────────────────────────────────────

  private async quote(target: { direction: Transfer["direction"]; usd: number }) {
    const br = this.need(this.d.bridge, "the bridge");
    let q;
    try {
      q = await br.bridge.quote(parseUnits(target.usd.toFixed(6), 6), target.direction);
    } catch (err) {
      throw new ActionError("refused", `bridge quote refused: ${errorLine(err)}`, { cause: err });
    }
    const fee = Number(formatUnits(q.fee, 6));
    const cap = feeCapUsd(this.d.config.bridge, target.usd);
    if (fee > cap) throw new ActionError("refused", `bridging ${target.usd} USDC ${target.direction} costs ${fee}, over its ${cap.toFixed(2)} cap`);
    return q;
  }

  /** The bridge's transfers in the journal (open and ended), oldest first. */
  private transfers(): Transfer[] {
    const { route } = this.need(this.d.bridge, "the bridge");
    return this.d.journal
      .actions(BRIDGE_KIND)
      .filter((a) => transferOf(a, route.chain, route.network))
      .map(transferFromJournal);
  }

  /** A transfer an earlier intent of this step started (at or after the step's first bridge intent), unless it failed before its burn. */
  private stepTransfer(ctx: ActionContext, target: { direction: Transfer["direction"] }): Transfer | undefined {
    const first = this.d.journal
      .action(ctx.episode)
      ?.steps.find((e) => e.kind === EPISODE_KIND && e.step === episodeStep("intent", ctx.step) && (e.data.key as { kind?: string } | undefined)?.kind === "bridge");
    if (!first) return undefined;
    return this.transfers().find((t) => t.direction === target.direction && t.startedAt >= first.at && transferSettlement(t).status !== "none");
  }

  /** The source side of a transfer, for the compare-and-set: the wallet (to Hyperliquid) or free perps USDC (from it). */
  private async bridgeSource(direction: Transfer["direction"]): Promise<LegState> {
    if (direction === "toHyperCore") return this.d.base ? { wallet: baseLegs(await this.readBase(), this.d.market).wallet } : {};
    return this.d.hl ? { freeMargin: hlLegs(await this.readHl()).freeMargin } : {};
  }

  /** send() threw TransferInFlightError: follow the transfer until it is sent (or failed), for up to waitMs. */
  private async followTransfer(id: string, br: BridgeSide): Promise<Transfer> {
    const until = this.now() + (br.waitMs ?? 10 * 60_000);
    for (;;) {
      try {
        const t = await br.bridge.status(id);
        if (t.status !== "pending") return t;
      } catch (err) {
        this.d.log?.warn("actions.bridge.status", { id, error: errorLine(err) });
      }
      if (this.now() >= until) throw new ActionError("unknown", `bridge transfer ${id} still in flight after ${(br.waitMs ?? 600_000) / 1000} s; its key stays open`);
      await this.sleep(this.d.pollMs ?? 1_000);
    }
  }

  // ── Shared ─────────────────────────────────────────────────────────────────────────────────────────────────────

  private need<T>(x: T | undefined, what: string): T {
    if (x === undefined) throw new Error(`these actions have no ${what} side`);
    return x;
  }

  private fire(ctx: Pick<ActionContext, "fault">, point: FaultPoint, rejectable?: boolean): "minOutBump" | undefined {
    return fireFault(ctx, point, this.kill, rejectable);
  }

  /** After the intent, before the external call: a drilled reject settles the recorded key none (nothing was sent). */
  private beforeSending(ctx: ActionContext, K: HlStepKind | "bridge", key: ActionKey): void {
    try {
      this.fire(ctx, `after:${K}.intent`);
      this.fire(ctx, `before:${K}.send`);
    } catch (err) {
      if (err instanceof DrillReject) ctx.settled(key, { status: "none", note: `${err.message}` });
      throw err;
    }
  }

  /** Journal a key's outcome between the `sent` fault points. */
  private settle1(ctx: ActionContext, K: HlStepKind | "bridge", key: ActionKey, s: KnownSettlement): void {
    this.fire(ctx, `before:${K}.sent`);
    ctx.settled(key, known(s));
    this.fire(ctx, `after:${K}.sent`);
  }

  private stale(ctx: Pick<ActionContext, "pre">, seen: LegState, o: { lot?: number; collateralUnit?: number } = {}): ActionResult | undefined {
    const off = casMismatches(ctx.pre, seen, o);
    if (off.length === 0) return undefined;
    this.d.log?.info("actions.stale", { off });
    return { kind: "stale", observed: seen };
  }

  /** Errors as the engine's failure classes; a kill and a known class pass through. */
  private failure(err: unknown): unknown {
    if (isKill(err) || err instanceof ActionError || err instanceof DrillError) return err;
    if (err instanceof DrillReject) return new ActionError("refused", err.message, { cause: err });
    return err;
  }
}

const microDown = (usd: number) => Math.floor(usd * 1e6 + 1e-6) / 1e6;
const microUp = (usd: number) => Math.ceil(usd * 1e6 - 1e-6) / 1e6;
const roundTo = (x: number, decimals: number) => Math.round(x * 10 ** decimals) / 10 ** decimals;
