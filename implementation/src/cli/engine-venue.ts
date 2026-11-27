/**
 * The engine's wiring (P6b; SERVICE-PLAN decision 5, "P6b One execution path"): one builder that puts the engine
 * (engine/engine.ts createEngine) on a Venue (cli/venue.ts), so that every command that changes a venue (start,
 * close, flatten, the daemon's run, the acceptance children) acts through the same journaled actions, TxLane and
 * recovery ladder. P5e, P7b and P8a build on it:
 *
 *   const ev = await engineVenue(ctx, venue, { journal });     // a Venue from rehearseThenExecute, or liveVenue()
 *   await ev.engine.tick({ kind: "run" });                      // the daemon: one tick per interval
 *   const r = await driveGoal(ev, { kind: "start" });           // a one-shot command: tick until the goal is reached
 *
 * engineVenue builds the venue's parts (the keyed trader, TxLane on the one nonce allocator, the bridge, the pinned
 * reads, the actions, the raw reading) and hands them to composeEngine, the pure part: the start's readings
 * (startReads) around the raw reading, the policy and createEngine. A test composes sim-world's parts with the same
 * function, so it runs the composition the commands run. `ev.readFresh` is the engine's reading (startReads: it may
 * quote the bridge and wait for a credit); `ev.readRaw` is the reading alone, for a command's own reads after a goal.
 * A one-shot command's whole sequence (the signer, claimLive, the live journal, the rehearsal, then the live run) is
 * engine-command.ts engineCommand.
 *
 * Modes (the Venue decides; the builder is the same):
 * - fork: an anvil fork of the market's chain (the strategy wallet's real state, or the test account with --fund), a
 *   PaperHyperliquid priced on mainnet and the FakeBridge at the rehearsal's fees and timing (cli/venue.ts
 *   REHEARSAL_CREDIT_MS: its credit lands mid-group, before it reports the arrival, at the next balance read once due:
 *   the Hyperliquid trader's and the Base reads go through readsLandCredits); with `scripted` the fork price kit
 *   (Venue.prices: oracle, router and paper mark moved together). A rehearsal of a live run is the same.
 * - testnet: the fork's long, the Hyperliquid testnet keyed trader, and the TestnetFloatBridge between them.
 * - live: the market's chain through the CLI's read-your-writes client and wallet, Hyperliquid mainnet's keyed trader
 *   and the real bridge (liveVenue).
 *
 * The wiring constraints of wave 3, R1 and R2, each met here:
 * - createActions({ config, market, journal, base: { lane, lending, resizer: longResizer, resize, reads:
 *   pinnedBaseReads(...), gasUsd }, hl, bridge: { bridge, route } }) and createReadFresh({ market, base, hl, bridge }),
 *   all on the one journal the nonce allocator reads (TxLane refuses to broadcast a key it cannot see there); the keyed
 *   trader is Venue.perp() (KeyedHyperliquid); gas is priced at Hyperliquid's ETH mark (gasUsd), so costUsd and the
 *   breakers count it.
 * - TxLane: `reader` (VenueChain.reader, a PinnedReader whose endpoints are each their own client, so the reads that
 *   settle a nonce share one endpoint), `floor` (live: the chain's read-your-writes floor, which TxLane's receipts
 *   raise, pinning the client's and the wallet's reads as the bridge's receipts do), `tip` (a rehearsal: the live
 *   chain's priority fee, as forkFees prices the rehearsal's other sends). The live bridge takes its nonces from the
 *   same allocator.
 * - pinnedBaseReads' reader keeps its default waitMs of 10 s: the engine and the actions pin every Base read at our
 *   last receipt, and with 0 one block of lag would read as Base down (an L5 halt). Live, that reader also pins at
 *   the read-your-writes floor while it is fresh (READ_PIN_MS): the bridge's own Base transactions (its approval and
 *   burn) raise the floor, not the engine's minBlock, and a reading right after a burn must not show the USDC it burned.
 * - The bridge's follow (bridgeOnce's waitMs) stays at its 15 s default, at most BRIDGE_WAIT_MAX_MS: an engine tick
 *   waits for it, and an emergency must not wait on a transfer.
 * - Transfers are adopted by id (the actions' stepTransfer and settle, route-scoped by VenueChain.route); the start's
 *   credit wait (startReads) follows the transfer its own bridge step recorded, never the last one in the journal.
 * - A rehearsal journals in its own throwaway journal (rehearsalJournal): a fork keeps chain id 8453, so its nonces and
 *   signed transactions must never count against (or sit in) the live wallet's journal.
 * - Faults are loadFaults(process.env, process.argv, the journal's episode entries): armed only with LFA_FAULTS and
 *   --drill, and a restarted run does not re-arm a firing its journal holds; with LFA_FAULTS_SINCE (the journal seq
 *   the drill run began after, set by the acceptance parent at each stage's start) only the later entries replay, so
 *   an earlier drill's firings and recoveries never consume or disarm this one's. A one-shot command with --execute
 *   arms them for its live run only (engineCommand passes NO_FAULTS to the rehearsal).
 *
 * The start goal keeps P6's two reads around its transfer (readFresh is wrapped: startReads). On a reading with no
 * position: once the start's transfer arrived, the reading waits (for at most creditWaitMs after the arrival) until
 * the credit shows on its destination (else the open would be sized without it, or bridge it again); and where a
 * start would bridge once its fee is paid, the bridge is quoted for that transfer, so planStartup grosses it up by
 * the route's fee.
 */
import { readNavHistory, type HistoricalNavCredits } from "../engine/nav-credit-history.ts";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatEther, formatUnits, parseUnits } from "viem";
import type { Bridge, Direction } from "../bridge/types.ts";
import { BRIDGE_KIND, readsLandCredits, transferFromJournal } from "../bridge/types.ts";
import { NonceAllocator } from "../chain/nonce.ts";
import { errorLine } from "../chain/rpc.ts";
import { TxLane } from "../chain/txlane.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import { createEngine } from "../engine/engine.ts";
import type { GroupAdmission } from "../engine/group-admission.ts";
import type { EvmPreparation } from "../exec/evm-preparation.ts";
import { EpisodeLog, type EpisodeState } from "../engine/episode.ts";
import { startRebalances } from "../engine/safe.ts";
import {
  ActionError,
  configHash,
  EPISODE_KIND,
  episodeEntrySchema,
  EXECUTION,
  type Actions,
  type Engine,
  type EngineSnapshot,
  type EpisodeEntry,
  type FaultPoint,
  type Faults,
  type Goal,
  type LongResizer,
  type ReadFresh,
  type TickResult,
} from "../engine/types.ts";
import { BRIDGE_FOLLOW_MS, createActions } from "../exec/actions.ts";
import { assertHlIdentity, ensureHlIdentity } from "../state/hl-identity.ts";
import { loadFaults } from "../exec/faults.ts";
import { arrivedAt, createReadFresh, creditShows, creditSide, pinnedBaseReads, type BaseReads, type BaseReadCapture, type ReadFreshDeps } from "../exec/snapshot.ts";
import { longResizer } from "../executor/executor.ts";
import type { Logger } from "../log/logger.ts";
import { telemetry } from "../log/telemetry.ts";
import { createAlerter, telegramFromEnv, type Alerter } from "../monitor/alerts.ts";
import { retryHlInfo } from "../perp/hyperliquid.ts";
import type { KeyedHyperliquid } from "../perp/keyed.ts";
import { rebalancePolicy, type Policy } from "../rebalance/policy.ts";
import { Journal } from "../state/journal.ts";
import { planStartup } from "../startup/plan.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import { sleep } from "../time.ts";
import type { Context } from "./context.ts";
import type { FakeSettings, Venue } from "./venue.ts";

/** The longest bridgeOnce may follow a transfer in flight before leaving its key open (P6b constraint: ≤ 60 s). */
export const BRIDGE_WAIT_MAX_MS = 60_000;
/** How long a quoted start-up fee is reused for the same direction (a daemon idling flat reads every interval). */
const FEE_QUOTE_TTL_MS = 5 * 60_000;
/** How often a reading asks again while a start's arrived transfer does not show on its destination (P6's credit wait, EXECUTION.creditWaitMs). */
const CREDIT_POLL_MS = 2_000;
/** How long Hyperliquid's ETH mark prices gas before it is read again. */
const ETH_PRICE_TTL_MS = 10 * 60_000;
/** A rehearsal directory older than this is one a killed run left behind: the next rehearsal removes it. */
const STALE_REHEARSAL_MS = 6 * 3_600_000;
/** The prefix of a rehearsal's throwaway journal directory (rehearsalJournal), in the temp directory. */
export const REHEARSAL_PREFIX = "lfa-rehearsal-";

/** Real time's pause (the default `sleep` everywhere here). */
export const realSleep = sleep;
/** How a one-shot command waits for its goal: polled every 1 s on a fork, 5 s live; given up after 10 min on a fork, 45 live (a CCTP standard transfer takes 15–19). */
export const driveDefaults = (live: boolean) => ({ pollMs: live ? 5_000 : 1_000, timeoutMs: (live ? 45 : 10) * 60_000 });

export interface EngineVenueOptions {
  /** The daemon retries its initial public market read. Reloads and cleanup keep their single attempt. */
  retryMarketRead?: boolean;
  /** Internal finite owner instrumentation; not proof or submission authority. */
  observeBase?: (capture: BaseReadCapture) => void;
  observeSnapshot?: ReadFreshDeps["observe"];
  enterOperation?: () => () => void;
  groupAdmission?: GroupAdmission;
  prepareEvm?: EvmPreparation;
  /**
   * The process's one writer, shared by the engine, the actions, TxLane's nonce allocator and the bridge. Live: the
   * data directory's journal (paths.journal), opened for writing (its lock: refused while another process, e.g. `lfa
   * run`, holds it). A rehearsal: its own, from rehearsalJournal().
   */
  journal: Journal;
  /** The effective config (an acceptance child's overlay included); default ctx.config. Its configHash keys episodes. */
  config?: Config;
  /** Default loadFaults(process.env, process.argv, this journal's episode entries): NO_FAULTS unless LFA_FAULTS and --drill. */
  faults?: Faults;
  /** Default the console and the log, and Telegram live when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set. */
  alerter?: Alerter;
  /** How long bridgeOnce follows a transfer in flight (default 15 s, at most BRIDGE_WAIT_MAX_MS). */
  bridgeWaitMs?: number;
  /** A rehearsal's fake bridge: its delivery delay and clock. */
  fake?: FakeSettings;
  /** The long's resize API (default executor.ts longResizer); a CLI wraps it to print the quotes it signs. */
  resizer?: LongResizer;
  /** Where TxLane, the actions and the engine log (default ctx.log). */
  log?: Logger;
  /** A drill's kill (default SIGKILL); a test throws instead. */
  kill?: (point: FaultPoint) => never;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface EngineVenue {
  venue: Venue;
  /** Where it acts: "live", or the rehearsal's fork ("testnet" when Hyperliquid testnet holds the short). */
  mode: "fork" | "testnet" | "live";
  config: Config;
  configHash: string;
  market: MarketConfig;
  targets: Targets;
  policy: Policy;
  journal: Journal;
  nonces: NonceAllocator;
  lane: TxLane;
  hl: KeyedHyperliquid;
  bridge: Bridge;
  reads: BaseReads;
  actions: Actions;
  /** The reading alone (createReadFresh), at the same pins: what a command reads after its goal (no fee quote, no credit wait). */
  readRaw: ReadFresh;
  /** The engine's reading: readRaw with the start's two reads around it (startReads). */
  readFresh: ReadFresh;
  faults: Faults;
  engine: Engine;
  /** Set or replace while it runs (a command prints the start-up's plan from it). */
  hooks: EngineHooks;
}

export interface EngineHooks {
  /** Each reading with no position open, as the engine plans from it (with the start's fee quote in its balances). */
  onFlatReading?: (s: EngineSnapshot) => void;
}

/**
 * A rehearsal's own journal, in a throwaway directory: its episodes, transfers and the transactions it signed exist
 * only for that fork. `dispose()` closes it and removes the directory (a rehearsal under --execute signs with the
 * strategy key: its bytes, valid on the live chain at those nonces, must not outlive the fork).
 */
export function rehearsalJournal(): { journal: Journal; dispose(): void } {
  sweepRehearsals();
  const dir = mkdtempSync(join(tmpdir(), REHEARSAL_PREFIX));
  const journal = new Journal(join(dir, "journal.ndjson"));
  return {
    journal,
    dispose() {
      journal.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * `fn` on a rehearsal's throwaway journal (rehearsalJournal: earlier runs' leftovers swept), closed and removed
 * afterwards whatever `fn` does: a command's rehearsal that is no engine command (`lfa bridge`, K6).
 */
export async function withRehearsalJournal<T>(fn: (journal: Journal) => Promise<T>): Promise<T> {
  const r = rehearsalJournal();
  try {
    return await fn(r.journal);
  } finally {
    r.dispose();
  }
}

/**
 * Remove the rehearsal directories a killed run left behind (Ctrl-C, a drill's SIGKILL: withEngine's `finally` never
 * ran). Their signed transactions cannot be mined on the live chain (venue.ts: the fork's nonce is set far above the
 * wallet's), so this is tidying, not safety; a directory younger than STALE_REHEARSAL_MS may be another run's own.
 */
function sweepRehearsals(now = Date.now()): void {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(REHEARSAL_PREFIX)) continue;
      const dir = join(tmpdir(), name);
      if (now - statSync(dir).mtimeMs > STALE_REHEARSAL_MS) rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Best effort: an unreadable tmpdir or a race with another sweep leaves it for the next one.
  }
}

/** The journal's episode entries, parsed (what loadFaults replays). */
export function episodeEntries(journal: Journal): EpisodeEntry[] {
  return journal.actions(EPISODE_KIND).flatMap((a) => a.steps.map((e) => episodeEntrySchema.parse(e)));
}

/** What composeEngine puts together: the venue's parts (or sim-world's, in a test) and the engine's own. */
export interface ComposeEngineDeps {
  navCreditHistory?: HistoricalNavCredits;
  navCreditAccount?: string;
  enterOperation?: () => () => void;
  groupAdmission?: GroupAdmission;
  config: Config;
  targets: Targets;
  /** The process's one writer (see EngineVenueOptions.journal). */
  journal: Journal;
  /** The raw reading (createReadFresh); the engine reads through startReads around it. */
  readFresh: ReadFresh;
  actions: Actions;
  /** What startReads quotes the start's transfer with. */
  bridge: Pick<Bridge, "quote">;
  alerter: Alerter;
  log: Logger;
  faults: Faults;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  hooks?: EngineHooks;
  creditWaitMs?: number;
}

/**
 * The pure part of the wiring: the start's readings around the raw one (startReads, sharing `hooks`), the policy and
 * the engine (createEngine) on the effective config and its hash. engineVenue calls it with the venue's parts.
 */
export function composeEngine(d: ComposeEngineDeps): { engine: Engine; readFresh: ReadFresh; hooks: EngineHooks; policy: Policy; configHash: string } {
  const { config, targets, journal, now, sleep, log } = d;
  const hooks = d.hooks ?? {};
  const policy = rebalancePolicy(config, targets);
  const readFresh = startReads(d.readFresh, { config, targets, bridge: d.bridge, journal, now, sleep, log, hooks, ...(d.creditWaitMs !== undefined && { creditWaitMs: d.creditWaitMs }) });
  const hash = configHash(config);
  const engine = createEngine({ navCreditAccount: d.navCreditAccount, ...(d.navCreditHistory && { navCreditHistory: d.navCreditHistory }), config, configHash: hash, engine: config.engine, targets, policy, journal, readFresh, actions: d.actions, alerter: d.alerter, log, faults: d.faults, now, sleep,
    ...(d.groupAdmission && { groupAdmission: d.groupAdmission }), ...(d.enterOperation && { enterOperation: d.enterOperation }) });
  return { engine, readFresh, hooks, policy, configHash: hash };
}

/** Build the engine on `v` (see the module comment). Its two guards run before anything is read. */
export async function engineVenue(ctx: Context, v: Venue, o: EngineVenueOptions): Promise<EngineVenue> {
  const config = o.config ?? ctx.config;
  const market = config.markets[config.strategy.market]!;
  const { journal } = o;
  const log = o.log ?? ctx.log;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const waitMs = o.bridgeWaitMs ?? BRIDGE_FOLLOW_MS;
  if (!(waitMs > 0 && waitMs <= BRIDGE_WAIT_MAX_MS)) throw new Error(`bridgeWaitMs must be in (0, ${BRIDGE_WAIT_MAX_MS}] ms, not ${waitMs}`);
  if (v.chain.wallet.account.address.toLowerCase() !== v.user.toLowerCase()) throw new Error(`the venue signs as ${v.chain.wallet.account.address}, not its user ${v.user}`);

  const perp = await v.perp();
  const identity = await perp.journalIdentity?.();
  if (identity) assertHlIdentity(journal, identity);
  // One allocator for TxLane and the live bridge; the bridge's own transactions count only on mainnet (stand-ins sign none).
  const nonces = new NonceAllocator({ client: v.client, account: v.user, journal, bridge: { chain: v.chain.route.chain, network: "mainnet" } });
  const lane = new TxLane({
    client: v.client,
    wallet: v.chain.wallet,
    nonces,
    reader: v.chain.reader,
    ...(v.chain.floor && { floor: v.chain.floor }),
    ...(v.chain.tip && { tip: v.chain.tip }),
    gasMultiplier: config.execution.gasMultiplier,
    ...(v.chain.sendRaw && { sendRaw: v.chain.sendRaw }),
    ...(o.prepareEvm && { prepare: o.prepareEvm }),
    now,
    sleep,
    log,
  });
  const bridge = await v.bridge(journal, o.fake, nonces);
  // A stand-in that credits by time (a rehearsal's fake bridge) lands what is due before each balance read, so its
  // credit shows mid-group before it reports the arrival, as live CCTP fast does; any other bridge reads as it is.
  const hl = readsLandCredits(perp, bridge, ["readState", "readAccount"]);
  const reads = readsLandCredits(pinnedBaseReads({ reader: v.chain.reader, market, user: v.user, ...(o.observeBase && { observe: o.observeBase }) }), bridge, ["read"]);
  if (identity) await ensureHlIdentity(journal, identity, async () => {
    await hl.checkSigner();
    const [base, account] = await Promise.all([reads.read(), hl.readAccount(identity.account)]);
    return base.position.collateral === 0n && base.position.debt === 0n && account.positions.every((p) => p.size === 0);
  });
  const actions = createActions({
    config,
    market,
    journal,
    base: {
      lane,
      lending: v.lending,
      resizer: o.resizer ?? longResizer,
      resize: { client: v.client, market, executor: v.executor, user: v.user, swap: v.swap },
      reads,
      gasUsd: gasPricer(ctx, now),
    },
    hl,
    bridge: { bridge, route: v.chain.route, waitMs },
    now,
    sleep,
    ...(o.kill && { kill: o.kill }),
    log,
  });
  const readMarket = () => hl.readMarket(market.hedge.coin);
  const perpMarket = o.retryMarketRead ? await retryHlInfo("startup market read", readMarket, { sleep }) : await readMarket();
  const targets = deriveTargets(market.rebalance, market.lltv, perpMarket.maxLeverage);
  const readRaw = createReadFresh({ market, base: reads, hl, bridge, now, sleep, ...(o.observeSnapshot && { observe: o.observeSnapshot }) });
  const faults = o.faults ?? loadFaults(process.env, process.argv, episodeEntries(journal));
  const alerter = o.alerter ?? createAlerter(ctx.log, v.live ? telegramFromEnv(ctx.env) : undefined);
  const navCreditAccount = v.live && v.chain.route.network === "mainnet" && v.chain.route.chain === "base" &&
    identity?.network === "mainnet" && identity.account.toLowerCase() === v.user.toLowerCase()
    ? v.user.toLowerCase() : undefined;
  const navCreditHistory = navCreditAccount ? readNavHistory(process.env.LFA_PILOT_NAV_CREDITS, process.env.LFA_PILOT_NAV_SHA256, navCreditAccount) : undefined;
  const c = composeEngine({ navCreditAccount, ...(navCreditHistory && { navCreditHistory }), config, targets, journal, readFresh: readRaw, actions, bridge, alerter, log, faults, now, sleep,
    ...(o.groupAdmission && { groupAdmission: o.groupAdmission }), ...(o.enterOperation && { enterOperation: o.enterOperation }) });
  const mode = v.live ? "live" : v.chain.route.network === "testnet-float" ? "testnet" : "fork";
  return { venue: v, mode, config, configHash: c.configHash, market, targets, policy: c.policy, journal, nonces, lane, hl, bridge, reads, actions, readRaw, readFresh: c.readFresh, faults, engine: c.engine, hooks: c.hooks };
}

/** Gas (wei) in USD at Hyperliquid's ETH mark, read at most every ETH_PRICE_TTL_MS (a failure counts the gas 0: actions.ts). */
export function gasPricer(ctx: Pick<Context, "perp">, now: () => number) {
  let cached: { at: number; usd: number } | undefined;
  return async (wei: bigint): Promise<number> => {
    if (!cached || now() - cached.at > ETH_PRICE_TTL_MS) cached = { at: now(), usd: (await ctx.perp.readMarket("ETH")).mark };
    const usd = Number(formatEther(wei)) * cached.usd;
    telemetry(undefined, "gas_valuation", () => ({ nativeWei: String(wei), status: "priced", usd, ethUsd: cached!.usd, priceAtMs: cached!.at, priceSource: "hyperliquid-ETH-mark" }));
    return usd;
  };
}

/**
 * readFresh with P6's two reads around the start's transfer, on a reading for goal start (FreshOptions.goal; or one
 * that names none) with no position (and both venues read): a flat, the daemon's run or an emergency reads plainly.
 * - the credit wait: once the start's own transfer arrived (the transfer its bridge step recorded, by id; the latest
 *   episode a completed start that bridged), the reading is taken again until the transfer shows on its destination,
 *   until creditWaitMs after its arrival, then it throws once (the engine halts the tick: nothing is planned on a
 *   balance without it; a later reading is taken as it is). The
 *   bridge sees the arrival on the destination; HyperCore, or a lagging RPC, can show the balance later. A credit lands
 *   whole, so the destination rising by half of it from the bridge step's pre-state tells it from anything else.
 * - the fee quote: where the start would bridge once its fee is paid (planStartup with a provisional fee at the fee
 *   cap: the gross-up can lift a gap under bridge.minTransferUsd over it), the bridge is quoted for that transfer and
 *   its route fee is put in `balances.transferFee` for planStartup to gross the transfer up by; reused for
 *   FEE_QUOTE_TTL_MS per direction. A failed quote leaves it out, said on the console (the transfer is then planned
 *   without its fee, and the bridge step's own quote decides: a refusal is L0, then L3).
 * The reading the engine then plans from goes to `hooks.onFlatReading`.
 */
export function startReads(
  read: ReadFresh,
  d: {
    config: Config;
    targets: Targets;
    bridge: Pick<Bridge, "quote">;
    journal: Journal;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    log: Logger;
    creditWaitMs?: number;
    hooks?: EngineHooks;
  },
): ReadFresh {
  const coin = d.config.markets[d.config.strategy.market]!.hedge.coin;
  const cache = new Map<Direction, { at: number; feeUsd: number }>();
  // planStartup takes each route's fee up to the fee cap: a provisional fee at the cap plans every transfer the real
  // fee could lead to.
  const atCap = { toHyperCore: Infinity, fromHyperCore: Infinity };
  let said: string | undefined;
  const flat = (s: EngineSnapshot) => !(s.policy.collateral > 0 || s.policy.short > 0) && !s.down.base && !s.down.hl;
  return async (o) => {
    let s = await read(o);
    if (!flat(s) || (o.goal && o.goal.kind !== "start")) return s;
    s = await credited(s, () => read(o), d);
    if (!flat(s)) return s;
    // Once the start's transfer arrived it opens with the balances as they are: no transfer to quote then.
    if (s.inFlight.length === 0 && startRebalances(new EpisodeLog(d.journal).newestFirst())) {
      const p = s.policy;
      const t = planStartup(d.config, d.targets, { ...s.balances, transferFee: atCap }, coin, { mark: p.mark, ratio: p.ratio, oracle: p.oracle }, true).transfer;
      let q = t && cache.get(t.direction);
      if (t && (!q || d.now() - q.at > FEE_QUOTE_TTL_MS)) {
        try {
          const quote = await d.bridge.quote(parseUnits(t.amountUsd.toFixed(2), 6), t.direction);
          q = { at: d.now(), feeUsd: Number(formatUnits(quote.fee, 6)) };
          cache.set(t.direction, q);
          said = undefined;
        } catch (err) {
          q = undefined;
          d.log.warn("engine-venue.start-quote", { direction: t.direction, usd: t.amountUsd, error: errorLine(err) });
          // On the console too (once per distinct failure): the start's transfer is then not grossed up for its fee.
          const line = `the bridge's fee quote for the start's ${t.direction} transfer failed (${errorLine(err)}): its transfer is planned without the fee, not grossed up`;
          if (line !== said) console.log(`  Note: ${line}`);
          said = line;
        }
      }
      if (t && q) s = { ...s, balances: { ...s.balances, transferFee: { [t.direction]: q.feeUsd } } };
    }
    d.hooks?.onFlatReading?.(s);
    return s;
  };
}

/**
 * The credit wait of startReads: `s`, or a later reading once the start's arrived transfer shows. Only the start's own
 * fresh arrival is waited for, up to creditWaitMs after it arrived (its journal step): a reading taken later is taken
 * as it is (the credit may have left the venue since, by a `bridge` back say, and would never show: no start could
 * plan past it). A reading that waits the window out throws once (the tick halts).
 */
async function credited(s: EngineSnapshot, again: () => Promise<EngineSnapshot>, d: { journal: Journal; now: () => number; sleep: (ms: number) => Promise<void>; log: Logger; creditWaitMs?: number }): Promise<EngineSnapshot> {
  const last: EpisodeState | undefined = new EpisodeLog(d.journal).newestFirst().next().value ?? undefined;
  if (!last || startRebalances([last])) return s;
  const step = last.steps.find((x) => x.done?.transferId !== undefined && x.intents[0]?.key.kind === "bridge");
  const id = step?.done?.transferId;
  const a = id === undefined ? undefined : d.journal.action(id);
  if (!step || !a || a.kind !== BRIDGE_KIND) return s;
  const t = transferFromJournal(a);
  // The start sends its transfer alone: the destination as its bridge step read it before sending is the baseline.
  const before = step.intents[0]!.pre[creditSide(t.direction)];
  if (t.status !== "arrived" || before === undefined) return s;
  const usd = Number(formatUnits(t.amount - t.fee, 6));
  const deadline = arrivedAt(a) + (d.creditWaitMs ?? EXECUTION.creditWaitMs);
  for (let first = true; ; first = false) {
    const c = creditShows(t.direction, usd, before, s);
    // Opened meanwhile, or shown: nothing to wait for.
    if (s.policy.collateral > 0 || s.policy.short > 0 || c.shown) return s;
    if (d.now() >= deadline) {
      if (first) {
        d.log.warn("engine-venue.credit", { transfer: t.id, where: c.where, shows: c.shows, before, note: "past its wait: the reading is taken as it is" });
        return s;
      }
      // An outcome unknown (the engine halts the tick, L5, rather than read again as for a venue that did not answer).
      throw new ActionError(
        "unknown",
        `transfer ${t.id} arrived, but ${c.where} still shows ${c.shows.toFixed(2)} USDC (${before.toFixed(2)} before it): find where it went before running the start again (past this wait it opens with the balances as they show, and sends no other transfer)`,
      );
    }
    if (first) console.log(`  waiting for transfer ${t.id} to show on ${c.where} (${c.shows.toFixed(2)} USDC now)…`);
    await d.sleep(CREDIT_POLL_MS);
    s = await again();
  }
}

// ── Driving a goal (one-shot commands) ───────────────────────────────────────────────────────────────────────────

export interface DriveOptions {
  /** Pause between ticks while waiting (a transfer in flight, a pending key, a retry back-off); default driveDefaults. */
  pollMs?: number;
  /** Stop waiting after this long (default driveDefaults); the journal keeps the episode, and the next run resumes it. */
  timeoutMs?: number;
  /** Every tick's result, as it comes (a command prints its progress here). */
  onTick?: (r: TickResult) => void | Promise<void>;
  /** The clock and the pause between ticks (a test's simulated ones); default real time. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface DriveResult {
  /**
   * idle: the goal has nothing left to do and nothing is in flight · aborted: an episode ended aborted (a rewind took
   * over: the goal was not reached) · halted: L5 (an unknown outcome, a breaker, a venue down): the open keys and the
   * exact `lfa resolve` commands are in the journal; a venue that cannot be read with nothing journaled (TickResult
   * unread) is read again every pollMs until the deadline, and is the outcome only if it lasts that long · timeout:
   * still waiting when the time ran out.
   */
  outcome: "idle" | "aborted" | "halted" | "timeout";
  last: TickResult;
  results: TickResult[];
}

/**
 * Tick `goal` until it is reached (idle, with nothing in flight) or stops (an aborted episode, L5, the timeout). A flat
 * without consolidate is reached once both legs are closed, a transfer still in flight or not (it holds no position);
 * any other goal waits for the transfers too (the start opens on its transfer's arrival, consolidate is its transfer).
 */
export async function driveGoal(ev: { engine: Engine; bridge: Pick<Bridge, "inFlight">; venue: Pick<Venue, "live"> }, goal: Goal, o: DriveOptions = {}): Promise<DriveResult> {
  const defaults = driveDefaults(ev.venue.live);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const pollMs = o.pollMs ?? defaults.pollMs;
  const deadline = now() + (o.timeoutMs ?? defaults.timeoutMs);
  const results: TickResult[] = [];
  const done = (outcome: DriveResult["outcome"]): DriveResult => ({ outcome, last: results.at(-1)!, results });
  for (;;) {
    const r = await ev.engine.tick(goal);
    results.push(r);
    await o.onTick?.(r);
    // Halted only because a venue could not be read, nothing journaled (TickResult.unread): read again until the deadline.
    if (r.status === "halted" && !r.unread) return done("halted");
    if (r.status === "ended" && r.end !== "completed") return done("aborted");
    if (r.status === "idle" && (ev.bridge.inFlight().length === 0 || (goal.kind === "flat" && !goal.consolidate))) return done("idle");
    if (r.status === "waiting" && goal.kind === "flat" && !goal.consolidate && /^flat: nothing open/.test(r.reason)) return done("idle");
    if (r.status === "ran" || r.status === "ended") continue;
    if (now() >= deadline) return done(r.status === "halted" ? "halted" : "timeout");
    await sleep(pollMs);
  }
}

