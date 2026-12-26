import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { chromium } from "playwright";
import {
  loadAllCookies,
  saveCookiesToFile,
  saveEncryptedCookies,
  saveEncryptedProfileDir,
} from "./cookies.js";
import { maskUsername } from "./history.js";
import { sendTelegram } from "./notify.js";
import {
  normalizeUsername,
  parseSelectionIndices,
  pickRandomMessage,
  randomDelayMs,
} from "./config.js";

const STEALTH_INIT_SCRIPT = () => {
  Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  if (!window.chrome) {
    window.chrome = { runtime: {}, loadTimes: () => {}, csi: () => {}, app: {} };
  }
};

const CONVERSATION_SELECTORS = [
  '[data-e2e="dm-new-conversation-nickname"]',
  '[class*="PInfoNickname"]',
  '[data-e2e="conversation-item"]',
  '[data-e2e="chat-list-item"]',
  '[data-e2e="chat-item"]',
  'div[class*="DivItemWrapper"]',
  'ul[class*="chat"] > li',
];

const INPUT_SELECTORS = [
  'div.public-DraftEditor-content[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  '[data-e2e="chat-input"] [contenteditable="true"]',
  'div[contenteditable="true"]',
];

const CAPTCHA_SELECTORS = [
  "#captcha-verify-image",
  '[class*="captcha_verify"]',
  'iframe[src*="captcha"]',
  '[data-e2e="captcha"]',
];

/** Keeps multi-line Playwright interception details instead of only the generic timeout header. */
function formatErrorSummary(err, maxLines = 4) {
  return String(err?.message || err || "Unknown error")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .join(" | ");
}

export async function openBrowserSession(config, { injectCookies = true, cookiesOverride = null } = {}) {
  const launchOpts = {
    headless: config.headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-notifications",
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ],
  };
  if (config.chromeChannel) {
    launchOpts.channel = config.chromeChannel;
  }

  const contextOpts = {
    viewport: { width: 1280, height: 800 },
    locale: config.language === "vi" ? "vi-VN" : "en-US",
    timezoneId: config.timezone,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36",
  };

  let browser = null;
  let context = null;

  if (config.persistentProfileDir) {
    fs.mkdirSync(config.persistentProfileDir, { recursive: true });
    context = await chromium.launchPersistentContext(config.persistentProfileDir, {
      ...launchOpts,
      ...contextOpts,
    });
  } else {
    browser = await chromium.launch(launchOpts);
    context = await browser.newContext(contextOpts);
  }

  await context.addInitScript(STEALTH_INIT_SCRIPT);

  if (injectCookies) {
    const cookies = Array.isArray(cookiesOverride)
      ? cookiesOverride
      : loadAllCookies({
          cookiesJson: config.credentials.cookiesJson,
          sessionId: config.credentials.sessionId,
          cookieRaw: config.credentials.cookieRaw,
          cookiesFile: config.cookiesFile,
        });
    if (cookies.length > 0) {
      await context.addCookies(cookies);
    }
  }

  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(12000);

  return {
    context,
    page,
    async close() {
      const cleanup = (async () => {
        await context.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      })();
      await Promise.race([
        cleanup,
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    },
  };
}

async function saveFailureScreenshot(page, artifactsDir, name) {
  try {
    fs.mkdirSync(artifactsDir, { recursive: true });
    const file = path.join(artifactsDir, `${name}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return null;
  }
}

async function hasCaptcha(page) {
  for (const sel of CAPTCHA_SELECTORS) {
    const count = await page.locator(sel).count().catch(() => 0);
    if (count > 0) {
      const visible = await page.locator(sel).first().isVisible().catch(() => false);
      if (visible) return true;
    }
  }
  return false;
}

async function detectAccountRiskModal(page) {
  return page
    .evaluate(() => {
      const dialogs = document.querySelectorAll('div.TUXModal-overlay, div[class*="TUXModal"], div[role="dialog"]');
      for (const el of dialogs) {
        const text = (el.innerText || "").trim();
        if (!text) continue;
        if (/gặp rủi ro|account.*risk|đổi mật khẩu|change password|bảo mật tài khoản/i.test(text)) {
          return text.replace(/\s+/g, " ").slice(0, 180);
        }
      }
      return null;
    })
    .catch(() => null);
}

const SLEEP_DISMISS_LABELS = [
  "Quay lại ngay bây giờ",
  "Return now",
  "Come back now",
  "Go back now",
  "Nhắc lại sau",
  "Remind me later",
];

const SAFE_MODAL_DISMISS_SELECTOR = [
  'button:has-text("Not now")',
  'button:has-text("Để sau")',
  'button:has-text("Close")',
  'button[aria-label="Close"]',
].join(", ");

async function dismissModals(root) {
  try {
    const page = typeof root.page === "function" ? root.page() : root;
    const scopes = page && page !== root ? [root, page] : [root];

    // TikTok "Giờ ngủ" / Sleep hours modal (safe to dismiss directly)
    const sleepSelector = SLEEP_DISMISS_LABELS.flatMap((label) => [
      `button:has-text("${label}")`,
      `[role="button"]:has-text("${label}")`,
    ]).join(", ");

    for (const scope of scopes) {
      const sleepBtn = scope.locator(sleepSelector).first();
      if ((await sleepBtn.count().catch(() => 0)) > 0 && (await sleepBtn.isVisible().catch(() => false))) {
        await sleepBtn.click({ timeout: 2000 }).catch(() => {});
        await sleepBtn.waitFor({ state: "hidden", timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(300);
        console.log("[INFO] Dismissed TikTok sleep/reminder overlay.");
        return true;
      }
    }

    for (const scope of scopes) {
      const modal = scope.locator('div[class*="_TUXModal-wrapper"], div[class*="ModalContent"], div[role="dialog"]');
      if ((await modal.count().catch(() => 0)) > 0 && (await modal.first().isVisible().catch(() => false))) {
        const modalText = (await modal.first().innerText().catch(() => "")) || "";
        // Never auto-dismiss security/account-risk warnings — handled by detectAccountRiskModal
        if (/gặp rủi ro|account.*risk|đổi mật khẩu|change password|bảo mật tài khoản/i.test(modalText)) {
          return false;
        }
        const dismissBtn = modal.first().locator(SAFE_MODAL_DISMISS_SELECTOR).first();
        if ((await dismissBtn.count().catch(() => 0)) > 0) {
          await dismissBtn.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(400);
          return true;
        } else {
          await page.keyboard.press("Escape").catch(() => {});
        }
      }
    }
  } catch {
    // Ignore non-blocking modal dismissal errors
  }
  return false;
}

async function getInboxRoot(page) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const url = frame.url() || "";
    if (url.includes("messages") || url.includes("im")) {
      return frame;
    }
  }
  return page.mainFrame();
}

async function waitForInboxReady(page) {
  const url = `https://www.tiktok.com/messages?lang=${encodeURIComponent(page._lang || "vi")}`;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3500);

  if (page.url().includes("/login")) {
    return { ok: false, reason: "auth_expired" };
  }
  if (await hasCaptcha(page)) {
    return { ok: false, reason: "captcha_blocked" };
  }

  const root = await getInboxRoot(page);
  await dismissModals(root);

  const cookies = await page.context().cookies("https://www.tiktok.com");
  const hasSession = cookies.some((c) => c.name === "sessionid" || c.name === "sessionid_ss");
  if (!hasSession) {
    return { ok: false, reason: "auth_expired" };
  }

  // Wait up to 8s for real conversation rows to hydrate (avoid exiting on single skeleton node)
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    for (const sel of CONVERSATION_SELECTORS) {
      const count = await root.locator(sel).count().catch(() => 0);
      if (count >= 2) {
        await page.waitForTimeout(800);
        return { ok: true, root };
      }
    }
    await page.waitForTimeout(400);
  }

  if (page.url().includes("/login")) {
    return { ok: false, reason: "auth_expired" };
  }
  if (await hasCaptcha(page)) {
    return { ok: false, reason: "captcha_blocked" };
  }

  return { ok: true, root };
}

async function getConversationLocator(root) {
  let best = null;
  let bestCount = 0;
  for (const sel of CONVERSATION_SELECTORS) {
    const loc = root.locator(sel);
    const cnt = await loc.count().catch(() => 0);
    if (cnt > bestCount) {
      best = loc;
      bestCount = cnt;
    }
  }
  return best || root.locator(CONVERSATION_SELECTORS[0]);
}

async function extractActiveChatIdentity(root) {
  const info = await root.evaluate(() => {
    const extractFromText = (txt) => {
      const m = String(txt || "").match(/@([a-zA-Z0-9._-]+)/);
      return m ? m[1].toLowerCase() : null;
    };

    const isInsideSidebarOrNav = (el) =>
      Boolean(
        el.closest(
          'nav, [class*="ChatList"], [class*="chat-list"], [data-e2e="chat-list"], [data-e2e="conversation-list"], [data-e2e*="dm-new-conversation"], [data-e2e="nav-profile"], [class*="SideNav"]'
        )
      );

    const maxHeaderY = Math.min(115, window.innerHeight * 0.18);

    const isRightHeaderVisible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= window.innerWidth * 0.3 && r.top >= 0 && r.bottom <= maxHeaderY;
    };

    const readLinkHandle = (link) => {
      const fromText = extractFromText(link.textContent);
      if (fromText) return fromText;
      const href = link.getAttribute("href") || "";
      if (!href.includes("/video/") && !href.includes("/photo/")) {
        const m = href.match(/\/@([a-zA-Z0-9._-]+)(?:[?#/]|$)/);
        if (m && !/^\d+$/.test(m[1])) return m[1].toLowerCase();
      }
      return null;
    };

    const cleanHeaderTitle = (raw) => {
      const lines = String(raw || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const line of lines) {
        if (line.startsWith("@")) continue;
        if (/^\d+\s*(thành viên|members?)$/i.test(line)) continue;
        if (/^(hoạt động|active|đang hoạt động|tin nhắn|messages)$/i.test(line)) continue;
        return line;
      }
      return null;
    };

    const readHeaderNicknameByGeometry = () => {
      const headerLeaves = [];
      for (const el of document.querySelectorAll("h1, h2, h3, h4, p, span, strong, a, div")) {
        const hasNonSvgChild = Array.from(el.children).some((c) => c.tagName.toLowerCase() !== "svg");
        if (hasNonSvgChild) continue;
        if (isInsideSidebarOrNav(el)) continue;
        if (el.closest('[data-e2e*="avatar"], [shape="circle"], input, textarea, [aria-label="dm_more"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.left < window.innerWidth * 0.3 || r.left > window.innerWidth * 0.8 || r.top < 0 || r.bottom > maxHeaderY) {
          continue;
        }
        const title = cleanHeaderTitle(el.textContent);
        if (!title || title.length > 80) continue;
        headerLeaves.push({ top: r.top, left: r.left, title });
      }
      if (headerLeaves.length === 0) return null;
      headerLeaves.sort((a, b) => a.top - b.top || a.left - b.left);
      return headerLeaves[0].title;
    };

    const chatHeaders = document.querySelectorAll(
      '[class*="DivChatHeader"], [data-e2e="chat-header"], [data-e2e*="dm-chat-header"], [data-e2e*="room-header"], div[class*="ChatRoomHeader"], div[class*="ConversationHeader"]'
    );
    for (const chatHeader of chatHeaders) {
      const uidEl = chatHeader.querySelector('[class*="PUniqueId"]');
      const nickEl = chatHeader.querySelector(
        '[class*="PNickname"], [class*="GroupName"], [class*="HeaderTitle"], h1, h2, h3'
      );
      let username = uidEl ? extractFromText(uidEl.textContent) : null;
      if (!username) {
        for (const link of chatHeader.querySelectorAll('a[href*="/@"]')) {
          username = readLinkHandle(link);
          if (username) break;
        }
      }
      if (!username) username = extractFromText(chatHeader.textContent);
      const nickname =
        (nickEl ? (nickEl.textContent || "").trim() : "") ||
        cleanHeaderTitle(chatHeader.innerText) ||
        null;
      if (username || nickname) {
        return { username, nickname };
      }
    }

    // Collect both @handle (strictly inside top header bar, never message bubbles) and header title.
    let username = null;
    for (const link of document.querySelectorAll('a[href*="/@"]')) {
      if (isInsideSidebarOrNav(link) || !isRightHeaderVisible(link)) continue;
      const h = readLinkHandle(link);
      if (h) {
        username = h;
        break;
      }
    }

    let nickname = null;
    for (const el of document.querySelectorAll('header, [class*="Header"], [data-e2e*="header"]')) {
      if (isInsideSidebarOrNav(el) || !isRightHeaderVisible(el)) continue;
      const titleEl = el.querySelector('[class*="Nickname"], [class*="Title"], h1, h2, h3, span, p');
      const title = cleanHeaderTitle(titleEl?.textContent || el.innerText);
      if (title) {
        nickname = title;
        break;
      }
    }

    if (!nickname) {
      nickname = readHeaderNicknameByGeometry();
    }

    if (username || nickname) {
      return { username, nickname };
    }
    return { username: null, nickname: null };
  });

  return {
    username: info?.username ? normalizeUsername(info.username) : null,
    nickname: info?.nickname ? normalizeUsername(info.nickname) : null,
  };
}

async function waitForActiveChatIdentity(root, prevKey = null) {
  for (let i = 0; i < 6; i++) {
    const id = await extractActiveChatIdentity(root);
    const key = id.username || id.nickname;
    if (key && key !== prevKey) return id;
    await root.waitForTimeout(150);
  }
  return extractActiveChatIdentity(root);
}

async function findChatInput(root, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of INPUT_SELECTORS) {
      const loc = root.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        return loc;
      }
    }
    await root.waitForTimeout(200);
  }
  return null;
}

async function describeInputOverlay(inputLoc) {
  return inputLoc
    .evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit) return { hasHit: false, insideComposer: false, desc: "none" };
      const composer = el.closest('[class*="DraftEditor"], [data-e2e="chat-input"]') || el;
      const insideComposer = hit === el || el.contains(hit) || composer.contains(hit);
      const cls = typeof hit.className === "string" ? hit.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
      const desc = `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${cls ? `.${cls}` : ""}`;
      return { hasHit: true, insideComposer, desc };
    })
    .catch(() => ({ hasHit: false, insideComposer: false, desc: "unknown" }));
}

async function focusChatInput(page, root, inputLoc) {
  try {
    await inputLoc.click({ timeout: 3000 });
    return;
  } catch (clickErr) {
    const reason = formatErrorSummary(clickErr);
    const overlay = await describeInputOverlay(inputLoc);
    console.warn(
      `[WARN] Chat input click blocked (overlay=${overlay.desc}, inside=${overlay.insideComposer}): ${reason}`
    );

    await dismissModals(root);
    try {
      await inputLoc.click({ timeout: 2000 });
      return;
    } catch {
      // Retry via DOM focus only when no external modal/overlay sits over the composer.
    }

    if (overlay.hasHit && !overlay.insideComposer) {
      throw new Error(`Chat input covered by ${overlay.desc}: ${reason}`);
    }

    await inputLoc
      .evaluate((el) => {
        el.scrollIntoView({ block: "center", inline: "nearest" });
        el.focus();
      })
      .catch(() => {});
    await inputLoc.focus().catch(() => {});

    const isFocused = await inputLoc
      .evaluate((el) => document.activeElement === el || el.contains(document.activeElement))
      .catch(() => false);
    if (!isFocused) {
      throw new Error(`Chat input cannot be focused (overlay=${overlay.desc}): ${reason}`);
    }
  }
}

async function enterTextIntoChatInput(page, inputLoc, text) {
  const readText = async () => (await inputLoc.innerText().catch(() => "")).trim();
  const beforeLen = (await readText()).length;
  const didEnter = (val) => val.length > 0 && (val.includes(text) || val.length > beforeLen);

  for (const ch of text) {
    if (ch.codePointAt(0) > 0xffff) {
      await page.keyboard.insertText(ch);
    } else {
      await page.keyboard.type(ch, { delay: 40 });
    }
  }
  await page.waitForTimeout(250);
  if (didEnter(await readText())) return;

  await inputLoc.focus().catch(() => {});
  await inputLoc.pressSequentially(text, { delay: 30 }).catch(() => {});
  await page.waitForTimeout(250);
  if (didEnter(await readText())) return;

  await inputLoc
    .evaluate((el, val) => {
      el.focus();
      document.execCommand("insertText", false, val);
    }, text)
    .catch(() => {});
  await page.waitForTimeout(250);
  if (!didEnter(await readText())) {
    throw new Error("Typed message did not appear in chat input box before submit");
  }
}

async function typeAndSendMessage(page, root, inputLoc, text, typingDelayMs) {
  await focusChatInput(page, root, inputLoc);
  await page.waitForTimeout(Math.max(150, Math.min(300, typingDelayMs * 3)));
  await enterTextIntoChatInput(page, inputLoc, text);

  await page.waitForTimeout(350);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1000);

  const isCleared = async () => {
    const remaining = await inputLoc.innerText().catch(() => "");
    return !remaining || remaining.trim() === "";
  };

  if (!(await isCleared())) {
    await page.keyboard.press("Control+Enter").catch(() => {});
    await page.waitForTimeout(1000);
  }

  if (!(await isCleared())) {
    const sendBtn = root
      .locator('[data-e2e="chat-send-btn"], button[class*="send"]')
      .first();
    if ((await sendBtn.count().catch(() => 0)) > 0 && (await sendBtn.isVisible().catch(() => false))) {
      await sendBtn.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(1000);
    }
  }

  if (!(await isCleared())) {
    throw new Error("Message remained in input box after Enter, Ctrl+Enter, and Send button");
  }

  const sendFailedIcon = root
    .locator('[data-e2e="send-fail"], [aria-label*="Resend"], [aria-label*="Gửi lại"]')
    .last();
  if ((await sendFailedIcon.count().catch(() => 0)) > 0 && (await sendFailedIcon.isVisible().catch(() => false))) {
    throw new Error("TikTok showed send-failed indicator after submitting message");
  }
}

async function clickConversationSafely(page, root, item) {
  // Only scroll the item into view when it sits outside the sidebar viewport to limit virtual-list recycling.
  await item
    .evaluate(
      (el) => {
        const r = el.getBoundingClientRect();
        if (r.top < 0 || r.bottom > window.innerHeight) {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      },
      undefined,
      { timeout: 1500 }
    )
    .catch(() => {});
  try {
    await item.click({ timeout: 2000 });
  } catch {
    // Native DOM click does not depend on Playwright's viewport actionability checks.
    await item.evaluate((el) => el.click(), undefined, { timeout: 1500 });
  }
  await page.waitForTimeout(450);

  // Close Story modal if an avatar ring was triggered accidentally
  const storyClose = page
    .locator('[data-e2e="story-close"], div[class*="StoryModal"] button[aria-label="Close"]')
    .first();
  if ((await storyClose.count().catch(() => 0)) > 0 && (await storyClose.isVisible().catch(() => false))) {
    await storyClose.click({ timeout: 2000 }).catch(() => page.keyboard.press("Escape"));
    await page.waitForTimeout(400);
    await dismissModals(root);
  }
}

async function scrollSidebar(root) {
  await root.evaluate(() => {
    const nick = document.querySelector('[data-e2e="dm-new-conversation-nickname"], [class*="PInfoNickname"]');
    let cur = nick?.parentElement;
    while (cur && cur !== document.body) {
      if (cur.scrollHeight > cur.clientHeight + 20) {
        cur.scrollTop += 500;
        return;
      }
      cur = cur.parentElement;
    }

    const candidates = document.querySelectorAll(
      'div[class*="ChatList"], div[class*="chat-list"], ul[class*="chat"], div[role="list"]'
    );
    let scrolled = false;
    candidates.forEach((el) => {
      if (el.scrollHeight > el.clientHeight) {
        el.scrollTop += 500;
        scrolled = true;
      }
    });
    if (!scrolled) window.scrollBy(0, 500);
  });
}

async function isConversationVisible(item) {
  return item.isVisible().catch(() => false);
}

function normNick(value) {
  return String(value || "")
    .replace(/[\u2066-\u2069\u200e\u200f]/g, "")
    .trim()
    .toLowerCase();
}

async function readConversationNicks(convLoc) {
  const raw = await convLoc
    .evaluateAll((els) =>
      els.map((el) => {
        const txt = (el.innerText || el.textContent || "").trim();
        if (txt) return txt;
        return Array.from(el.querySelectorAll("img[alt]"))
          .map((img) => img.alt)
          .join("")
          .trim();
      })
    )
    .catch(() => []);
  return raw.map(normNick);
}

async function waitForChatIdentity(root, expectedNick, prevKey, isDup) {
  let last = { username: null, nickname: null };
  for (let i = 0; i < 16; i++) {
    last = await extractActiveChatIdentity(root);
    const key = last.username || last.nickname;
    const nickOk = !expectedNick || (last.nickname && normNick(last.nickname) === expectedNick);
    if (key && nickOk && (!isDup || key !== prevKey)) {
      return { ...last, matched: true };
    }
    await root.waitForTimeout(150);
  }
  return { ...last, matched: false };
}

export async function runSendStreaks(config, targetsToSend, history, { cookiesOverride = null } = {}) {
  const results = [];
  const pending = new Set(targetsToSend.map(normalizeUsername));
  const trace = process.env.TRACE === "1";
  const labelOf = (name) => (config.maskUsernames ? maskUsername(name) : name);

  const session = await openBrowserSession(config, { injectCookies: true, cookiesOverride });
  try {
    session.page._lang = config.language;
    const ready = await waitForInboxReady(session.page);
    if (!ready.ok) {
      const screenshot = await saveFailureScreenshot(session.page, config.artifactsDir, ready.reason);
      return {
        outcome: ready.reason,
        error: `TikTok session blocked or expired (${ready.reason})${screenshot ? ` — screenshot: ${screenshot}` : ""}`,
        screenshotPath: screenshot,
        results,
      };
    }

    const root = ready.root;
    const identified = new Map(); // normalized sidebar nickname -> resolved chat key
    const attempts = new Map();
    const lastTargetErrors = new Map();
    const deadline = Date.now() + config.maxRunMs;
    let prevKey = null;
    let scrolls = 0;
    let idlePasses = 0;
    let resyncCount = 0;
    let firstErrorShot = null;
    let firstErrorDetail = null;

    while (pending.size > 0 && Date.now() < deadline) {
      const convLoc = await getConversationLocator(root);
      const nicks = await readConversationNicks(convLoc);
      const dupCount = new Map();
      for (const n of nicks) if (n) dupCount.set(n, (dupCount.get(n) || 0) + 1);

      console.log(
        `[INBOX] ${nicks.length} items, ${pending.size} targets remaining (scroll ${scrolls}/${config.maxScrolls})`
      );

      const scanOrder = [];
      for (let i = 0; i < nicks.length; i++) {
        if (nicks[i] && pending.has(nicks[i])) scanOrder.push(i);
      }
      for (let i = 0; i < nicks.length; i++) {
        if (!nicks[i] || !pending.has(nicks[i])) scanOrder.push(i);
      }

      let acted = false;
      let clickedAny = false;
      let virtualShifted = false;

      for (const idx of scanOrder) {
        if (pending.size === 0) break;
        const nick = nicks[idx];
        if (!nick) continue;

        const isDup = dupCount.get(nick) > 1;
        if (!isDup && identified.has(nick)) continue; // already resolved, not a pending target

        const attemptKey = isDup ? `${nick}@${idx}` : nick;
        const tries = attempts.get(attemptKey) || 0;
        if (tries >= 2) continue;

        // Re-check live DOM before clicking: virtualized lists can recycle earlier indices mid-pass.
        const liveNicks = await readConversationNicks(convLoc);
        let clickIdx = idx;
        if (idx >= liveNicks.length || liveNicks[idx] !== nick) {
          const relocated = !isDup ? liveNicks.indexOf(nick) : -1;
          if (relocated === -1) {
            virtualShifted = true;
            break;
          }
          clickIdx = relocated;
        }

        attempts.set(attemptKey, tries + 1);
        clickedAny = true;
        let currentMatchedTarget = null;
        try {
          await clickConversationSafely(session.page, root, convLoc.nth(clickIdx));

          const identity = await waitForChatIdentity(root, nick, prevKey, isDup);
          const key = identity.username || identity.nickname;
          if (trace) {
            console.log(`[TRACE] #${idx} ${labelOf(nick)} -> ${key ? labelOf(key) : "?"} matched=${identity.matched}`);
          }
          if (!key) {
            if (pending.has(nick)) {
              console.warn(`[WARN] Empty header identity after opening #${idx} (${labelOf(nick)})`);
            }
            continue;
          }
          if (!identity.matched && key === prevKey) continue; // stale header, retry later
          prevKey = key;
          if (identity.matched && !isDup) identified.set(nick, key);

          const matchedTarget =
            (identity.username && pending.has(identity.username) && identity.username) ||
            (identity.nickname && pending.has(identity.nickname) && identity.nickname) ||
            null;
          if (!matchedTarget) continue;
          currentMatchedTarget = matchedTarget;

          if (await hasCaptcha(session.page)) {
            const shot = await saveFailureScreenshot(session.page, config.artifactsDir, "captcha");
            return {
              outcome: "captcha_blocked",
              error: `CAPTCHA triggered during chat open${shot ? ` — screenshot: ${shot}` : ""}`,
              screenshotPath: shot,
              results,
            };
          }

          const inputLoc = await findChatInput(root);
          if (!inputLoc) {
            const msgErr = "Chat input box not found (cannot message or restricted)";
            history.recordFriendResult(matchedTarget, "failed", msgErr);
            results.push({ username: matchedTarget, status: "failed", error: msgErr });
            pending.delete(matchedTarget);
            acted = true;
            break;
          }

          const message = pickRandomMessage(config.messagePool);
          if (config.dryRun) {
            console.log(`[DRY-RUN] Would send to ${labelOf(matchedTarget)}: ${message}`);
            results.push({ username: matchedTarget, status: "dry_run" });
            pending.delete(matchedTarget);
            acted = true;
            break;
          }

          await typeAndSendMessage(session.page, root, inputLoc, message, config.typingDelayMs);
          history.recordFriendResult(matchedTarget, "sent", null);
          results.push({ username: matchedTarget, status: "sent" });
          pending.delete(matchedTarget);
          if (!isDup) identified.set(nick, key);
          console.log(`[SENT] ${labelOf(matchedTarget)} <- ${message}`);
          acted = true;

          if (pending.size > 0) {
            const waitMs = randomDelayMs(config.delayMin, config.delayMax);
            console.log(`[WAIT] ${(waitMs / 1000).toFixed(1)}s before next target...`);
            await session.page.waitForTimeout(waitMs);
          }
          break; // inbox reorders after a send: re-read the list from the top
        } catch (err) {
          const detail = formatErrorSummary(err);
          console.warn(`[WARN] Error processing conversation #${idx}: ${detail}`);
          if (currentMatchedTarget) {
            lastTargetErrors.set(currentMatchedTarget, detail);
          }
          if (await hasCaptcha(session.page)) {
            const shot = await saveFailureScreenshot(session.page, config.artifactsDir, "captcha");
            return {
              outcome: "captcha_blocked",
              error: `CAPTCHA triggered during conversation processing${shot ? ` — screenshot: ${shot}` : ""}`,
              screenshotPath: shot,
              results,
            };
          }
          const riskText = await detectAccountRiskModal(session.page);
          if (riskText) {
            const shot = await saveFailureScreenshot(session.page, config.artifactsDir, "account_risk");
            for (const rest of pending) {
              if (!config.dryRun) {
                history.recordFriendResult(rest, "failed", "TikTok account risk warning");
              }
              results.push({ username: rest, status: "failed", error: "TikTok account risk warning" });
            }
            return {
              outcome: "account_risk",
              error: `TikTok security warning (${riskText})`,
              screenshotPath: shot,
              results,
            };
          }
          if (!firstErrorDetail) firstErrorDetail = detail;
          if (!firstErrorShot) {
            firstErrorShot = await saveFailureScreenshot(session.page, config.artifactsDir, "conv_error");
          }
        }
      }

      if (pending.size === 0) break;
      if (acted) {
        idlePasses = 0;
        resyncCount = 0;
        continue;
      }

      if (virtualShifted && resyncCount < 2) {
        resyncCount += 1;
        continue;
      }

      idlePasses = clickedAny ? 0 : idlePasses + 1;
      if (idlePasses >= 2 || scrolls >= config.maxScrolls) break;

      resyncCount = 0;
      scrolls += 1;
      await scrollSidebar(root);
      await session.page.waitForTimeout(1200);
    }

    for (const missing of pending) {
      const recordedErr = lastTargetErrors.get(missing);
      if (recordedErr) {
        if (!config.dryRun) {
          history.recordFriendResult(missing, "failed", recordedErr);
        }
        results.push({ username: missing, status: "failed", error: recordedErr });
        console.warn(`[FAIL] ${labelOf(missing)}: ${recordedErr}`);
      } else {
        if (!config.dryRun) {
          history.recordFriendResult(missing, "not_found", "Conversation not found in inbox");
        }
        results.push({ username: missing, status: "not_found", error: "Not found in inbox" });
        console.warn(`[MISS] ${labelOf(missing)} not found after ${scrolls} scroll rounds.`);
      }
    }

    const hasFailures = results.some((r) => r.status === "failed" || r.status === "not_found");
    let partialShot = null;
    let refreshedCookies = null;
    if (hasFailures) {
      partialShot = firstErrorShot || (await saveFailureScreenshot(session.page, config.artifactsDir, "partial"));
    } else if (!config.dryRun) {
      refreshedCookies = await session.context.cookies("https://www.tiktok.com").catch(() => null);
    }
    return {
      outcome: hasFailures ? "partial" : "ok",
      error: hasFailures ? firstErrorDetail : null,
      screenshotPath: partialShot,
      refreshedCookies,
      results,
    };
  } finally {
    await session.close();
  }

  if (qrSuccess && config.persistentProfileDir && config.sessionCacheKey && process.env.SKIP_ENCRYPTED_CACHE !== "1") {
    if (saveEncryptedProfileDir(config.persistentProfileDir, config.encryptedProfileFile, config.sessionCacheKey)) {
      console.log(`[QR-LOGIN] Saved encrypted browser profile to ${config.encryptedProfileFile}`);
    }
  }
  return qrSuccess;
}

export async function runPickFriends(config) {
  const chats = [];
  const seenKeys = new Set();
  const seenItems = new Set();

  const session = await openBrowserSession(config, { injectCookies: true });
  try {
    session.page._lang = config.language;
    const ready = await waitForInboxReady(session.page);
    if (!ready.ok) {
      throw new Error(`Cannot open inbox: ${ready.reason}`);
    }

    const root = ready.root;
    let emptyRounds = 0;
    let prevKey = null;
    const maxPickScrolls = Math.min(config.maxScrolls, 4);

    for (let round = 0; round <= maxPickScrolls; round++) {
      const convLoc = await getConversationLocator(root);
      const count = await convLoc.count().catch(() => 0);
      if (round === 0) {
        console.log(`[PICK] Thấy ${count} dòng trong hộp thư, đang đọc...`);
      }

      const beforeCount = seenItems.size;
      for (let idx = 0; idx < count; idx++) {
        const item = convLoc.nth(idx);
        try {
          if (!(await isConversationVisible(item))) continue;
          const itemText = (await item.innerText({ timeout: 1000 }).catch(() => "")).trim();
          const sidebarNick = (itemText.split("\n")[0] || "").trim();

          const itemKey = `${idx}:${sidebarNick}`;
          if (seenItems.has(itemKey)) continue;
          seenItems.add(itemKey);

          await clickConversationSafely(session.page, root, item);
          const identity = await waitForActiveChatIdentity(root, prevKey);
          const targetId = identity.username || identity.nickname;
          if (targetId) prevKey = targetId;

          if (!targetId || seenKeys.has(targetId)) continue;
          seenKeys.add(targetId);

          const isGroup = !identity.username && Boolean(identity.nickname);
          chats.push({ username: targetId, nickname: sidebarNick, isGroup });
          console.log(
            `  [${chats.length}] ${isGroup ? `[nhóm] ${targetId}` : `@${targetId}`}${sidebarNick && sidebarNick.toLowerCase() !== targetId ? ` (${sidebarNick})` : ""}`
          );
        } catch {
          continue;
        }
      }

      if (seenItems.size === beforeCount) {
        emptyRounds += 1;
        if (emptyRounds >= 2) break;
      } else {
        emptyRounds = 0;
      }

      if (round < maxPickScrolls) {
        await scrollSidebar(root);
        await session.page.waitForTimeout(1000);
      }
    }
  } finally {
    await session.close();
  }

  if (chats.length === 0) {
    console.warn("[PICK] Không đọc được cuộc trò chuyện nào. Bạn có thể tự ghi username vào friends.txt.");
    return [];
  }

  let selectedIndices;
  if (config.scanAll) {
    selectedIndices = chats.map((_, i) => i);
  } else {
    console.log("\n=== CHỌN NGƯỜI / NHÓM GIỮ CHUỖI ===");
    chats.forEach((c, i) => {
      const label = c.isGroup ? `[nhóm] ${c.username}` : `@${c.username}`;
      console.log(`  ${i + 1}. ${label}${c.nickname && c.nickname.toLowerCase() !== c.username ? ` (${c.nickname})` : ""}`);
    });

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(
        "\nNhập số thứ tự những người muốn giữ chuỗi (vd: 1,3,5 hoặc 1-4 hoặc 'all', Enter để hủy): "
      );
      selectedIndices = parseSelectionIndices(answer, chats.length);
    } finally {
      rl.close();
    }
  }

  if (selectedIndices.length === 0) {
    console.log("[PICK] Không chọn mục nào, giữ nguyên friends.txt.");
    return [];
  }

  const chosen = selectedIndices.map((i) => chats[i].username);
  const lines = [
    "# Danh sách username bạn bè giữ chuỗi (chọn thủ công qua --pick)",
    "# Mỗi dòng 1 username",
    "",
    ...chosen,
    "",
  ];
  fs.writeFileSync(config.friendsFile, lines.join("\n"), "utf8");
  console.log(`[DONE] Đã lưu ${chosen.length} người vào ${config.friendsFile}`);
  console.log(`[TIP] Nếu dùng GitHub Secret FRIENDS_LIST: ${chosen.join(",")}`);
  return chosen;
}

export async function runInteractiveLogin(config) {
  const session = await openBrowserSession(config, { injectCookies: false });
  try {
    console.log("[LOGIN] Opening TikTok login page. Please sign in within 5 minutes...");
    await session.page.goto("https://www.tiktok.com/login", { waitUntil: "domcontentloaded" });

    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      const cookies = await session.context.cookies("https://www.tiktok.com");
      const loggedIn =
        cookies.some((c) => c.name === "sessionid" || c.name === "sessionid_ss") &&
        !session.page.url().includes("/login");
      if (loggedIn) {
        await session.page.waitForTimeout(2000);
        const allCookies = await session.context.cookies("https://www.tiktok.com");
        saveCookiesToFile(allCookies, config.cookiesFile);
        console.log(`[LOGIN] Saved ${allCookies.length} cookies to ${config.cookiesFile}`);
        return true;
      }
      await session.page.waitForTimeout(2000);
    }

    throw new Error("Login timed out after 5 minutes.");
  } finally {
    await session.close();
  }

  if (qrSuccess && config.persistentProfileDir && config.sessionCacheKey && process.env.SKIP_ENCRYPTED_CACHE !== "1") {
    if (saveEncryptedProfileDir(config.persistentProfileDir, config.encryptedProfileFile, config.sessionCacheKey)) {
      console.log(`[QR-LOGIN] Saved encrypted browser profile to ${config.encryptedProfileFile}`);
    }
  }
  return qrSuccess;
}

async function waitForQrRender(page) {
  const qrSelectors = [
    '[data-e2e="qr-code"] canvas',
    '[data-e2e="qr-code"] img',
    'div[class*="QRCode"] canvas',
    'div[class*="QRCode"] img',
    "canvas",
  ];
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    for (const sel of qrSelectors) {
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        await page.waitForTimeout(800);
        return;
      }
    }
    await page.waitForTimeout(400);
  }
}

export function deriveOtpRelayToken(botToken) {
  return crypto.createHash("sha256").update(`otp-relay:${String(botToken || "")}`).digest("hex");
}

async function otpRelayRequest(config, method, query = "") {
  if (!config.otpRelayUrl || !config.notify?.telegramBotToken) return null;
  try {
    const res = await fetch(`${config.otpRelayUrl}/otp${query}`, {
      method,
      headers: {
        Authorization: `Bearer ${deriveOtpRelayToken(config.notify.telegramBotToken)}`,
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return res.json().catch(() => null);
  } catch {
    return null;
  }
}

async function readSessionCookies(context) {
  const cookies = await context.cookies();
  const tiktokCookies = cookies.filter((c) => (c.domain || "").includes("tiktok.com"));
  const hasSession = tiktokCookies.some(
    (c) => (c.name === "sessionid" || c.name === "sessionid_ss") && Boolean(c.value)
  );
  return { tiktokCookies, hasSession };
}

async function completeQrLogin(session, config) {
  const { telegramBotToken, telegramChatId } = config.notify;
  await session.page
    .goto(`https://www.tiktok.com/messages?lang=${encodeURIComponent(config.language || "vi")}`, {
      waitUntil: "domcontentloaded",
      timeout: 20000,
    })
    .catch(() => {});
  await session.page.waitForTimeout(2500);
  const { tiktokCookies } = await readSessionCookies(session.context);
  saveCookiesToFile(tiktokCookies, config.cookiesFile);
  if (config.sessionCacheKey && process.env.SKIP_ENCRYPTED_CACHE !== "1") {
    saveEncryptedCookies(tiktokCookies, config.encryptedCookiesFile, config.sessionCacheKey);
  }
  console.log(`[QR-LOGIN] Saved ${tiktokCookies.length} cookies to ${config.cookiesFile}`);
  await sendTelegram(
    telegramBotToken,
    telegramChatId,
    `✅ TikTok QR Login thành công! Đã lưu ${tiktokCookies.length} cookies.`
  );
  return true;
}

async function detectVerifyIdentityPrompt(page) {
  return page
    .evaluate(() => {
      const txt = (document.body?.innerText || "").toLowerCase();
      return /xác minh đó là bạn|verify it's you|verify your identity|phương thức xác minh/.test(txt);
    })
    .catch(() => false);
}

async function waitForVerifyOptions(page, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page
      .evaluate(() => {
        const txt = (document.body?.innerText || "").toLowerCase();
        return /mật khẩu|password|điện thoại|\+84|phone|sms/.test(txt);
      })
      .catch(() => false);
    if (ready) {
      await page.waitForTimeout(500);
      return true;
    }
    await page.waitForTimeout(300);
  }
  return false;
}

async function hasOtpRateLimitError(page) {
  return page
    .evaluate(() => {
      const txt = (document.body?.innerText || "").toLowerCase();
      return /đã đạt số lần thử tối đa|maximum number of attempts|too many attempts|vui lòng thử lại sau|try again later/.test(txt);
    })
    .catch(() => false);
}

async function clickVerifyRow(page, rx) {
  const target = await page
    .evaluate((patternSrc, patternFlags) => {
      const regex = new RegExp(patternSrc, patternFlags);
      let best = null;
      for (const el of document.querySelectorAll("div, button, li, a, span")) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 24 || rect.height > 160) continue;
        const txt = (el.innerText || "").trim();
        if (!txt || !regex.test(txt) || txt.length > 140) continue;
        if (!best || rect.width * rect.height < best.area) {
          best = {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            area: rect.width * rect.height,
            label: txt.replace(/\s+/g, " "),
          };
        }
      }
      return best;
    }, rx.source, rx.flags)
    .catch(() => null);

  let clickedLabel = null;
  if (target) {
    await page.mouse.click(target.x, target.y);
    clickedLabel = target.label;
  } else {
    const loc = page.locator("div, button, li, a").filter({ hasText: rx }).last();
    if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
      clickedLabel = (await loc.innerText().catch(() => "")).replace(/\s+/g, " ").trim() || rx.source;
      await loc.click({ timeout: 2500 }).catch(() => {});
    }
  }

  if (!clickedLabel) return null;
  console.log(`[QR-LOGIN] Clicked verification option: ${clickedLabel}`);
  await page.waitForTimeout(3000);

  const sendCodeBtn = page
    .locator('button:has-text("Gửi mã"), button:has-text("Send code"), button:has-text("Nhận mã")')
    .first();
  if ((await sendCodeBtn.count().catch(() => 0)) > 0 && (await sendCodeBtn.isVisible().catch(() => false))) {
    const disabled = await sendCodeBtn.isDisabled().catch(() => false);
    if (!disabled) {
      await sendCodeBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(2500);
    }
  }
  return clickedLabel;
}

async function clickVerifyChannelOption(page) {
  await waitForVerifyOptions(page);
  const phoneLabel = await clickVerifyRow(page, /điện thoại|\+84|phone|sms/i);
  if (phoneLabel) {
    return { label: phoneLabel, rateLimited: await hasOtpRateLimitError(page) };
  }
  return { label: null, rateLimited: await hasOtpRateLimitError(page) };
}

async function fillOtpAndSubmit(page, code) {
  const inputs = page.locator(
    'input[autocomplete="one-time-code"], input[maxlength="6"], input[inputmode="numeric"], input[placeholder*="mã" i], input[placeholder*="code" i], input[type="tel"], input[type="text"], div[role="dialog"] input'
  );
  const visibleLocs = [];
  const count = await inputs.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const loc = inputs.nth(i);
    if (await loc.isVisible().catch(() => false)) {
      visibleLocs.push(loc);
    }
  }
  if (visibleLocs.length === 0) {
    throw new Error("OTP input box not found on verification screen");
  }

  if (visibleLocs.length >= 4 && visibleLocs.length <= 8) {
    await visibleLocs[0].click({ timeout: 2500 });
    await page.keyboard.type(code, { delay: 80 });
  } else {
    const box = visibleLocs[0];
    await box.click({ timeout: 2500 });
    await box.fill("").catch(() => {});
    await box.pressSequentially(code, { delay: 70 });
  }

  await page.waitForTimeout(1500);
  const submitBtn = page
    .locator(
      'button:has-text("Tiếp theo"), button:has-text("Xác nhận"), button:has-text("Gửi"), button:has-text("Next"), button:has-text("Continue"), button:has-text("Verify"), button[type="submit"]'
    )
    .first();
  if ((await submitBtn.count().catch(() => 0)) > 0 && (await submitBtn.isVisible().catch(() => false))) {
    const disabled = await submitBtn.isDisabled().catch(() => false);
    if (!disabled) {
      await submitBtn.click({ timeout: 2500 }).catch(() => {});
    }
  }
}

async function waitAndSubmitOtpChallenge(session, config) {
  const { telegramBotToken, telegramChatId } = config.notify;
  const chosen = await clickVerifyChannelOption(session.page);
  const challengeStartedAt = Date.now();
  await otpRelayRequest(config, "DELETE");

  const otpShot = await saveFailureScreenshot(session.page, config.artifactsDir, "qr-verify-otp");
  if (!chosen.label) {
    await sendTelegram(
      telegramBotToken,
      telegramChatId,
      "⚠️ Không tự bấm chọn được Email hay Điện thoại trên màn hình xác minh (xem ảnh). Gửi lại /qr để thử lại nhé.",
      otpShot,
      { replyMarkup: QR_REFRESH_REPLY_MARKUP }
    );
    return "no_channel";
  }

  if (chosen.rateLimited) {
    await sendTelegram(
      telegramBotToken,
      telegramChatId,
      "⚠️ TikTok đang báo 'Đã đạt số lần thử tối đa' cho cả Email/SĐT khi log từ máy cloud. Hãy đợi 1–2 tiếng rồi bấm /qr lại (hoặc cập nhật tạm 1 lần cookie từ trình duyệt).",
      otpShot,
      { replyMarkup: QR_REFRESH_REPLY_MARKUP }
    );
    return "rate_limited";
  }

  const channelNote = chosen.label ? ` (${chosen.label})` : "";
  await sendTelegram(
    telegramBotToken,
    telegramChatId,
    `📱 TikTok yêu cầu xác minh SĐT${channelNote}! Nhập mã OTP 6 số gửi về SMS trực tiếp vào chat này (chờ tối đa ${Math.round(config.otpTimeoutMs / 1000)}s, vd: 123456).`,
    otpShot
  );

  const otpDeadline = Date.now() + config.otpTimeoutMs;
  while (Date.now() < otpDeadline) {
    const { hasSession } = await readSessionCookies(session.context);
    if (hasSession) return "ok";

    const relay = await otpRelayRequest(config, "GET", "?consume=1");
    if (relay?.code && (!relay.ts || relay.ts >= challengeStartedAt - 5000)) {
      console.log("[QR-LOGIN] Received OTP code from Telegram relay, filling...");
      await fillOtpAndSubmit(session.page, String(relay.code));

      for (let i = 0; i < 16; i++) {
        await session.page.waitForTimeout(750);
        const state = await readSessionCookies(session.context);
        if (state.hasSession) return "ok";
      }

      const retryShot = await saveFailureScreenshot(session.page, config.artifactsDir, "qr-otp-retry");
      await sendTelegram(
        telegramBotToken,
        telegramChatId,
        "⚠️ Đã nhập mã OTP nhưng vẫn chưa đăng nhập xong (xem ảnh). Nếu sai mã hoặc mã mới về, nhắn lại 6 số khác vào đây:",
        retryShot
      );
    }

    await session.page.waitForTimeout(2500);
  }

  return "timeout";
}

async function submitPasswordChallenge(session, config) {
  const { telegramBotToken, telegramChatId } = config.notify;
  const password = config.credentials?.tiktokPassword;
  if (!password) return "no_password";

  await waitForVerifyOptions(session.page);
  const label = await clickVerifyRow(session.page, /mật khẩu|password/i);
  if (!label) return "no_password_option";

  let pwdInput = null;
  const inputSel = 'input[type="password"], input[placeholder*="mật khẩu" i], input[placeholder*="password" i]';
  const inputDeadline = Date.now() + 5000;
  while (Date.now() < inputDeadline) {
    const loc = session.page.locator(inputSel).first();
    if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
      pwdInput = loc;
      break;
    }
    await session.page.waitForTimeout(300);
  }
  if (!pwdInput) return "no_password_option";

  console.log("[QR-LOGIN] Filling TIKTOK_PASSWORD for 2FA verification...");
  await pwdInput.click({ timeout: 2500 });
  await pwdInput.fill("").catch(() => {});
  await pwdInput.pressSequentially(password, { delay: 45 });
  await session.page.waitForTimeout(600);

  const submitBtn = session.page
    .locator(
      'button:has-text("Tiếp theo"), button:has-text("Tiếp"), button:has-text("Xác nhận"), button:has-text("Đăng nhập"), button:has-text("Next"), button:has-text("Continue"), button:has-text("Confirm"), button:has-text("Log in"), button[type="submit"]'
    )
    .first();
  if ((await submitBtn.count().catch(() => 0)) > 0 && (await submitBtn.isVisible().catch(() => false))) {
    const disabled = await submitBtn.isDisabled().catch(() => false);
    if (!disabled) {
      await submitBtn.click({ timeout: 2500 }).catch(() => {});
    }
  } else {
    await session.page.keyboard.press("Enter").catch(() => {});
  }

  for (let i = 0; i < 20; i++) {
    await session.page.waitForTimeout(750);
    const { hasSession } = await readSessionCookies(session.context);
    if (hasSession) return "ok";
    if (await hasCaptcha(session.page)) {
      const capShot = await saveFailureScreenshot(session.page, config.artifactsDir, "qr-pwd-captcha");
      await sendTelegram(
        telegramBotToken,
        telegramChatId,
        "🚨 Nhập mật khẩu xong bị TikTok hiện CAPTCHA (xem ảnh):",
        capShot,
        { replyMarkup: QR_REFRESH_REPLY_MARKUP }
      );
      return "password_failed";
    }
  }

  const failShot = await saveFailureScreenshot(session.page, config.artifactsDir, "qr-password-failed");
  await sendTelegram(
    telegramBotToken,
    telegramChatId,
    "⚠️ Đã nhập mật khẩu từ Secret TIKTOK_PASSWORD nhưng chưa qua được (xem ảnh — kiểm tra lại mật khẩu hoặc thử lại):",
    failShot,
    { replyMarkup: QR_REFRESH_REPLY_MARKUP }
  );
  return "password_failed";
}

const QR_REFRESH_REPLY_MARKUP = {
  inline_keyboard: [[{ text: "🔄 Gửi lại QR", callback_data: "refresh_qr" }]],
};

async function captureAndSendQr(session, config, shotName, caption) {
  const shot = await saveFailureScreenshot(session.page, config.artifactsDir, shotName);
  if (!shot) {
    throw new Error("Failed to capture QR login screenshot");
  }
  await sendTelegram(
    config.notify.telegramBotToken,
    config.notify.telegramChatId,
    caption,
    shot,
    { replyMarkup: QR_REFRESH_REPLY_MARKUP }
  );
  return shot;
}

/**
 * Opens TikTok QR login page, sends QR screenshot to Telegram, and waits for mobile scan + optional 2FA OTP.
 */
export async function runQrLogin(config) {
  const { telegramBotToken, telegramChatId } = config.notify;
  if (!telegramBotToken || !telegramChatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required for --login-qr");
  }

  if (config.persistentProfileDir) {
    fs.rmSync(config.persistentProfileDir, { recursive: true, force: true });
  }
  await otpRelayRequest(config, "DELETE");
  await otpRelayRequest(config, "PUT", "?kind=active");

  const qrUrl = `https://www.tiktok.com/login/qrcode?lang=${encodeURIComponent(config.language || "vi")}`;
  const session = await openBrowserSession(config, { injectCookies: false });
  let qrSuccess = false;
  try {
    console.log("[QR-LOGIN] Opening TikTok QR login page...");
    await session.page.goto(qrUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await session.page.waitForTimeout(2500);
    await dismissModals(session.page.mainFrame());
    await waitForQrRender(session.page);

    const totalSec = Math.round(config.qrTimeoutMs / 1000);
    await captureAndSendQr(
      session,
      config,
      "qr-login",
      `📱 Mở TikTok trên điện thoại → Quét mã QR này để đăng nhập bot (chờ tối đa ${totalSec}s).`
    );
    console.log("[QR-LOGIN] Sent QR screenshot to Telegram. Waiting for scan...");

    let lastQrSentAt = Date.now();
    let refreshes = 0;
    let sessionSeenAt = 0;
    let scannedNotified = false;
    let captchaNotified = false;
    const deadline = Date.now() + config.qrTimeoutMs;

    let challengeStatus = null;
    while (Date.now() < deadline) {
      const { hasSession } = await readSessionCookies(session.context);

      if (hasSession) {
        if (!sessionSeenAt) sessionSeenAt = Date.now();
        const leftLogin = !session.page.url().includes("/login");
        if (leftLogin || Date.now() - sessionSeenAt >= 4000) {
          qrSuccess = await completeQrLogin(session, config);
          break;
        }
      } else {
        if (await detectVerifyIdentityPrompt(session.page)) {
          console.log('[QR-LOGIN] Detected 2FA verification screen ("Xác minh đó là bạn").');
          if (config.credentials?.tiktokPassword) {
            challengeStatus = await submitPasswordChallenge(session, config);
            if (challengeStatus === "no_password_option") {
              challengeStatus = await waitAndSubmitOtpChallenge(session, config);
            }
          } else {
            challengeStatus = await waitAndSubmitOtpChallenge(session, config);
          }
          if (challengeStatus === "ok") {
            qrSuccess = await completeQrLogin(session, config);
          }
          break;
        }

        const pageState = await session.page
          .evaluate(() => {
            const txt = (document.body?.innerText || "").toLowerCase();
            return {
              scanned: /đã quét|scanned|xác nhận đăng nhập trên thiết bị|confirm on your phone/.test(txt),
              expired: /mã qr đã hết hạn|qr code expired|nhấn để làm mới|click to refresh|đã hết hạn/.test(txt),
            };
          })
          .catch(() => ({ scanned: false, expired: false }));

        if (pageState.scanned && !scannedNotified) {
          scannedNotified = true;
          console.log("[QR-LOGIN] QR scanned on mobile, waiting for confirmation...");
        }

        if (!captchaNotified && (await hasCaptcha(session.page))) {
          captchaNotified = true;
          const capShot = await saveFailureScreenshot(session.page, config.artifactsDir, "qr-captcha");
          await sendTelegram(
            telegramBotToken,
            telegramChatId,
            "🚨 TikTok hiện CAPTCHA trên màn hình QR Login:",
            capShot,
            { replyMarkup: QR_REFRESH_REPLY_MARKUP }
          );
        }

        const manualReq = await otpRelayRequest(config, "GET", "?kind=refresh&consume=1");
        const manualRefresh = Boolean(manualReq?.refresh);
        const expiredRefresh =
          pageState.expired && !pageState.scanned && Date.now() - lastQrSentAt > 15000 && refreshes < 3;

        if ((manualRefresh || expiredRefresh) && deadline - Date.now() > 10000) {
          refreshes += 1;
          console.log(
            `[QR-LOGIN] Refreshing QR (${manualRefresh ? "manual button" : "expired"}, attempt ${refreshes})...`
          );
          await session.page.goto(qrUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
          await session.page.waitForTimeout(2500);
          await dismissModals(session.page.mainFrame());
          await waitForQrRender(session.page);
          await captureAndSendQr(
            session,
            config,
            `qr-refresh-${refreshes}`,
            manualRefresh ? "🔄 Mã QR mới theo yêu cầu của bạn:" : "🔄 Mã QR cũ vừa hết hạn, gửi lại mã QR mới:"
          );
          lastQrSentAt = Date.now();
          scannedNotified = false;
          captchaNotified = false;
        }
      }

      await session.page.waitForTimeout(2000);
    }

    if (!qrSuccess) {
      const handledChallengeErrors = new Set(["rate_limited", "no_channel", "password_failed"]);
      if (!handledChallengeErrors.has(challengeStatus)) {
        const timeoutShot = await saveFailureScreenshot(session.page, config.artifactsDir, "qr-timeout");
        await sendTelegram(
          telegramBotToken,
          telegramChatId,
          `⏰ Hết thời gian chờ QR/OTP. Hãy bấm nút hoặc gõ /qr để thử lại nếu cần.`,
          timeoutShot,
          { replyMarkup: { inline_keyboard: [[{ text: "🔐 Login lại bằng QR", callback_data: "qr_login" }]] } }
        );
      }
      throw new Error(
        challengeStatus === "rate_limited"
          ? "OTP rate-limited by TikTok"
          : challengeStatus === "no_channel"
            ? "Could not select verification option"
            : challengeStatus === "password_failed"
              ? "Password verification did not complete"
              : "QR login timed out"
      );
    }
  } finally {
    await otpRelayRequest(config, "DELETE", "?kind=active");
    await session.close();
  }

  if (qrSuccess && config.persistentProfileDir && config.sessionCacheKey && process.env.SKIP_ENCRYPTED_CACHE !== "1") {
    if (saveEncryptedProfileDir(config.persistentProfileDir, config.encryptedProfileFile, config.sessionCacheKey)) {
      console.log(`[QR-LOGIN] Saved encrypted browser profile to ${config.encryptedProfileFile}`);
    }
  }
  return qrSuccess;
}
