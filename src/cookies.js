import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SAME_SITE_MAP = {
  strict: "Strict",
  lax: "Lax",
  none: "None",
  no_restriction: "None",
};

/**
 * Normalize cookie objects from Cookie-Editor / EditThisCookie / raw pairs
 * into Playwright-compatible cookie entries.
 */
export function normalizeCookie(raw) {
  if (!raw || !raw.name || raw.value === undefined || raw.value === null) {
    return null;
  }

  let domain = String(raw.domain || ".tiktok.com").trim();
  if (!domain.includes("tiktok.com")) {
    domain = ".tiktok.com";
  }

  const cookie = {
    name: String(raw.name).trim(),
    value: String(raw.value),
    domain,
    path: raw.path ? String(raw.path) : "/",
    secure: Boolean(raw.secure ?? true),
    httpOnly: Boolean(raw.httpOnly ?? false),
  };

  const exp = raw.expires ?? raw.expirationDate ?? raw.expiry;
  if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) {
    cookie.expires = Math.floor(exp);
  }

  if (raw.sameSite) {
    const mapped = SAME_SITE_MAP[String(raw.sameSite).trim().toLowerCase()];
    if (mapped) {
      cookie.sameSite = mapped;
      if (mapped === "None") cookie.secure = true;
    }
  }

  return cookie;
}

export function parseCookieInput(input) {
  if (!input) return [];

  let parsed = input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return [];
    parsed = JSON.parse(trimmed);
  }

  if (Array.isArray(parsed)) {
    return parsed.map(normalizeCookie).filter(Boolean);
  }

  if (parsed && typeof parsed === "object") {
    if (typeof parsed.name === "string" && "value" in parsed) {
      const single = normalizeCookie(parsed);
      return single ? [single] : [];
    }
    return Object.entries(parsed)
      .map(([name, value]) => normalizeCookie({ name, value }))
      .filter(Boolean);
  }

  return [];
}

export function parseRawCookieString(rawStr) {
  if (!rawStr) return [];
  const cookies = [];
  for (const pair of String(rawStr).split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    const norm = normalizeCookie({ name, value });
    if (norm) cookies.push(norm);
  }
  return cookies;
}

export function loadAllCookies({ cookiesJson, sessionId, cookieRaw, cookiesFile }) {
  const byName = new Map();
  const upsertAll = (list) => {
    for (const c of list) {
      byName.set(c.name, c);
    }
  };

  if (cookiesFile && fs.existsSync(cookiesFile)) {
    try {
      const raw = fs.readFileSync(cookiesFile, "utf8");
      upsertAll(parseCookieInput(raw));
    } catch (err) {
      throw new Error(`Failed to parse ${cookiesFile}: ${err.message}`);
    }
  }

  if (cookiesJson) {
    try {
      upsertAll(parseCookieInput(cookiesJson));
    } catch (err) {
      throw new Error(`Invalid TIKTOK_COOKIES_JSON: ${err.message}`);
    }
  }

  if (cookieRaw) {
    upsertAll(parseRawCookieString(cookieRaw));
  }

  if (sessionId) {
    const sid = sessionId.trim();
    upsertAll([
      normalizeCookie({ name: "sessionid", value: sid, httpOnly: true, secure: true }),
      normalizeCookie({ name: "sessionid_ss", value: sid, httpOnly: true, secure: true }),
    ]);
  }

  return Array.from(byName.values());
}

export function saveCookiesToFile(cookies, cookiesFile) {
  fs.writeFileSync(cookiesFile, JSON.stringify(cookies, null, 2), "utf8");
}

function deriveAesKey(secret) {
  return crypto.createHash("sha256").update(String(secret)).digest();
}

/** Encrypts normalized cookies with AES-256-GCM for GitHub Actions cache storage. */
export function encryptCookieBlob(cookies, secret) {
  if (!secret) throw new Error("Missing encryption secret for cookie cache");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveAesKey(secret), iv);
  const plaintext = Buffer.from(JSON.stringify(cookies), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

export function decryptCookieBlob(payload, secret) {
  if (!payload || !secret) return [];
  const parsed = typeof payload === "string" ? JSON.parse(payload) : payload;
  if (!parsed || parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.data) {
    throw new Error("Unsupported encrypted cookie format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveAesKey(secret),
    Buffer.from(parsed.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.data, "base64")),
    decipher.final(),
  ]);
  return parseCookieInput(decrypted.toString("utf8"));
}

export function saveEncryptedCookies(cookies, filePath, secret) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, encryptCookieBlob(cookies, secret), "utf8");
}

export function loadEncryptedCookies(filePath, secret) {
  if (!filePath || !secret || !fs.existsSync(filePath)) return [];
  try {
    return decryptCookieBlob(fs.readFileSync(filePath, "utf8"), secret);
  } catch (err) {
    console.warn(`[WARN] Could not decrypt cached cookies (${err.message}); ignoring cache.`);
    return [];
  }
}
