/** Optional finite-run HTTP boundary. No transport underneath it can silently retry, redirect or rewrite a send. */
import { HttpRequestError, HttpTransport, type IRequestTransport } from "@nktkas/hyperliquid";
import { createHash, randomUUID } from "node:crypto";
import { boundedSubmissionReply } from "../chain/admitted-send.ts";
import { prepareSubmission, submissionDenial, SubmissionDeniedError, submissionRequest, type AdmissionClock, type SubmissionAdmission } from "../exec/admission.ts";
import { configHash } from "../engine/types.ts";
import type { HlExchangeObservation, HlExchangeObserver, SafeHlReply, SafeHlOrderStatus } from "./hl-exchange-observation.ts";

const ACTIONS = new Set(["order", "updateIsolatedMargin", "updateLeverage", "usdClassTransfer", "sendToEvmWithData", "noop"]);
const object = (x: unknown): Record<string, unknown> | undefined => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : undefined;
const unacknowledged = () => new HttpRequestError({ detail: "Hyperliquid submission was not acknowledged; reconcile its signed identity" });
/** Preserve refusal semantics without returning any arbitrary server text (which can echo a signed request). */
function safeRefusal(text: string): string {
  if (/^Invalid nonce: duplicate nonce(?: \d+)?$/.test(text)) return "Invalid nonce: duplicate nonce";
  if (/^Invalid nonce: nonce too low(?: \d+ < \d+)?$/.test(text)) return "Invalid nonce: nonce too low";
  if (/^Action already expired(?:\.?$|: \d+$)/.test(text)) return "Action already expired";
  return "Hyperliquid rejected the action";
}
/** Only the response fields this implementation consumes cross the private boundary. Malformed ≠ refused/success. */
function safeReply(value: unknown, action: string, orderCount: number | undefined): SafeHlReply {
  const reply = object(value), response = object(reply?.response);
  if (reply?.status === "err" && typeof reply.response === "string") return { status: "err", response: safeRefusal(reply.response) };
  if (reply?.status !== "ok" || !response) throw unacknowledged();
  if (action !== "order") {
    if (response.type !== "default") throw unacknowledged();
    // Unexpected data might be an embedded refusal; do not turn it into a fabricated default success.
    if (response.data !== undefined) throw unacknowledged();
    return { status: "ok", response: { type: "default" } };
  }
  const statuses = object(response.data)?.statuses;
  if (response.type !== "order" || !Array.isArray(statuses) || statuses.length !== orderCount) throw unacknowledged();
  const safe = statuses.map((status): SafeHlOrderStatus => {
    if (status === "waitingForFill" || status === "waitingForTrigger") return status;
    const item = object(status);
    if (!item) throw unacknowledged();
    if (typeof item.error === "string" && item.filled === undefined && item.resting === undefined) return { error: safeRefusal(item.error) };
    const filled = object(item.filled), resting = object(item.resting);
    const oid = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    const decimal = (value: unknown) => typeof value === "string" && value.length <= 64 && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
    if (filled && item.error === undefined && item.resting === undefined && oid(filled.oid) && decimal(filled.totalSz) && decimal(filled.avgPx) && Number(filled.avgPx) > 0) {
      return { filled: { totalSz: filled.totalSz as string, avgPx: filled.avgPx as string, oid: filled.oid as number } };
    }
    if (resting && item.error === undefined && item.filled === undefined && oid(resting.oid)) return { resting: { oid: resting.oid as number } };
    throw unacknowledged();
  });
  return { status: "ok", response: { type: "order", data: { statuses: safe } } };
}

export interface AdmittedHyperliquidOptions {
  network: "mainnet" | "testnet";
  admit: SubmissionAdmission;
  timeoutMs?: number;
  clock?: AdmissionClock;
  /** Explicit endpoint for a local simulator or proxy. Its network must match the configured network. */
  apiUrl?: string;
  /** A physical dispatcher for tests, without its own queuing, retries or request rewriting. */
  dispatch?: typeof fetch;
  /** Private durable evidence hook, after normalized reply and before SDK consumption. */
  afterReply?: HlExchangeObserver;
}

export class AdmittedHyperliquidTransport implements IRequestTransport {
  readonly isTestnet: boolean;
  readonly apiUrl: string;
  private readonly reads: HttpTransport;
  private readonly exchangeUrl: string;
  private readonly timeoutMs: number;
  private readonly dispatch: typeof fetch;
  private readonly admit: SubmissionAdmission;
  private readonly clock?: AdmissionClock;
  readonly #afterReply?: HlExchangeObserver;
  readonly #clockId = randomUUID();

  constructor(options: AdmittedHyperliquidOptions) {
    if (!["mainnet", "testnet"].includes(options.network) || typeof options.admit !== "function") throw new SubmissionDeniedError("invalid-request");
    this.isTestnet = options.network === "testnet";
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 60_000) throw new SubmissionDeniedError("invalid-request");
    let url: URL;
    try { url = new URL(options.apiUrl ?? (this.isTestnet ? "https://api.hyperliquid-testnet.xyz" : "https://api.hyperliquid.xyz")); }
    catch { throw new SubmissionDeniedError("invalid-request"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new SubmissionDeniedError("invalid-request");
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    this.apiUrl = url.href;
    const exchange = new URL("exchange", url); exchange.search = url.search; this.exchangeUrl = exchange.href;
    this.reads = new HttpTransport({ isTestnet: this.isTestnet, apiUrl: this.apiUrl, timeout: this.timeoutMs });
    this.dispatch = options.dispatch ?? globalThis.fetch;
    this.admit = options.admit; this.clock = options.clock;
    const observer = options.afterReply;
    if (observer !== undefined && typeof observer !== "function") throw new SubmissionDeniedError("invalid-request");
    this.#afterReply = observer?.bind(options);
  }

  async request<T>(endpoint: "info" | "exchange", payload: unknown, signal?: AbortSignal): Promise<T> {
    if (endpoint === "info") return this.reads.request<T>(endpoint, payload, signal);
    if (endpoint !== "exchange") throw new SubmissionDeniedError("invalid-request");
    let body: string;
    try { body = JSON.stringify(payload); } catch { throw new SubmissionDeniedError("invalid-request"); }
    const request = submissionRequest({ venue: "hyperliquid", network: this.isTestnet ? "testnet" : "mainnet", signedPayload: body });
    if (request.venue !== "hyperliquid") throw new SubmissionDeniedError("invalid-request");
    const action = object(object(JSON.parse(body))?.action);
    if (typeof action?.type !== "string" || !ACTIONS.has(action.type)) throw new SubmissionDeniedError("invalid-request");
    const count = action.type === "order" && Array.isArray(action.orders) ? action.orders.length : undefined;
    if (action.type === "order" && (!count || count > 100)) throw new SubmissionDeniedError("invalid-request");
    const startUtc = Date.now(), startMono = process.hrtime.bigint(), deadlineMono = startMono + BigInt(this.timeoutMs) * 1_000_000n;
    let attempted = false, done = false, latestUtc = startUtc;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const init: RequestInit = { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", signal: combined };
    const currentTime = () => {
      const utc = Date.now(), mono = process.hrtime.bigint();
      if (done || combined.aborted || !Number.isSafeInteger(utc) || utc < latestUtc || utc >= startUtc + this.timeoutMs || mono < startMono || mono >= deadlineMono)
        throw new SubmissionDeniedError("expired");
      latestUtc = utc; return { utc, mono };
    };
    let rejectAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = () => reject(new SubmissionDeniedError("aborted")); });
    void aborted.catch(() => {});
    combined.addEventListener("abort", rejectAbort, { once: true });
    try {
      if (combined.aborted) rejectAbort(); currentTime();
      const current = await prepareSubmission(this.admit, request, combined, this.clock);
      currentTime(); current();
      const dispatchStarted = currentTime(), attemptId = randomUUID();
      attempted = true;
      const pendingResponse = this.dispatch(this.exchangeUrl, init).then(response => {
        if (done || combined.aborted) { void response.body?.cancel().catch(() => {}); throw unacknowledged(); }
        try { currentTime(); } catch { void response.body?.cancel().catch(() => {}); throw unacknowledged(); }
        return response;
      });
      const response = await Promise.race([pendingResponse, aborted]);
      const reply = safeReply(await boundedSubmissionReply(response, 1024 * 1024, combined), action.type, count);
      const observed = currentTime();
      if (this.#afterReply) {
        const freeze = <V>(x: V): V => { if (x && typeof x === "object") { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
        const value: Omit<HlExchangeObservation, "sha256"> = { schemaVersion: 1, kind: "hl-exchange-observation.v1", attemptId, request,
          wireBodySha256: createHash("sha256").update(body).digest("hex"), normalizedReply: structuredClone(reply), normalizedReplySha256: configHash(reply),
          timing: { clockId: this.#clockId, attemptStartedAtUtcMs: startUtc, attemptStartedAtMonotonicNs: String(startMono),
            dispatchStartedAtUtcMs: dispatchStarted.utc, dispatchStartedAtMonotonicNs: String(dispatchStarted.mono),
            replyObservedAtUtcMs: observed.utc, replyObservedAtMonotonicNs: String(observed.mono),
            transportDeadlineUtcMs: startUtc + this.timeoutMs, transportDeadlineMonotonicNs: String(deadlineMono) } };
        const observation = freeze({ ...value, sha256: configHash(value) }); currentTime();
        await Promise.race([this.#afterReply(observation, combined), aborted]); currentTime();
      }
      currentTime(); return reply as T;
    } catch (error) {
      const denied = !attempted && submissionDenial(error); if (denied) throw denied;
      // No arbitrary HTTP error cause, signed payload, credential URL or echoed response body escapes this boundary.
      throw unacknowledged();
    } finally { done = true; clearTimeout(timer); controller.abort(); combined.removeEventListener("abort", rejectAbort); }
  }
}
