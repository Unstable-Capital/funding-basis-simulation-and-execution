import { redactUrls } from "../chain/rpc.ts";
import type { Logger } from "../log/logger.ts";

export type Severity = "info" | "warn" | "critical";

export interface Alerter {
  send(severity: Severity, text: string): Promise<void>;
}

/**
 * Alerts go to the log and stdout, and to Telegram when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
 * A failed Telegram send is logged, never thrown: alerting must not stop the monitor.
 */
export function createAlerter(log: Logger, telegram?: { token: string; chatId: string }): Alerter {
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
