import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // Ignore on runtimes where setDefaultResultOrder is unsupported
}

export function shouldNotify(notifyMode, outcome) {
  if (notifyMode === "never") return false;
  if (notifyMode === "always") return true;
  return outcome !== "ok";
}

export function buildSummaryMessage({ outcome, counts, durationMs, error, results }) {
  const icon = outcome === "ok" ? "✅" : outcome === "partial" ? "⚠️" : "🚨";
  const lines = [
    `${icon} TikTok Streak Keeper — ${outcome.toUpperCase()}`,
    `Sent: ${counts.sent} | Skipped: ${counts.skipped} | Failed: ${counts.failed} | Not found: ${counts.notFound} (${(durationMs / 1000).toFixed(1)}s)`,
  ];

  if (error) {
    lines.push(`Error: ${error}`);
  }

  const bad = (results || []).filter((r) => r.status === "failed" || r.status === "not_found");
  if (bad.length > 0) {
    lines.push(
      "Issues: " +
        bad.map((r) => `@${r.username} (${r.status}${r.error ? `: ${r.error}` : ""})`).join(", ")
    );
  }

  return lines.join("\n");
}

async function withRetries(fn, attempts = 3, delayMs = 1500) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

export function buildReplyMarkupForOutcome(outcome) {
  if (outcome !== "auth_expired" && outcome !== "account_risk") return null;
  return {
    inline_keyboard: [[{ text: "🔐 Login lại bằng QR", callback_data: "qr_login" }]],
  };
}

export async function sendTelegram(token, chatId, text, screenshotPath = null, { replyMarkup = null } = {}) {
  const baseUrl = `https://api.telegram.org/bot${token}`;

  if (screenshotPath && fs.existsSync(screenshotPath)) {
    const buf = fs.readFileSync(screenshotPath);
    await withRetries(async () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", text.slice(0, 1024));
      if (replyMarkup) {
        form.append("reply_markup", JSON.stringify(replyMarkup));
      }
      form.append("photo", new Blob([buf], { type: "image/png" }), path.basename(screenshotPath));

      const res = await fetch(`${baseUrl}/sendPhoto`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`Telegram sendPhoto HTTP ${res.status}`);
      }
    });
    console.log("[notify] Telegram photo notification sent.");
    return;
  }

  await withRetries(async () => {
    const body = {
      chat_id: chatId,
      text,
    };
    if (replyMarkup) {
      body.reply_markup = replyMarkup;
    }

    const res = await fetch(`${baseUrl}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Telegram sendMessage HTTP ${res.status}`);
    }
  });
  console.log("[notify] Telegram notification sent.");
}

export async function sendNotifications(notifyConfig, payload) {
  if (!shouldNotify(notifyConfig.on, payload.outcome)) {
    return;
  }

  const text = buildSummaryMessage(payload);
  const jobs = [];

  if (notifyConfig.telegramBotToken && notifyConfig.telegramChatId) {
    const replyMarkup = buildReplyMarkupForOutcome(payload.outcome);
    jobs.push(
      sendTelegram(
        notifyConfig.telegramBotToken,
        notifyConfig.telegramChatId,
        text,
        payload.screenshotPath,
        { replyMarkup }
      ).catch((err) => {
        const detail = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
        console.warn("[notify] Telegram notification failed:", detail);
      })
    );
  }

  if (notifyConfig.discordWebhookUrl) {
    jobs.push(
      withRetries(async () => {
        const res = await fetch(notifyConfig.discordWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: text }),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          throw new Error(`Discord HTTP ${res.status}`);
        }
      }).catch((err) => console.warn("[notify] Discord webhook failed:", err.message))
    );
  }

  await Promise.all(jobs);
}
