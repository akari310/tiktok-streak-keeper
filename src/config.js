import fs from "node:fs";
import path from "node:path";

/**
 * Parse .env content into key/value pairs without external dependencies.
 * Existing process.env values take precedence.
 */
export function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;

    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();

    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx !== -1) {
        val = val.slice(0, commentIdx).trim();
      }
    }

    if (!(key in process.env) || process.env[key] === "") {
      process.env[key] = val;
    }
  }
}

export function normalizeUsername(raw) {
  return String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
}

export function parseFriendsText(content) {
  const seen = new Set();
  const list = [];
  for (const line of String(content || "").split(/\r?\n/)) {
    const clean = line.split("#")[0].trim();
    if (!clean) continue;
    const uname = normalizeUsername(clean);
    if (uname && !seen.has(uname)) {
      seen.add(uname);
      list.push(uname);
    }
  }
  return list;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const args = {
    mode: "run",
    dryRun: null,
    force: false,
    all: false,
    headless: null,
    user: null,
    channel: null,
    maxScrolls: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--login") args.mode = "login";
    else if (token === "--login-qr") args.mode = "login-qr";
    else if (token === "--scan" || token === "--pick") args.mode = "pick";
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--force") args.force = true;
    else if (token === "--all") args.all = true;
    else if (token === "--headless") args.headless = true;
    else if (token === "--no-headless") args.headless = false;
    else if (token === "--user" && argv[i + 1]) args.user = normalizeUsername(argv[++i]);
    else if (token === "--channel" && argv[i + 1]) args.channel = argv[++i];
    else if (token === "--max-scrolls" && argv[i + 1]) args.maxScrolls = Number(argv[++i]);
  }
  return args;
}

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  return ["true", "1", "yes", "on"].includes(String(val).trim().toLowerCase());
}

export function loadConfig(rootDir = process.cwd(), argv = process.argv.slice(2)) {
  loadEnvFile(path.join(rootDir, ".env"));
  const cli = parseCliArgs(argv);

  const friendsFile = path.resolve(rootDir, process.env.FRIENDS_FILE || "friends.txt");
  const singleUser = cli.user || normalizeUsername(process.env.TARGET_USER);
  let targets = [];
  if (singleUser) {
    targets = [singleUser];
  } else if (process.env.FRIENDS_LIST && process.env.FRIENDS_LIST.trim()) {
    const seen = new Set();
    for (const part of process.env.FRIENDS_LIST.split(/[,\n]/)) {
      const uname = normalizeUsername(part);
      if (uname && !seen.has(uname)) {
        seen.add(uname);
        targets.push(uname);
      }
    }
  } else if (fs.existsSync(friendsFile)) {
    targets = parseFriendsText(fs.readFileSync(friendsFile, "utf8"));
  }

  const rawMessages = process.env.MESSAGE || "🔥";
  const messagePool = rawMessages
    .split("|")
    .map((m) => m.trim())
    .filter(Boolean);

  const delayMin = Math.max(1, Number(process.env.DELAY_MIN || 4));
  const delayMax = Math.max(delayMin, Number(process.env.DELAY_MAX || 10));

  return {
    rootDir,
    mode: cli.mode,
    isSingleTarget: Boolean(singleUser),
    dryRun: cli.dryRun ?? parseBool(process.env.DRY_RUN, false),
    force: cli.force || parseBool(process.env.FORCE_SEND, false),
    scanAll: cli.all,
    headless: cli.mode === "login" ? false : (cli.headless ?? parseBool(process.env.HEADLESS, true)),
    chromeChannel: cli.channel ?? (process.env.CHROME_CHANNEL || "").trim(),
    persistentProfileDir: (process.env.PERSISTENT_PROFILE_DIR || "").trim()
      ? path.resolve(rootDir, process.env.PERSISTENT_PROFILE_DIR.trim())
      : null,
    cookiesFile: path.resolve(rootDir, process.env.COOKIES_FILE || "cookies.json"),
    encryptedCookiesFile: path.resolve(
      rootDir,
      process.env.ENCRYPTED_COOKIES_FILE || ".session-cache/cookies.enc"
    ),
    encryptedProfileFile: path.resolve(
      rootDir,
      process.env.ENCRYPTED_PROFILE_FILE || ".session-cache/profile.enc"
    ),
    sessionCacheKey: (process.env.SESSION_CACHE_KEY || process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    qrTimeoutMs: Math.max(30, Number(process.env.QR_TIMEOUT_SECONDS || 240)) * 1000,
    otpRelayUrl: (process.env.OTP_RELAY_URL || "https://tiktok-streak-tele-bot.akari310.workers.dev")
      .trim()
      .replace(/\/+$/, ""),
    otpTimeoutMs: Math.max(60, Number(process.env.OTP_TIMEOUT_SECONDS || 180)) * 1000,
    friendsFile,
    statusFile: path.resolve(rootDir, process.env.STATUS_FILE || "docs/status.json"),
    artifactsDir: path.resolve(rootDir, "artifacts"),
    targets,
    messagePool: messagePool.length ? messagePool : ["🔥"],
    delayMin,
    delayMax,
    typingDelayMs: Math.max(10, Number(process.env.TYPING_DELAY_MS || 65)),
    maxScrolls: Math.max(1, cli.maxScrolls || Number(process.env.MAX_SCROLLS || 8)),
    maxRunMs: Math.max(30, Number(process.env.MAX_RUN_SECONDS || 300)) * 1000,
    timezone: process.env.TIMEZONE || "Asia/Ho_Chi_Minh",
    language: process.env.LANGUAGE || "vi",
    maskUsernames: parseBool(process.env.MASK_USERNAMES, false),
    notify: {
      discordWebhookUrl: (process.env.DISCORD_WEBHOOK_URL || "").trim(),
      telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || "").trim(),
      telegramChatId: (process.env.TELEGRAM_CHAT_ID || "").trim(),
      on: (process.env.NOTIFY_ON || "always").trim().toLowerCase(),
    },
    credentials: {
      cookiesJson: (process.env.TIKTOK_COOKIES_JSON || "").trim(),
      sessionId: (process.env.TIKTOK_SESSION_ID || "").trim(),
      cookieRaw: (process.env.TIKTOK_COOKIE_RAW || "").trim(),
      tiktokPassword: (process.env.TIKTOK_PASSWORD || "").trim(),
    },
  };
}

export function pickRandomMessage(pool) {
  return pool[Math.floor(Math.random() * pool.length)] || "🔥";
}

export function randomDelayMs(minSec, maxSec) {
  const sec = minSec + Math.random() * (maxSec - minSec);
  return Math.round(sec * 1000);
}

/**
 * Parse 1-based picker selection input like "1,3,5-7" or "all" into 0-based indices.
 */
export function parseSelectionIndices(input, total) {
  const raw = String(input || "").trim().toLowerCase();
  if (!raw) return [];
  if (raw === "all" || raw === "*") {
    return Array.from({ length: total }, (_, i) => i);
  }

  const picked = new Set();
  for (const part of raw.split(/[,\s]+/)) {
    if (!part) continue;
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const start = Math.max(1, Number(range[1]));
      const end = Math.min(total, Number(range[2]));
      for (let n = start; n <= end; n++) picked.add(n - 1);
      continue;
    }
    const num = Number(part);
    if (Number.isInteger(num) && num >= 1 && num <= total) {
      picked.add(num - 1);
    }
  }
  return Array.from(picked).sort((a, b) => a - b);
}
