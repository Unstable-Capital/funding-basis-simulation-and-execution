import { redactUrls } from "../chain/rpc.ts";
import type { Logger } from "../log/logger.ts";

export type Severity = "info" | "warn" | "critical";

export interface Alerter {
  send(severity: Severity, text: string): Promise<void>;
}

export interface Telegram {
  token: string;
  chatId: string;
}

/** Telegram's bot, when both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set (the data directory's .env). */
export function telegramFromEnv(env: { TELEGRAM_BOT_TOKEN?: string; TELEGRAM_CHAT_ID?: string }): Telegram | undefined {
  return env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID } : undefined;
}

/**
 * Alerts go to the log and stdout, and to Telegram when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
 * A failed Telegram send is logged, never thrown: alerting must not stop the monitor.
 */
export function createAlerter(log: Logger, telegram?: Telegram): Alerter {
  return {
    async send(severity, text) {
      const line = `[${severity.toUpperCase()}] ${text}`;
      console.log(line);
      log[severity === "critical" ? "error" : severity === "warn" ? "warn" : "info"]("alert", { severity, text });
      if (!telegram) return;
      try {
        const res = await fetch(`https://api.telegram.org/bot${telegram.token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: telegram.chatId, text: line }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) log.warn("alert.telegram_failed", { status: res.status });
      } catch (err) {
        // The bot token is part of the URL: never let it reach the log.
        log.warn("alert.telegram_failed", { error: redactUrls(err instanceof Error ? err.message : String(err)).replaceAll(telegram.token, "…") });
      }
    },
  };
}

/** How long an identical alert stays quiet after it was sent (dedupeAlerts). */
export const ALERT_REPEAT_MS = 30 * 60_000;

/**
 * The same alert (severity and text) sent once per `windowMs` (default ALERT_REPEAT_MS): a daemon re-asserts a lasting
 * condition every tick (a halted episode, a breaker, a venue that cannot be read), and each repeat would otherwise
 * reach Telegram every 12 s. A different text, or the same one after the window, goes through. A suppressed alert
 * still reaches the log (`log`, when given) so the record is complete.
 */
export function dedupeAlerts(inner: Alerter, o: { windowMs?: number; now?: () => number; log?: Logger } = {}): Alerter {
  const windowMs = o.windowMs ?? ALERT_REPEAT_MS;
  const now = o.now ?? Date.now;
  const sent = new Map<string, number>();
  return {
    async send(severity, text) {
      const key = `${severity}\u0000${text}`;
      const at = sent.get(key);
      if (at !== undefined && now() - at < windowMs) {
        o.log?.info("alert.repeat", { severity, text });
        return;
      }
      sent.set(key, now());
      // Bounded: the oldest entries go first (a Map keeps insertion order).
      if (sent.size > 1_000) sent.delete(sent.keys().next().value!);
      await inner.send(severity, text);
    },
  };
}
