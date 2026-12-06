import fs from "node:fs";
import path from "node:path";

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

async function sendTelegram(token, chatId, text, screenshotPath) {
  const baseUrl = `https://api.telegram.org/bot${token}`;

  if (screenshotPath && fs.existsSync(screenshotPath)) {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", text.slice(0, 1024));
    const buf = fs.readFileSync(screenshotPath);
    form.append("photo", new Blob([buf], { type: "image/png" }), path.basename(screenshotPath));

    const res = await fetch(`${baseUrl}/sendPhoto`, { method: "POST", body: form });
    if (!res.ok) {
      throw new Error(`Telegram sendPhoto HTTP ${res.status}`);
    }
    return;
  }

  const res = await fetch(`${baseUrl}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });
  if (!res.ok) {
    throw new Error(`Telegram sendMessage HTTP ${res.status}`);
  }
}

export async function sendNotifications(notifyConfig, payload) {
  if (!shouldNotify(notifyConfig.on, payload.outcome)) {
    return;
  }

  const text = buildSummaryMessage(payload);
  const jobs = [];

  if (notifyConfig.telegramBotToken && notifyConfig.telegramChatId) {
    jobs.push(
      sendTelegram(
        notifyConfig.telegramBotToken,
        notifyConfig.telegramChatId,
        text,
        payload.screenshotPath
      ).catch((err) => console.warn("[notify] Telegram notification failed:", err.message))
    );
  }

  if (notifyConfig.discordWebhookUrl) {
    jobs.push(
      fetch(notifyConfig.discordWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text }),
      }).catch((err) => console.warn("[notify] Discord webhook failed:", err.message))
    );
  }

  await Promise.all(jobs);
}
