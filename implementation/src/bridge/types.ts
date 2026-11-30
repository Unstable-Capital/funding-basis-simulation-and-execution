import type { Address, Hex } from "viem";
import { errorLine } from "../chain/rpc.ts";
import type { Journal, JournalAction } from "../state/journal.ts";
import type { AcrossDeposit } from "./across.ts";
import type { BridgeNetwork, EvmChain } from "./addresses.ts";
import { rethrowSubmissionDenial } from "../exec/admission.ts";
import { checkSettlementMode, type SettlementMode } from "../engine/types.ts";

/**
 * toHyperCore: from the EVM chain's wallet to HyperCore perps (every route credits the perps balance directly, so no
 * spot → perps move follows); fromHyperCore: back to the wallet.
 */
export type Direction = "toHyperCore" | "fromHyperCore";
export type Route = "cctp-fast" | "cctp-standard" | "across" | "cctp-withdraw" | StandIn;
/**
 * The bridges standing in for the real one outside mode live (their transfers carry no network): the fake one (mode
 * fork, fake.ts) and the testnet float (mode testnet, testnet-float.ts).
 */
export type StandIn = "fake" | "testnet-float";
export const isStandIn = (route: unknown): route is StandIn => route === "fake" || route === "testnet-float";

/**
 * The bridge a mode's runs move USDC with, as transferOf names it: mode live the real one on mainnet, mode testnet the
 * testnet float, mode fork the fake one. (A fork rehearsal of a live run uses the fake one; its journal is not the
 * live journal.)
 */
export const bridgeRouteFor = (mode: "fork" | "testnet" | "live"): BridgeNetwork | StandIn => (mode === "live" ? "mainnet" : mode === "testnet" ? "testnet-float" : "fake");

/**
 * pending: recorded, the source transaction or action not yet confirmed · sent: the source side is done (burn or
 * deposit confirmed, HyperCore withdrawal accepted) · burned: a withdrawal's burn found on HyperEVM · attested:
 * Circle signed the message · arrived: minted / filled on the destination · failed: nothing more will happen.
 */
export type TransferStatus = "pending" | "sent" | "burned" | "attested" | "arrived" | "failed";

/** Journal kind for bridge transfers. */
export const BRIDGE_KIND = "bridge";

/** A journaled transfer of the bridge for EVM `chain`: a stand-in (by its route), or a real route on `network`. */
export const transferOf = (a: JournalAction, chain: string, network: BridgeNetwork | StandIn) =>
  a.data.chain === chain && (isStandIn(network) ? a.data.route === network : !isStandIn(a.data.route) && a.data.network === network);

export interface BridgeQuote {
  purpose?: "rebalance";
  route: Route;
  /** The EVM chain on the other side of HyperCore. */
  chain: EvmChain;
  direction: Direction;
  /** USDC base units (6 decimals) taken on the source. */
  amount: bigint;
  /**
   * The most the transfer may cost, in USDC base units: for a CCTP burn exactly the burn's maxFee (all of it is
   * spent: the forwarder uses what the protocol fee leaves as destination gas and priority fee), for Across
   * input − output, for a withdrawal Circle's forwarding fee.
   */
  fee: bigint;
  etaSeconds: number;
  /** Across: the validated deposit; send() uses it while fresh and re-quotes otherwise. */
  across?: AcrossDeposit;
  quotedAt: number;
}

export interface Transfer {
  id: string;
  route: Route;
  chain: EvmChain;
  direction: Direction;
  amount: bigint;
  fee: bigint;
  recipient: Address;
  status: TransferStatus;
  /** EVM burn or deposit; for a HyperCore withdrawal, the CoreDepositWallet's burn on HyperEVM. */
  sourceTx?: Hex;
  /**
   * A stand-in's source has moved though it has no transaction (the testnet float's burn on the fork, its class
   * transfer out of perps): after the burn, as `sourceTx` is for the real bridge.
   */
  sourceMoved?: true;
  /** HyperCore withdrawal: the action's nonce. */
  hlNonce?: number;
  /** Across deposit id. */
  depositId?: string;
  /** CCTP nonce Circle assigned, once attested. */
  messageNonce?: Hex;
  /** Mint or fill on the destination, when known. */
  destinationTx?: Hex;
  /** Why it failed, or a warning while in flight (e.g. a delayed attestation). */
  note?: string;
  startedAt: string;
  updatedAt: string;
}

/**
 * Moves USDC between the strategy's wallet on an EVM chain and its HyperCore perps balance. Every route moves
 * USDC: on Base (cbBTC/USDC) that is the loan token itself; on Ethereum the wstETH/USDT market borrows USDT, so a
 * USDT → USDC swap comes first and USDC arriving is swapped back before repaying (P4). Every step is journaled;
 * after a restart, `resume` reconciles open transfers with chain and API state and never repeats a send.
 */
export interface Bridge {
  /** Fee and timing for moving `amount` USDC base units; throws if the route refuses (fee cap, minimum, …). */
  quote(amount: bigint, direction: Direction, purpose?: "rebalance"): Promise<BridgeQuote>;
  /**
   * Start the transfer; resolves once the source side is done (status "sent"), not on arrival. Throws
   * {@link TransferInFlightError} while an approval or source send is unresolved: poll status(error.transfer.id),
   * never send it again. Any other error means nothing was bridged (a journaled transfer is recorded as failed).
   */
  send(quote: BridgeQuote): Promise<Transfer>;
  /** Re-check one transfer against chain/API state and advance its journal as far as it has got. */
  status(id: string, mode?: SettlementMode): Promise<Transfer>;
  /** Re-check every transfer of this bridge the journal has not closed (run at start-up). */
  resume(): Promise<Transfer[]>;
  /** This bridge's transfers still in flight, from the journal (a transfer in flight blocks the next re-centre). */
  inFlight(): Transfer[];
  /**
   * A stand-in that credits by time (fake.ts FakeBridge with `creditMs`): lands every credit due now, so it shows on
   * the venue read that follows (readsLandCredits) before the bridge reports the arrival, as live. The real bridge has
   * none: its credits land on the venues by themselves. Undefined when nothing is due (the read goes on at once).
   */
  creditDue?(): Promise<void> | undefined;
}

/**
 * `venue` with each of `reads` (its balance reads) preceded by `bridge.creditDue()`, when the bridge has one (a
 * stand-in crediting by time): a credit due shows on the next read of the venue, the engine's readings and each
 * action's compare-and-set alike. With nothing due the read is called at once, as it would be (reads started together
 * keep their order). Any other bridge: `venue` itself. Other methods run on `venue` (a read inside one, e.g.
 * readState's readAccount, lands nothing twice).
 */
export function readsLandCredits<T extends object>(venue: T, bridge: Pick<Bridge, "creditDue">, reads: readonly (keyof T & string)[]): T {
  if (!bridge.creditDue) return venue;
  return new Proxy(venue, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t) as unknown;
      if (typeof v !== "function") return v;
      const f = v as (...a: unknown[]) => unknown;
      if (!(reads as readonly (string | symbol)[]).includes(prop)) return f.bind(t);
      return (...args: unknown[]) => {
        const landing = bridge.creditDue!();
        return landing ? landing.then(() => f.apply(t, args)) : f.apply(t, args);
      };
    },
  });
}

const STATUS_OF_STEP: Record<string, TransferStatus> = {
  intent: "pending",
  approving: "pending",
  sending: "pending",
  sent: "sent",
  burned: "burned",
  attested: "attested",
  minting: "attested",
  // Forwarded and minted, held until Iris reports the mint transaction (a few minutes at most).
  minted: "attested",
  arrived: "arrived",
  failed: "failed",
};

/** A transfer as its journal steps describe it. */
export function transferFromJournal(a: JournalAction): Transfer {
  const d = a.data as Record<string, string | number | undefined>;
  const big = (v: unknown) => (v === undefined || v === null ? 0n : BigInt(v as string));
  return {
    id: a.id,
    route: d.route as Route,
    chain: d.chain as EvmChain,
    direction: d.direction as Direction,
    amount: big(d.amount),
    fee: big(d.fee),
    recipient: d.recipient as Address,
    status: STATUS_OF_STEP[a.step] ?? "pending",
    sourceTx: d.sourceTx as Hex | undefined,
    ...(a.data.sourceMoved === true ? { sourceMoved: true as const } : {}),
    hlNonce: d.hlNonce as number | undefined,
    depositId: d.depositId as string | undefined,
    messageNonce: d.messageNonce as Hex | undefined,
    destinationTx: d.destinationTx as Hex | undefined,
    // A later step clears a note with null.
    note: (d.note as string | null | undefined) || undefined,
    startedAt: a.startedAt,
    updatedAt: a.updatedAt,
  };
}

/** send() lost sight of a write-ahead approval or source send; follow its existing transfer before another send. */
export class TransferInFlightError extends Error {
  constructor(
    readonly transfer: Transfer,
    cause: unknown,
  ) {
    super(`bridge transfer ${transfer.id} is in flight (${errorLine(cause)}): poll its status, do not send it again`, { cause });
  }
}

/** chain/rpc.ts's, for the bridge modules' imports. */
export { errorLine };

/** Re-check each of a bridge's open transfers in turn (resume()). */
export async function resumeAll(b: Pick<Bridge, "inFlight" | "status">): Promise<Transfer[]> {
  const out: Transfer[] = [];
  for (const t of b.inFlight()) out.push(await b.status(t.id));
  return out;
}

/** Run `check` for `id` unless one is already running, whose result is then shared: concurrent status() calls act once. */
export function once<T>(running: Map<string, Promise<T>>, id: string, check: () => Promise<T>): Promise<T> {
  let run = running.get(id);
  if (!run) {
    run = check().finally(() => running.delete(id));
    running.set(id, run);
  }
  return run;
}

/**
 * The bookkeeping every Bridge shares over its journaled transfers (`owns`: which are this bridge's): inFlight(),
 * status() of a transfer (refused unless it is this bridge's; a done one, or one send() is still writing, read as
 * journaled; otherwise `advance`d, concurrent checks acting once), and `track`, which send() runs a transfer under.
 */
export function journaledTransfers(journal: Journal, owns: (a: JournalAction) => boolean) {
  /** Transfers send() is writing right now: status() must not reconcile them under its feet. */
  const active = new Set<string>();
  /** status() checks running now, shared by concurrent callers so that each step is taken once. */
  const running = new Map<string, Promise<Transfer>>();
  const modes = new Map<string, SettlementMode>();
  return {
    inFlight: (): Transfer[] => journal.open(BRIDGE_KIND).filter(owns).map(transferFromJournal),
    async status(id: string, advance: (a: JournalAction) => Promise<Transfer>, mode: SettlementMode = "active"): Promise<Transfer> {
      checkSettlementMode(mode);
      const a = journal.action(id);
      if (!a || a.kind !== BRIDGE_KIND) throw new Error(`no bridge transfer ${id} in the journal`);
      if (!owns(a)) throw new Error(`transfer ${id} belongs to another bridge (${[a.data.route, a.data.network, a.data.chain].filter(Boolean).join(" ")})`);
      if (active.has(id) && mode === "observe" || running.has(id) && modes.get(id) !== mode) throw new Error("bridge_settlement_mode_collision");
      if (a.done || active.has(id)) return transferFromJournal(a);
      if (!running.has(id)) modes.set(id, mode);
      // Install running+mode before invoking any caller callback; synchronous reentry must see the reservation.
      return once(running, id, () => Promise.resolve().then(() => advance(a)).finally(() => modes.delete(id)));
    },
    async track<T>(id: string, send: () => Promise<T>): Promise<T> {
      active.add(id);
      try {
        return await send();
      } finally {
        active.delete(id);
      }
    },
  };
}

/** How a transfer is polled until it arrives. */
export type WaitOptions = { pollMs?: number; timeoutMs?: number };

/**
 * Poll `bridge.status` until the transfer arrives or fails. A failed check (an RPC or API hiccup) is retried at
 * the next poll; on timeout this throws and the transfer stays journaled, to be resumed later.
 */
export async function waitForArrival(
  bridge: Pick<Bridge, "status">,
  id: string,
  { pollMs = 10_000, timeoutMs = 30 * 60_000, onUpdate, onError }: WaitOptions & { onUpdate?: (t: Transfer) => void; onError?: (err: Error) => void } = {},
): Promise<Transfer> {
  const deadline = Date.now() + timeoutMs;
  let last: string | undefined;
  let lastError: Error | undefined;
  for (;;) {
    try {
      const t = await bridge.status(id);
      lastError = undefined;
      const seen = `${t.status}|${t.note ?? ""}`;
      if (seen !== last) onUpdate?.(t);
      last = seen;
      if (t.status === "arrived" || t.status === "failed") return t;
    } catch (err) {
      rethrowSubmissionDenial(err);
      lastError = err as Error;
      onError?.(lastError);
    }
    if (Date.now() > deadline) {
      throw new Error(`transfer ${id} not done after ${Math.round(timeoutMs / 1000)} s${lastError ? ` (last error: ${errorLine(lastError)})` : ""}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
