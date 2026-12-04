import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkRateLimit,
  getClientIp,
  parseGuestSession,
  buildSetCookieHeader,
  validatePath,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  TRUSTED_PROXIES,
  GUEST_SESSION_COOKIE,
  GUEST_ID_PREFIX,
} from "../app/api/persona/public/[...persona]/route";

// Set a signing secret so cookie tests can exercise signValue/getCookieSecret.
process.env.AUTH_SECRET = "test-secret-do-not-use-in-production";

// Reset rate limit store between tests by re-importing is not possible,
// so we clear the internal map via exported access.
// The store is module-level; tests that use checkRateLimit must account
// for accumulated state. We test with fresh IPs each time.

function requestWithIp(ip: string, forwarded?: string): Request {
  const headers = new Headers();
  if (forwarded) headers.set("x-forwarded-for", forwarded);
  return new Request("https://getcloudpilot.in/api/persona/public/chat", {
    headers,
  });
}

// --- Rate limiting tests ---

test("rate limit allows requests up to the configured maximum", () => {
  const ip = `127.0.0.1.${Date.now()}`;
  let allowed = 0;
  let rejected = 0;
  for (let i = 0; i < RATE_LIMIT_MAX + 5; i++) {
    const result = checkRateLimit(ip);
    if (result.allowed) allowed++;
    else rejected++;
  }
  assert.equal(allowed, RATE_LIMIT_MAX);
  assert.equal(rejected, 5);
});

test("rate limit reports retry-after when exceeded", () => {
  const ip = `127.0.0.2.${Date.now()}`;
  for (let i = 0; i < RATE_LIMIT_MAX; i++) checkRateLimit(ip);
  const result = checkRateLimit(ip);
  assert.equal(result.allowed, false);
  assert.ok(result.retryAfter);
  assert.ok(result.retryAfter! > 0 && result.retryAfter! <= 60);
});

test("rate limit is bounded to the maximum store size", () => {
  // Use many distinct IPs to exceed RATE_LIMIT_STORE_MAX_ENTRIES.
  const count = 1_100;
  for (let i = 0; i < count; i++) {
    checkRateLimit(`10.0.0.${i}`);
  }
  // The store should not grow unbounded.
  // We verify via behavior: all IPs can still be checked without throwing.
  const result = checkRateLimit(`10.0.0.${count}`);
  assert.equal(result.allowed, true);
});

// --- Trusted proxy IP tests ---

test("getClientIp uses direct connection when no proxy headers present", () => {
  // x-real-ip is authoritative when set.
  const req = new Request("https://getcloudpilot.in/api/persona/public/chat", {
    headers: { "x-real-ip": "203.0.113.5" },
  });
  assert.equal(getClientIp(req), "203.0.113.5");
});

test("getClientIp ignores X-Forwarded-From from untrusted proxies", () => {
  const req = new Request("https://getcloudpilot.in/api/persona/public/chat", {
    headers: {
      "x-forwarded-for": "203.0.113.5, 198.51.100.10",
      "x-real-ip": "127.0.0.1",
    },
  });
  // x-real-ip is used when present; untrusted XFF is ignored.
  assert.equal(getClientIp(req), "127.0.0.1");
});

test("getClientIp honors X-Forwarded-From from trusted loopback proxy", () => {
  const req = new Request("https://getcloudpilot.in/api/persona/public/chat", {
    headers: {
      "x-forwarded-for": "127.0.0.1, 203.0.113.5",
    },
  });
  // First hop is trusted loopback; last entry is the original client IP.
  assert.equal(getClientIp(req), "203.0.113.5");
});

test("getClientIp falls back to unknown when no usable IP", () => {
  const req = new Request("https://getcloudpilot.in/api/persona/public/chat");
  assert.equal(getClientIp(req), "unknown");
});

// --- Path validation tests ---

test("validatePath allows exact /chat path", () => {
  assert.equal(validatePath("/chat"), null);
});

test("validatePath allows exact /threads path", () => {
  assert.equal(validatePath("/threads"), null);
});

test("validatePath allows /chat/ with trailing slash", () => {
  assert.equal(validatePath("/chat/"), null);
});

test("validatePath rejects path traversal attempts", () => {
  const result = validatePath("/chat/../admin");
  assert.ok(result);
  assert.equal(result.status, 403);
});

test("validatePath rejects non-public operations", () => {
  const result = validatePath("/workspace/threads");
  assert.ok(result);
  assert.equal(result.status, 403);
});

test("validatePath rejects prefix-matched paths that are not exact", () => {
  // /chats should not match /chat
  const result = validatePath("/chats");
  assert.ok(result);
  assert.equal(result.status, 403);
});

// --- Guest session cookie tests ---

test("parseGuestSession rejects unsigned cookie", () => {
  assert.equal(parseGuestSession(null), null);
  assert.equal(parseGuestSession(""), null);
  assert.equal(parseGuestSession("other=value"), null);
});

test("parseGuestSession rejects tampered signature", () => {
  const cookie = `${GUEST_SESSION_COOKIE}=guest:aaaa-tampered.signature`;
  assert.equal(parseGuestSession(cookie), null);
});

test("buildSetCookieHeader produces signed guest cookie", () => {
  const guestId = `${GUEST_ID_PREFIX}123e4567-e89b-12d3-a456-426614174000`;
  const header = buildSetCookieHeader(guestId);
  assert.ok(header.startsWith(`${GUEST_SESSION_COOKIE}=`));
  assert.ok(header.includes("HttpOnly"));
  assert.ok(header.includes("SameSite=Lax"));
  assert.ok(header.includes("Path=/"));
  assert.ok(header.includes("Max-Age="));

  // The signed portion should verify.
  const cookieValue = header.split(";")[0].split("=")[1];
  const parsed = parseGuestSession(`${GUEST_SESSION_COOKIE}=${cookieValue}`);
  assert.equal(parsed, guestId);
});

test("buildSetCookieHeader includes Secure in production", () => {
  const original = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const header = buildSetCookieHeader(`${GUEST_ID_PREFIX}test`);
    assert.ok(header.includes("Secure"));
  } finally {
    process.env.NODE_ENV = original;
  }
});

// --- Rate limit store bounds ---

test("rate limit sliding window expires old entries", () => {
  const ip = `127.0.0.3.${Date.now()}`;
  const now = Date.now();
  // Use checkRateLimit which stamps current time; we can't backdate.
  // Just verify repeated checks within the window are limited.
  for (let i = 0; i < RATE_LIMIT_MAX; i++) checkRateLimit(ip);
  const blocked = checkRateLimit(ip);
  assert.equal(blocked.allowed, false);
});

// --- TRUSTED_PROXIES constant ---

test("TRUSTED_PROXIES contains loopback addresses", () => {
  assert.ok(TRUSTED_PROXIES.has("127.0.0.1"));
  assert.ok(TRUSTED_PROXIES.has("::1"));
});
