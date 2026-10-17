/**
 * The scripted fork twin's venue (SERVICE-PLAN P8a2, test/fork/acceptance.scripted.fork.test.ts), shared by a
 * supervised run's supervisor and its child processes: each builds the same Venue from one descriptor file
 * (`lfa acceptance --child --fork <file>`, mode fork only), as `lfa demo --fork-url` resumes on its fork:
 * - the chain: an anvil fork that outlives every process of the run (daemon/fork.ts attachFork), the strategy wallet
 *   DEMO_KEY's (no real wallet's), its executor deployed there;
 * - the price: the fork price kit (fork/price.ts), re-installed by each process at the mock oracle's current price (the
 *   oracle and the MockRouter keep it on the fork itself): "the mock kit pinned to the fork price" until the supervisor
 *   moves it;
 * - the short: the paper Hyperliquid kept in a file (daemon/paper-file.ts: every call saved before it returns, so a
 *   SIGKILLed child loses at most the call it was in, as Hyperliquid loses a request it never received);
 * - the bridge: the fake one at the real routes' fees (Hyperliquid's withdrawal fee its $1, or its gas alone: the
 *   descriptor's hlWithdrawFee) on the process's journal, each debit and credit exactly once
 *   across kills through the paper file's ledger (daemon/fork.ts demoBridge; a child reconciles what a killed one left).
 * The supervisor reads the paper file through a view that reloads it whenever it changed (it writes only the mark, when
 * it moves the price), and its bridge never moves anything: it only reads the journal's transfers.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { Address } from "viem";
import type { EvmChain } from "../bridge/addresses.ts";
import type { FakeBridge, FakeHlWithdrawFee } from "../bridge/fake.ts";
import { viemChain } from "../chain/rpc.ts";
import type { Context } from "../cli/context.ts";
import type { Venue } from "../cli/venue.ts";
import { attachFork, demoBridge, demoSigner, demoVenue, reconcileBridge, walletBalance } from "../daemon/fork.ts";
import { decodeState, encodeState, openPaperFile, paperState, restorePaper, type PaperFile } from "../daemon/paper-file.ts";
import { installPriceKit, type PriceKit } from "../fork/price.ts";
import type { PaperHyperliquid } from "../perp/paper.ts";
import type { Journal } from "../state/journal.ts";
import { writeAtomic } from "./child.ts";

/** The descriptor every process of the twin builds its venue from. */
export interface ForkVenueFile {
  /** The anvil fork's URL (it outlives every process of the run). */
  url: string;
  chainId: number;
  /** DEMO_KEY's executor on the fork. */
  executor: Address;
  /** The paper Hyperliquid and the bridge's ledger (daemon/paper-file.ts). */
  paper: string;
  /** The fake bridge's delivery delay, ms. */
  bridgeDelayMs: number;
  /**
   * How the fake bridge charges a withdrawal on Hyperliquid (bridge/fake.ts fakeBridgeFees): its $1 fee (default), or
   * HyperEVM's gas alone, as the mainnet ledger showed on all but the account's first withdrawal.
   */
  hlWithdrawFee?: FakeHlWithdrawFee;
}

export const readForkVenueFile = (path: string) => JSON.parse(readFileSync(path, "utf8")) as ForkVenueFile;

const stampOf = (path: string) => {
  const st = statSync(path);
  return `${st.size}:${st.mtimeMs}`;
};

/**
 * The supervisor's view of the paper file: before each call it reloads the venue's state when the file changed (a
 * child wrote it); `setMark` (the price kit, a price move) is saved back, the ledger as it was. Nothing else is saved:
 * the supervisor only reads the short.
 */
export function paperView(path: string): PaperHyperliquid {
  if (!existsSync(path)) throw new Error(`no paper Hyperliquid at ${path}: the twin's setup writes it`);
  type Saved = { version: number; account: Address; market: Parameters<typeof restorePaper>[1]; fields: Record<string, unknown>; ledger: Record<string, unknown> };
  let saved = decodeState(readFileSync(path, "utf8")) as unknown as Saved;
  let stamp = stampOf(path);
  const target = restorePaper(saved.account, saved.market, saved.fields);
  const refresh = () => {
    const now = stampOf(path);
    if (now === stamp) return;
    saved = decodeState(readFileSync(path, "utf8")) as unknown as Saved;
    Object.assign(target, saved.fields);
    stamp = now;
  };
  return new Proxy(target, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t) as unknown;
      if (typeof v !== "function" || prop === "constructor") return v;
      return (...args: unknown[]) => {
        refresh();
        const r = (v as (...a: unknown[]) => unknown).apply(t, args);
        if (prop === "setMark") {
          writeAtomic(path, encodeState({ ...saved, fields: paperState(t) }));
          stamp = stampOf(path);
        }
        return r;
      };
    },
  });
}

/**
 * The twin's venue for one process (see the module comment): `supervisor` reads the paper file through its view and
 * moves nothing; a child (or the daemon's stand-in) opens the file as its writer and first reconciles what a killed
 * process left between the ledger and its effect.
 */
export async function forkVenue(ctx: Pick<Context, "key" | "market" | "config" | "chain" | "chainCfg">, d: ForkVenueFile, o: { supervisor: boolean; journal?: Journal; print?: (line: string) => void }): Promise<Venue & { prices: PriceKit }> {
  if (ctx.config.mode !== "fork") throw new Error(`the fork twin's venue is for mode "fork" only, not "${ctx.config.mode}"`);
  if (ctx.chainCfg.chainId !== d.chainId) throw new Error(`the fork twin's venue is chain ${d.chainId}, not the market's ${ctx.chainCfg.chainId}`);
  const user = demoSigner().address;
  const fork = await attachFork(d.url, user, viemChain(d.chainId));
  const token = ctx.market.depositAsset.address;
  const balance = walletBalance(fork, token, user);
  let paper: PaperHyperliquid;
  let file: Pick<PaperFile, "paper" | "once" | "forkOnce" | "revert" | "ledger">;
  if (o.supervisor) {
    paper = paperView(d.paper);
    const refuse = () => {
      throw new Error("the acceptance supervisor moves no funds: its fake bridge only reads the journal's transfers");
    };
    file = { paper, ledger: {}, once: refuse, forkOnce: refuse, revert: refuse };
  } else {
    const f = await openPaperFile(d.paper, () => {
      throw new Error(`no paper Hyperliquid at ${d.paper}: the twin's setup writes it`);
    });
    if (o.journal) for (const line of await reconcileBridge({ journal: o.journal, file: f, balance })) o.print?.(`fork twin: ${line}`);
    paper = f.paper;
    file = f;
  }
  // Re-installed at the mock oracle's price (the kit's state is on the fork); funded once already by the twin's setup.
  const kit = await installPriceKit({ client: fork.client, test: fork.test, market: ctx.market, executor: d.executor, owner: user, paper: async () => paper, fundUsd: 0.01 });
  const bridge = (journal: Journal): FakeBridge => demoBridge({ journal, chain: ctx.market.chain as EvmChain, file: file as PaperFile, balance, user, delayMs: d.bridgeDelayMs, ...(d.hlWithdrawFee && { hlWithdrawFee: d.hlWithdrawFee }) });
  return { ...demoVenue({ ctx, fork, executor: d.executor, kit, paper, bridge }), prices: kit };
}
