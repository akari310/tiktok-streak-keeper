const encoder = new TextEncoder();

async function constantTimeEqual(a, b) {
  const [bufA, bufB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(a || ""))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(b || ""))),
  ]);
  const bytesA = new Uint8Array(bufA);
  const bytesB = new Uint8Array(bufB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function telegramApi(token, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.warn(`Telegram ${method} failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  return res.ok;
}

async function dispatchWorkflow(env, workflowFile, inputs = {}) {
  const repo = env.GITHUB_REPO || "akari310/tiktok-streak-keeper";
  const ref = env.GITHUB_REF || "main";
  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_PAT}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "tiktok-streak-tele-bot",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref, inputs }),
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    return { ok: false, status: res.status, detail: detail.slice(0, 200) };
  }
  return { ok: true };
}

function formatStatusReport(status) {
  if (!status?.lastRun) {
    return "ℹ️ Chưa có dữ liệu chạy gần nhất trong status.json.";
  }
  const r = status.lastRun;
  const c = r.counts || {};
  const icon = r.outcome === "ok" ? "✅" : r.outcome === "partial" ? "⚠️" : "🚨";
  const atLocal = r.at
    ? new Intl.DateTimeFormat("vi-VN", {
        timeZone: status.timezone || "Asia/Ho_Chi_Minh",
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date(r.at))
    : r.date || "-";

  const lines = [
    `${icon} TikTok Streak Keeper — ${String(r.outcome || "unknown").toUpperCase()}`,
    `Lần cuối: ${atLocal} (${((r.durationMs || 0) / 1000).toFixed(1)}s)`,
    `Sent: ${c.sent ?? 0} | Skipped: ${c.skipped ?? 0} | Failed: ${c.failed ?? 0} | Not found: ${c.notFound ?? 0}`,
  ];
  if (r.error) {
    lines.push(`Lỗi: ${r.error}`);
  }
  return lines.join("\n");
}

function parseCommand(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed.startsWith("/")) return null;
  const [cmdPart, ...args] = trimmed.split(/\s+/);
  const command = cmdPart.split("@")[0].toLowerCase();
  return { command, args };
}

async function handleQrTrigger(env, chatId) {
  const result = await dispatchWorkflow(env, "qr-login.yml");
  if (!result.ok) {
    await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: `❌ Không kích hoạt được QR Login (GitHub HTTP ${result.status}). Kiểm tra lại GH_PAT.`,
    });
    return;
  }
  await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: "⏳ Đang bật QR Login trên GitHub Actions... Chờ khoảng 25–30 giây để nhận mã QR tại đây.",
  });
}

async function handleRunTrigger(env, chatId, args) {
  const first = (args[0] || "").trim().replace(/^@/, "").toLowerCase();
  const isForce = first === "force" || Boolean(first);
  const user = first && first !== "force" ? first : "";

  const result = await dispatchWorkflow(env, "streak.yml", {
    dry_run: false,
    force: isForce,
    user,
  });
  if (!result.ok) {
    await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: `❌ Không kích hoạt được Streak Keeper (GitHub HTTP ${result.status}). Kiểm tra lại GH_PAT.`,
    });
    return;
  }
  const note = user ? ` cho @${user}` : isForce ? " (force gửi lại)" : "";
  await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: `🚀 Đã kích hoạt TikTok Streak Keeper${note} trên GitHub Actions! Kết quả sẽ báo lại tại đây.`,
  });
}

async function handleStatusCommand(env, chatId) {
  const base = env.STATUS_URL || "https://akari310.github.io/tiktok-streak-keeper/status.json";
  const res = await fetch(`${base}?t=${Date.now()}`, {
    headers: { "User-Agent": "tiktok-streak-tele-bot" },
  });
  if (!res.ok) {
    await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: `❌ Không đọc được status.json (HTTP ${res.status}).`,
    });
    return;
  }
  const data = await res.json();
  await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: formatStatusReport(data),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return Response.json({ ok: true, service: "tiktok-streak-tele-bot" });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (env.TELEGRAM_WEBHOOK_SECRET) {
      const provided = request.headers.get("x-telegram-bot-api-secret-token") || "";
      if (!(await constantTimeEqual(provided, env.TELEGRAM_WEBHOOK_SECRET))) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const allowedChatId = String(env.TELEGRAM_CHAT_ID || "").trim();

    if (update.callback_query) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id ?? cb.from?.id ?? "");
      if (!allowedChatId || !(await constantTimeEqual(chatId, allowedChatId))) {
        await telegramApi(env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
          callback_query_id: cb.id,
          text: "Bạn không có quyền dùng bot này.",
        });
        return Response.json({ ok: true });
      }

      if (cb.data === "qr_login") {
        await telegramApi(env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
          callback_query_id: cb.id,
          text: "Đang bật QR Login...",
        });
        await handleQrTrigger(env, chatId);
      } else {
        await telegramApi(env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
          callback_query_id: cb.id,
        });
      }
      return Response.json({ ok: true });
    }

    const msg = update.message;
    if (!msg?.text) {
      return Response.json({ ok: true });
    }

    const chatId = String(msg.chat?.id ?? "");
    if (!allowedChatId || !(await constantTimeEqual(chatId, allowedChatId))) {
      return Response.json({ ok: true });
    }

    const parsed = parseCommand(msg.text);
    if (!parsed) {
      return Response.json({ ok: true });
    }

    if (parsed.command === "/qr") {
      await handleQrTrigger(env, chatId);
    } else if (parsed.command === "/run") {
      await handleRunTrigger(env, chatId, parsed.args);
    } else if (parsed.command === "/status") {
      await handleStatusCommand(env, chatId);
    } else if (parsed.command === "/start" || parsed.command === "/help") {
      await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        text: [
          "🤖 TikTok Streak Keeper Bot",
          "/qr — Mở QR Login và gửi mã QR vào đây",
          "/run — Chạy giữ chuỗi ngay (hoặc `/run force`, `/run username`)",
          "/status — Xem trạng thái lần chạy gần nhất",
        ].join("\n"),
      });
    }

    return Response.json({ ok: true });
  },
};
