/**
 * The journaled actions of the engine (engine/types.ts Actions; SERVICE-PLAN decision 5), one per step kind. Each one:
 *
 * 1. reaches its fault points (`before|after:<kind>.<quote|intent|send|sent|confirmed>`, exec/drill.ts);
 * 2. reads its venue fresh and compares it with ctx.pre (compare-and-set): a mismatch returns `stale` having done
 *    nothing. Only fields present in ctx.pre are compared, against the venue's raw reading (wallet and freeMargin with
 *    nothing staged taken out: build ctx.pre with exec/snapshot.ts preOf; either may read up to ctx.credit higher, the
 *    credit of our transfers in flight landing since; rawMargin up to one funding payment off per hour boundary since
 *    ctx.hlAt). A borrow's, repay's or margin move's amount is fixed from ctx.pre, not from what the action reads: what
 *    accrued since (Morpho's interest, funding) stays on the venue;
 * 3. records each key (ctx.record, fsynced) before its external action, and settles it (ctx.settled) before it
 *    returns a result or throws a known class; a key whose outcome it cannot learn stays open (ActionError "unknown")
 *    for resume() and settle();
 * 4. reads the venue back after the action (Base pinned at the receipt's block, Hyperliquid polled until it shows it).
 *    Once every key is settled the outcome is known: a read-back that fails or does not show the action in time gives
 *    `observed: {}` (the engine's next readFresh reads the venue), or `diverged` before a later key of the step.
 *    Explicit full Base cleanup instead requires a fresh raw-zero read; failed readback is unknown completion.
 *
 * Base steps go through TxLane (chain/txlane.ts) and the LongResizer (executor/executor.ts); Hyperliquid steps through
 * the keyed API (perp/keyed.ts) with the measured rules of test/testnet/HL-RULES.md; bridge steps through the Bridge,
 * whose journal the transfer is adopted from.
 */
import { formatSize } from "@nktkas/hyperliquid/utils";
import { formatUnits, parseUnits } from "viem";
import { feeCapUsd } from "../bridge/config.ts";
import type { BridgeNetwork, EvmChain } from "../bridge/addresses.ts";
import { HL_WITHDRAW_FEE_USD, HL_WITHDRAW_RESERVE_USD } from "../bridge/hypercore.ts";
import { BRIDGE_KIND, transferFromJournal, transferOf, TransferInFlightError, type Bridge, type StandIn, type Transfer } from "../bridge/types.ts";
import { errorLine } from "../chain/rpc.ts";
import { TxPendingError, TxRefusedError, type TxLane, type TxPoint } from "../chain/txlane.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import {
  ActionError,
  checkSettlementMode,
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
  type SettlementMode,
  type ShrinkKeep,
  type SignedHlAction,
} from "../engine/types.ts";
import type { Logger } from "../log/logger.ts";
import { prefundedSellRefusalSchema } from "../log/prefunded-sell.ts";
import { telemetry, withTelemetry } from "../log/telemetry.ts";
import { RepayWalletShortfall } from "../engine/failures.ts";
import { ORACLE_PRICE_SCALE } from "../markets/morpho/math.ts";
import { bindExecutionSizing } from "../markets/execution-terms.ts";
import { sizeLong, sizeDebt, type BaseSizing } from "./base-sizing.ts";
import { HlSizingTrace, type HlActionSizing } from "./hl-sizing.ts";
import type { Call, LendingMarket } from "../markets/types.ts";
import { HlTransportError, type HlReply, type KeyedHyperliquid, type SignedSend } from "../perp/keyed.ts";
import { limitPriceFor, lotOf, MIN_ORDER_USD, removalFloor, TAKER_FEE, wholeLots } from "../perp/venue.ts";
import { ADVERSE_MOVE, MIN_KEEP_REPAY_USD, growthMarginFloor, shortGrowthUnit } from "../rebalance/policy.ts";
import type { Journal, JournalEntry } from "../state/journal.ts";
import { checkHlKeyIdentity, ensureHlIdentity, isHlJournalKey, recordHlKeyIdentity } from "../state/hl-identity.ts";
import { buyOracleCheck, sellOracleCheck } from "../strategy/long.ts";
import { deriveTargets, perpDistance, type Targets } from "../strategy/targets.ts";
import { bumpMinOut, DrillError, DrillReject, fireFault, isKill, killProcess } from "./drill.ts";
import { rethrowSubmissionDenial } from "./admission.ts";
import { ackFillNote, awaitHlOrder, hlGiveUpAt, settleOrder, settleSigned, type HlKeyDeps, type HlOrderKey, type HlSignedKey } from "./hl-keys.ts";
import { baseLegs, casMismatches, fundingPayment, fundingSlack, hlLegs, hlShows, hoursCrossed, journaledBlock, pollHl, readHl, type BaseReading, type BaseReads, type HlReading, type PollDeps } from "./snapshot.ts";
import { sleep } from "../time.ts";

// A raw-zero reading from this process's actual full-close action, never reconstructed from a done row.
export type BaseFlatReadback = Readonly<{ episode: string; step: number; attempt: number; block: number; startedAt: number; startedMonotonicNs: bigint }>;
const flatReadbacks = new WeakMap<object, BaseFlatReadback>();
export function baseFlatReadback(result: ActionResult, origin: Pick<ActionContext, "episode" | "step" | "attempt">): BaseFlatReadback | undefined {
  const proof = flatReadbacks.get(result);
  return proof && proof.episode === origin.episode && proof.step === origin.step && proof.attempt === origin.attempt ? proof : undefined;
}

/** The lending leg: TxLane for every transaction, the resize API for the long, borrow and repay calls, pinned reads. */
export interface BaseSide {
  lane: TxLane;
  lending: Pick<LendingMarket, "prepareBorrow" | "prepareRepay" | "prepareSupplyCollateral"> & Partial<Pick<LendingMarket, "prepareWithdrawCollateral">>;
  resizer: LongResizer;
  /** What prepareGrow / prepareShrink need: client, market, executor, user (the strategy wallet), swap settings. */
  resize: LongResizeContext;
  reads: BaseReads;
  /** Gas paid (wei) in USD, for costUsd; without it, or when it fails, gas counts 0. */
  gasUsd?: (wei: bigint) => number | Promise<number>;
}

/** The bridge, and which of the journal's transfers are its own (transferOf). */
export interface BridgeSide {
  bridge: Bridge;
  route: { chain: EvmChain; network: BridgeNetwork | StandIn };
  /**
   * How long bridgeOnce follows a transfer in flight (TransferInFlightError) before leaving its key open (unknown;
   * settle() then reports it pending); default BRIDGE_FOLLOW_MS. Keep it short: the engine's tick waits for the action,
   * and emergencies must not wait for a transfer (principle 7).
   */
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

/** How long bridgeOnce follows a transfer in flight by default: as long as Hyperliquid may take to show an action. */
export const BRIDGE_FOLLOW_MS = EXECUTION.hlReadAfterWriteMs;
/** A long trade below this is skipped (as the policy's resize: a swap of dust costs more than it moves). */
const MIN_LONG_TRADE_USD = 1;
/** A debt change below a cent is skipped. */
const MIN_DEBT_MOVE_USD = 0.01;
/** A margin change below a cent is skipped, and a move within a cent of its amount counts as all of it. */
const MARGIN_EPSILON_USD = 0.01;
/** Hyperliquid's clock is measured again after this long (KeyedHyperliquid.clockSkew). */
const SKEW_TTL_MS = 10 * 60_000;
/**
 * The most our clock may run behind Hyperliquid's: past it, an `expiresAfter` of now + hlExpiresAfterMs would be
 * close to passed by Hyperliquid's clock (every action refused "already expired", its nonce burned). Hyperliquid
 * actions are then refused here, naming the clock.
 */
export const HL_CLOCK_BEHIND_MAX_MS = EXECUTION.hlExpiresAfterMs - 10_000;
const HOURS_PER_YEAR = 365 * 24;

type HlStepKind = "resizeShort" | "addMargin" | "removeMargin";
type BaseStepKind = "resizeLong" | "borrow" | "repay";

const isKnown = (s: Settlement): s is KnownSettlement => s.status === "applied" || s.status === "none";

/**
 * A transfer's key outcome: applied once sent or later, and when it failed after its burn (CHECK MANUALLY); none when
 * it failed before. "After the burn" is `sourceTx`: an EVM send sets it only from a successful receipt, a withdrawal
 * only once its burn on HyperEVM is found (a refused or unrecorded withdrawal never left HyperCore); a stand-in's
 * `sourceMoved` (the testnet float's fork burn or class transfer, which have no transaction).
 */
export function transferSettlement(t: Transfer): Settlement {
  if (t.status === "pending") return { status: "pending", note: `transfer ${t.id} still pending${t.note ? ` (${t.note})` : ""}` };
  if (t.status === "failed") {
    if (t.sourceTx || t.sourceMoved) return { status: "applied", note: `transfer ${t.id} failed after its burn: CHECK MANUALLY (${t.note ?? "no note"})`, transferId: t.id };
    return { status: "none", note: `transfer ${t.id} failed before its burn: nothing was bridged (${t.note ?? "no note"})` };
  }
  return { status: "applied", note: `transfer ${t.id} ${t.status}${t.note ? ` (${t.note})` : ""}`, transferId: t.id };
}

/**
 * The transfer a bridge intent started ("transfers are adopted by id"): the one its settlement named (`transferId`),
 * else the first transfer on `route` of the key's direction and amount journaled after the intent. By journal order,
 * as bridge/command.ts startedAfter: a clock stepped back between the two appends cannot hide it. The actions settle
 * and resume a bridge step by it, and `lfa resolve` checks the operator's word against it (cli/resolve-keys.ts).
 */
export function transferOfIntent(journal: Journal, route: { chain: string; network: BridgeNetwork | StandIn }, intent: JournalEntry, transferId?: string): Transfer | undefined {
  const key = intent.data.key as Extract<ActionKey, { kind: "bridge" }>;
  const amount = parseUnits(key.usd.toFixed(6), 6);
  const ours = journal.actions(BRIDGE_KIND).filter((a) => transferOf(a, route.chain, route.network));
  const a = transferId !== undefined ? ours.find((x) => x.id === transferId) : ours.find((x) => x.steps[0]!.seq > intent.seq && transferFromJournal(x).direction === key.direction && transferFromJournal(x).amount === amount);
  return a && transferFromJournal(a);
}

/** What a transfer costs on its source beyond the route's fee: Hyperliquid debits its withdrawal fee on top of the amount. */
const sourceFeeUsd = (direction: Transfer["direction"]) => (direction === "fromHyperCore" ? HL_WITHDRAW_FEE_USD : 0);

/** The journaled actions over the given venues; a step whose venue is not given throws. */
export function createActions(d: ActionsDeps): Actions {
  return new JournaledActions(d);
}

class JournaledActions implements Actions {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly kill: (point: FaultPoint) => never;
  private readonly coin: string;
  private skew?: { at: number; ms: number };
  /**
   * The newest Base block of ours this process knows (a receipt, a read-back, a block an action read at), seeded from
   * the journal's episodes on this market's chain (journaledBlock): every Base read of an action is pinned at or after
   * it (principle 4), so a load-balanced RPC answering from a backend that has not seen our last transaction cannot
   * make a compare-and-set find the venue "moved".
   */
  private baseFloor: number;

  constructor(private readonly d: ActionsDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? sleep;
    this.kill = d.kill ?? killProcess;
    this.coin = d.market.hedge.coin;
    this.baseFloor = journaledBlock(d.journal, { mode: d.config.mode, chainId: d.config.chains[d.market.chain]!.chainId }) ?? 0;
  }

  // ── Bridge ─────────────────────────────────────────────────────────────────────────────────────────────────────

  async quoteBridge(target: { direction: Transfer["direction"]; usd: number }, ctx: Pick<ActionContext, "fault">): Promise<{ feeUsd: number; etaSeconds: number }> {
    try {
      this.fire(ctx, "before:bridge.quote");
      const q = await this.quote(target);
      this.fire(ctx, "after:bridge.quote");
      return { feeUsd: q.feeUsd, etaSeconds: q.etaSeconds };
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
      // Hyperliquid debits its fee (and HyperEVM's gas) on top of the amount: free USDC must cover the reserve too.
      const need = target.usd + HL_WITHDRAW_RESERVE_USD;
      if (target.direction === "fromHyperCore" && seen.freeMargin !== undefined && seen.freeMargin + 1e-6 < need) {
        throw new ActionError("infeasible", `withdrawing ${target.usd} USDC from Hyperliquid needs ${need} free (its fee and HyperEVM's gas, up to $${HL_WITHDRAW_RESERVE_USD}, on top); ${seen.freeMargin} is free`);
      }
      const q = await this.quote(target);
      this.fire(ctx, "after:bridge.quote");
      const key: ActionKey = { kind: "bridge", stepKey: stepKey(ctx.episode, ctx.step), direction: target.direction, usd: target.usd };
      this.fire(ctx, "before:bridge.intent");
      ctx.record(key);
      this.beforeSending(ctx, "bridge", key);
      let t: Transfer;
      try {
        t = await br.bridge.send(q.quote);
      } catch (err) {
        rethrowSubmissionDenial(err);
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
      return { kind: "done", observed, prices: { ts: this.now() }, costUsd: q.feeUsd, transferId: t.id };
    } catch (err) {
      throw this.failure(err);
    }
  }

  // ── Base ───────────────────────────────────────────────────────────────────────────────────────────────────────

  async ensureLong(target: { collateral: number; equityUsd?: number; keep?: { usd: number; maxLtv?: number }; fullClose?: true }, ctx: ActionContext): Promise<ActionResult> {
    if (target.fullClose) {
      if (target.collateral !== 0 || target.keep || target.equityUsd) throw new ActionError("refused", "full Base close requires target zero without keep or equity");
      return this.ensureBaseFlat(ctx);
    }
    const b = this.need(this.d.base, "Base");
    const K = "resizeLong";
    const { collateral: col, loan } = this.d.market;
    try {
      this.fire(ctx, `before:${K}.quote`);
      const r = await this.readBase();
      const stale = this.stale(ctx, baseLegs(r, this.d.market), { collateralUnit: 1 / 10 ** col.decimals });
      if (stale) return stale;
      const want = parseUnits(target.collateral.toFixed(col.decimals), col.decimals);
      const sizingInput = { targetCollateral: want, targetEquity: parseUnits(Math.max(0, target.equityUsd ?? 0).toFixed(loan.decimals), loan.decimals),
        positionCollateral: r.position.collateral, walletCollateral: r.walletCollateral, oraclePrice: r.oraclePrice };
      const sized = sizeLong(sizingInput), { supply, trade } = sized;
      const sizing = { kind: "long-sizing.v1", sourceBlock: r.block,
        ...Object.fromEntries(Object.entries({ ...sizingInput, ...sized }).map(([k, v]) => [k, String(v)])) } as BaseSizing;
      const usdOf = (x: bigint) => Math.abs(Number(formatUnits(x, col.decimals))) * r.oracle;
      const trades = trade !== 0n && usdOf(trade) >= MIN_LONG_TRADE_USD;
      if (!trades && usdOf(supply) < MIN_LONG_TRADE_USD) return this.baseDone(r);
      let calls: Call[] = [];
      try {
        if (supply > 0n) calls = await b.lending.prepareSupplyCollateral(b.resize.user, supply);
        if (trades && trade > 0n) {
          // At the oracle (Morpho's price, which the quote is checked against): Δq × price, the equity taken first.
          const { equity, debt } = sized;
          if (debt <= 0n) throw new ActionError("infeasible", `growing the long by ${formatUnits(trade, col.decimals)} ${col.symbol} needs a flash loan; ${formatUnits(equity, loan.decimals)} of equity covers it all`);
          const plan = await b.resizer.prepareGrow({ ...b.resize, debt, equity, check: buyOracleCheck(this.d.config, r.oraclePrice, debt + equity) });
          if (plan.issues.length) throw new ActionError("refused", `grow long refused: ${plan.issues.join("; ")}`);
          calls = [...calls, ...plan.calls];
        } else if (trades) {
          const keep = target.keep && target.keep.usd > 0 ? this.shrinkKeep(target.keep, r, r.position.collateral + trade) : undefined;
          const plan = await b.resizer.prepareShrink({ ...b.resize, position: { collateral: r.position.collateral, debt: r.position.debt }, collateral: -trade, check: sellOracleCheck(this.d.config, r.oraclePrice), ...(keep && { keep }) });
          calls = [...calls, ...plan.calls];
        }
      } catch (err) {
        if (err instanceof ActionError || isKill(err)) throw err;
        throw new ActionError("refused", `resize long not quoted: ${errorLine(err)}`, { cause: err });
      }
      if (this.fire(ctx, `after:${K}.quote`) === "minOutBump") {
        if (!trades) throw new DrillError("drill: minOutBump at after:resizeLong.quote, but this resize only supplies the wallet's collateral: no swap minimum");
        calls = [...calls.slice(0, -1), bumpMinOut(calls.at(-1)!)];
      }
      bindExecutionSizing(calls, sizing);
      return await withTelemetry({ oracle: r.oracle }, () => this.sendCalls(K, calls, ctx));
    } catch (err) {
      throw this.failure(err);
    }
  }

  /** Full cleanup is explicit: no ordinary trade/dust shortcut and no inferred completion. */
  private async ensureBaseFlat(ctx: ActionContext): Promise<ActionResult> {
    const b = this.need(this.d.base, "Base"), K = "resizeLong";
    const start = { startedAt: this.now(), startedMonotonicNs: process.hrtime.bigint() };
    try {
      this.fire(ctx, `before:${K}.quote`);
      const r = await this.readBase(), stale = this.stale(ctx, baseLegs(r, this.d.market), { collateralUnit: 1 / 10 ** this.d.market.collateral.decimals });
      if (stale) return stale;
      const { collateral, debt, borrowShares } = r.position;
      if ((debt === 0n) !== (borrowShares === 0n)) throw new ActionError("refused", "full Base close: inconsistent debt/share reading");
      if (this.baseFlat(r)) return this.#flatDone(this.baseDone(r), r, ctx, start);
      let calls: Call[] = [], sale = r.walletCollateral, required: bigint | null = null;
      try {
        if (collateral > 0n && debt > 0n) {
          const plan = await b.resizer.prepareShrink({ ...b.resize, position: { collateral, debt }, collateral,
            check: sellOracleCheck(this.d.config, r.oraclePrice), fullRepayment: true });
          calls.push(...plan.calls);
        } else if (collateral > 0n) {
          if (!b.lending.prepareWithdrawCollateral) throw new Error("collateral withdrawal builder unavailable");
          calls.push(...await b.lending.prepareWithdrawCollateral(b.resize.user, collateral, b.resize.user));
          sale += collateral;
        } else if (debt > 0n) {
          if (!Number.isFinite(r.borrowApr) || r.borrowApr < 0) throw new Error("invalid borrow APR");
          required = debt + BigInt(Math.ceil(Number(debt) * r.borrowApr / HOURS_PER_YEAR)) + 1n;
          if (r.walletLoan < required) throw new Error("wallet cannot cover full share repayment plus interest bound");
          calls.push(...await b.lending.prepareRepay(b.resize.user, "all", { maximumAssets: required }));
        }
        if (sale > 0n) {
          if (!b.resizer.prepareWalletSale) throw new Error("wallet collateral sale builder unavailable");
          const fairOut = sale * r.oraclePrice / ORACLE_PRICE_SCALE;
          if (fairOut <= 0n) throw new Error("wallet collateral residue has no positive oracle output");
          calls.push(...(await b.resizer.prepareWalletSale({ ...b.resize, amountIn: sale, fairOut,
            maxDeviationBps: this.d.config.execution.maxOracleDeviationBps })).calls);
        }
      } catch (err) {
        if (err instanceof ActionError || isKill(err)) throw err;
        throw new ActionError("refused", `full Base close not quoted: ${errorLine(err)}`, { cause: err });
      }
      if (this.fire(ctx, `after:${K}.quote`) === "minOutBump") {
        if (!(sale > 0n || collateral > 0n && debt > 0n)) throw new DrillError("full Base close has no swap minimum");
        calls = [...calls.slice(0, -1), bumpMinOut(calls.at(-1)!)];
      }
      bindExecutionSizing(calls, { kind: "base-flat-sizing.v1", sourceBlock: r.block, positionCollateral: String(collateral),
        walletCollateral: String(r.walletCollateral), debt: String(debt), borrowShares: String(borrowShares), walletLoan: String(r.walletLoan),
        oraclePrice: String(r.oraclePrice), walletSale: String(sale), fullRepaymentRequired: required === null ? null : String(required) });
      return await withTelemetry({ oracle: r.oracle }, () => this.sendCalls(K, calls, ctx, start));
    } catch (err) { throw this.failure(err); }
  }

  private baseFlat(r: BaseReading): boolean {
    return r.position.collateral === 0n && r.position.debt === 0n && r.position.borrowShares === 0n && r.walletCollateral === 0n;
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
      // The amount is the step's, fixed from the reading it was sized on (ctx.pre, which the compare-and-set just
      // matched): the interest accrued since stays on the debt, never in the amount. Taken from the debt read now, a
      // repay of all the wallet held would ask for that interest on top (live L7b, 2026-10-20: repaying 1.086649 from
      // the 1.086648 of an idle wallet, infeasible at every re-plan). Without ctx.pre.debt, from the debt now.
      const from = ctx.pre.debt !== undefined ? parseUnits(ctx.pre.debt.toFixed(loan.decimals), loan.decimals) : r.position.debt;
      const delta = want - from;
      const K: BaseStepKind = delta < 0n ? "repay" : "borrow";
      if (Math.abs(Number(formatUnits(delta, loan.decimals))) < MIN_DEBT_MOVE_USD) return this.baseDone(r);
      const sizingSource = { sourceBlock: r.block, targetDebt: String(want), sourceDebt: String(from),
        sourceDebtFrom: ctx.pre.debt !== undefined ? "context" as const : "action" as const, observedDebt: String(r.position.debt), walletLoan: String(r.walletLoan), loanDecimals: loan.decimals };
      let calls: Call[];
      let fullRepaymentRequired: bigint | null = null;
      let selection = { assets: delta > 0n ? delta : 0n, repayAll: false };
      if (K === "borrow") calls = await b.lending.prepareBorrow(user, delta);
      else {
        // To zero by shares (no dust left): Morpho pulls what is owed when it mines, the debt now plus the interest
        // until then (an hour's at the IRM's rate, and a unit). The approval allows more (adapter.ts withInterestBuffer).
        // A wallet short of that repays by assets down to a cent instead, as engine.ts call() asks of a wallet short of
        // its own bound (the debt + 1 bp + $0.01, which an hour's interest passes above ≈ 88% a year: an adaptive IRM
        // in a utilisation squeeze; infeasible there, the same at every re-plan, the run aborted or an emergency's cut
        // turned into L4 flat).
        const owedAll = r.position.debt + BigInt(Math.ceil((Number(r.position.debt) * r.borrowApr) / HOURS_PER_YEAR)) + 1n;
        fullRepaymentRequired = owedAll;
        selection = sizeDebt({ targetDebt: want, sourceDebt: from, walletLoan: r.walletLoan, loanDecimals: loan.decimals, fullRepaymentRequired });
        const all = selection.repayAll, amount = selection.assets;
        if (!all && amount <= 0n) return this.baseDone(r);
        const owed = all ? owedAll : amount;
        if (r.walletLoan < owed) throw new RepayWalletShortfall(`repaying ${formatUnits(owed, loan.decimals)} ${loan.symbol} needs it in the wallet, which holds ${formatUnits(r.walletLoan, loan.decimals)}`);
        calls = await b.lending.prepareRepay(user, all ? "all" : amount);
      }
      this.fire(ctx, `after:${K}.quote`);
      bindExecutionSizing(calls, { kind: "debt-sizing.v1", ...sizingSource, fullRepaymentRequired: fullRepaymentRequired === null ? null : String(fullRepaymentRequired), assets: String(selection.assets), repayAll: selection.repayAll });
      return await this.sendCalls(K, calls, ctx);
    } catch (err) {
      throw this.failure(err);
    }
  }

  // ── Hyperliquid ────────────────────────────────────────────────────────────────────────────────────────────────

  async ensureShort(target: { size: number; reduceOnly?: true; prefundedGrowth?: true }, ctx: ActionContext): Promise<ActionResult> {
    const K = "resizeShort";
    try {
      this.fire(ctx, `before:${K}.quote`);
      let r = await this.readHl();
      const lot = lotOf(r.market.szDecimals);
      this.checkShortable(r);
      const stale = this.stale(ctx, hlLegs(r), { lot, rawSlack: this.fundingRoom(ctx, r) });
      if (stale) return stale;
      const sizing = new HlSizingTrace({ kind: "short", size: target.size }, r, ctx, this.targets(r), this.d.config.execution.slippageBps, this.fundingRoom(ctx, r));
      this.fire(ctx, `after:${K}.quote`);
      const held = hlLegs(r).short!;
      // Whole lots, truncated; nothing to do under one.
      const lots = Math.floor(Math.abs(target.size - held) / lot + 1e-9);
      if (lots === 0) return this.hlDone(r, 0);
      if ((target.reduceOnly && target.size > held) || (target.prefundedGrowth && target.size < held)) return { kind: "stale", observed: hlLegs(r) };
      const { mark } = r.market;
      const initialReadAtMs = r.at;
      if (target.size < held) {
        // Reduce-only. Every order is ≥ $10, reduce-only too, except one for the whole remaining size.
        const closing = target.size < lot / 2;
        // In decimals: lots × 10^−szDecimals is not exact in binary (1000 × 10 ** −5 formats as 0.00999).
        const size = closing ? held : lots / 10 ** r.market.szDecimals;
        if (!closing) this.checkMinimum(size, r, `reducing the short by ${size} ${this.coin}`, "; only the whole remaining size is exempt");
        return await this.order(K, { side: "buy", size, reduceOnly: true }, r, ctx, sizing);
      }
      const size = lots / 10 ** r.market.szDecimals;
      this.checkMinimum(size, r, `growing the short by ${size} ${this.coin}`);
      const t = this.targets(r);
      // A new short opens isolated at the episode's setting; with no position the setting moves freely. Hyperliquid's
      // default for a coin is cross 20x, so an equal value is not enough: the type is set too.
      if (!r.state.position) {
        const lev = ctx.pre.perpLeverage ?? t.perpLeverage;
        if (r.state.leverage.type !== "isolated" || r.state.leverage.value !== lev) r = await this.setLeverage(K, lev, r, ctx, sizing, "initial-isolation");
      }
      // Free USDC for the growth as the policy sizes it (isolated().unit): the notional at the mark ADVERSE_MOVE higher,
      // over the setting, and the fill's distance under the mark, which Hyperliquid also takes (HL-RULES test 6): the
      // mid's under it, plus GROWTH_FILL_ALLOWANCE.
      // The signed sizing witness pins the attempt's initial mark across setup readbacks.
      const need = (lev: number) => size * shortGrowthUnit(mark, r.market.mid, lev);
      const free = () => hlLegs(r).freeMargin!;
      // Short of the need by more than a micro-USDC (margin moves in whole ones: a float may land a hair under).
      const lacks = (lev: number) => need(lev) - free() > 1e-6;
      if (target.prefundedGrowth) {
        const lev = r.state.leverage.value;
        const freeUsdc = free(), initialMarkRequiredUsdc = need(lev);
        const currentMarkRequiredUsdc = size * shortGrowthUnit(r.market.mark, r.market.mid, lev);
        const toleranceUsdc = 1e-6;
        if (initialMarkRequiredUsdc - freeUsdc > toleranceUsdc || currentMarkRequiredUsdc - freeUsdc > toleranceUsdc) {
          // Preserve the actual action-local inputs even if the refusal precedes the first order intent.
          const diagnostic = prefundedSellRefusalSchema.safeParse({
            version: 1, initialReadAtMs, readAtMs: r.at, initialMark: mark, mark: r.market.mark, mid: r.market.mid,
            leverage: lev, heldShort: held, targetShort: target.size, orderSize: size, lots, lotSize: lot, freeUsdc,
            initialMarkRequiredUsdc, currentMarkRequiredUsdc, toleranceUsdc,
            engineReadAtMs: ctx.hlAt, engineFreeUsdc: ctx.pre.freeMargin, engineLeverage: ctx.pre.perpLeverage,
          });
          throw new ActionError("infeasible", "the matching sell is no longer funded by local free margin",
            diagnostic.success ? { prefundedSellRefusal: diagnostic.data } : {});
        }
        return await this.order(K, { side: "sell", size, reduceOnly: false }, r, ctx, sizing);
      }
      if (lacks(r.state.leverage.value) && r.state.position) {
        // Surplus margin first, down to the removal floor with headroom.
        const move = microUp(Math.min(this.removable(r), need(r.state.leverage.value) - free()));
        if (move >= MARGIN_EPSILON_USD) r = await this.moveMarginWithin(K, -move, r, ctx, sizing);
      }
      if (lacks(r.state.leverage.value)) {
        // Then the setting (raising keeps the margin), only as far as the grown short stays at or above the perp
        // trigger: a margin of N / lev − fee on the growth. Past that, Hyperliquid fills the whole lots free USDC
        // covers, a partial result whose remainder decision 5 hands to L2.
        const p = r.state.position;
        const keeps = (lev: number) => {
          const margin = (p?.margin ?? 0) + (size * mark) / lev - size * mark * TAKER_FEE;
          return perpDistance(margin / ((held + size) * mark), t.maintenanceMargin) >= t.perp.trigger;
        };
        for (let lev = r.state.leverage.value + 1; lev <= r.market.maxLeverage && keeps(lev); lev++) {
          if (!lacks(lev)) {
            r = await this.setLeverage(K, lev, r, ctx, sizing, "growth-leverage");
            break;
          }
        }
      }
      return await this.order(K, { side: "sell", size, reduceOnly: false }, r, ctx, sizing);
    } catch (err) {
      throw this.failure(err);
    }
  }

  async ensureMargin(target: { rawMargin: number; reserveForGrowth?: "emergency" | "trigger"; restoreGrowthRelease?: true }, ctx: ActionContext): Promise<ActionResult> {
    try {
      const guess: HlStepKind = ctx.pre.rawMargin !== undefined && target.rawMargin < ctx.pre.rawMargin ? "removeMargin" : "addMargin";
      this.fire(ctx, `before:${guess}.quote`);
      const r = await this.readHl();
      this.checkShortable(r);
      const stale = this.stale(ctx, hlLegs(r), { lot: lotOf(r.market.szDecimals), rawSlack: this.fundingRoom(ctx, r) });
      if (stale) return stale;
      const sizing = new HlSizingTrace({ kind: "margin", rawMargin: target.rawMargin, ...(target.restoreGrowthRelease && { restoreGrowthRelease: true }) }, r, ctx, this.targets(r), this.d.config.execution.slippageBps, this.fundingRoom(ctx, r));
      const p = r.state.position;
      if (!p) throw new ActionError("infeasible", `no ${this.coin} position to move margin on`);
      // The step's amount, fixed from the reading it was sized on (ctx.pre, which the compare-and-set just matched), as
      // ensureDebt's: funding settled into rawUsd at :00 since stays on the margin, never in the amount. Taken from the
      // rawMargin read now, a withdrawal's staging removal of m moved m − f when the short paid f across the hour, and
      // the withdrawal sized on all m frees (policy.ts perpSteps: free + m − the reserve) was infeasible: L3, aborted.
      // Without ctx.pre.rawMargin, from the rawMargin now. Capped, as before, at what is free (an add) or removable (a
      // removal) now.
      const rawDelta = target.rawMargin - (ctx.pre.rawMargin ?? p.rawMargin);
      const delta = target.restoreGrowthRelease ? Math.round(rawDelta * 1e6) / 1e6 : rawDelta;
      const K: HlStepKind = delta < 0 ? "removeMargin" : "addMargin";
      if (target.restoreGrowthRelease) {
        // The journal records exact applied signed micro-USDC. Never sign a smaller recovery deposit.
        if (!(delta > 0 && delta <= microDown(hlLegs(r).freeMargin!)))
          throw new ActionError("infeasible", `cannot restore the exact released margin: ${delta.toFixed(6)} USDC due, ${hlLegs(r).freeMargin!.toFixed(6)} free`);
      } else if (Math.abs(delta) < MARGIN_EPSILON_USD) return this.hlDone(r, 0);
      this.fire(ctx, `after:${K}.quote`);
      let usd: number;
      if (delta > 0) {
        usd = microDown(Math.min(delta, hlLegs(r).freeMargin!));
        if (!target.restoreGrowthRelease && usd < MARGIN_EPSILON_USD) throw new ActionError("infeasible", `no free USDC to add (${hlLegs(r).freeMargin} free)`);
      } else {
        // Removals stop at the removal floor, with headroom for the mark moving before the move lands.
        usd = -microDown(Math.min(-delta, this.removable(r)));
        // A changed margin buffer invalidates this reservation. Replan its amount before
        // signing rather than silently substituting a move the sizing witness cannot reproduce.
        if (target.reserveForGrowth && p.margin + usd < growthMarginFloor(r.market.mark, Math.abs(p.size), this.targets(r), target.reserveForGrowth))
          throw new ActionError("infeasible", `the local margin reservation would cross the adverse-price ${target.reserveForGrowth} floor`);
        if (-usd < MARGIN_EPSILON_USD) throw new ActionError("infeasible", `the margin is at the removal floor (max(notional / leverage, 10%) with ${ADVERSE_MOVE * 100}% headroom)`);
      }
      const after = await this.moveMargin(K, usd, r, ctx, sizing, "target-margin");
      const kind = Math.abs(usd) < Math.abs(delta) - MARGIN_EPSILON_USD ? "partial" : "done";
      return { kind, observed: after.shown ? hlLegs(after.reading) : {}, prices: { mark: (after.reading ?? r).market.mark, ts: this.now() }, costUsd: 0 };
    } catch (err) {
      throw this.failure(err);
    }
  }

  // ── Resume ─────────────────────────────────────────────────────────────────────────────────────────────────────

  async settle(open: OpenAction, ctx: Pick<ActionContext, "record" | "settled" | "fault" | "urgent">, mode: SettlementMode = "active"): Promise<Settlement> {
    checkSettlementMode(mode);
    const key = open.key;
    if (isHlJournalKey(key)) {
      const identity = await this.d.hl?.journalIdentity?.();
      if (identity) await checkHlKeyIdentity(this.d.journal, identity, key);
    }
    let s: Settlement;
    switch (key.kind) {
      case "baseTx":
        // TxLane journals what it learns (and records a cancel past the deadline) itself; a receipt raises the floor.
        return this.need(this.d.base, "Base").lane.settle(key, { ...ctx, settled: (k, x) => this.settledTx(ctx, k, x),
          preparationOrigin: { episode: open.episode, step: open.step, attempt: open.attempt, operation: "settlement", ordinal: null, total: null } }, mode);
      case "hlOrder":
        s = await settleOrder(key, this.hlDeps(mode, open.since), mode);
        break;
      case "hlMargin":
      case "hlLeverage":
        s = await settleSigned(key, this.hlDeps(mode, open.since), mode);
        break;
      case "bridge": {
        const br = this.need(this.d.bridge, "the bridge");
        const intent = this.stepIntents(open.episode, open.step)[open.intent];
        if (!intent) return { status: "unknown", note: `intent ${open.intent} of step ${stepKey(open.episode, open.step)} is not in the journal` };
        const t = this.transferOfIntent(intent);
        if (!t) s = { status: "none", note: `no ${key.direction} transfer of ${key.usd} USDC was journaled after the intent (${open.since})` };
        else {
          try {
            s = transferSettlement(await br.bridge.status(t.id, mode));
          } catch (err) {
            rethrowSubmissionDenial(err);
            s = { status: "pending", note: `transfer ${t.id}: status unreadable (${errorLine(err)})` };
          }
        }
        break;
      }
    }
    if (isKnown(s)) ctx.settled(key, s);
    return s;
  }

  // ── Base helpers ───────────────────────────────────────────────────────────────────────────────────────────────

  /** A Base reading at or after the floor (our last receipt's block, or any block read since); it raises the floor. */
  private async readBase(): Promise<BaseReading> {
    let r: BaseReading;
    try {
      r = await this.need(this.d.base, "Base").reads.read(this.baseFloor > 0 ? { minBlock: this.baseFloor } : {});
    } catch (err) {
      if (err instanceof ActionError) throw err;
      throw new ActionError("transient", `Base unreadable: ${errorLine(err)}`, { cause: err });
    }
    this.seen(r.block);
    return r;
  }

  private seen(block: number): void {
    if (block > this.baseFloor) this.baseFloor = block;
  }

  /** ctx.settled for a TxLane key, a mined receipt raising the floor first. */
  private settledTx(ctx: Pick<ActionContext, "settled">, key: ActionKey, s: KnownSettlement): void {
    if (s.status === "applied" && s.block !== undefined) this.seen(s.block);
    ctx.settled(key, s);
  }

  /** Send the calls in order through TxLane, one key each, each settled before the next; then read back at the last receipt's block. */
  private async sendCalls(K: BaseStepKind, calls: Call[], ctx: ActionContext, requireFlat?: { startedAt: number; startedMonotonicNs: bigint }): Promise<ActionResult> {
    const b = this.need(this.d.base, "Base");
    let costWei = 0n;
    let block = 0;
    for (const [ordinal, call] of calls.entries()) {
      let out;
      try {
        out = await b.lane.send(call, { record: (k) => ctx.record(k), settled: (k, s) => this.settledTx(ctx, k, s), urgent: ctx.urgent,
          preparationOrigin: { episode: ctx.episode, step: ctx.step, attempt: ctx.attempt, operation: K, ordinal, total: calls.length }, at: (p) => this.txPoint(ctx, K, p) });
      } catch (err) {
        if (err instanceof TxRefusedError) throw new ActionError("refused", err.message, { cause: err, costUsd: await this.gas(costWei) });
        if (err instanceof TxPendingError) throw new ActionError("unknown", err.message, { cause: err, costUsd: await this.gas(costWei) });
        throw err;
      }
      costWei += out.costWei;
      if (out.status === "reverted") throw new ActionError("reverted", `${call.description}: reverted (${out.note})`, { costUsd: await this.gas(costWei) });
      if (out.status === "cancelled") throw new ActionError("transient", `${call.description}: never landed (${out.note})`, { costUsd: await this.gas(costWei) });
      block = Number(out.receipt.blockNumber);
      this.seen(block);
    }
    let r: BaseReading | undefined;
    try {
      r = await this.readBase();
    } catch (err) {
      // Every key is settled: the outcome is known, only the read-back failed; the engine's next reading pins at this block.
      this.d.log?.warn("actions.readback", { step: K, block, error: errorLine(err) });
    }
    const costUsd = await this.gas(costWei);
    if (requireFlat && !r) throw new ActionError("unknown", "Base close receipts are known but raw flat readback is unavailable", { costUsd });
    if (requireFlat && r && !this.baseFlat(r)) throw new ActionError("diverged", "Base close left raw collateral or debt; fresh cleanup required", { observed: baseLegs(r, this.d.market), costUsd });
    if (!r) return { kind: "done", observed: {}, prices: { block, ts: this.now() }, costUsd };
    const result: ActionResult = { kind: "done", observed: baseLegs(r, this.d.market), prices: { oracle: r.oracle, block: r.block, ts: this.now() }, costUsd };
    return requireFlat ? this.#flatDone(result, r, ctx, requireFlat) : result;
  }

  #flatDone(result: ActionResult, reading: BaseReading, ctx: ActionContext, start: { startedAt: number; startedMonotonicNs: bigint }): ActionResult {
    if (reading.position.collateral !== 0n || reading.position.debt !== 0n || reading.position.borrowShares !== 0n || reading.walletCollateral !== 0n) throw new Error("raw Base flat proof requires exact zero");
    flatReadbacks.set(result, Object.freeze({ episode: ctx.episode, step: ctx.step, attempt: ctx.attempt, block: reading.block, ...start }));
    return result;
  }

  /**
   * A shrink's keep in loan base units (executor.ts keepTerms applies it to each quote): `keep.usd`, capped as the borrow
   * after the shrink would be (engine.ts call(): the target LTV on the fresh oracle): the debt after it at most maxLtv of
   * the collateral `left` on Morpho, valued at the oracle read now; the close still repaying MIN_KEEP_REPAY_USD.
   */
  private shrinkKeep(keep: { usd: number; maxLtv?: number }, r: BaseReading, left: bigint): ShrinkKeep {
    const { loan } = this.d.market;
    const units = (usd: number) => parseUnits(usd.toFixed(loan.decimals), loan.decimals);
    const value = (left * r.oraclePrice) / ORACLE_PRICE_SCALE;
    const maxDebt = keep.maxLtv === undefined ? undefined : (value * BigInt(Math.floor(keep.maxLtv * 1e9))) / 1_000_000_000n;
    return { amount: units(keep.usd), minRepay: units(MIN_KEEP_REPAY_USD), ...(maxDebt !== undefined && { maxDebt }) };
  }

  private baseDone(r: BaseReading): ActionResult {
    return { kind: "done", observed: baseLegs(r, this.d.market), prices: { oracle: r.oracle, block: r.block, ts: this.now() }, costUsd: 0 };
  }

  /** TxLane's boundaries as the step's fault points; `sent` is the broadcast returning. */
  private txPoint(ctx: ActionContext, K: BaseStepKind, p: TxPoint): void {
    const [side, phase] = p.split(":") as ["before" | "after", "intent" | "send" | "confirmed"];
    this.fire(ctx, `${side}:${K}.${phase}`);
    if (p === "after:send") {
      this.fire(ctx, `before:${K}.sent`);
      this.fire(ctx, `after:${K}.sent`);
    }
  }

  /** Gas in USD; a pricing failure counts 0 (with a warning) and never replaces a known outcome. */
  private async gas(wei: bigint): Promise<number> {
    const f = this.d.base?.gasUsd;
    if (wei === 0n) return 0;
    if (!f) {
      telemetry(this.d.log, "gas_valuation", () => ({ nativeWei: String(wei), status: "unavailable" }));
      return 0;
    }
    try {
      return await f(wei);
    } catch (err) {
      telemetry(this.d.log, "gas_valuation", () => ({ nativeWei: String(wei), status: "unavailable" }));
      this.d.log?.warn("actions.gasUsd", { wei: String(wei), error: errorLine(err) });
      return 0;
    }
  }

  // ── Hyperliquid helpers ────────────────────────────────────────────────────────────────────────────────────────

  private get poll(): PollDeps {
    return { now: this.now, sleep: this.sleep, pollMs: this.d.pollMs };
  }

  private hlDeps(mode: SettlementMode = "active", since?: string): HlKeyDeps {
    const hl = this.need(this.d.hl, "Hyperliquid");
    // Observation never inherits the active path's stale-cache/zero fallback. A failed fresh read retains the key.
    return { hl, coin: this.coin, ...this.poll, intentSinceMs: since === undefined ? undefined : Date.parse(since),
      skewMs: mode === "observe" ? () => hl.clockSkew() : () => this.skewMs() };
  }

  /**
   * How far our clock runs ahead of Hyperliquid's (negative: behind), measured at most every SKEW_TTL_MS;
   * unmeasurable: the last value, else 0. Ahead by more than hlClockSkewMs extends the settle horizons; behind by more
   * than HL_CLOCK_BEHIND_MAX_MS refuses every Hyperliquid action (clockBehind).
   */
  private async skewMs(): Promise<number> {
    if (this.skew && this.now() - this.skew.at < SKEW_TTL_MS) return this.skew.ms;
    try {
      this.skew = { at: this.now(), ms: await this.need(this.d.hl, "Hyperliquid").clockSkew() };
      if (this.skew.ms > EXECUTION.hlClockSkewMs) this.d.log?.warn("actions.clockSkew", { skewMs: this.skew.ms, allowedMs: EXECUTION.hlClockSkewMs });
      if (this.skew.ms < -HL_CLOCK_BEHIND_MAX_MS) this.d.log?.error("actions.clockSkew", { skewMs: this.skew.ms, behindMaxMs: HL_CLOCK_BEHIND_MAX_MS });
    } catch (err) {
      this.d.log?.warn("actions.clockSkew", { error: errorLine(err) });
    }
    return this.skew?.ms ?? 0;
  }

  /**
   * Refused (nothing signed) while our clock runs more than HL_CLOCK_BEHIND_MAX_MS behind Hyperliquid's: every
   * `expiresAfter` would have passed, or nearly, by Hyperliquid's clock.
   */
  private async clockBehind(): Promise<void> {
    const skew = await this.skewMs();
    if (skew < -HL_CLOCK_BEHIND_MAX_MS) {
      throw new ActionError("refused", `the local clock runs ${Math.round(-skew / 1000)} s behind Hyperliquid's (at most ${HL_CLOCK_BEHIND_MAX_MS / 1000} s): its expiresAfter would already have passed; fix the clock (NTP)`);
    }
  }

  private async readHl(): Promise<HlReading> {
    try {
      return await readHl(this.need(this.d.hl, "Hyperliquid"), this.coin, this.now);
    } catch (err) {
      throw new ActionError("transient", `Hyperliquid unreadable: ${errorLine(err)}`, { cause: err });
    }
  }

  /** Poll until Hyperliquid shows our action (`check` finds nothing off), for up to hlReadAfterWriteMs. */
  private async readBack(K: HlStepKind, check: (r: HlReading) => string[] | Promise<string[]>): Promise<{ reading: HlReading; shown: true } | { reading?: HlReading; shown: false }> {
    const { reading, off } = await pollHl(this.need(this.d.hl, "Hyperliquid"), this.coin, check, this.poll);
    if (off.length === 0) return { reading: reading!, shown: true };
    // Every key is settled by now: the outcome is known, Hyperliquid has not shown it yet.
    this.d.log?.warn("actions.readback", { step: K, off });
    return { reading, shown: false };
  }

  private hlDone(r: HlReading, costUsd: number): ActionResult {
    return { kind: "done", observed: hlLegs(r), prices: { mark: r.market.mark, ts: this.now() }, costUsd };
  }

  private checkShortable(r: HlReading): void {
    const p = r.state.position;
    if (p && p.size > 0) throw new ActionError("infeasible", `the ${this.coin} position is a long (${p.size}): close it by hand`);
    if (p && r.state.leverage.type !== "isolated") throw new ActionError("infeasible", `the ${this.coin} position is cross-margined: make it isolated by hand`);
  }

  /** The market's derived targets: the perp trigger, the maintenance margin and the setting a new short opens at. */
  private targets(r: HlReading): Targets {
    return deriveTargets(this.d.market.rebalance, this.d.market.lltv, r.market.maxLeverage);
  }

  /**
   * Hyperliquid's $10 minimum, valued at the lower of the mark and the mid: an order under $10 at its limit price but
   * over it at both was accepted (orders.testnet.test.ts 6), so the venue checks the mark or the fill, not the limit.
   */
  private checkMinimum(size: number, r: HlReading, what: string, more = ""): void {
    const usd = size * Math.min(r.market.mark, r.market.mid);
    if (usd < MIN_ORDER_USD) throw new ActionError("infeasible", `${what} (${usd.toFixed(2)} USD) is under Hyperliquid's $${MIN_ORDER_USD} minimum, which reduce-only orders meet too${more}`);
  }

  /**
   * What margin can come off the short: down to max(N / lev, 10% N), N at the higher of the mark ADVERSE_MOVE higher
   * and the entry (HL-RULES row 3 has not told which Hyperliquid takes), plus the loss getting there.
   */
  private removable(r: HlReading): number {
    const p = r.state.position;
    if (!p) return 0;
    const size = Math.abs(p.size);
    const moved = r.market.mark * (1 + ADVERSE_MOVE);
    const floor = removalFloor(size * Math.max(moved, p.entryPrice), r.state.leverage.value) + size * (moved - r.market.mark);
    return Math.max(0, p.margin - floor);
  }

  private limitPrice(r: HlReading, side: "buy" | "sell", ctx: Pick<ActionContext, "slippageBps">): string {
    return limitPriceFor(r.market.mid, side, ctx.slippageBps ?? this.d.config.execution.slippageBps, r.market.szDecimals);
  }

  /**
   * One IOC order under this attempt's cloid. Its key carries the exact signed order, recorded (fsynced) when
   * placeOrder hands it over, before it is sent: a lost reply re-sends those bytes; a restarted process fences its nonce
   * (settle). Without an answer it is followed by its cloid to its settle horizon.
   */
  private async order(K: HlStepKind, o: { side: "buy" | "sell"; size: number; reduceOnly: boolean }, r: HlReading, ctx: ActionContext, sizing: HlSizingTrace): Promise<ActionResult> {
    const preparationSizing = sizing.next(r, { kind: "order", ...o });
    const hl = this.need(this.d.hl, "Hyperliquid");
    const identity = await hl.journalIdentity?.();
    if (identity) await ensureHlIdentity(this.d.journal, identity);
    const cloid = cloidFor(ctx.episode, ctx.step, ctx.attempt);
    // Cloids are not unique on Hyperliquid: an order under a used one trades again. Each attempt signs one order.
    let prior;
    try {
      prior = await hl.orderStatus(cloid);
    } catch (err) {
      throw new ActionError("transient", `Hyperliquid unreadable: ${errorLine(err)}`, { cause: err });
    }
    if (prior.status === "order") throw new ActionError("infeasible", `cloid ${cloid} (attempt ${ctx.attempt}) already names order ${prior.oid}: each attempt needs its own`);
    await this.clockBehind();
    const size = formatSize(o.size, r.market.szDecimals);
    const limitPrice = this.limitPrice(r, o.side, ctx);
    const expiresAfter = this.now() + EXECUTION.hlExpiresAfterMs;
    let key: HlOrderKey | undefined;
    this.fire(ctx, `before:${K}.intent`);
    let reply: Awaited<ReturnType<typeof hl.placeOrder>> | undefined;
    try {
      reply = await hl.placeOrder({
        preparationOrigin: { episode: ctx.episode, step: ctx.step, attempt: ctx.attempt, operation: K },
        preparationSizing,
        asset: r.market.asset,
        side: o.side,
        size,
        limitPrice,
        reduceOnly: o.reduceOnly,
        cloid,
        expiresAfter,
        keep: (signed) => {
          key = { kind: "hlOrder", cloid, expiresAfter, side: o.side, size, reduceOnly: o.reduceOnly, signed };
          if (identity) recordHlKeyIdentity(this.d.journal, identity, key);
          ctx.record(key);
          telemetry(this.d.log, "hl_order", () => ({ cloid, side: o.side, size, limitPrice, refMid: r.market.mid, refMark: r.market.mark,
            slippageBps: ctx.slippageBps ?? this.d.config.execution.slippageBps, reduceOnly: o.reduceOnly }), { episode: ctx.episode, step: ctx.step, attempt: ctx.attempt });
          this.beforeSending(ctx, K, key);
        },
      });
    } catch (err) {
      // Not recorded (refused before signing) or stopped before the send (a drill, a refused record): rethrown as is.
      rethrowSubmissionDenial(err);
      if (!(err instanceof HlTransportError) || !key) throw err;
    }
    // Principle 1: a trader that sent the order without handing over its payload left it unjournaled.
    if (!key) throw new Error(`order ${cloid} went out without its signed payload journaled: the trader must call keep() before sending`);
    telemetry(this.d.log, "hl_response", () => ({ cloid, status: reply?.status ?? "reply-lost", ...(reply?.status === "filled" && { oid: reply.oid, filledSize: reply.size, avgPrice: reply.avgPrice }), feeBasis: "estimate-only" }), { episode: ctx.episode, step: ctx.step, attempt: ctx.attempt });
    this.fire(ctx, `after:${K}.send`);
    let filled: number;
    let avgPrice = r.market.mid;
    // The reply was lost: the identical signed order goes again (resendOrder). A refusal of it means the first never
    // landed (Hyperliquid answers a used nonce "duplicate" before anything else) and nothing filled.
    const resent = !reply ? await this.resendOrder(key.signed!) : undefined;
    if (reply?.status === "filled") {
      filled = reply.size;
      avgPrice = reply.avgPrice;
      this.settle1(ctx, K, key, { status: "applied", note: ackFillNote(reply.oid, key, filled, avgPrice), filled });
    } else if (reply?.status === "refused") {
      this.settle1(ctx, K, key, { status: "none", note: `order ${cloid} refused: ${reply.error}` });
      throw new ActionError("refused", `${o.side} ${size} ${this.coin}: ${reply.error}`);
    } else if (resent?.status === "refused" || resent?.status === "tooLow") {
      const note = `order ${cloid}: its reply was lost and the identical re-send was refused (${resent.error}): it never landed`;
      this.settle1(ctx, K, key, { status: "none", note });
      // Refused by the venue: L0 as any refusal; expired or below the nonce window: the next attempt signs it anew.
      throw new ActionError(resent.status === "refused" && !resent.expired ? "refused" : "transient", note);
    } else {
      // The order (or its re-send, answered ok or duplicate) is found by its cloid; with no answer, it is never placed
      // once its settle horizon has passed (a new attempt then signs a new nonce, expiresAfter and cloid).
      const { settlement: s, found, filled: got } = await awaitHlOrder(key, this.hlDeps());
      if (!isKnown(s)) throw new ActionError("unknown", s.note);
      this.settle1(ctx, K, key, s);
      if (s.status === "none") {
        if (found) throw new ActionError("refused", s.note);
        throw new ActionError("transient", `${s.note}; the next attempt places it under a new cloid`);
      }
      filled = got ?? 0;
    }
    this.fire(ctx, `before:${K}.confirmed`);
    const held = hlLegs(r).short!;
    const lot = lotOf(r.market.szDecimals);
    const expect = Math.max(0, wholeLots(held + (o.side === "sell" ? filled : -filled), r.market.szDecimals));
    const after = await this.readBack(K, (x) => hlShows(x, { short: expect }));
    this.fire(ctx, `after:${K}.confirmed`);
    const costUsd = filled * avgPrice * TAKER_FEE;
    const full = filled >= Number(size) - lot / 2;
    return { kind: full ? "done" : "partial", observed: after.shown ? hlLegs(after.reading) : {}, prices: { mark: (after.reading ?? r).market.mark, ts: this.now() }, costUsd };
  }

  /**
   * An order whose reply was lost: its identical signed payload re-sent, byte for byte, until it gets an answer or its
   * expiresAfter passes (then undefined). Hyperliquid refuses a used nonce, so it is placed at most once: "ok" placed it
   * now (the first never arrived), "duplicate" means the first was processed; either is then settled by orderStatus
   * (an IOC cut short reads "filled", what filled being origSz − sz). The cloid alone would not stop a double order.
   */
  private async resendOrder(signed: SignedHlAction): Promise<HlReply | undefined> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    while (this.now() < signed.expiresAfter) {
      try {
        return await hl.resubmit(signed);
      } catch (err) {
        rethrowSubmissionDenial(err);
        if (!(err instanceof HlTransportError)) throw err;
        this.d.log?.warn("actions.order.resend", { nonce: signed.nonce, error: errorLine(err) });
      }
      await this.sleep(this.d.pollMs ?? 1_000);
    }
    return undefined;
  }

  /** Set the coin's isolated leverage (the payload carries isCross: false); a step's later key acts only once Hyperliquid shows it. */
  private async setLeverage(K: HlStepKind, leverage: number, r: HlReading, ctx: ActionContext, sizing: HlSizingTrace, purpose: "initial-isolation" | "growth-leverage"): Promise<HlReading> {
    const hl = this.need(this.d.hl, "Hyperliquid");
    const witness = sizing.next(r, { kind: "leverage", purpose, leverage });
    await this.signed(K, { kind: "hlLeverage", leverage, pre: { leverage: r.state.leverage.value } }, (s) => hl.sendLeverage({ asset: r.market.asset, leverage }, s), ctx, witness);
    this.fire(ctx, `before:${K}.confirmed`);
    const after = await this.readBack(K, (x) => (x.state.leverage.type === "isolated" && x.state.leverage.value === leverage ? [] : [`leverage ${x.state.leverage.type} ${x.state.leverage.value}x (expected isolated ${leverage}x)`]));
    this.fire(ctx, `after:${K}.confirmed`);
    return this.shownBeforeNext(after, `the isolated ${leverage}x setting`);
  }

  /** moveMargin inside a step that acts again after it: Hyperliquid must show it first. */
  private async moveMarginWithin(K: HlStepKind, usd: number, r: HlReading, ctx: ActionContext, sizing: HlSizingTrace): Promise<HlReading> {
    return this.shownBeforeNext(await this.moveMargin(K, usd, r, ctx, sizing, "growth-release"), `the margin move of ${usd}`);
  }

  /** A settled action Hyperliquid does not show in time, with more of the step to come: diverged (nothing open), re-plan. */
  private shownBeforeNext(after: { reading?: HlReading; shown: boolean }, what: string): HlReading {
    if (after.shown) return after.reading!;
    throw new ActionError("diverged", `Hyperliquid does not show ${what} after ${EXECUTION.hlReadAfterWriteMs / 1000} s; nothing else was sent`, after.reading ? { observed: hlLegs(after.reading) } : {});
  }

  /**
   * Move `usd` of isolated margin (< 0 removes), exact to the micro-USDC, and read it back: rawMargin = before + usd,
   * net of the funding settled since the reading `r` (hourly, into rawUsd).
   */
  private async moveMargin(K: HlStepKind, usd: number, r: HlReading, ctx: ActionContext, sizing: HlSizingTrace, purpose: "growth-release" | "target-margin") {
    const hl = this.need(this.d.hl, "Hyperliquid");
    const p = r.state.position!;
    const witness = sizing.next(r, { kind: "margin", purpose, usd });
    await this.signed(K, { kind: "hlMargin", usd, pre: { rawMargin: p.rawMargin } }, (s) => hl.sendMargin({ asset: r.market.asset, isBuy: p.size > 0, usd }, s), ctx, witness);
    this.fire(ctx, `before:${K}.confirmed`);
    const after = await this.readBack(K, async (x) => {
      const funding = await hl.fundingSince(this.coin, r.at);
      return hlShows(x, { rawMargin: p.rawMargin + usd + funding }, { rawSlack: fundingSlack(x, r.at, x.at) });
    });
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
    preparationSizing: HlActionSizing,
  ): Promise<KnownSettlement> {
    const identity = await this.d.hl?.journalIdentity?.();
    if (identity) await ensureHlIdentity(this.d.journal, identity);
    this.fire(ctx, `before:${K}.intent`);
    await this.clockBehind();
    let key: HlSignedKey | undefined;
    let reply: HlReply | undefined;
    try {
      reply = await send({
        preparationOrigin: { episode: ctx.episode, step: ctx.step, attempt: ctx.attempt, operation: K },
        preparationSizing,
        expiresAfter: this.now() + EXECUTION.hlExpiresAfterMs,
        beforeSend: (signed) => {
          key = { ...base, signed } as HlSignedKey;
          if (identity) recordHlKeyIdentity(this.d.journal, identity, key);
          ctx.record(key);
          this.beforeSending(ctx, K, key);
        },
      });
    } catch (err) {
      // Not recorded (refused before signing) or stopped before the send: rethrown as is.
      rethrowSubmissionDenial(err);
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
    const giveUp = hlGiveUpAt(key.signed.expiresAfter);
    for (;;) {
      const s = await settleSigned(key, this.hlDeps());
      if (isKnown(s) || s.status === "unknown" || this.now() >= giveUp) return s;
      await this.sleep(this.d.pollMs ?? 1_000);
    }
  }

  // ── Bridge helpers ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The route's quote, whose fee (Circle's or the relayer's) must pass the fee cap, as the bridge's own check and the
   * policy take it; the whole fee returned (and costed) adds Hyperliquid's withdrawal fee, which the cap does not cover.
   */
  private async quote(target: { direction: Transfer["direction"]; usd: number }) {
    const br = this.need(this.d.bridge, "the bridge");
    let q;
    try {
      q = await br.bridge.quote(parseUnits(target.usd.toFixed(6), 6), target.direction);
    } catch (err) {
      throw new ActionError("refused", `bridge quote refused: ${errorLine(err)}`, { cause: err });
    }
    const routeFee = Number(formatUnits(q.fee, 6));
    const cap = feeCapUsd(this.d.config.bridge, target.usd);
    if (routeFee > cap) throw new ActionError("refused", `bridging ${target.usd} USDC ${target.direction} costs ${routeFee} on its route, over its ${cap.toFixed(2)} cap`);
    return { quote: q, feeUsd: routeFee + sourceFeeUsd(target.direction), etaSeconds: q.etaSeconds };
  }

  /** A step's intents, in journal order (its OpenAction.intent indexes them). */
  private stepIntents(episode: string, step: number): JournalEntry[] {
    return this.d.journal.action(episode)?.steps.filter((e) => e.kind === EPISODE_KIND && e.step === episodeStep("intent", step)) ?? [];
  }

  /** The transfer a bridge intent started, on this venue's route (see the free transferOfIntent). */
  private transferOfIntent(intent: JournalEntry, transferId?: string): Transfer | undefined {
    return transferOfIntent(this.d.journal, this.need(this.d.bridge, "the bridge").route, intent, transferId);
  }

  /** A transfer an earlier intent of this step started (see transferOfIntent), unless it failed before its burn. */
  private stepTransfer(ctx: ActionContext, target: { direction: Transfer["direction"] }): Transfer | undefined {
    const settled = this.d.journal.action(ctx.episode)?.steps.filter((e) => e.step === episodeStep("settled", ctx.step)) ?? [];
    return this.stepIntents(ctx.episode, ctx.step)
      .flatMap((intent, i) => {
        if ((intent.data.key as { kind?: string } | undefined)?.kind !== "bridge") return [];
        const id = settled.find((e) => e.data.intent === i)?.data.transferId as string | undefined;
        return this.transferOfIntent(intent, id) ?? [];
      })
      .find((t) => t.direction === target.direction && transferSettlement(t).status !== "none");
  }

  /** The source side of a transfer, for the compare-and-set: the wallet (to Hyperliquid) or free perps USDC (from it). */
  private async bridgeSource(direction: Transfer["direction"]): Promise<LegState> {
    if (direction === "toHyperCore") return this.d.base ? { wallet: baseLegs(await this.readBase(), this.d.market).wallet } : {};
    return this.d.hl ? { freeMargin: hlLegs(await this.readHl()).freeMargin } : {};
  }

  /** send() threw TransferInFlightError: follow the transfer until it is sent (or failed), for up to waitMs; then unknown, its key open. */
  private async followTransfer(id: string, br: BridgeSide): Promise<Transfer> {
    const waitMs = br.waitMs ?? BRIDGE_FOLLOW_MS;
    const until = this.now() + waitMs;
    for (;;) {
      try {
        const t = await br.bridge.status(id);
        if (t.status !== "pending") return t;
      } catch (err) {
        rethrowSubmissionDenial(err);
        this.d.log?.warn("actions.bridge.status", { id, error: errorLine(err) });
      }
      if (this.now() >= until) throw new ActionError("unknown", `bridge transfer ${id} still in flight after ${waitMs / 1000} s; its key stays open (settle() reports it pending)`);
      await this.sleep(this.d.pollMs ?? 1_000);
    }
  }

  // ── Shared ─────────────────────────────────────────────────────────────────────────────────────────────────────

  private need<T>(x: T | undefined, what: string): T {
    if (x === undefined) throw new Error(`these actions have no ${what} side`);
    return x;
  }

  private fire(ctx: Pick<ActionContext, "fault">, point: FaultPoint): "minOutBump" | undefined {
    return fireFault(ctx, point, this.kill);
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
    ctx.settled(key, s);
    this.fire(ctx, `after:${K}.sent`);
  }

  /**
   * The compare-and-set: `stale` (nothing done) when the venue no longer shows ctx.pre, its cash up to ctx.credit over
   * it allowed (a credit of ours still in flight may have landed since ctx.pre was read: casMismatches); a Hyperliquid
   * step's rawMargin up to `rawSlack` off (fundingRoom).
   */
  private stale(ctx: Pick<ActionContext, "pre" | "credit">, seen: LegState, o: { lot?: number; collateralUnit?: number; rawSlack?: number } = {}): ActionResult | undefined {
    const off = casMismatches(ctx.pre, seen, { ...o, ...(ctx.credit && { credit: ctx.credit }) });
    if (off.length === 0) return undefined;
    this.d.log?.info("actions.stale", { off });
    return { kind: "stale", observed: seen };
  }

  /**
   * The funding a Hyperliquid reading `r` may show settled into rawMargin since ctx.pre's (ctx.hlAt): one payment per
   * hour boundary crossed (:00 UTC), as readFresh allows it against hlExpect; 0 without ctx.hlAt.
   */
  private fundingRoom(ctx: Pick<ActionContext, "hlAt">, r: HlReading): number {
    return ctx.hlAt === undefined ? 0 : fundingPayment(r) * hoursCrossed(ctx.hlAt, r.at);
  }

  /** A drilled reject as the venue's refusal (ActionError "refused"); everything else passes through. */
  private failure(err: unknown): unknown {
    rethrowSubmissionDenial(err);
    return err instanceof DrillReject ? new ActionError("refused", err.message, { cause: err }) : err;
  }
}

const microDown = (usd: number) => Math.floor(usd * 1e6 + 1e-6) / 1e6;
const microUp = (usd: number) => Math.ceil(usd * 1e6 - 1e-6) / 1e6;
