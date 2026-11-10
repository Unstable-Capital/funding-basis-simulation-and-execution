/** Finite-mode sender: owns each HTTP attempt explicitly, without viem's hidden fallback/retry dispatches. */
import { keccak256, parseTransaction, type Hex } from "viem";
import { prepareSubmission, submissionDenial, SubmissionDeniedError, submissionRequest, type AdmissionClock, type SubmissionAdmission } from "../exec/admission.ts";

export type RawSender = (raw: Hex) => Promise<Hex>;
export interface AdmittedSenderOptions {
  chainId: number;
  endpoints: readonly string[];
  admit: SubmissionAdmission;
  timeoutMs?: number;
  /** Tests may substitute a physical dispatcher. It must not queue, retry or rewrite requests itself. */
  dispatch?: typeof fetch;
  clock?: AdmissionClock;
}
export class RawSubmissionError extends Error {
  constructor() { super("raw transaction submission was not acknowledged; reconcile its signed identity"); this.name = "RawSubmissionError"; }
}

/** A bounded JSON read; no remote text, credential URL or signed request is embedded in errors. */
export async function boundedSubmissionReply(response: Response, limit = 1024 * 1024): Promise<unknown> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new RawSubmissionError(); }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      count += value.byteLength; if (count > limit) throw new RawSubmissionError(); chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, count).toString("utf8"));
  } catch { throw new RawSubmissionError(); }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function admittedRawSender(options: AdmittedSenderOptions): RawSender {
  const { chainId, admit, clock } = options, dispatch = options.dispatch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000 || typeof admit !== "function") throw new SubmissionDeniedError("invalid-request");
  if (options.endpoints.length < 1 || options.endpoints.length > 8) throw new SubmissionDeniedError("invalid-request");
  const endpoints = options.endpoints.map((value) => {
    let url: URL;
    try { url = new URL(value); } catch { throw new SubmissionDeniedError("invalid-request"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new SubmissionDeniedError("invalid-request");
    return url.href;
  });
  let id = 0;
  return async (raw) => {
    const request = submissionRequest({ venue: "evm", chainId, signedPayload: raw });
    try {
      const tx = parseTransaction(raw);
      if (tx.chainId !== chainId || tx.r === undefined || tx.s === undefined) throw new Error();
    } catch { throw new SubmissionDeniedError("invalid-request"); }
    const expected = keccak256(raw);
    for (const endpoint of endpoints) {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
      const callId = ++id;
      const body = JSON.stringify({ jsonrpc: "2.0", id: callId, method: "eth_sendRawTransaction", params: [raw] });
      const init: RequestInit = { method: "POST", body, headers: { "Content-Type": "application/json" }, redirect: "error", signal: controller.signal };
      try {
        const current = await prepareSubmission(admit, request, controller.signal, clock);
        current();
        const response = await dispatch(endpoint, init);
        const result = await boundedSubmissionReply(response) as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown } | null;
        if (result?.jsonrpc !== "2.0" || result.id !== callId || result.error !== undefined || typeof result.result !== "string" || result.result.toLowerCase() !== expected.toLowerCase()) throw new RawSubmissionError();
        return expected;
      } catch (error) {
        const denied = submissionDenial(error); if (denied) throw denied;
        // A network failure can have applied the transaction. The next endpoint gets the IDENTICAL signed bytes
        // under a NEW current check, never a new nonce/signature or an assumption that the first failed to execute.
      } finally { clearTimeout(timer); }
    }
    throw new RawSubmissionError();
  };
}
