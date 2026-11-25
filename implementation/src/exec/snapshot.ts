/**
 * One fresh reading of both venues for the engine (decision 5 principle 4, read-after-write): EngineSnapshot.
 *
 * - Base is read at or after `minBlock` (our last receipt's) through PinnedReader, every call of a reading pinned at
 *   one block, falling back across RPCs; a read that cannot reach `minBlock` is never used (StaleReadError).
 * - Hyperliquid is polled until it shows `hlExpect` (our last action) for up to EXECUTION.hlReadAfterWriteMs, a failed
 *   read retried like an unchanged one. A reading that still contradicts it makes the outcome unknown (ActionError
 *   "unknown"); polls that only failed (HL's info API past its timeout) are an unreadable venue, not an unknown outcome.
 * - A venue that cannot be read gives its last good reading, named in `down`, so the other venue can act in its own
 *   emergency. A venue this process has never read, while the other one answers, is shown as the journal last saw it
 *   (FreshOptions.seed: a restarted process, a stage's child, the watcher), priced at the other venue's price, else as
 *   hedged with the other leg (seededHl, seededBase): only the other venue's own emergency acts on it, as with a last
 *   good reading. With neither venue ever read, readFresh throws.
 * - Staged USDC (borrowed for a bridge, released for a withdrawal) comes out of the policy's `wallet` and `freeMargin`;
 *   the actions compare their ctx.pre with raw readings, which preOf builds from a snapshot.
 *
 * Hourly funding settles into the isolated rawUsd at :00 UTC (HL-RULES "Funding"), so a rawMargin compared across an
 * hour boundary is allowed one funding payment per boundary (fundingSlack).
 */
import { erc20Abi, formatUnits, isAddressEqual, parseUnits, type Address, type Hex } from "viem";
import { randomUUID } from "node:crypto";
import { errorLine, type PinnedReader } from "../chain/rpc.ts";
import type { Bridge } from "../bridge/types.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import { ActionError, appliedPost, EPISODE_KIND, EXECUTION, parseEpisodeStep, type EngineSnapshot, type FreshOptions, type JournalSeed, type LegState, type PriceStamp, type ReadFresh, type Staged } from "../engine/types.ts";
import { positionOf, readMarketParams, readMorphoAt } from "../markets/morpho/adapter.ts";
import { ORACLE_PRICE_SCALE, positionMetrics, ratio, SECONDS_PER_YEAR } from "../markets/morpho/math.ts";
import type { PositionSnapshot } from "../markets/types.ts";
import type { StartBalances } from "../startup/plan.ts";
import type { HlState, KeyedHyperliquid } from "../perp/keyed.ts";
import { lotOf, type HyperliquidAccount, type PerpMarket } from "../perp/venue.ts";
import { perpUsable } from "../strategy/short.ts";
import { hedgeRatio } from "../strategy/hedge.ts";
import type { Journal, JournalAction } from "../state/journal.ts";
import { sleep } from "../time.ts";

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
  /** The collateral token in the wallet, not supplied (a router's or a close's dust), base units. */
  walletCollateral: bigint;
  walletEth: number;
}

/** Base reads at or after a block. */
export interface BaseReads {
  read(o?: { minBlock?: number }): Promise<BaseReading>;
}
/** Acquisition metadata from the actual number-pinned reader; not a canonical final-flat proof. */
export interface BaseReadCapture {
  reading: BaseReading;
  header: { number: bigint; hash: Hex | null; timestamp: bigint };
  endpoint: string;
  startedAtUtcMs: number; completedAtUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string;
}

/**
 * BaseReads over a PinnedReader: Morpho's market, the user's position, the oracle and the IRM rate at one block (the
 * debt accrued to that block's time, as MorphoBlueMarket reads it), the wallet's stablecoins, collateral and ETH, the
 * base fee.
 */
export function pinnedBaseReads(p: { reader: PinnedReader; market: MarketConfig; user: Address; observe?: (capture: BaseReadCapture) => void }): BaseReads {
  const { market, user } = p;
  const observe = p.observe;
  const id = market.marketId as Hex;
  return {
    async read({ minBlock } = {}) {
      const startedAtUtcMs = Date.now(), startedAtMonotonicNs = String(process.hrtime.bigint());
      const { value, endpoint } = await p.reader.read(
        async ({ client, blockNumber }) => {
          const at = { blockNumber };
          // A market's parameters never change: they need no pinning.
          const [block, params] = await Promise.all([client.getBlock(at), readMarketParams(client, id)]);
          const stables = isAddressEqual(market.loan.address, market.depositAsset.address) ? [market.depositAsset] : [market.depositAsset, market.loan];
          const balanceOf = (token: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [user], ...at });
          const [morpho, eth, balances, collateral, hedge] = await Promise.all([
            readMorphoAt(client, id, params, block, user),
            client.getBalance({ address: user, ...at }),
            Promise.all(stables.map((t) => balanceOf(t.address))),
            balanceOf(market.collateral.address),
            hedgeRatio(client, market),
          ]);
          const whole = (x: bigint, decimals: number) => Number(formatUnits(x, decimals));
          const reading = {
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
            walletCollateral: collateral,
            walletEth: whole(eth, 18),
          } satisfies BaseReading;
          return { reading, header: { number: block.number!, hash: block.hash, timestamp: block.timestamp } };
        },
        { minBlock },
      );
      observe?.({ ...value, endpoint, startedAtUtcMs, startedAtMonotonicNs,
        completedAtUtcMs: Date.now(), completedAtMonotonicNs: String(process.hrtime.bigint()) });
      return value.reading;
    },
  };
}

/** Hyperliquid's side of a reading, and when it was taken (ms). */
export interface HlReading {
  state: HlState;
  market: PerpMarket;
  at: number;
  /** Local acquisition bounds, not a venue timestamp or atomic block snapshot. Absent on seeds/legacy values. */
  acquisition?: { clockId: string; startedAtUtcMs: number; completedAtUtcMs: number;
    startedAtMonotonicNs: string; completedAtMonotonicNs: string };
  /** Reference only. A concrete source must authenticate the full reading; this is never a verified flag. */
  source?: { kind: "hl-account-source.v1"; sourceId: string; policySha256: string; observationSha256: string };
}

const hlReadClockId = randomUUID();
/** The account, the coin's position and setting, and its market, in one reading. */
export async function readHl(hl: KeyedHyperliquid, coin: string, now: () => number): Promise<HlReading> {
  // The combined source owns its original acquisition window. Do not wrap it in newer local timestamps.
  if (hl.readForPreparation) return hl.readForPreparation(coin);
  const at = now(), startedAtMonotonicNs = String(process.hrtime.bigint());
  const [state, market] = await Promise.all([hl.readState(coin), hl.readMarket(coin)]);
  return { state, market, at, acquisition: { clockId: hlReadClockId, startedAtUtcMs: at, completedAtUtcMs: now(),
    startedAtMonotonicNs, completedAtMonotonicNs: String(process.hrtime.bigint()) } };
}

/** The wallet's stablecoins (the deposit asset and another loan token), taken as USD. */
export const walletUsd = (b: Pick<StartBalances, "walletUsdc" | "otherStables">) => b.walletUsdc + b.otherStables.reduce((a, s) => a + s.amount, 0);

/** Free perps USDC: none beside a cross position (its equity is the whole perp account); a cross setting alone takes nothing. */
export const freeMarginOf = (account: HyperliquidAccount, cross: boolean) => (cross ? 0 : perpUsable(account));

/** The leg quantities a Hyperliquid reading shows, in the policy's units (raw: nothing staged taken out). */
export function hlLegs(r: Pick<HlReading, "state">): LegState {
  const p = r.state.position;
  const cross = p !== null && r.state.leverage.type === "cross";
  return {
    short: p ? Math.max(0, -p.size) : 0,
    margin: p ? p.margin : 0,
    rawMargin: p ? p.rawMargin : 0,
    freeMargin: freeMarginOf(r.state.account, cross),
    ...(p ? { perpLeverage: r.state.leverage.value } : {}),
  };
}

/** The leg quantities a Base reading shows (raw). */
export function baseLegs(r: BaseReading, market: MarketConfig): LegState {
  return {
    collateral: Number(formatUnits(r.position.collateral, market.collateral.decimals)),
    debt: Number(formatUnits(r.position.debt, market.loan.decimals)),
    wallet: walletUsd(r),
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
    wallet: walletUsd(s.balances),
    short: Math.max(0, p.short),
    margin: p.margin,
    rawMargin: s.rawMargin,
    freeMargin: freeMarginOf(s.balances.hyperliquid, p.cross ?? false),
    ...(p.perpLeverage !== undefined && { perpLeverage: p.perpLeverage }),
  };
}

/**
 * The snapshot with `staged` taken out of the policy's wallet and freeMargin instead of what it was read with (the raw
 * balances are the same): a plan that changes what is staged (an emergency spends it all) is planned and acted on
 * with the reading it implies, without reading the venues again.
 */
export function withStaged(s: EngineSnapshot, staged: Staged): EngineSnapshot {
  const raw = preOf(s);
  return { ...s, staged, policy: { ...s.policy, wallet: Math.max(0, raw.wallet! - staged.chainUsd), freeMargin: Math.max(0, raw.freeMargin! - staged.hlUsd) } };
}

/** Which chain a block height belongs to: the config's mode (a fork's heights are its own) and the market's chain id. */
export interface ChainScope {
  mode: string;
  chainId: number;
}

/** The chain the config trades on (its market's), as journaledBlock scopes it. */
export function chainScope(config: Pick<Config, "mode" | "chains" | "markets" | "strategy">): ChainScope {
  const market = config.markets[config.strategy.market]!;
  return { mode: config.mode, chainId: config.chains[market.chain]!.chainId };
}

/** The chain an episode's blocks are on, from the config its `planned` entry journaled; undefined when it names none. */
function episodeChain(config: unknown): ChainScope | undefined {
  const c = config as { mode?: unknown; strategy?: { market?: unknown }; markets?: Record<string, { chain?: unknown }>; chains?: Record<string, { chainId?: unknown }> } | undefined;
  const market = typeof c?.strategy?.market === "string" ? c.markets?.[c.strategy.market] : undefined;
  const chainId = typeof market?.chain === "string" ? c?.chains?.[market.chain]?.chainId : undefined;
  return typeof c?.mode === "string" && typeof chainId === "number" ? { mode: c.mode, chainId } : undefined;
}

/**
 * The newest Base block the journal's episodes on `chain` saw of ours (a settlement's receipt block, a step's
 * read-back): where a restarted process pins its Base reads, so it never reads the chain from before what it already
 * did (principle 4). Only episodes whose journaled config trades on the same chain in the same mode count: another
 * chain's heights (a market moved, say from Base to Ethereum) or a fork's would pin every read at a block this chain
 * may not reach for years. The account does not narrow it further: a height of this chain that another signer's
 * episode saw (a rotated key, the same data directory) is one the chain has passed, so it never holds a read back.
 */
export function journaledBlock(journal: Journal, chain: ChainScope): number | undefined {
  let out: number | undefined;
  for (const a of journal.actions(EPISODE_KIND)) {
    const on = episodeChain(a.steps[0]?.data.config);
    if (on?.mode !== chain.mode || on.chainId !== chain.chainId) continue;
    for (const e of a.steps) {
      const b = (e.data.prices as PriceStamp | undefined)?.block ?? (e.data.block as number | undefined);
      if (typeof b === "number" && b > (out ?? -1)) out = b;
    }
  }
  return out;
}

/**
 * What the journal's episodes on `chain` last knew of the legs (FreshOptions.seed): each step's pre-state, what an
 * applied key left (appliedPost: an order by what filled) and each read-back (a done step's, a partial result's), in
 * journal order, and the latest prices a step journaled. A diverged attempt's reading is not one: it is the reading
 * that did not show its applied key yet (the engine keeps what the key left, as here). A process that cannot read a
 * venue it has not read yet shows it so (createReadFresh), not as nothing: our own steps are the only ones that move
 * the legs but for a liquidation, ADL or funding.
 */
export function journaledLegs(journal: Journal, chain: ChainScope): JournalSeed | undefined {
  const known: { seq: number; legs: LegState; prices?: PriceStamp }[] = [];
  for (const a of journal.actions(EPISODE_KIND)) {
    const on = episodeChain(a.steps[0]?.data.config);
    if (on?.mode !== chain.mode || on.chainId !== chain.chainId) continue;
    const intents = new Map<number, Record<string, unknown>[]>();
    for (const e of a.steps) {
      const name = parseEpisodeStep(e.step);
      if (name?.index === undefined) continue;
      if (name.phase === "intent") {
        intents.set(name.index, [...(intents.get(name.index) ?? []), e.data]);
        known.push({ seq: e.seq, legs: e.data.pre as LegState });
      } else if (name.phase === "settled" && e.data.status === "applied") {
        const intent = intents.get(name.index)?.[e.data.intent as number];
        if (intent) known.push({ seq: e.seq, legs: appliedPost(intent as Parameters<typeof appliedPost>[0], e.data as { filled?: number }) });
      } else if ((name.phase === "done" || (name.phase === "failed" && e.data.class !== "diverged")) && e.data.observed) {
        known.push({ seq: e.seq, legs: e.data.observed as LegState, ...(name.phase === "done" && { prices: e.data.prices as PriceStamp }) });
      }
    }
  }
  if (known.length === 0) return undefined;
  let legs: LegState = {};
  let prices: PriceStamp | undefined;
  for (const k of known.sort((x, y) => x.seq - y.seq)) {
    legs = { ...legs, ...Object.fromEntries(Object.entries(k.legs).filter(([, v]) => v !== undefined)) };
    prices = k.prices ?? prices;
  }
  return { legs, ...(prices && { prices }) };
}

/** A seeded Hyperliquid's lot: the finest Hyperliquid has (a smaller lot only narrows the hedge's tolerance). */
const SEED_SZ_DECIMALS = 8;

/**
 * Hyperliquid as a process that never read it shows it (see the module comment): the journal's legs, else a short
 * hedging the long (`exposure`) with a 1× margin (no emergency of its own), at `mark`. Its rawMargin is the journal's,
 * so its margin is at this mark.
 */
export function seededHl(coin: string, legs: LegState | undefined, mark: number, exposure: number, at: number): HlReading {
  const short = legs?.short ?? exposure;
  const rawMargin = legs?.rawMargin ?? (legs?.margin !== undefined ? legs.margin + short * mark : 2 * short * mark);
  const margin = rawMargin - short * mark;
  const free = legs?.freeMargin ?? 0;
  const leverage = { type: "isolated" as const, value: legs?.perpLeverage ?? 1 };
  return {
    state: {
      account: { abstraction: "default", perpEquity: margin + free, withdrawable: free, spotUsdc: 0, positions: short > 0 ? [{ coin, size: -short, entryPrice: mark, liquidationPrice: null, marginUsed: margin, leverage }] : [] },
      position: short > 0 ? { size: -short, entryPrice: mark, rawMargin, margin, liquidationPrice: null } : null,
      leverage,
    },
    market: { coin, asset: -1, mid: mark, mark, fundingRateHourly: 0, maxLeverage: leverage.value, szDecimals: SEED_SZ_DECIMALS },
    at,
  };
}

/**
 * Base as a process that never read it shows it (see the module comment): the journal's legs, else a long hedged by
 * the short (`short` / ratio) with no debt (no emergency of its own), at Hyperliquid's mark × the hedge ratio (a
 * contract ratio as the journal's last prices imply it). No gas, no ETH, block 0: nothing reads them while it is down.
 */
export function seededBase(market: MarketConfig, seed: JournalSeed | undefined, mark: number, short: number): BaseReading {
  const r = market.hedge.ratio.type === "fixed" ? market.hedge.ratio.value : seed?.prices ? seed.prices.oracle / seed.prices.mark : 1;
  const oracle = mark * r;
  const units = (x: number, decimals: number) => parseUnits(Math.max(0, x).toFixed(decimals), decimals);
  const collateral = units(seed?.legs.collateral ?? short / r, market.collateral.decimals);
  const debt = units(seed?.legs.debt ?? 0, market.loan.decimals);
  const oraclePrice = (BigInt(Math.round(oracle * 1e6)) * 10n ** 30n * 10n ** BigInt(market.loan.decimals)) / 10n ** BigInt(market.collateral.decimals);
  return {
    block: seed?.prices?.block ?? 0,
    baseFeeGwei: 0,
    position: { collateral, debt, borrowShares: 0n, ...positionMetrics(collateral, debt, oraclePrice, parseUnits(String(market.lltv), 18)) },
    oraclePrice,
    oracle,
    borrowApr: 0,
    ratio: r,
    walletUsdc: seed?.legs.wallet ?? 0,
    walletLoan: 0n,
    otherStables: [],
    walletCollateral: 0n,
    walletEth: 0,
  };
}

/**
 * Debt grows with interest between the engine's read and the action's: up to 1 bp of it, plus $0.01, still matches.
 * What a borrow or repay moves stays the amount fixed on the engine's read (actions.ts ensureDebt): the interest is
 * left on the debt, and a done step's read-back is judged with the same allowance (expect.ts diverges).
 */
const DEBT_DRIFT = 1e-4;

/**
 * What our transfers still in flight may credit, USD by the balance it lands in (creditSide): a compare-and-set takes
 * that much more of it (casMismatches `credit`; ActionContext.credit).
 */
export type InFlightCredit = Pick<LegState, "wallet" | "freeMargin">;

/**
 * Where `seen` (the venue now) differs from `expect` (an action's ctx.pre, or the result it waits to see), field by
 * field; only fields both carry are compared: collateral within half a unit, the short within half a lot, the setting
 * exactly, debt from `expect` up to its interest since, rawMargin (± `rawSlack`, for funding), wallet and freeMargin
 * within $0.01, or above `expect` by up to `credit` more: the credit of our own transfers still in flight toward that
 * balance, which may land between the reading `expect` came from and this one (CCTP fast shows on Hyperliquid ~10 s
 * before Iris reports it: the live L5 run of 2026-10-19 saw it land between a step's reading and its compare-and-set).
 * Lower than `expect`, or higher by more than the credit, is still a mismatch.
 *
 * Why a credit can be taken here without weakening "never act twice": wallet and freeMargin are cash, which a credit
 * moves as much as our own steps do, so they were never what tells an applied step of ours: an addMargin or
 * removeMargin moves rawMargin (and freeMargin the other way), an order the short, a borrow or repay the debt, a resize
 * of the long the collateral, and those are compared exactly as before. An applied margin move hidden by a credit (free
 * down by the move, up by the credit) still shows as rawMargin off by the move. A transfer is never sent twice by the
 * bridge step's adoption (actions.ts stepTransfer), not by this comparison. And taking more cash than expected never
 * moves more: each step's amount was fixed from ctx.pre and is capped by what the venue has.
 */
export function casMismatches(expect: LegState, seen: LegState, o: { lot?: number; collateralUnit?: number; rawSlack?: number; credit?: InFlightCredit } = {}): string[] {
  const off: string[] = [];
  const both = <K extends keyof LegState>(k: K) => expect[k] !== undefined && seen[k] !== undefined;
  const diff = (k: keyof LegState) => Math.abs((expect[k] as number) - (seen[k] as number));
  if (both("collateral") && diff("collateral") > (o.collateralUnit ?? 0) / 2 + 1e-12) off.push(`collateral ${seen.collateral} (expected ${expect.collateral})`);
  if (both("short") && diff("short") >= (o.lot ?? 1e-9) / 2) off.push(`short ${seen.short} (expected ${expect.short})`);
  if (both("perpLeverage") && expect.perpLeverage !== seen.perpLeverage) off.push(`leverage ${seen.perpLeverage}x (expected ${expect.perpLeverage}x)`);
  if (both("debt") && (seen.debt! < expect.debt! - 0.01 || seen.debt! > expect.debt! * (1 + DEBT_DRIFT) + 0.01)) off.push(`debt ${seen.debt} (expected ${expect.debt} plus interest)`);
  if (both("rawMargin") && diff("rawMargin") > 0.01 + (o.rawSlack ?? 0)) off.push(`rawMargin ${seen.rawMargin} (expected ${expect.rawMargin})`);
  for (const k of ["wallet", "freeMargin"] as const) {
    if (!both(k)) continue;
    const credit = Math.max(0, o.credit?.[k] ?? 0);
    const up = seen[k]! - expect[k]!;
    if (up < -0.01 || up > credit + 0.01) off.push(`${k} ${seen[k]} (expected ${expect[k]}${credit > 0 ? `, or up to ${credit.toFixed(6)} more from our transfers in flight` : ""})`);
  }
  return off;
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
 * Whether a Hyperliquid reading shows `expect` (casMismatches, at the coin's lot); returns what differs. Its callers
 * expect the short, rawMargin or the setting of our own action, never a cash field: no credit to allow for.
 */
export const hlShows = (r: HlReading, expect: LegState, o: { rawSlack?: number } = {}): string[] =>
  casMismatches(expect, hlLegs(r), { lot: lotOf(r.market.szDecimals), rawSlack: o.rawSlack });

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
  /** Internal observation only; the finite builder owns any source authority. */
  observe?: (snapshot: EngineSnapshot, base: BaseReading, hl: HlReading) => void;
}

/** readFresh (engine/types.ts ReadFresh) over both venues and the bridge journal; it keeps each venue's last good reading. */
export function createReadFresh(d: ReadFreshDeps): ReadFresh {
  const observe = d.observe;
  const poll: PollDeps = { now: d.now ?? Date.now, sleep: d.sleep ?? sleep, pollMs: d.pollMs };
  const coin = d.market.hedge.coin;
  let lastBase: BaseReading | undefined;
  let lastHl: HlReading | undefined;
  /** Why a venue's last reading is a seed (seededHl, seededBase), until the venue is read. */
  const seeded: { base?: string; hl?: string } = {};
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
    /** What a reading that answered showed against the expectation (undefined: no reading answered). */
    let contradicted: string[] | undefined;
    const { reading, off } = await pollHl(
      d.hl,
      coin,
      async (r) => {
        await signer();
        const seen = hlShows(r, expect, { rawSlack: since === undefined ? 0 : fundingPayment(r) * hoursCrossed(since, r.at) });
        contradicted = seen.length > 0 ? seen : undefined;
        return seen;
      },
      poll,
    );
    if (off.length > 0 && contradicted === undefined) {
      // Every poll failed (HL's info API past its timeout): Hyperliquid cannot be read, which is no unknown outcome.
      down.hl = `not read within ${EXECUTION.hlReadAfterWriteMs / 1000} s of our last action there: ${off.at(-1)}`;
      return lastHl;
    }
    if (off.length > 0) {
      throw new ActionError("unknown", `Hyperliquid does not show our last action after ${EXECUTION.hlReadAfterWriteMs / 1000} s: ${off.join(", ")}`, reading ? { observed: hlLegs(reading) } : {});
    }
    return (lastHl = reading);
  };

  return async (o: FreshOptions): Promise<EngineSnapshot> => {
    const down: EngineSnapshot["down"] = {};
    let [base, hl] = await Promise.all([
      d.base.read({ minBlock: o.minBlock }).then(
        (r) => (lastBase = r),
        (err: unknown) => {
          down.base = errorLine(err);
          return lastBase;
        },
      ),
      readHyperliquid(o, down),
    ]);
    if (!base && !hl) throw new Error(`neither venue can be read and there is no earlier reading: Base ${down.base}; Hyperliquid ${down.hl}`);
    // A venue never read by this process, the other one answering: as the journal last saw it (seededHl, seededBase).
    const seed = o.seed;
    const seen = seed ? `as the journal last saw it (${seed.prices ? new Date(seed.prices.ts).toISOString() : "its last step"})` : "assumed hedged with the other leg (nothing journaled)";
    if (!hl) {
      const b = baseLegs(base!, d.market);
      const exposure = (b.collateral! + Number(formatUnits(base!.walletCollateral, d.market.collateral.decimals))) * base!.ratio;
      hl = lastHl = seededHl(coin, seed?.legs, base!.oracle / base!.ratio, exposure, poll.now());
      seeded.hl = `never read by this process: shown ${seen}, at the oracle`;
    }
    if (!base) {
      base = lastBase = seededBase(d.market, seed, hl.market.mark, hlLegs(hl).short!);
      seeded.base = `never read by this process: shown ${seen}, at Hyperliquid's mark`;
    }
    for (const v of ["base", "hl"] as const) {
      if (!down[v]) delete seeded[v];
      else if (seeded[v]) down[v] = `${down[v]}; ${seeded[v]}`;
    }
    const b = baseLegs(base, d.market);
    const h = hlLegs(hl);
    const p = hl.state.position;
    const cross = p !== null && hl.state.leverage.type === "cross";
    const inFlight = d.bridge.inFlight();
    const lot = lotOf(hl.market.szDecimals);
    const snapshot: EngineSnapshot = {
      rates: { ...(!down.base && { borrowAprContinuous: base.borrowApr }), ...(!down.hl && { fundingRateHourly: hl.market.fundingRateHourly }) },
      policy: {
        collateral: b.collateral!,
        debt: b.debt!,
        oracle: base.oracle,
        mark: hl.market.mark,
        mid: hl.market.mid,
        ratio: base.ratio,
        // A perp long comes out as a negative short (the policy refuses it).
        short: p ? -p.size : 0,
        // A cross position's equity is the whole perp account.
        margin: p ? (cross ? hl.state.account.perpEquity : p.margin) : 0,
        freeMargin: Math.max(0, h.freeMargin! - o.staged.hlUsd),
        wallet: Math.max(0, b.wallet! - o.staged.chainUsd),
        ...(p && { perpLeverage: hl.state.leverage.value, cross, entryPrice: p.entryPrice }),
        walletCollateral: Number(formatUnits(base.walletCollateral, d.market.collateral.decimals)),
        lot,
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
      hlAt: hl.at,
      ...(hl.state.clearinghouseUtcMs !== undefined && { hlAccountAtMs: hl.state.clearinghouseUtcMs }),
      staged: o.staged,
      prices: { oracle: base.oracle, block: base.block, mark: hl.market.mark, ts: poll.now() },
      lot,
      baseFeeGwei: base.baseFeeGwei,
      inFlight,
      down,
    };
    observe?.(snapshot, base, hl);
    return snapshot;
  };
}

/** Where a transfer's credit shows: the wallet's USDC on the chain, or free USDC on Hyperliquid. */
export const creditSide = (direction: "toHyperCore" | "fromHyperCore") => (direction === "toHyperCore" ? ("freeMargin" as const) : ("wallet" as const));

/**
 * Whether a transfer's credit of `netUsd` (amount − fee) shows on its destination in `snap`: the balance up by half of
 * it from `before` (a credit lands whole, so half tells it from anything else; undefined: nothing to compare with).
 * K4's credit wait (engine.ts creditWait) and the start's (cli/engine-venue.ts credited).
 */
export function creditShows(direction: "toHyperCore" | "fromHyperCore", netUsd: number, before: number | undefined, snap: EngineSnapshot) {
  const side = creditSide(direction);
  const shows = preOf(snap)[side] ?? 0;
  return { side, where: side === "wallet" ? "the wallet" : "Hyperliquid", before, shows, shown: before === undefined || shows >= before + netUsd / 2 };
}

/** When a transfer arrived (its journal's `arrived` entry; else its last). */
export const arrivedAt = (a: Pick<JournalAction, "steps">) => Date.parse(a.steps.find((e) => e.step === "arrived")?.at ?? a.steps.at(-1)!.at);
