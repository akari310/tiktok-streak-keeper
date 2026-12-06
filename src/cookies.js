import fs from "node:fs";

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
