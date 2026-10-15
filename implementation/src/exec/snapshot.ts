/**
 * One fresh reading of both venues for the engine (decision 5 principle 4, read-after-write): EngineSnapshot.
 *
 * - Base is read at or after `minBlock` (our last receipt's) through PinnedReader, every call of a reading pinned at
 *   one block, falling back across RPCs; a read that cannot reach `minBlock` is never used (StaleReadError).
 * - Hyperliquid is polled until it shows `hlExpect` (our last action) for up to EXECUTION.hlReadAfterWriteMs, a failed
 *   read retried like an unchanged one, else the outcome is unknown (ActionError "unknown").
 * - A venue that cannot be read gives its last good reading, named in `down`, so the other venue can act in its own
 *   emergency; with no good reading yet, readFresh throws.
 * - Staged USDC (borrowed for a bridge, released for a withdrawal) comes out of the policy's `wallet` and `freeMargin`;
 *   the actions compare their ctx.pre with raw readings, which preOf builds from a snapshot.
 *
 * Hourly funding settles into the isolated rawUsd at :00 UTC (HL-RULES "Funding"), so a rawMargin compared across an
 * hour boundary is allowed one funding payment per boundary (fundingSlack).
 */
import { erc20Abi, formatUnits, isAddressEqual, type Address, type Hex, type PublicClient } from "viem";
import { errorLine, type PinnedReader } from "../chain/rpc.ts";
import type { Bridge } from "../bridge/types.ts";
import type { MarketConfig } from "../config/schema.ts";
import { ActionError, EXECUTION, type EngineSnapshot, type FreshOptions, type LegState, type ReadFresh } from "../engine/types.ts";
import { positionOf, readMarketParams, readMorphoAt } from "../markets/morpho/adapter.ts";
import { ORACLE_PRICE_SCALE, ratio, SECONDS_PER_YEAR } from "../markets/morpho/math.ts";
import type { PositionSnapshot } from "../markets/types.ts";
import type { HlState, KeyedHyperliquid } from "../perp/keyed.ts";
import type { PerpMarket } from "../perp/venue.ts";
import { perpUsable } from "../strategy/short.ts";
import { hedgeRatio } from "../strategy/hedge.ts";

/** The lending leg and the wallet beside it, all read at one block. */
export interface BaseReading {
  block: number;
  baseFeeGwei: number;
  position: PositionSnapshot;
  /** Morpho's oracle price, ×1e36 per base unit (Morpho's convention), and per whole token in loan tokens. */
  oraclePrice: bigint;
  oracle: number;
  /** The debt's interest rate per year (continuous), from the IRM. */
  borrowApr: number;
  /** Hedge-coin units per collateral token. */
  ratio: number;
  /** The deposit asset (USDC) in the wallet, whole tokens. */
  walletUsdc: number;
  /** The loan token in the wallet, base units (what a repay pulls). */
  walletLoan: bigint;
  /** The loan token when it is not the deposit asset (USDT), whole tokens. */
  otherStables: { symbol: string; amount: number }[];
  walletEth: number;
}

/** Base reads at or after a block. */
export interface BaseReads {
  read(o?: { minBlock?: number }): Promise<BaseReading>;
}

/**
 * BaseReads over a PinnedReader: Morpho's market, the user's position, the oracle and the IRM rate at one block (the
 * debt accrued to that block's time, as MorphoBlueMarket reads it), the wallet's stablecoins and ETH, the base fee.
 */
export function pinnedBaseReads(p: { reader: PinnedReader; market: MarketConfig; user: Address; ratio?: (client: PublicClient) => Promise<number> }): BaseReads {
  const { market, user } = p;
  const id = market.marketId as Hex;
  const ratioOf = p.ratio ?? ((client: PublicClient) => hedgeRatio(client, market));
  return {
    async read({ minBlock } = {}) {
      const { value } = await p.reader.read(
        async ({ client, blockNumber }) => {
          const at = { blockNumber };
          // A market's parameters never change: they need no pinning.
          const [block, params] = await Promise.all([client.getBlock(at), readMarketParams(client, id)]);
          const stables = isAddressEqual(market.loan.address, market.depositAsset.address) ? [market.depositAsset] : [market.depositAsset, market.loan];
          const [morpho, eth, balances, hedge] = await Promise.all([
            readMorphoAt(client, id, params, block, user),
            client.getBalance({ address: user, ...at }),
            Promise.all(stables.map((t) => client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [user], ...at }))),
            ratioOf(client),
          ]);
          const whole = (x: bigint, decimals: number) => Number(formatUnits(x, decimals));
          return {
            block: Number(blockNumber),
            baseFeeGwei: Number(block.baseFeePerGas ?? 0n) / 1e9,
            position: positionOf(morpho.position!, morpho.totals, morpho.price, params.lltv),
            oraclePrice: morpho.price,
            oracle: ratio(morpho.price * 10n ** BigInt(market.collateral.decimals), ORACLE_PRICE_SCALE * 10n ** BigInt(market.loan.decimals)),
            borrowApr: (Number(morpho.rate) / 1e18) * Number(SECONDS_PER_YEAR),
            ratio: hedge,
            walletUsdc: whole(balances[0]!, market.depositAsset.decimals),
            walletLoan: balances.at(-1)!,
            otherStables: stables.slice(1).map((t, i) => ({ symbol: t.symbol, amount: whole(balances[i + 1]!, t.decimals) })),
            walletEth: whole(eth, 18),
          } satisfies BaseReading;
        },
        { minBlock },
      );
      return value;
    },
  };
}

/** Hyperliquid's side of a reading, and when it was taken (ms). */
export interface HlReading {
  state: HlState;
  market: PerpMarket;
  at: number;
}

/** The account, the coin's position and setting, and its market, in one reading. */
export async function readHl(hl: KeyedHyperliquid, coin: string, now: () => number): Promise<HlReading> {
  const at = now();
  const [state, market] = await Promise.all([hl.readState(coin), hl.readMarket(coin)]);
  return { state, market, at };
}

/** The leg quantities a Hyperliquid reading shows, in the policy's units (raw: nothing staged taken out). */
export function hlLegs(r: Pick<HlReading, "state">): LegState {
  const p = r.state.position;
  // A cross position's equity is the whole perp account: nothing is free beside it. A cross setting alone takes nothing.
  const cross = p !== null && r.state.leverage.type === "cross";
  return {
    short: p ? Math.max(0, -p.size) : 0,
    margin: p ? p.margin : 0,
    rawMargin: p ? p.rawMargin : 0,
    freeMargin: cross ? 0 : perpUsable(r.state.account),
    ...(p ? { perpLeverage: r.state.leverage.value } : {}),
  };
}

/** The leg quantities a Base reading shows (raw). */
export function baseLegs(r: BaseReading, market: MarketConfig): LegState {
  return {
    collateral: Number(formatUnits(r.position.collateral, market.collateral.decimals)),
    debt: Number(formatUnits(r.position.debt, market.loan.decimals)),
    wallet: r.walletUsdc + r.otherStables.reduce((a, s) => a + s.amount, 0),
  };
}

/**
 * The raw leg quantities of a snapshot: what the actions compare ctx.pre with (compare-and-set). The policy's wallet
 * and freeMargin are net of staged USDC; these are not, so a pre built from a snapshot matches the venues whatever
 * is staged.
 */
export function preOf(s: EngineSnapshot): LegState {
  const p = s.policy;
  return {
    collateral: p.collateral,
    debt: p.debt,
    wallet: s.balances.walletUsdc + s.balances.otherStables.reduce((a, x) => a + x.amount, 0),
    short: Math.max(0, p.short),
    margin: p.margin,
    rawMargin: s.rawMargin,
    freeMargin: p.cross ? 0 : perpUsable(s.balances.hyperliquid),
    ...(p.perpLeverage !== undefined && { perpLeverage: p.perpLeverage }),
  };
}

const HOUR_MS = 3_600_000;
/** Hourly funding boundaries (:00 UTC) in (from, to]. */
export const hoursCrossed = (from: number, to: number) => Math.max(0, Math.floor(to / HOUR_MS) - Math.floor(from / HOUR_MS));
/**
 * One hour's funding on the reading's position, with room: Hyperliquid pays it at the oracle price (up to ~1% off the
 * mark on testnet) and at the rate settled, which the current rate only forecasts.
 */
export function fundingPayment(r: Pick<HlReading, "state" | "market">): number {
  const p = r.state.position;
  return p ? Math.abs(p.size) * r.market.mark * Math.abs(r.market.fundingRateHourly) * 1.5 : 0;
}
/** userFunding's entry of an hour shows ~20 s after it (HL-RULES), so funding read from it may miss that long. */
export const FUNDING_LEDGER_LAG_MS = 60_000;
/**
 * Room for a rawMargin compared with a baseline read at `since`, the funding settled since taken out from the ledger
 * (fundingSince): one payment for each hour boundary just before `since` or `now`, where the ledger and the state may
 * disagree.
 */
export function fundingSlack(r: Pick<HlReading, "state" | "market">, since: number, now: number): number {
  const near = (t: number) => hoursCrossed(t - FUNDING_LEDGER_LAG_MS, t);
  return fundingPayment(r) * (near(since) + (hoursCrossed(since, now) > 0 ? near(now) : 0));
}

/**
 * Whether a Hyperliquid reading shows `expect`: the short in whole lots, rawMargin (± `rawSlack`, for funding) and
 * freeMargin within $0.01, the setting exactly. Returns what differs.
 */
export function hlShows(r: HlReading, expect: LegState, o: { rawSlack?: number } = {}): string[] {
  const got = hlLegs(r);
  const lot = 1 / 10 ** r.market.szDecimals;
  const off: string[] = [];
  if (expect.short !== undefined && Math.abs(got.short! - expect.short) >= lot / 2) off.push(`short ${got.short} (expected ${expect.short})`);
  if (expect.rawMargin !== undefined && Math.abs(got.rawMargin! - expect.rawMargin) > 0.01 + (o.rawSlack ?? 0)) off.push(`rawMargin ${got.rawMargin} (expected ${expect.rawMargin})`);
  if (expect.freeMargin !== undefined && Math.abs(got.freeMargin! - expect.freeMargin) > 0.01) off.push(`freeMargin ${got.freeMargin} (expected ${expect.freeMargin})`);
  if (expect.perpLeverage !== undefined && got.perpLeverage !== undefined && got.perpLeverage !== expect.perpLeverage) off.push(`leverage ${got.perpLeverage}x (expected ${expect.perpLeverage}x)`);
  return off;
}

export interface PollDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Pause between polls; default 1 s. */
  pollMs?: number;
}

/**
 * Poll Hyperliquid until `check` finds nothing off in a reading, for up to EXECUTION.hlReadAfterWriteMs; a failed read
 * (or check) is retried like an unchanged reading. Returns the reading that shows it (`off` empty), or at the deadline
 * the last reading taken (if any) and why it did not show.
 */
export async function pollHl(
  hl: KeyedHyperliquid,
  coin: string,
  check: (r: HlReading) => string[] | Promise<string[]>,
  d: PollDeps,
): Promise<{ reading?: HlReading; off: string[] }> {
  const until = d.now() + EXECUTION.hlReadAfterWriteMs;
  let reading: HlReading | undefined;
  for (;;) {
    let off: string[];
    try {
      const r = await readHl(hl, coin, d.now);
      reading = r;
      off = await check(r);
    } catch (err) {
      off = [`unreadable (${errorLine(err)})`];
    }
    if (off.length === 0 || d.now() >= until) return { reading, off };
    await d.sleep(d.pollMs ?? 1_000);
  }
}

export interface ReadFreshDeps {
  market: MarketConfig;
  base: BaseReads;
  hl: KeyedHyperliquid;
  bridge: Pick<Bridge, "inFlight">;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Pause between Hyperliquid polls; default 1 s. */
  pollMs?: number;
}

/** readFresh (engine/types.ts ReadFresh) over both venues and the bridge journal; it keeps each venue's last good reading. */
export function createReadFresh(d: ReadFreshDeps): ReadFresh {
  const poll: PollDeps = { now: d.now ?? Date.now, sleep: d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), pollMs: d.pollMs };
  const coin = d.market.hedge.coin;
  let lastBase: BaseReading | undefined;
  let lastHl: HlReading | undefined;
  let apiWallet: boolean | undefined;

  /** Hyperliquid read, and its signer checked once (an API wallet cannot move USDC: the start plan reads it). */
  const signer = async () => {
    apiWallet ??= (await d.hl.checkSigner()).apiWallet;
  };
  const readHyperliquid = async (o: FreshOptions, down: EngineSnapshot["down"]): Promise<HlReading | undefined> => {
    if (!o.hlExpect) {
      try {
        const r = await readHl(d.hl, coin, poll.now);
        await signer();
        return (lastHl = r);
      } catch (err) {
        down.hl = errorLine(err);
        return lastHl;
      }
    }
    // The expectation was formed after our previous reading: funding settled since may have moved rawMargin.
    const since = lastHl?.at;
    const expect = o.hlExpect;
    const { reading, off } = await pollHl(
      d.hl,
      coin,
      async (r) => {
        await signer();
        return hlShows(r, expect, { rawSlack: since === undefined ? 0 : fundingPayment(r) * hoursCrossed(since, r.at) });
      },
      poll,
    );
    if (off.length > 0) {
      throw new ActionError("unknown", `Hyperliquid does not show our last action after ${EXECUTION.hlReadAfterWriteMs / 1000} s: ${off.join(", ")}`, reading ? { observed: hlLegs(reading) } : {});
    }
    return (lastHl = reading);
  };

  return async (o: FreshOptions): Promise<EngineSnapshot> => {
    const down: EngineSnapshot["down"] = {};
    const [base, hl] = await Promise.all([
      d.base.read({ minBlock: o.minBlock }).then(
        (r) => (lastBase = r),
        (err: unknown) => {
          down.base = errorLine(err);
          return lastBase;
        },
      ),
      readHyperliquid(o, down),
    ]);
    if (!base) throw new Error(`Base cannot be read and there is no earlier reading: ${down.base}`);
    if (!hl) throw new Error(`Hyperliquid cannot be read and there is no earlier reading: ${down.hl}`);
    const b = baseLegs(base, d.market);
    const h = hlLegs(hl);
    const p = hl.state.position;
    const cross = p !== null && hl.state.leverage.type === "cross";
    const inFlight = d.bridge.inFlight();
    return {
      policy: {
        collateral: b.collateral!,
        debt: b.debt!,
        oracle: base.oracle,
        mark: hl.market.mark,
        ratio: base.ratio,
        // A perp long comes out as a negative short (the policy refuses it).
        short: p ? -p.size : 0,
        // A cross position's equity is the whole perp account.
        margin: p ? (cross ? hl.state.account.perpEquity : p.margin) : 0,
        freeMargin: Math.max(0, h.freeMargin! - o.staged.hlUsd),
        wallet: Math.max(0, b.wallet! - o.staged.chainUsd),
        ...(p && { perpLeverage: hl.state.leverage.value, cross }),
        inFlight: inFlight.length > 0,
      },
      balances: {
        walletUsdc: base.walletUsdc,
        walletEth: base.walletEth,
        hyperliquid: hl.state.account,
        lendingPosition: base.position,
        otherStables: base.otherStables,
        ...(apiWallet !== undefined && { apiWallet }),
      },
      rawMargin: h.rawMargin!,
      staged: o.staged,
      prices: { oracle: base.oracle, block: base.block, mark: hl.market.mark, ts: poll.now() },
      lot: 1 / 10 ** hl.market.szDecimals,
      baseFeeGwei: base.baseFeeGwei,
      inFlight,
      down,
    };
  };
}
