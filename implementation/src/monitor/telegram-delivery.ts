import { redactUrls } from "../chain/rpc.ts";
import type { Logger } from "../log/logger.ts";
import type { Severity, Telegram } from "./alerts.ts";

export const TELEGRAM_DELIVERY = {
  spacingMs: 1_100,
  requestTimeoutMs: 10_000,
  retryMs: [2_000, 5_000, 15_000, 60_000],
  maxPending: 32,
  criticalReserve: 4,
  maxAgeMs: 5 * 60_000,
  maxTextLength: 3_500,
} as const;

/** Injectable transport and cancellable timers; production uses fetch and wall time. */
export interface TelegramDeliveryOptions {
  fetch?: typeof fetch;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
}

interface Message {
  severity: Severity;
  text: string;
  attempts: number;
  readyAt: number;
  expiresAt: number;
  first?: () => void;
}

const priority: Record<Severity, number> = { info: 0, warn: 1, critical: 2 };
const schedule = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/**
 * One bounded, paced sender per alerter. A retry waits beside other messages, so a failing info alert cannot hold
 * a critical alert behind its back-off. Telegram's flood-control pause applies to the whole sender. Capacity includes
 * the active request, four slots are reserved for critical alerts, and higher severity can evict waiting lower ones.
 *
 * send() finishes after its first attempt or a drop, and waits at most 10 s from enqueue even behind other messages
 * or flood control. Background delivery can continue after that bound: caller completion never proves success.
 * This is an in-memory queue: process.exit/SIGKILL can lose its retries. No durable outbox is implied; only
 * telegram_sent records a positive API response.
 */
export class TelegramDelivery {
  private readonly queue: Message[] = [];
  private active?: Message;
  private cancelWake?: () => void;
  private nextAt = -Infinity;
  private limitedUntil = -Infinity;
  private readonly now: () => number;
  private readonly schedule: NonNullable<TelegramDeliveryOptions["schedule"]>;

  constructor(private readonly log: Logger, private readonly telegram: Telegram, private readonly o: TelegramDeliveryOptions = {}) {
    this.now = o.now ?? Date.now;
    this.schedule = o.schedule ?? schedule;
  }

  send(severity: Severity, text: string): Promise<void> {
    const noncritical = this.queue.filter(m => m.severity !== "critical").length;
    const full = this.queue.length >= TELEGRAM_DELIVERY.maxPending ||
      (severity !== "critical" && noncritical >= TELEGRAM_DELIVERY.maxPending - TELEGRAM_DELIVERY.criticalReserve);
    if (full) {
      const victim = this.queue.filter(m => m !== this.active && priority[m.severity] < priority[severity])
        .sort((a, b) => priority[a.severity] - priority[b.severity])[0];
      if (!victim) {
        this.log.warn("alert.telegram_dropped", { severity, reason: "queue full", pending: this.queue.length });
        return Promise.resolve();
      }
      this.drop(victim, "evicted for higher severity");
    }
    return new Promise(resolve => {
      let cancelCompletion = () => {};
      const message: Message = {
        severity, text: clip(text), attempts: 0, readyAt: this.now(), expiresAt: this.now() + TELEGRAM_DELIVERY.maxAgeMs,
        first: () => { cancelCompletion(); resolve(); },
      };
      // One completion timer per admitted message, cancelled on an earlier attempt/drop. A paused queue must not
      // turn an awaited startup alert into a five-minute wait before the first emergency tick.
      cancelCompletion = this.schedule(() => this.completeFirst(message), TELEGRAM_DELIVERY.requestTimeoutMs);
      this.queue.push(message);
      this.pump();
    });
  }

  private completeFirst(message: Message): void {
    const first = message.first;
    message.first = undefined;
    first?.();
  }

  private drop(message: Message, reason: string): void {
    this.log.warn("alert.telegram_dropped", { severity: message.severity, attempts: message.attempts, reason });
    this.remove(message);
  }

  private remove(message: Message): void {
    this.queue.splice(this.queue.indexOf(message), 1);
    this.completeFirst(message);
  }

  private pump(): void {
    this.cancelWake?.();
    this.cancelWake = undefined;
    if (this.active) return;
    const now = this.now();
    for (const message of [...this.queue]) if (message.expiresAt <= now) this.drop(message, "delivery lifetime expired");
    if (!this.queue.length) return;
    const ready = this.queue.filter(m => m.readyAt <= now).sort((a, b) => priority[b.severity] - priority[a.severity])[0];
    const allowedAt = Math.max(this.nextAt, this.limitedUntil);
    if (ready && allowedAt <= now) {
      this.active = ready;
      this.nextAt = now + TELEGRAM_DELIVERY.spacingMs;
      void this.attempt(ready).finally(() => {
        this.active = undefined;
        this.pump();
      });
      return;
    }
    const next = Math.min(...this.queue.map(m => m.expiresAt), Math.max(allowedAt, Math.min(...this.queue.map(m => m.readyAt))));
    this.cancelWake = this.schedule(() => { this.cancelWake = undefined; this.pump(); }, Math.max(0, next - now));
  }

  private async attempt(message: Message): Promise<void> {
    message.attempts++;
    let status: number | undefined;
    let code: number | undefined;
    let retryAfter = 0;
    let error: string | undefined;
    try {
      const response = await this.request(message);
      status = response.status;
      code = typeof response.body?.error_code === "number" ? response.body.error_code : undefined;
      if (status === 200 && response.body?.ok === true) {
        this.log.info("alert.telegram_sent", { severity: message.severity, attempts: message.attempts });
        this.remove(message);
        return;
      }
      if (status === 429 || (status === 200 && code === 429)) {
        const seconds = response.body?.parameters?.retry_after;
        const ms = typeof seconds === "number" ? seconds * 1_000 : NaN;
        retryAfter = typeof seconds === "number" && seconds >= 0 && Number.isSafeInteger(seconds) && Number.isSafeInteger(ms) && Number.isSafeInteger(this.now() + ms) ? ms : 0;
        this.limitedUntil = Math.max(this.limitedUntil, this.now() + Math.max(TELEGRAM_DELIVERY.spacingMs, retryAfter));
      }
    } catch (err) {
      // A URL's token-bearing path and API descriptions are unsafe to copy into the operational log.
      error = redactUrls(err instanceof Error ? err.message : String(err)).replaceAll(this.telegram.token, "…").slice(0, 512);
    } finally {
      this.completeFirst(message);
    }
    const failure = status === 200 ? code : status;
    const transient = failure === undefined || failure === 408 || failure === 429 || failure >= 500;
    const delay = TELEGRAM_DELIVERY.retryMs[message.attempts - 1];
    const readyAt = this.now() + Math.max(delay ?? 0, retryAfter);
    const retrying = transient && delay !== undefined && readyAt < message.expiresAt;
    this.log.warn("alert.telegram_failed", { severity: message.severity, attempt: message.attempts, status, code, error, retrying });
    if (!retrying) this.drop(message, !transient ? "permanent API failure" : delay === undefined ? "retry limit reached" : "retry exceeds delivery lifetime");
    else message.readyAt = readyAt;
  }

  /** Bound both fetch and body parsing, even if a transport ignores cancellation. */
  private async request(message: Message): Promise<{ status: number; body?: { ok?: boolean; error_code?: number; parameters?: { retry_after?: number } } }> {
    const controller = new AbortController();
    let cancel = () => {};
    try {
      return await new Promise((resolve, reject) => {
        cancel = this.schedule(() => {
          controller.abort();
          reject(new Error("Telegram request timed out"));
        }, Math.min(TELEGRAM_DELIVERY.requestTimeoutMs, Math.max(0, message.expiresAt - this.now())));
        void Promise.resolve().then(async () => {
          const response = await (this.o.fetch ?? fetch)(`https://api.telegram.org/bot${this.telegram.token}/sendMessage`, {
            method: "POST", redirect: "error",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: this.telegram.chatId, text: message.text }),
            signal: controller.signal,
          });
          const body = await response.json().catch(() => undefined);
          resolve({ status: response.status, body });
        }).catch(reject);
      });
    } finally {
      cancel();
    }
  }
}

/** Cap UTF-16 units conservatively without leaving half a surrogate pair at the end. */
const clip = (text: string): string => text.length <= TELEGRAM_DELIVERY.maxTextLength ? text : text.slice(0, TELEGRAM_DELIVERY.maxTextLength - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
