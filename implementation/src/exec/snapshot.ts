/**
 * One fresh reading of both venues for the engine (decision 5 principle 4, read-after-write): EngineSnapshot.
 *
 * - Base is read at or after `minBlock` (our last receipt's) through PinnedReader, every call of a reading pinned at
 *   one block, falling back across RPCs; a read that cannot reach `minBlock` is never used (StaleReadError).
 * - Hyperliquid is polled until it shows `hlExpect` (our last action) for up to EXECUTION.hlReadAfterWriteMs, else the
 *   outcome is unknown (ActionError "unknown").
 * - A venue that cannot be read gives its last good reading, named in `down`, so the other venue can act in its own
 *   emergency; with no good reading yet, readFresh throws.
 * - Staged USDC (borrowed for a bridge, released for a withdrawal) comes out of the policy's `wallet` and `freeMargin`.
 */
import { erc20Abi, formatUnits, isAddressEqual, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { errorLine, type PinnedReader } from "../chain/rpc.ts";
import type { Bridge } from "../bridge/types.ts";
import type { MarketConfig } from "../config/schema.ts";
import { ActionError, EXECUTION, type EngineSnapshot, type FreshOptions, type LegState, type ReadFresh } from "../engine/types.ts";
import { irmAbi, morphoBlueAbi, oracleAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { accrue, ORACLE_PRICE_SCALE, positionMetrics, ratio, toAssetsUp } from "../markets/morpho/math.ts";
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
 * debt accrued to that block's time, as MorphoBlueMarket does), the wallet's stablecoins and ETH, the block's base fee.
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
          const [block, params] = await Promise.all([
            client.getBlock(at),
            client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "idToMarketParams", args: [id], ...at }),
          ]);
          const [loanToken, collateralToken, oracle, irm, lltv] = params;
          const mp = { loanToken, collateralToken, oracle, irm, lltv };
          const stables = isAddressEqual(market.loan.address, market.depositAsset.address) ? [market.depositAsset] : [market.depositAsset, market.loan];
          const [raw, price, position, eth, balances, hedge] = await Promise.all([
            client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "market", args: [id], ...at }),
            client.readContract({ address: oracle, abi: oracleAbi, functionName: "price", ...at }),
            client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [id, user], ...at }),
            client.getBalance({ address: user, ...at }),
            Promise.all(stables.map((t) => client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [user], ...at }))),
            ratioOf(client),
          ]);
          const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] = raw;
          const stored = { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee };
          const rate = irm === zeroAddress ? 0n : await client.readContract({ address: irm, abi: irmAbi, functionName: "borrowRateView", args: [mp, stored], ...at });
          const totals = accrue(stored, rate, block.timestamp);
          const [, borrowShares, collateral] = position;
          const debt = toAssetsUp(borrowShares, totals.totalBorrowAssets, totals.totalBorrowShares);
          const whole = (x: bigint, decimals: number) => Number(formatUnits(x, decimals));
          return {
            block: Number(blockNumber),
            baseFeeGwei: Number(block.baseFeePerGas ?? 0n) / 1e9,
            position: { collateral, debt, borrowShares, ...positionMetrics(collateral, debt, price, lltv) },
            oraclePrice: price,
            oracle: ratio(price * 10n ** BigInt(market.collateral.decimals), ORACLE_PRICE_SCALE * 10n ** BigInt(market.loan.decimals)),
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

/** Hyperliquid's side of a reading. */
export interface HlReading {
  state: HlState;
  market: PerpMarket;
}

/** The leg quantities a Hyperliquid reading shows, in the policy's units (raw: nothing staged taken out). */
export function hlLegs(r: HlReading): LegState {
  const p = r.state.position;
  const cross = r.state.leverage.type === "cross";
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

/** Whether a Hyperliquid reading shows `expect`: the short in whole lots, rawMargin and freeMargin within $0.01, the setting exactly. */
export function hlShows(r: HlReading, expect: LegState): string[] {
  const got = hlLegs(r);
  const lot = 1 / 10 ** r.market.szDecimals;
  const off: string[] = [];
  if (expect.short !== undefined && Math.abs(got.short! - expect.short) >= lot / 2) off.push(`short ${got.short} (expected ${expect.short})`);
  if (expect.rawMargin !== undefined && Math.abs(got.rawMargin! - expect.rawMargin) > 0.01) off.push(`rawMargin ${got.rawMargin} (expected ${expect.rawMargin})`);
  if (expect.freeMargin !== undefined && Math.abs(got.freeMargin! - expect.freeMargin) > 0.01) off.push(`freeMargin ${got.freeMargin} (expected ${expect.freeMargin})`);
  if (expect.perpLeverage !== undefined && got.perpLeverage !== undefined && got.perpLeverage !== expect.perpLeverage) off.push(`leverage ${got.perpLeverage}x (expected ${expect.perpLeverage}x)`);
  return off;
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
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const coin = d.market.hedge.coin;
  let lastBase: BaseReading | undefined;
  let lastHl: HlReading | undefined;
  let apiWallet: boolean | undefined;

  const readHl = async (): Promise<HlReading> => {
    const [state, market] = await Promise.all([d.hl.readState(coin), d.hl.readMarket(coin)]);
    apiWallet ??= (await d.hl.checkSigner()).apiWallet;
    return { state, market };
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
      (async () => {
        const until = now() + EXECUTION.hlReadAfterWriteMs;
        for (;;) {
          let r: HlReading;
          try {
            r = await readHl();
          } catch (err) {
            if (o.hlExpect) throw new ActionError("unknown", `Hyperliquid unreachable while waiting for our last action: ${errorLine(err)}`, { cause: err });
            down.hl = errorLine(err);
            return lastHl;
          }
          const off = o.hlExpect ? hlShows(r, o.hlExpect) : [];
          if (off.length === 0) return (lastHl = r);
          if (now() >= until) throw new ActionError("unknown", `Hyperliquid does not show our last action after ${EXECUTION.hlReadAfterWriteMs / 1000} s: ${off.join(", ")}`, { observed: hlLegs(r) });
          await sleep(d.pollMs ?? 1_000);
        }
      })(),
    ]);
    if (!base) throw new Error(`Base cannot be read and there is no earlier reading: ${down.base}`);
    if (!hl) throw new Error(`Hyperliquid cannot be read and there is no earlier reading: ${down.hl}`);
    const b = baseLegs(base, d.market);
    const h = hlLegs(hl);
    const p = hl.state.position;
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
        margin: p ? (hl.state.leverage.type === "cross" ? hl.state.account.perpEquity : p.margin) : 0,
        freeMargin: Math.max(0, h.freeMargin! - o.staged.hlUsd),
        wallet: Math.max(0, b.wallet! - o.staged.chainUsd),
        ...(p && { perpLeverage: hl.state.leverage.value, cross: hl.state.leverage.type === "cross" }),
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
      prices: { oracle: base.oracle, block: base.block, mark: hl.market.mark, ts: now() },
      lot: 1 / 10 ** hl.market.szDecimals,
      baseFeeGwei: base.baseFeeGwei,
      inFlight,
      down,
    };
  };
}
