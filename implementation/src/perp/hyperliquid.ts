import { PreparedHlSigner, type HlPreparation, type HlPreparationOrigin } from "./preparation.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { ApiRequestError, ExchangeClient, HttpRequestError, HttpTransport, InfoClient, ValidationError, type IRequestTransport } from "@nktkas/hyperliquid";
import { getWalletAddress } from "@nktkas/hyperliquid/signing";
import { privateKeyToAccount } from "viem/accounts";
import { isAddressEqual, type Address, type Hex } from "viem";
import { errorLine } from "../chain/rpc.ts";
import { profilingEnabled, requestProfiler, type ProfileOptions } from "../log/profile.ts";
import { signedHlActionSchema, type SignedHlAction } from "../engine/types.ts";
import { classifyRefusal, fenceResult, HlTransportError, type HlOrderStatus, type HlReply, type HlState, type KeyedHyperliquid, type KeyedOrder, type OrderReply, type SignedSend } from "./keyed.ts";
import { hlNonceManager } from "./nonce.ts";
import type { Fill, HyperliquidAccount, PerpMarket, PerpOrder, PerpTrader, PerpVenue } from "./venue.ts";
import { AdmittedHyperliquidTransport, type AdmittedHyperliquidOptions } from "./admitted-transport.ts";
import { submissionDenial, SubmissionDeniedError } from "../exec/admission.ts";
import type { HlActionSizing } from "../exec/hl-sizing.ts";
import type { HlReading } from "../exec/snapshot.ts";

export type HyperliquidNetwork = "mainnet" | "testnet";

const transport = (network: HyperliquidNetwork) => profileHyperliquidTransport(new HttpTransport({ isTestnet: network === "testnet" }), network);

/** Observe requests without changing the SDK transport, its configuration, signed payloads or abort signals. */
export function profileHyperliquidTransport<T extends IRequestTransport>(inner: T, network: HyperliquidNetwork, o: ProfileOptions = {}): T {
  if (!profilingEnabled(o)) return inner;
  const profile = requestProfiler("hyperliquid", network, o);
  const request: IRequestTransport["request"] = (endpoint, payload, signal) => {
    let method: unknown;
    try {
      const p = payload as { type?: unknown; action?: { type?: unknown } } | null;
      method = endpoint === "info" ? p?.type : p?.action?.type;
    } catch { /* A malformed payload still belongs to the underlying transport. */ }
    return profile(method, () => inner.request(endpoint, payload, signal));
  };
  return new Proxy(inner, { get: (target, key) => key === "request" ? request : Reflect.get(target, key, target) });
}

type ClearinghouseState = Awaited<ReturnType<InfoClient["clearinghouseState"]>>;
type SpotState = Awaited<ReturnType<InfoClient["spotClearinghouseState"]>>;

/**
 * Waits before each retry of a Hyperliquid info read (retryHlInfo): its info API times out (> 10 s) from this server a
 * few times a day, for seconds to minutes.
 */
export const HL_INFO_RETRY_MS: readonly number[] = [2_000, 5_000, 10_000];

/** A Hyperliquid info call's failure worth another try: a timeout, a network failure, HTTP 429 or a 5xx (the SDK's HttpRequestError). */
export function transientHlInfo(err: unknown): boolean {
  if (!(err instanceof HttpRequestError)) return false;
  const status = err.response?.status;
  return status === undefined || status === 429 || status >= 500;
}

/**
 * `read`, a Hyperliquid info read and nothing else (nothing acts between its tries), tried again after each of
 * `delaysMs` (default HL_INFO_RETRY_MS: 2, 5 and 10 s) while it fails transiently (transientHlInfo); any other failure,
 * or the last, is thrown. So a command's start-up (contextTargets, rehearsalPerp) does not refuse on one timeout.
 */
export async function retryHlInfo<T>(what: string, read: () => Promise<T>, o: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void>; print?: (line: string) => void } = {}): Promise<T> {
  const delays = o.delaysMs ?? HL_INFO_RETRY_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (err) {
      if (!transientHlInfo(err) || i >= delays.length) throw err;
      (o.print ?? ((line: string) => console.log(line)))(`(Hyperliquid's ${what}: ${errorLine(err)}; asked again in ${delays[i]! / 1000} s, ${delays.length - i} more tr${delays.length - i === 1 ? "y" : "ies"} at most)`);
      await sleep(delays[i]!);
    }
  }
}

/** Hyperliquid (via `@nktkas/hyperliquid`): market and account reads. */
export class HyperliquidVenue implements PerpVenue {
  constructor(
    readonly network: HyperliquidNetwork,
    protected readonly info: InfoClient = new InfoClient({ transport: transport(network) }),
  ) {}

  async readMarket(coin: string): Promise<PerpMarket> {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    const asset = meta.universe.findIndex((u) => u.name === coin);
    const spec = meta.universe[asset];
    const ctx = ctxs[asset];
    // The book's mid; the mark when one side of the book is empty.
    const mid = Number(ctx?.midPx ?? ctx?.markPx);
    if (!spec || !ctx || spec.isDelisted || !Number.isFinite(mid)) throw new Error(`Hyperliquid has no perp market for ${coin}`);
    return { coin, asset, mid, mark: Number(ctx.markPx), fundingRateHourly: Number(ctx.funding), maxLeverage: spec.maxLeverage, szDecimals: spec.szDecimals };
  }

  /** A post-close public read of the default perpetual venue, its resting orders and the spot wallet. */
  async readSettlementAccount(user: Address) {
    const [perp, orders, spot] = await Promise.all([this.info.clearinghouseState({ user }),
      this.info.frontendOpenOrders({ user }), this.info.spotClearinghouseState({ user })]);
    return { utcMs: perp.time, positions: perp.assetPositions.length, openOrders: orders.length,
      withdrawable: perp.withdrawable, otherSpot: spot.balances.filter(b => b.coin !== "USDC" && Number(b.total) !== 0).map(b => b.coin) };
  }

  async readAccount(user: Address): Promise<HyperliquidAccount> {
    const [abstraction, perp, spot] = await Promise.all([
      this.info.userAbstraction({ user }),
      this.info.clearinghouseState({ user }),
      this.info.spotClearinghouseState({ user }),
    ]);
    return toAccount(abstraction, perp, spot);
  }
}

function toAccount(abstraction: string, perp: ClearinghouseState, spot: SpotState): HyperliquidAccount {
  const usdc = spot.balances.find((b) => b.coin === "USDC");
  return {
    abstraction,
    perpEquity: Number(perp.marginSummary.accountValue),
    withdrawable: Number(perp.withdrawable),
    // Negative under portfolio margin when USDC is borrowed.
    spotUsdc: usdc ? Math.max(0, Number(usdc.total) - Number(usdc.hold)) : 0,
    positions: perp.assetPositions.map(({ position: p }) => ({
      coin: p.coin,
      size: Number(p.szi),
      entryPrice: Number(p.entryPx),
      liquidationPrice: p.liquidationPx === null ? null : Number(p.liquidationPx),
      // Isolated: rawUsd + szi × mark, the position's margin with unrealized PnL.
      marginUsed: Number(p.marginUsed),
      // Unknown/malformed funding must remain unknown; an empty string must not become a false zero.
      ...(typeof p.cumFunding?.sinceOpen === "string" && /^-?\d+(\.\d+)?$/.test(p.cumFunding.sinceOpen) && Number.isFinite(Number(p.cumFunding.sinceOpen)) ? { fundingSinceOpen: Number(p.cumFunding.sinceOpen) } : {}),
      leverage: { type: p.leverage.type, value: p.leverage.value },
    })),
  };
}

type Hook = (payload: Record<string, unknown>) => void | Promise<void>;

/**
 * The exchange transport of a keyed trader: it hands each signed /exchange payload to the hook of the call that sent
 * it (journaling it) before passing it on, so the payload is on disk before it can reach the venue, and it re-sends a
 * kept payload byte for byte (`resend`, the raw reply: `{status: "err"}` included). Calling an SDK method again would
 * sign a new nonce, i.e. a second action.
 */
export class KeepingTransport implements IRequestTransport {
  readonly isTestnet: boolean;
  private readonly hooks = new AsyncLocalStorage<Hook>();

  constructor(readonly inner: IRequestTransport, private readonly preparation?: PreparedHlSigner) {
    this.isTestnet = inner.isTestnet;
  }

  async request<T>(endpoint: "info" | "exchange", payload: unknown, signal?: AbortSignal): Promise<T> {
    const hook = endpoint === "exchange" ? this.hooks.getStore() : undefined;
    // Snapshot before persistence can await. The journal and the dispatcher must see the same signed request,
    // even if the caller changes its object while the durable write is pending.
    const fixed = endpoint === "exchange" ? structuredClone(payload) : payload;
    if (endpoint === "exchange" && this.preparation) {
      if (!hook) throw new SubmissionDeniedError("verification-failed");
      this.preparation.beforeRecord(fixed as Record<string, unknown>);
    }
    if (hook) await hook(structuredClone(fixed) as Record<string, unknown>);
    if (endpoint === "exchange" && this.preparation) await this.preparation.recorded(fixed as Record<string, unknown>);
    return this.inner.request<T>(endpoint, fixed, signal);
  }

  /** Run `f`, its exchange payloads handed to `hook` before they go out. */
  keeping<T>(hook: Hook, f: () => Promise<T>): Promise<T> {
    return this.hooks.run(hook, f);
  }

  resend(signed: SignedHlAction): Promise<unknown> {
    const { action, signature, nonce, expiresAfter } = signed;
    return this.inner.request("exchange", { action, signature, nonce, expiresAfter });
  }
}

/** Only direct-account payloads fit the engine's frozen key: never discard an effective vault/subaccount target. */
const toSigned = (payload: Record<string, unknown>): SignedHlAction => {
  if (payload.vaultAddress != null) throw new Error("Hyperliquid vault/subaccount payloads are unsupported by the journal identity guard; nothing was sent");
  return signedHlActionSchema.parse({ action: payload.action, nonce: payload.nonce, expiresAfter: payload.expiresAfter, signature: payload.signature });
};

/** A raw /exchange reply as an HlReply: `{status: "err", response}`, or an error inside the response data. */
function replyOf(r: unknown): HlReply {
  const v = r as { status?: string; response?: unknown };
  if (v?.status === "err") return classifyRefusal(String(v.response));
  const data = (v?.response as { data?: { status?: { error?: unknown }; statuses?: { error?: unknown }[] } } | undefined)?.data;
  const error = data?.status?.error ?? data?.statuses?.find((s) => typeof s?.error === "string")?.error;
  if (typeof error === "string") return classifyRefusal(error);
  if (v?.status === "ok") return { status: "ok" };
  throw new HlTransportError(`unexpected Hyperliquid reply ${JSON.stringify(r)}`);
}

/** Trades Hyperliquid for `account`, signed by `exchange`'s key: the account's own, or an API wallet approved for it. */
export class HyperliquidTrader extends HyperliquidVenue implements PerpTrader, KeyedHyperliquid {
  constructor(
    network: HyperliquidNetwork,
    readonly account: Address,
    private readonly exchange: ExchangeClient,
    info?: InfoClient,
    /** The exchange client's transport, for the keyed calls (fromKey makes one). */
    private readonly keeper?: KeepingTransport,
    private readonly preparation?: PreparedHlSigner,
    readonly readForPreparation?: (coin: string) => Promise<HlReading>,
  ) {
    super(network, info);
  }

  /**
   * Signed with `key`, its nonces from the process's one allocator (perp/nonce.ts). `transport` (default: Hyperliquid's
   * HTTP API of `network`) carries both the reads and, kept by a KeepingTransport, the signed actions.
   */
  static fromKey(network: HyperliquidNetwork, account: Address, key: `0x${string}`, o: { transport?: IRequestTransport; admission?: Omit<AdmittedHyperliquidOptions, "network">; prepare?: HlPreparation; readForPreparation?: (coin: string) => Promise<HlReading> } = {}): HyperliquidTrader {
    if (o.transport && o.admission) throw new SubmissionDeniedError("invalid-request");
    const inner = o.admission ? profileHyperliquidTransport(new AdmittedHyperliquidTransport({ ...o.admission, network }), network)
      : o.transport ? profileHyperliquidTransport(o.transport, network) : transport(network);
    if (inner.isTestnet !== (network === "testnet")) throw new Error(`a ${network} trader needs a ${network} transport`);
    const wallet = privateKeyToAccount(key);
    const preparation = o.prepare ? new PreparedHlSigner(network, account, wallet, o.prepare) : undefined;
    const keeper = new KeepingTransport(inner, preparation);
    return new HyperliquidTrader(network, account, new ExchangeClient({ transport: keeper, wallet: preparation?.wallet ?? wallet, nonceManager: preparation?.nonceManager ?? hlNonceManager }), new InfoClient({ transport: inner }), keeper, preparation, o.readForPreparation?.bind(o));
  }

  /** Orders are placed for the address that signs them, or for its master when the signer is an API wallet. */
  async journalIdentity() {
    if (this.exchange.config_.defaultVaultAddress != null) throw new Error("Hyperliquid defaultVaultAddress is unsupported by the journal identity guard; use the original direct account credentials");
    return { network: this.network, account: this.account, signer: await getWalletAddress(this.exchange.config_.wallet) };
  }

  async checkSigner(): Promise<{ apiWallet: boolean }> {
    const signer = await getWalletAddress(this.exchange.config_.wallet);
    if (isAddressEqual(signer, this.account)) return { apiWallet: false };
    const role = await this.info.userRole({ user: signer });
    if (role.role === "agent" && isAddressEqual(role.data.user, this.account)) return { apiWallet: true };
    throw new Error(`Hyperliquid signer ${signer} is neither ${this.account} nor an API wallet approved for it (role: ${role.role})`);
  }

  async order(o: PerpOrder, reduceOnly = false): Promise<Fill> {
    const res = await this.exchange.order({
      orders: [{ a: o.asset, b: o.side === "buy", p: o.limitPrice, s: o.size, r: reduceOnly, t: { limit: { tif: "Ioc" } } }],
      grouping: "na",
    });
    const status = res.response.data.statuses[0];
    if (typeof status === "object" && "filled" in status) return { size: Number(status.filled.totalSz), avgPrice: Number(status.filled.avgPx) };
    throw new Error(`unexpected status for IOC ${o.side} of ${o.size} ${o.coin}: ${JSON.stringify(status)}`);
  }

  async updateLeverage(asset: number, leverage: number): Promise<void> {
    await this.exchange.updateLeverage({ asset, isCross: false, leverage });
  }

  async updateIsolatedMargin(asset: number, usd: number): Promise<void> {
    // isBuy is the position's side: the strategy's positions are shorts. The amount is in millionths of USDC.
    await this.exchange.updateIsolatedMargin({ asset, isBuy: false, ntli: Math.round(usd * 1e6) });
  }

  async transferToPerp(usd: number): Promise<void> {
    await this.exchange.usdClassTransfer({ amount: usd.toFixed(2), toPerp: true });
  }

  // ── Keyed (perp/keyed.ts) ─────────────────────────────────────────────────────────────────────────────────────

  async readState(coin: string): Promise<HlState> {
    const user = this.account;
    const [abstraction, perp, spot] = await Promise.all([this.info.userAbstraction({ user }), this.info.clearinghouseState({ user }), this.info.spotClearinghouseState({ user })]);
    const p = perp.assetPositions.find((x) => x.position.coin === coin)?.position;
    // Without a position the setting is read on its own.
    const leverage = p ? p.leverage : (await this.info.activeAssetData({ user, coin })).leverage;
    return {
      clearinghouseUtcMs: perp.time,
      account: toAccount(abstraction, perp, spot),
      position: p
        ? {
            size: Number(p.szi),
            entryPrice: Number(p.entryPx),
            rawMargin: p.leverage.type === "isolated" ? Number(p.leverage.rawUsd) : Number(p.marginUsed),
            margin: Number(p.marginUsed),
            liquidationPrice: p.liquidationPx === null ? null : Number(p.liquidationPx),
          }
        : null,
      leverage: { type: leverage.type, value: leverage.value },
    };
  }

  async fundingSince(coin: string, since: number): Promise<number> {
    const entries = await this.info.userFunding({ user: this.account, startTime: Math.floor(since) });
    return entries.filter((e) => e.delta.coin === coin).reduce((a, e) => a + Number(e.delta.usdc), 0);
  }

  /**
   * From the Date header of an info reply: whole seconds, so Hyperliquid's time was in [date, date + 1 s) when it
   * answered, before the reply reached us. local − Hyperliquid ≤ (received − date): overstated by up to 1 s and the
   * round trip, never understated.
   */
  async clockSkew(): Promise<number> {
    const base = (this.keeper?.inner as { apiUrl?: string | URL } | undefined)?.apiUrl ?? transport(this.network).apiUrl;
    const { res, received } = await requestProfiler("hyperliquid", this.network)("clockSkew", async () => {
      const res = await fetch(new URL("/info", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "userRole", user: this.account }),
        signal: AbortSignal.timeout(10_000),
      });
      // Capture receipt time before profiling writes: a slow sink is not clock skew.
      return { res, received: Date.now() };
    });
    await res.body?.cancel();
    const date = Date.parse(res.headers.get("date") ?? "");
    if (!Number.isFinite(date)) throw new Error(`Hyperliquid's reply (HTTP ${res.status}) carries no Date header`);
    return received - date;
  }

  async orderStatus(cloid: Hex): Promise<HlOrderStatus> {
    const s = await this.info.orderStatus({ user: this.account, oid: cloid });
    if (s.status !== "order") return { status: "unknownOid" };
    const { order: o, status, statusTimestamp } = s.order;
    const origSize = Number(o.origSz);
    return {
      status: "order",
      oid: o.oid,
      cloid: o.cloid,
      side: o.side === "B" ? "buy" : "sell",
      origSize,
      // origSz − sz, the size left: status "filled" does not mean all of it (testnet, orders.testnet.test.ts 7: an
      // IOC cut short by free USDC reads "filled" with sz the unfilled rest). Rounded to 8 decimals, the most sizes have.
      filled: Math.max(0, Number((origSize - Number(o.sz)).toFixed(8))),
      venueStatus: status,
      timestamp: statusTimestamp,
      orderTimestamp: o.timestamp,
    };
  }

  async placeOrder(o: KeyedOrder): Promise<OrderReply> {
    if (this.preparation && typeof o.keep !== "function") throw new SubmissionDeniedError("verification-failed");
    let res;
    const params = { orders: [{ a: o.asset, b: o.side === "buy", p: o.limitPrice, s: o.size, r: o.reduceOnly, t: { limit: { tif: "Ioc" as const } }, c: o.cloid }], grouping: "na" as const };
    const expiresAfter = o.expiresAfter;
    const origin = o.preparationOrigin && structuredClone(o.preparationOrigin);
    const sizing = o.preparationSizing && structuredClone(o.preparationSizing);
    const send = () => this.prepared({ type: "order", ...params }, origin, expiresAfter, () => this.exchange.order(params, { expiresAfter }), sizing);
    // The signed payload goes to `keep` (the caller journals it, for a re-send byte for byte) before it can reach the
    // venue. Without a keeping transport there is nothing to hand over: an order whose payload must be kept is refused.
    if (o.keep && !this.keeper) throw new Error(`order ${o.cloid}: its signed payload must be kept, and this trader has no keeping transport (build it with HyperliquidTrader.fromKey); nothing was sent`);
    const keep = o.keep;
    let kept = !keep;
    try {
      res = keep
        ? await this.keeper!.keeping(async (payload) => {
            await keep(toSigned(payload));
            kept = true;
          }, send)
        : await send();
    } catch (err) {
      const denied = submissionDenial(err); if (denied) throw denied;
      if (!kept) throw err;
      if (err instanceof ApiRequestError) return { status: "refused", error: err.message };
      if (err instanceof ValidationError) throw err;
      throw new HlTransportError(`order ${o.cloid}: ${errorLine(err)}; its outcome is unknown`, { cause: err });
    }
    const st = res.response.data.statuses[0];
    if (typeof st === "object" && "filled" in st) return { status: "filled", size: Number(st.filled.totalSz), avgPrice: Number(st.filled.avgPx), oid: st.filled.oid };
    // An IOC never rests; anything else means the order may be live: settle it by its cloid.
    throw new HlTransportError(`order ${o.cloid}: unexpected status ${JSON.stringify(st)}`);
  }

  sendMargin(p: { asset: number; isBuy: boolean; usd: number }, o: SignedSend): Promise<HlReply> {
    const params = { asset: p.asset, isBuy: p.isBuy, ntli: Math.round(p.usd * 1e6) };
    return this.keyed(o, { type: "updateIsolatedMargin", ...params }, opts => this.exchange.updateIsolatedMargin(params, opts));
  }

  sendLeverage(p: { asset: number; leverage: number }, o: SignedSend): Promise<HlReply> {
    const params = { asset: p.asset, isCross: false, leverage: p.leverage };
    return this.keyed(o, { type: "updateLeverage", ...params }, opts => this.exchange.updateLeverage(params, opts));
  }

  async resubmit(signed: SignedHlAction): Promise<HlReply> {
    let r: unknown;
    try {
      r = await this.keeping().resend(signed);
    } catch (err) {
      const denied = submissionDenial(err); if (denied) throw denied;
      throw new HlTransportError(`re-submitting nonce ${signed.nonce}: ${errorLine(err)}`, { cause: err });
    }
    return replyOf(r);
  }

  async fence(nonce: number): Promise<"accepted" | "duplicate" | "tooLow"> {
    if (this.preparation) throw new SubmissionDeniedError("verification-failed");
    try {
      await this.exchange.noop({ nonce });
      return "accepted";
    } catch (err) {
      const denied = submissionDenial(err); if (denied) throw denied;
      if (err instanceof ApiRequestError) return fenceResult(classifyRefusal(err.message));
      throw new HlTransportError(`noop fence at nonce ${nonce}: ${errorLine(err)}`, { cause: err });
    }
  }

  private prepared<T>(action: SignedHlAction["action"], origin: HlPreparationOrigin | undefined, expiresAfter: number, call: () => Promise<T>, sizing?: HlActionSizing): Promise<T> {
    return this.preparation ? this.preparation.run(action, origin, expiresAfter, call, sizing) : call();
  }

  private keeping(): KeepingTransport {
    if (!this.keeper) throw new Error("this Hyperliquid trader has no keeping transport: build it with HyperliquidTrader.fromKey");
    return this.keeper;
  }

  /** One signed action: its payload goes to beforeSend, then out; a refusal is a reply, a lost request HlTransportError. */
  private async keyed(o: SignedSend, action: SignedHlAction["action"], call: (opts: { expiresAfter: number }) => Promise<unknown>): Promise<HlReply> {
    if (this.preparation && typeof o.beforeSend !== "function") throw new SubmissionDeniedError("verification-failed");
    const beforeSend = o.beforeSend.bind(o), expiresAfter = o.expiresAfter, origin = o.preparationOrigin && structuredClone(o.preparationOrigin);
    const sizing = o.preparationSizing && structuredClone(o.preparationSizing);
    let sent = false;
    try {
      await this.keeping().keeping(
        async (payload) => {
          await beforeSend(toSigned(payload));
          sent = true;
        },
        () => this.prepared(action, origin, expiresAfter, () => call({ expiresAfter }), sizing),
      );
      return { status: "ok" };
    } catch (err) {
      const denied = submissionDenial(err); if (denied) throw denied;
      // beforeSend refused it, or the SDK did before signing: nothing went out.
      if (!sent) throw err;
      if (err instanceof ApiRequestError) return classifyRefusal(err.message);
      throw new HlTransportError(`${errorLine(err)}; the signed action's outcome is unknown`, { cause: err });
    }
  }
}

