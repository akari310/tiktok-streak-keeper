import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadConfig,
  normalizeUsername,
  parseCliArgs,
  parseFriendsText,
  parseSelectionIndices,
} from "../src/config.js";
import {
  decryptCookieBlob,
  encryptCookieBlob,
  loadAllCookies,
  loadEncryptedCookies,
  normalizeCookie,
  parseCookieInput,
  parseRawCookieString,
  restoreEncryptedProfileDir,
  saveEncryptedCookies,
  saveEncryptedProfileDir,
} from "../src/cookies.js";
import { friendKey, getTodayKey, maskUsername, StreakHistory } from "../src/history.js";
import { buildReplyMarkupForOutcome, buildSummaryMessage, shouldNotify } from "../src/notify.js";
import { deriveOtpRelayToken } from "../src/tiktok.js";
import worker from "../worker/src/index.js";

test("normalizeUsername and parseFriendsText deduplicate and strip comments/@", () => {
  assert.equal(normalizeUsername("  @Ban_Than "), "ban_than");
  const list = parseFriendsText("# comment\n@UserOne\nuserone\n  user_two  # inline\n\n");
  assert.deepEqual(list, ["userone", "user_two"]);
});

test("parseCliArgs parses flags properly", () => {
  const args = parseCliArgs(["--dry-run", "--force", "--no-headless", "--user", "@Alice", "--max-scrolls", "12"]);
  assert.equal(args.dryRun, true);
  assert.equal(args.force, true);
  assert.equal(args.headless, false);
  assert.equal(args.user, "alice");
  assert.equal(args.maxScrolls, 12);
});

test("parseSelectionIndices parses single numbers, ranges, and all", () => {
  assert.deepEqual(parseSelectionIndices("", 5), []);
  assert.deepEqual(parseSelectionIndices("all", 3), [0, 1, 2]);
  assert.deepEqual(parseSelectionIndices("1, 3-5, 99, 0", 5), [0, 2, 3, 4]);
});

test("cookie normalization handles array, dict, raw string, and sameSite", () => {
  const norm = normalizeCookie({
    name: "sessionid",
    value: "abc123",
    domain: "tiktok.com",
    expirationDate: 1900000000.5,
    sameSite: "no_restriction",
  });
  assert.equal(norm.sameSite, "None");
  assert.equal(norm.secure, true);
  assert.equal(norm.expires, 1900000000);

  const fromJson = parseCookieInput('[{"name":"a","value":"1"},{"name":"b","value":"2"}]');
  assert.equal(fromJson.length, 2);

  const fromRaw = parseRawCookieString("sessionid=xyz; ttwid=999");
  assert.equal(fromRaw.length, 2);
  assert.equal(fromRaw[1].name, "ttwid");

  const merged = loadAllCookies({
    cookiesJson: '[{"name":"sessionid","value":"old"}]',
    sessionId: "new_sid",
  });
  const sid = merged.find((c) => c.name === "sessionid");
  assert.equal(sid.value, "new_sid");
});

test("StreakHistory deduplicates same-day sends and supports username masking", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "streak-test-"));
  const statusFile = path.join(tmpDir, "status.json");
  const fixedNow = new Date("2026-12-06T03:00:00.000Z");

  const history = new StreakHistory(statusFile, {
    timezone: "Asia/Ho_Chi_Minh",
    maskUsernames: true,
  });

  assert.equal(history.hasSentToday("friend_abc", fixedNow), false);
  history.recordFriendResult("friend_abc", "sent", null, fixedNow);
  history.recordRun({
    mode: "local",
    outcome: "ok",
    counts: { total: 1, sent: 1, skipped: 0, failed: 0, notFound: 0 },
    durationMs: 1200,
    now: fixedNow,
  });
  history.save();

  const reloaded = new StreakHistory(statusFile, {
    timezone: "Asia/Ho_Chi_Minh",
    maskUsernames: true,
  });
  assert.equal(reloaded.hasSentToday("friend_abc", fixedNow), true);
  assert.equal(reloaded.hasSentToday("friend_abc", new Date("2026-12-07T03:00:00.000Z")), false);

  const key = friendKey("friend_abc", true);
  assert.ok(key.startsWith("id_"));
  assert.equal(reloaded.data.friends[key].display, maskUsername("friend_abc"));
  assert.equal(getTodayKey("Asia/Ho_Chi_Minh", fixedNow), "2026-12-06");

  // Full-day 8/8 summary stays intact after an ok single-user test run
  reloaded.recordRun({
    mode: "local",
    outcome: "ok",
    counts: { total: 8, sent: 8, skipped: 0, failed: 0, notFound: 0 },
    durationMs: 2000,
    now: fixedNow,
  });
  reloaded.recordRun({
    mode: "github-actions",
    outcome: "ok",
    counts: { total: 1, sent: 1, skipped: 0, failed: 0, notFound: 0 },
    durationMs: 900,
    isSingleTarget: true,
    now: fixedNow,
  });
  assert.equal(reloaded.data.lastRun.counts.total, 8);
  assert.equal(reloaded.data.dailySummary[0].total, 8);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("notification gating and summary formatting", () => {
  assert.equal(shouldNotify("never", "auth_expired"), false);
  assert.equal(shouldNotify("failure", "ok"), false);
  assert.equal(shouldNotify("failure", "partial"), true);
  assert.equal(shouldNotify("always", "ok"), true);

  const msg = buildSummaryMessage({
    outcome: "partial",
    counts: { sent: 2, skipped: 0, failed: 1, notFound: 0 },
    durationMs: 4500,
    results: [{ username: "bob", status: "failed", error: "No input" }],
  });
  assert.match(msg, /PARTIAL/);
  assert.match(msg, /@bob/);
});

test("loadConfig reads .env and friends.txt from workspace root", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "streak-cfg-"));
  fs.writeFileSync(path.join(tmpDir, "friends.txt"), "alice\n@bob\n", "utf8");
  fs.writeFileSync(path.join(tmpDir, ".env"), 'MESSAGE="🔥|✨"\nDELAY_MIN=3\nTIKTOK_PASSWORD="secret-pass"\n', "utf8");

  const prevMsg = process.env.MESSAGE;
  const prevPwd = process.env.TIKTOK_PASSWORD;
  delete process.env.MESSAGE;
  delete process.env.TIKTOK_PASSWORD;
  const cfg = loadConfig(tmpDir, ["--dry-run"]);
  assert.deepEqual(cfg.targets, ["alice", "bob"]);
  assert.equal(cfg.dryRun, true);
  assert.deepEqual(cfg.messagePool, ["🔥", "✨"]);
  assert.equal(cfg.credentials.tiktokPassword, "secret-pass");
  if (prevMsg !== undefined) process.env.MESSAGE = prevMsg;
  if (prevPwd !== undefined) process.env.TIKTOK_PASSWORD = prevPwd;

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("parseCliArgs supports --login-qr and encrypted cookie cache round-trip", () => {
  const qrArgs = parseCliArgs(["--login-qr"]);
  assert.equal(qrArgs.mode, "login-qr");

  const sample = [{ name: "sessionid", value: "secret_abc", domain: ".tiktok.com", httpOnly: true, secure: true }];
  const blob = encryptCookieBlob(sample, "bot-token-key");
  const decrypted = decryptCookieBlob(blob, "bot-token-key");
  assert.equal(decrypted.length, 1);
  assert.equal(decrypted[0].value, "secret_abc");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "streak-enc-"));
  const encFile = path.join(tmpDir, "cookies.enc");
  saveEncryptedCookies(sample, encFile, "bot-token-key");
  assert.equal(loadEncryptedCookies(encFile, "bot-token-key")[0].value, "secret_abc");
  assert.deepEqual(loadEncryptedCookies(encFile, "wrong-key"), []);

  const profileDir = path.join(tmpDir, "browser-profile");
  const restoredDir = path.join(tmpDir, "restored", "browser-profile");
  const profileEnc = path.join(tmpDir, "profile.enc");
  fs.mkdirSync(path.join(profileDir, "Default"), { recursive: true });
  fs.mkdirSync(path.join(profileDir, "Cache"), { recursive: true });
  fs.writeFileSync(path.join(profileDir, "Default", "LocalStorage.txt"), "trusted_device", "utf8");
  fs.writeFileSync(path.join(profileDir, "Cache", "skip.bin"), "ignored", "utf8");
  assert.equal(saveEncryptedProfileDir(profileDir, profileEnc, "bot-token-key"), true);
  assert.equal(restoreEncryptedProfileDir(profileEnc, restoredDir, "bot-token-key"), true);
  assert.equal(fs.readFileSync(path.join(restoredDir, "Default", "LocalStorage.txt"), "utf8"), "trusted_device");
  assert.equal(fs.existsSync(path.join(restoredDir, "Cache", "skip.bin")), false);
  assert.equal(restoreEncryptedProfileDir(profileEnc, restoredDir, "wrong-key"), false);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("auth_expired attaches QR inline button and worker routes /qr, /run, /status", async () => {
  const markup = buildReplyMarkupForOutcome("auth_expired");
  assert.equal(markup.inline_keyboard[0][0].callback_data, "qr_login");
  assert.equal(buildReplyMarkupForOutcome("account_risk").inline_keyboard[0][0].callback_data, "qr_login");
  assert.equal(buildReplyMarkupForOutcome("partial"), null);

  const env = {
    TELEGRAM_BOT_TOKEN: "tg-token",
    TELEGRAM_CHAT_ID: "7527959543",
    TELEGRAM_WEBHOOK_SECRET: "hook-secret",
    GH_PAT: "pat-token",
    GITHUB_REPO: "akari310/tiktok-streak-keeper",
    STATUS_URL: "https://example.test/status.json",
  };

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body || null });
    if (String(url).startsWith("https://example.test/status.json")) {
      return Response.json({
        timezone: "Asia/Ho_Chi_Minh",
        lastRun: {
          at: "2026-12-09T10:07:38.263Z",
          outcome: "ok",
          durationMs: 9600,
          counts: { sent: 1, skipped: 0, failed: 0, notFound: 0 },
        },
      });
    }
    return new Response(null, { status: 204 });
  };

  try {
    const badRes = await worker.fetch(
      new Request("https://bot.test/", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "wrong" },
        body: JSON.stringify({}),
      }),
      env
    );
    assert.equal(badRes.status, 401);

    const makeReq = (payload) =>
      new Request("https://bot.test/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "hook-secret",
        },
        body: JSON.stringify(payload),
      });

    await worker.fetch(makeReq({ callback_query: { id: "cb1", data: "qr_login", message: { chat: { id: 7527959543 } } } }), env);
    assert.ok(calls.some((c) => c.url.includes("/workflows/qr-login.yml/dispatches")));

    calls.length = 0;
    await worker.fetch(makeReq({ message: { chat: { id: 7527959543 }, text: "/run" } }), env);
    assert.ok(calls.some((c) => c.url.includes("/workflows/streak.yml/dispatches")));

    calls.length = 0;
    await worker.fetch(makeReq({ message: { chat: { id: 7527959543 }, text: "/status" } }), env);
    const tgSend = calls.find((c) => c.url.includes("/sendMessage"));
    assert.ok(tgSend && JSON.parse(tgSend.body).text.includes("Sent: 1"));

    // OTP KV store, auth enforcement, consume-once, and DELETE clear
    const kvStore = new Map();
    const envWithKv = {
      ...env,
      BOT_KV: {
        async put(k, v) {
          kvStore.set(k, v);
        },
        async get(k) {
          return kvStore.get(k) ?? null;
        },
        async delete(k) {
          kvStore.delete(k);
        },
      },
    };

    const unauthOtp = await worker.fetch(
      new Request("https://bot.test/otp", { headers: { authorization: "Bearer wrong" } }),
      envWithKv
    );
    assert.equal(unauthOtp.status, 401);

    await worker.fetch(makeReq({ message: { chat: { id: 7527959543 }, text: "654321" } }), envWithKv);
    const relayToken = deriveOtpRelayToken(env.TELEGRAM_BOT_TOKEN);
    const firstRead = await worker.fetch(
      new Request("https://bot.test/otp?consume=1", {
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    const firstJson = await firstRead.json();
    assert.equal(firstJson.code, "654321");

    const secondRead = await worker.fetch(
      new Request("https://bot.test/otp?consume=1", {
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    assert.equal((await secondRead.json()).code, null);

    await worker.fetch(makeReq({ message: { chat: { id: 7527959543 }, text: "/otp 112233" } }), envWithKv);
    await worker.fetch(
      new Request("https://bot.test/otp", {
        method: "DELETE",
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    const afterDelete = await worker.fetch(
      new Request("https://bot.test/otp", {
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    assert.equal((await afterDelete.json()).code, null);

    // refresh_qr callback when active sets refresh flag; when inactive dispatches new qr-login.yml
    await worker.fetch(
      new Request("https://bot.test/otp?kind=active", {
        method: "PUT",
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    calls.length = 0;
    await worker.fetch(
      makeReq({ callback_query: { id: "cb2", data: "refresh_qr", message: { chat: { id: 7527959543 } } } }),
      envWithKv
    );
    assert.equal(calls.some((c) => c.url.includes("/workflows/qr-login.yml/dispatches")), false);

    const refreshFlag = await worker.fetch(
      new Request("https://bot.test/otp?kind=refresh&consume=1", {
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    assert.equal((await refreshFlag.json()).refresh, true);
    const refreshFlagAgain = await worker.fetch(
      new Request("https://bot.test/otp?kind=refresh", {
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    assert.equal((await refreshFlagAgain.json()).refresh, false);

    await worker.fetch(
      new Request("https://bot.test/otp?kind=active", {
        method: "DELETE",
        headers: { authorization: `Bearer ${relayToken}` },
      }),
      envWithKv
    );
    calls.length = 0;
    await worker.fetch(
      makeReq({ callback_query: { id: "cb3", data: "refresh_qr", message: { chat: { id: 7527959543 } } } }),
      envWithKv
    );
    assert.ok(calls.some((c) => c.url.includes("/workflows/qr-login.yml/dispatches")));
  } finally {
    globalThis.fetch = origFetch;
  }
});
