/** Optional finite-run HTTP boundary. No transport underneath it can silently retry, redirect or rewrite a send. */
import { HttpRequestError, HttpTransport, type IRequestTransport } from "@nktkas/hyperliquid";
import { boundedSubmissionReply } from "../chain/admitted-send.ts";
import { prepareSubmission, submissionDenial, SubmissionDeniedError, submissionRequest, type AdmissionClock, type SubmissionAdmission } from "../exec/admission.ts";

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
function safeReply(value: unknown, action: string, orderCount: number | undefined): unknown {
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
  const safe = statuses.map(status => {
    if (status === "waitingForFill" || status === "waitingForTrigger") return status;
    const item = object(status);
    if (!item) throw unacknowledged();
    if (typeof item.error === "string" && item.filled === undefined && item.resting === undefined) return { error: safeRefusal(item.error) };
    const filled = object(item.filled), resting = object(item.resting);
    const oid = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    const decimal = (value: unknown) => typeof value === "string" && value.length <= 64 && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
    if (filled && item.error === undefined && item.resting === undefined && oid(filled.oid) && decimal(filled.totalSz) && decimal(filled.avgPx) && Number(filled.avgPx) > 0) {
      return { filled: { totalSz: filled.totalSz, avgPx: filled.avgPx, oid: filled.oid } };
    }
    if (resting && item.error === undefined && item.filled === undefined && oid(resting.oid)) return { resting: { oid: resting.oid } };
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
  }

  async request<T>(endpoint: "info" | "exchange", payload: unknown, signal?: AbortSignal): Promise<T> {
    if (endpoint === "info") return this.reads.request<T>(endpoint, payload, signal);
    if (endpoint !== "exchange") throw new SubmissionDeniedError("invalid-request");
    let body: string;
    try { body = JSON.stringify(payload); } catch { throw new SubmissionDeniedError("invalid-request"); }
    const request = submissionRequest({ venue: "hyperliquid", network: this.isTestnet ? "testnet" : "mainnet", signedPayload: body });
    const action = object(object(JSON.parse(body))?.action);
    if (typeof action?.type !== "string" || !ACTIONS.has(action.type)) throw new SubmissionDeniedError("invalid-request");
    const count = action.type === "order" && Array.isArray(action.orders) ? action.orders.length : undefined;
    if (action.type === "order" && (!count || count > 100)) throw new SubmissionDeniedError("invalid-request");
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const init: RequestInit = { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", signal: combined };
    try {
      const current = await prepareSubmission(this.admit, request, combined, this.clock);
      current();
      const response = await this.dispatch(this.exchangeUrl, init);
      return safeReply(await boundedSubmissionReply(response), action.type, count) as T;
    } catch (error) {
      const denied = submissionDenial(error); if (denied) throw denied;
      // No arbitrary HTTP error cause, signed payload, credential URL or echoed response body escapes this boundary.
      throw unacknowledged();
    } finally { clearTimeout(timer); }
  }
}
