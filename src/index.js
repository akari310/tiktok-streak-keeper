import { loadConfig } from "./config.js";
import {
  loadAllCookies,
  loadEncryptedCookies,
  restoreEncryptedProfileDir,
  saveEncryptedCookies,
  saveEncryptedProfileDir,
} from "./cookies.js";
import { StreakHistory, maskUsername } from "./history.js";
import { sendNotifications } from "./notify.js";
import { runInteractiveLogin, runPickFriends, runQrLogin, runSendStreaks } from "./tiktok.js";

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.warn(`\n[STOP] Received ${sig}, exiting...`);
    process.exit(130);
  });
}

async function main() {
  const startedAt = Date.now();
  const config = loadConfig(process.cwd(), process.argv.slice(2));

  if (config.mode === "login") {
    await runInteractiveLogin(config);
    return;
  }

  if (config.mode === "login-qr") {
    await runQrLogin(config);
    return;
  }

  const secretCookies = loadAllCookies({
    cookiesJson: config.credentials.cookiesJson,
    sessionId: config.credentials.sessionId,
    cookieRaw: config.credentials.cookieRaw,
    cookiesFile: config.cookiesFile,
  });
  const cachedCookies = loadEncryptedCookies(config.encryptedCookiesFile, config.sessionCacheKey);
  const activeCookies = cachedCookies.length > 0 ? cachedCookies : secretCookies;
  if (cachedCookies.length > 0) {
    console.log(`[AUTH] Loaded ${cachedCookies.length} cookies from encrypted QR session cache.`);
  }

  if (activeCookies.length === 0 && !config.persistentProfileDir) {
    console.error(
      "[ERROR] No TikTok cookies found. Run `npm run login` locally or set TIKTOK_COOKIES_JSON / TIKTOK_SESSION_ID."
    );
    process.exitCode = 1;
    return;
  }

  if (config.mode === "pick") {
    await runPickFriends(config);
    return;
  }

  if (config.targets.length === 0) {
    console.error(
      "[ERROR] Target list is empty. Add usernames to friends.txt, set FRIENDS_LIST, or run `npm run pick`."
    );
    process.exitCode = 1;
    return;
  }

  const history = new StreakHistory(config.statusFile, {
    timezone: config.timezone,
    maskUsernames: config.maskUsernames,
  });

  const toSend = [];
  const skippedResults = [];

  for (const username of config.targets) {
    if (!config.force && history.hasSentToday(username)) {
      const label = config.maskUsernames ? maskUsername(username) : username;
      console.log(`[SKIP] ${label} already sent today.`);
      skippedResults.push({ username, status: "skipped" });
    } else {
      toSend.push(username);
    }
  }

  let runResult = { outcome: "ok", error: null, results: [] };
  if (toSend.length > 0) {
    if (config.persistentProfileDir && config.sessionCacheKey) {
      if (
        restoreEncryptedProfileDir(
          config.encryptedProfileFile,
          config.persistentProfileDir,
          config.sessionCacheKey
        )
      ) {
        console.log("[AUTH] Restored encrypted browser profile for consistent device trust.");
      }
    }

    runResult = await runSendStreaks(config, toSend, history, { cookiesOverride: activeCookies });
    if (runResult.outcome === "auth_expired" && cachedCookies.length > 0 && secretCookies.length > 0) {
      console.warn("[AUTH] Cached QR cookies expired; falling back to configured secret cookies...");
      runResult = await runSendStreaks(config, toSend, history, { cookiesOverride: secretCookies });
    }

    if (
      !config.dryRun &&
      runResult.outcome === "ok" &&
      config.sessionCacheKey &&
      process.env.SKIP_ENCRYPTED_CACHE !== "1"
    ) {
      if (Array.isArray(runResult.refreshedCookies) && runResult.refreshedCookies.length > 0) {
        saveEncryptedCookies(runResult.refreshedCookies, config.encryptedCookiesFile, config.sessionCacheKey);
      }
      if (config.persistentProfileDir) {
        saveEncryptedProfileDir(
          config.persistentProfileDir,
          config.encryptedProfileFile,
          config.sessionCacheKey
        );
      }
    }
  } else {
    console.log("[DONE] All targets already received today's streak.");
  }

  const allResults = [...skippedResults, ...runResult.results];
  const counts = {
    total: config.targets.length,
    sent: allResults.filter((r) => r.status === "sent").length,
    skipped: allResults.filter((r) => r.status === "skipped").length,
    failed: allResults.filter((r) => r.status === "failed").length,
    notFound: allResults.filter((r) => r.status === "not_found").length,
  };
  const durationMs = Date.now() - startedAt;

  if (!config.dryRun) {
    history.recordRun({
      mode: process.env.GITHUB_ACTIONS ? "github-actions" : "local",
      outcome: runResult.outcome,
      counts,
      durationMs,
      error: runResult.error,
      isSingleTarget: config.isSingleTarget,
    });
    history.save();
  }

  await sendNotifications(config.notify, {
    outcome: runResult.outcome,
    counts,
    durationMs,
    error: runResult.error,
    screenshotPath: runResult.screenshotPath,
    results: allResults,
  });

  console.log(
    `[SUMMARY] outcome=${runResult.outcome} sent=${counts.sent} skipped=${counts.skipped} failed=${counts.failed} notFound=${counts.notFound} (${(durationMs / 1000).toFixed(1)}s)`
  );

  if (
    runResult.outcome === "auth_expired" ||
    runResult.outcome === "captcha_blocked" ||
    runResult.outcome === "account_risk"
  ) {
    process.exitCode = 2;
  } else if (counts.failed > 0 || counts.notFound > 0) {
    process.exitCode = 1;
  }
}

main().catch(async (err) => {
  console.error("[FATAL]", err);
  process.exitCode = 1;
});
