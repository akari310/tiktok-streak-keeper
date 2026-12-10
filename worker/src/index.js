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

async function deriveOtpRelayAuth(botToken) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`otp-relay:${String(botToken || "")}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function extractOtpCode(rawText) {
  const trimmed = String(rawText || "").trim();
  const cmdMatch = trimmed.match(/^\/otp(?:@\S+)?\s+(\d{4,8})$/i);
  if (cmdMatch) return cmdMatch[1];
  const bareMatch = trimmed.match(/^\d{4,8}$/);
  return bareMatch ? bareMatch[0] : null;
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

async function storeOtpAndNotify(env, chatId, code) {
  if (!env.BOT_KV) {
    await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: "❌ Worker chưa gắn KV nên chưa chuyển được mã OTP.",
    });
    return;
  }
  await env.BOT_KV.put("pending_otp", JSON.stringify({ code, ts: Date.now() }), {
    expirationTtl: 300,
  });
  await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: `📩 Đã nhận mã OTP ${code} — đang chuyển cho GitHub Actions nhập...`,
  });
}

async function handleOtpRelayRequest(request, env, url) {
  const authHeader = request.headers.get("authorization") || "";
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const expected = await deriveOtpRelayAuth(env.TELEGRAM_BOT_TOKEN);
  if (!env.TELEGRAM_BOT_TOKEN || !(await constantTimeEqual(provided, expected))) {
    return new Response("Unauthorized", { status: 401 });
  }
  if (!env.BOT_KV) {
    return Response.json({ ok: false, error: "BOT_KV binding is missing" }, { status: 503 });
  }

  const kind = url.searchParams.get("kind") || "otp";

  if (request.method === "PUT" && kind === "active") {
    await env.BOT_KV.put("qr_active", JSON.stringify({ ts: Date.now() }), { expirationTtl: 260 });
    return Response.json({ ok: true, active: true });
  }

  if (request.method === "DELETE") {
    if (kind === "active") {
      await Promise.all([env.BOT_KV.delete("qr_active"), env.BOT_KV.delete("qr_refresh_req")]);
      return Response.json({ ok: true, cleared: "active" });
    }
    await env.BOT_KV.delete("pending_otp");
    return Response.json({ ok: true, cleared: "otp" });
  }

  if (request.method === "GET" && kind === "refresh") {
    const raw = await env.BOT_KV.get("qr_refresh_req");
    if (!raw) return Response.json({ ok: true, refresh: false });
    if (url.searchParams.get("consume") === "1") {
      await env.BOT_KV.delete("qr_refresh_req");
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { ts: 0 };
    }
    return Response.json({ ok: true, refresh: true, ts: parsed?.ts || 0 });
  }

  if (request.method === "GET") {
    const raw = await env.BOT_KV.get("pending_otp");
    if (!raw) return Response.json({ ok: true, code: null });
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { code: raw, ts: 0 };
    }
    if (url.searchParams.get("consume") === "1") {
      await env.BOT_KV.delete("pending_otp");
    }
    return Response.json({ ok: true, code: parsed?.code || null, ts: parsed?.ts || 0 });
  }
  return new Response("Method Not Allowed", { status: 405 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/otp") {
      return handleOtpRelayRequest(request, env, url);
    }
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
      } else if (cb.data === "refresh_qr") {
        const isActive = env.BOT_KV ? await env.BOT_KV.get("qr_active") : null;
        if (isActive && env.BOT_KV) {
          await env.BOT_KV.put("qr_refresh_req", JSON.stringify({ ts: Date.now() }), { expirationTtl: 120 });
          await telegramApi(env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
            callback_query_id: cb.id,
            text: "Đang tải lại mã QR mới...",
          });
          await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
            chat_id: chatId,
            text: "🔄 Đang tạo lại mã QR mới (~3 giây)...",
          });
        } else {
          await telegramApi(env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
            callback_query_id: cb.id,
            text: "Phiên cũ đã đóng, đang mở QR mới...",
          });
          await handleQrTrigger(env, chatId);
        }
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

    const standaloneOtp = extractOtpCode(msg.text);
    if (standaloneOtp && !msg.text.trim().startsWith("/")) {
      await storeOtpAndNotify(env, chatId, standaloneOtp);
      return Response.json({ ok: true });
    }

    const parsed = parseCommand(msg.text);
    if (!parsed) {
      return Response.json({ ok: true });
    }

    if (parsed.command === "/qr") {
      await handleQrTrigger(env, chatId);
    } else if (parsed.command === "/otp") {
      const code = extractOtpCode(msg.text);
      if (!code) {
        await telegramApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
          chat_id: chatId,
          text: "⚠️ Dùng đúng dạng `/otp 123456` (hoặc nhắn thẳng 6 số `123456`).",
        });
      } else {
        await storeOtpAndNotify(env, chatId, code);
      }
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
          "/otp 123456 — Gửi mã xác minh 6 số (hoặc nhắn thẳng 6 số)",
          "/run — Chạy giữ chuỗi ngay (hoặc `/run force`, `/run username`)",
          "/status — Xem trạng thái lần chạy gần nhất",
        ].join("\n"),
      });
    }

    return Response.json({ ok: true });
  },
};
