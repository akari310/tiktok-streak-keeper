import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function getTodayKey(timezone = "Asia/Ho_Chi_Minh", date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function friendKey(username, mask = false) {
  const clean = String(username || "").trim().replace(/^@+/, "").toLowerCase();
  if (!mask) return clean;
  return `id_${crypto.createHash("sha256").update(clean).digest("hex").slice(0, 12)}`;
}

export function maskUsername(username) {
  const clean = String(username || "").trim().replace(/^@+/, "");
  if (clean.length <= 2) return "**";
  if (clean.length <= 4) return `${clean[0]}**${clean[clean.length - 1]}`;
  return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

export class StreakHistory {
  constructor(filePath, { timezone = "Asia/Ho_Chi_Minh", maskUsernames = false } = {}) {
    this.filePath = filePath;
    this.timezone = timezone;
    this.maskUsernames = maskUsernames;
    this.data = this._load();
  }

  _load() {
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          return {
            timezone: parsed.timezone || this.timezone,
            lastRun: parsed.lastRun || null,
            friends: parsed.friends || {},
            dailySummary: Array.isArray(parsed.dailySummary) ? parsed.dailySummary : [],
          };
        }
      } catch {
        // Ignore corrupted file and reinitialize cleanly
      }
    }
    return {
      timezone: this.timezone,
      lastRun: null,
      friends: {},
      dailySummary: [],
    };
  }

  _findEntry(username) {
    const direct = friendKey(username, false);
    const hashed = friendKey(username, true);
    return this.data.friends[direct] || this.data.friends[hashed] || null;
  }

  hasSentToday(username, now = new Date()) {
    const today = getTodayKey(this.timezone, now);
    const entry = this._findEntry(username);
    return Boolean(entry && entry.lastSentDate === today && entry.lastStatus === "sent");
  }

  recordFriendResult(username, status, error = null, now = new Date()) {
    const key = friendKey(username, this.maskUsernames);
    const display = this.maskUsernames ? maskUsername(username) : username.replace(/^@+/, "");
    const today = getTodayKey(this.timezone, now);
    const prev = this.data.friends[key] || {};

    this.data.friends[key] = {
      display,
      lastAttemptDate: today,
      lastAttemptAt: now.toISOString(),
      lastSentDate: status === "sent" ? today : prev.lastSentDate || null,
      lastSentAt: status === "sent" ? now.toISOString() : prev.lastSentAt || null,
      lastStatus: status,
      totalSentCount: (prev.totalSentCount || 0) + (status === "sent" ? 1 : 0),
      error: error || null,
    };
  }

  recordRun({ mode, outcome, counts, durationMs, error = null, isSingleTarget = false, now = new Date() }) {
    const today = getTodayKey(this.timezone, now);
    const existingIdx = this.data.dailySummary.findIndex((d) => d.date === today);
    const prevSummary = existingIdx !== -1 ? this.data.dailySummary[existingIdx] : null;
    const preserveFullDay =
      Boolean(isSingleTarget && outcome === "ok" && prevSummary && prevSummary.total > counts.total);

    this.data.timezone = this.timezone;
    this.data.lastRun = {
      date: today,
      at: now.toISOString(),
      mode,
      outcome,
      durationMs,
      counts: preserveFullDay
        ? {
            total: prevSummary.total,
            sent: prevSummary.sent,
            skipped: prevSummary.skipped,
            failed: prevSummary.failed,
            notFound: prevSummary.notFound,
          }
        : counts,
      error,
    };

    if (preserveFullDay) {
      this.data.dailySummary[existingIdx].updatedAt = now.toISOString();
      return;
    }

    const summaryEntry = {
      date: today,
      outcome,
      sent: counts.sent,
      skipped: counts.skipped,
      failed: counts.failed,
      notFound: counts.notFound,
      total: counts.total,
      updatedAt: now.toISOString(),
    };

    if (existingIdx !== -1) {
      this.data.dailySummary[existingIdx] = summaryEntry;
    } else {
      this.data.dailySummary.unshift(summaryEntry);
    }
    this.data.dailySummary = this.data.dailySummary.slice(0, 14);
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), "utf8");
  }
}
