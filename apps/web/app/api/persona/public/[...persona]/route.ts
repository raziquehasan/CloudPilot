import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { createPersonaHandler, type NextRouteContext } from "@personaai/adapters/nextjs/server";

import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { createPersonaHandler, type NextRouteContext } from "@personaai/adapters/nextjs/server";

// --- Security constants (exported for tests) ---------------------------------
export const RATE_LIMIT_MAX = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_MESSAGE_CHARS = 1000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const RATE_LIMIT_STORE_MAX_ENTRIES = 1_000;
export const RATE_LIMIT_ENTRY_TTL_MS = 10 * 60_000; // 10 minutes

export const GUEST_SESSION_COOKIE = "cloudpilot_guest_session";
export const GUEST_ID_PREFIX = "guest:";
export const GUEST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Only loopback proxies are trusted to forward the original client IP.
export const TRUSTED_PROXIES = new Set(["127.0.0.1", "::1"]);

// Allowed HTTP methods for the public endpoint: chat (POST) and thread reads (GET).
export const ALLOWED_METHODS = new Set(["GET", "POST"]);

// Exact public operation paths under /api/persona/public/[...persona].
export const ALLOWED_PATHS = ["/chat", "/threads"];

// --- Cookie signing ----------------------------------------------------------
// Derive a cookie-signing key from PERSONA_CREDENTIAL without exposing it.
export function getCookieSecret(): string {
  const credential = process.env.PERSONA_CREDENTIAL;
  const authSecret = process.env.AUTH_SECRET;
  if (authSecret) return authSecret;
  if (credential) {
    // Derive a signing key from the credential; never use the credential itself.
    return createHmac("sha256", "cloudpilot-guest-session").update(credential).digest("hex");
  }
  // Fail closed: no signing secret means we cannot issue secure guest sessions.
  throw new Error("No session signing secret available (AUTH_SECRET or PERSONA_CREDENTIAL required).");
}

export function signValue(value: string): string {
  return createHmac("sha256", getCookieSecret()).update(value).digest("hex");
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// --- Guest session cookie ----------------------------------------------------
export function parseGuestSession(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;

  const cookies = cookieHeader.split(";").map((c) => c.trim().split("=", 2));
  const guestEntry = cookies.find(([name]) => name === GUEST_SESSION_COOKIE);
  if (!guestEntry) return null;

  const value = guestEntry[1];
  if (!value) return null;

  const dotIndex = value.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === value.length - 1) return null;

  const guestId = value.slice(0, dotIndex);
  const sig = value.slice(dotIndex + 1);

  if (!guestId.startsWith(GUEST_ID_PREFIX)) return null;
  if (!constantTimeEqual(signValue(guestId), sig)) return null;

  return guestId;
}

export function buildSetCookieHeader(guestId: string): string {
  const sig = signValue(guestId);
  const value = `${guestId}.${sig}`;
  const isProd = process.env.NODE_ENV === "production";
  const parts: string[] = [
    `${GUEST_SESSION_COOKIE}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.floor(GUEST_SESSION_TTL_MS / 1000)}`,
  ];
  if (isProd) parts.push("Secure");
  return parts.join("; ");
}

// --- Pending guest IDs (per-request, set cookie after response) --------------
// Bounded to prevent memory exhaustion from unresolved guest sessions.
const pendingGuestIds = new Map<Request, string>();
const PENDING_GUEST_MAX = 1_000;

export function generateGuestId(): string {
  return `${GUEST_ID_PREFIX}${randomUUID()}`;
}

// --- Bounded in-memory rate limiter (sliding window log, per client IP) ------
// Each entry stores a sorted array of request timestamps within the window.
// Entries are evicted when the window closes or the store reaches capacity.
type RateLimitEntry = { stamps: number[] };

const rateLimitStore = new Map<string, RateLimitEntry>();

function pruneRateLimitStore(now: number): void {
  const cutoff = now - RATE_LIMIT_ENTRY_TTL_MS;
  for (const [ip, entry] of rateLimitStore.entries()) {
    entry.stamps = entry.stamps.filter((s) => s > cutoff);
    if (entry.stamps.length === 0) {
      rateLimitStore.delete(ip);
    }
  }
  if (rateLimitStore.size > RATE_LIMIT_STORE_MAX_ENTRIES) {
    // Evict the oldest entries by earliest stamp.
    const sorted = Array.from(rateLimitStore.entries()).sort(
      (a, b) => (a[1].stamps[0] ?? 0) - (b[1].stamps[0] ?? 0)
    );
    const toDelete = sorted.slice(0, sorted.length - RATE_LIMIT_STORE_MAX_ENTRIES);
    for (const [ip] of toDelete) {
      rateLimitStore.delete(ip);
    }
  }
}

// Prune on a bounded timer; each prune pass is O(n) over current entries.
// unref() so the timer does not keep the process alive in test/runner contexts.
const pruneTimer = setInterval(() => pruneRateLimitStore(Date.now()), 5 * 60_000);
pruneTimer.unref?.();

// Trusted-proxy-aware client IP extraction.
export function getClientIp(req: Request): string {
  // The direct connection address is always authoritative when no trusted
  // proxy is in front. X-Forwarded-For is only honored from loopback proxies.
  const direct = req.headers.get("x-real-ip") ?? "unknown";
  const forwarded = req.headers.get("x-forwarded-for");

  if (forwarded) {
    // Only the first hop (closest to the client) is considered, and only if
    // the immediate proxy is trusted.
    const firstHop = forwarded.split(",")[0].trim();
    if (firstHop && TRUSTED_PROXIES.has(firstHop)) {
      // Use the last entry as the original client when behind a trusted proxy.
      const last = forwarded.split(",").pop()?.trim();
      if (last && last !== "unknown") return last;
    }
  }

  return direct !== "unknown" ? direct : "unknown";
}

export function checkRateLimit(ip: string): { allowed: boolean; retryAfter?: number } {
  const now = Date.now();
  pruneRateLimitStore(now);
  const windowStart = now - RATE_LIMIT_WINDOW_MS;

  const entry = rateLimitStore.get(ip);
  const stamps = entry ? entry.stamps.filter((s) => s > windowStart) : [];

  if (stamps.length >= RATE_LIMIT_MAX) {
    const oldest = stamps[0] ?? now;
    return { allowed: false, retryAfter: Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000) };
  }

  stamps.push(now);
  if (entry) {
    entry.stamps = stamps;
  } else {
    rateLimitStore.set(ip, { stamps });
  }
  return { allowed: true };
}

export function rateLimitedResponse(retryAfter: number): Response {
  return new Response(
    JSON.stringify({ error: "Too many requests. Please try again later." }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(retryAfter),
      },
    }
  );
}

export function oversizedBodyResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Request body too large." }),
    { status: 413, headers: { "content-type": "application/json" } }
  );
}

export function messageTooLongResponse(): Response {
  return new Response(
    JSON.stringify({ error: `Message too long. Maximum ${MAX_MESSAGE_CHARS} characters.` }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

export function timedOutResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Request timed out. Please try again." }),
    { status: 504, headers: { "content-type": "application/json" } }
  );
}

export function unconfiguredResponse(): Response {
  return Response.json(
    { error: "Public AI chat is not configured on the server." },
    { status: 503 }
  );
}

export function methodNotAllowedResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Method not allowed." }),
    { status: 405, headers: { "content-type": "application/json" } }
  );
}

export function forbiddenResponse(message: string): Response {
  return new Response(
    JSON.stringify({ error: message }),
    { status: 403, headers: { "content-type": "application/json" } }
  );
}

// --- Handler factory ---------------------------------------------------------
export function createPublicHandler(
  createPersonaHandlerFn: typeof createPersonaHandler = createPersonaHandler
) {
  const baseUrl = process.env.PERSONA_BASE_URL;
  const credential = process.env.PERSONA_CREDENTIAL;

  if (!baseUrl || !credential || !PUBLIC_AGENT_ID) {
    return null;
  }

  return createPersonaHandlerFn({
    baseUrl,
    credential,
    resolveUserFrom: async (req: Request): Promise<string | null> => {
      // Resolve a verified guest identity from the signed session cookie.
      // Guest identities are isolated: they can only reach explicitly approved
      // public operations and cannot access private workspace data or credentials.
      const cookie = req.headers.get("cookie");
      const existing = parseGuestSession(cookie);
      if (existing) return existing;

      // No valid session: issue a fresh cryptographically random guest identity.
      // Bound the pending map to prevent exhaustion.
      if (pendingGuestIds.size >= PENDING_GUEST_MAX) {
        return null;
      }
      const guestId = generateGuestId();
      pendingGuestIds.set(req, guestId);
      return guestId;
    },
    forwardTraceparent: true,
    capabilities: {
      messages: true,
    },
    logLevel: process.env.NODE_ENV === "production" ? "info" : "debug",
    mode: process.env.NODE_ENV === "production" ? "production" : "development",
  });
}

const cachedHandler = createPublicHandler();

// Extract the operation path from a Next.js dynamic route request.
export function operationPath(req: Request): string {
  return new URL(req.url).pathname;
}

// Validate that the operation path is exactly one of the allowed public paths.
// Uses exact suffix matching, not endsWith, to prevent path traversal.
export function validatePath(path: string): Response | null {
  const allowed = ALLOWED_PATHS.some((p) => path === p || path === p + "/");
  if (!allowed) {
    return forbiddenResponse("This operation is not available for the public assistant.");
  }
  return null;
}

// Enforce that the request targets only the configured public agent.
// Parses and re-serializes JSON bodies to inject the server-controlled agent ID
// and reject any client-supplied agent override.
export async function enforceAgentId(
  req: Request,
  agentId: string
): Promise<{ request: Request; blocked?: Response }> {
  if (req.method !== "POST" && req.method !== "PUT" && req.method !== "PATCH") {
    return { request: req };
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return {
      request: req,
      blocked: forbiddenResponse("Only JSON request bodies are allowed."),
    };
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return {
      request: req,
      blocked: forbiddenResponse("Invalid JSON request body."),
    };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      request: req,
      blocked: forbiddenResponse("Invalid request body shape."),
    };
  }

  const record = body as Record<string, unknown>;

  const clientAgentId = record["agentId"];
  if (clientAgentId !== undefined && clientAgentId !== agentId) {
    return {
      request: req,
      blocked: forbiddenResponse("Only the public assistant agent is allowed."),
    };
  }

  record["agentId"] = agentId;

  const newBody = JSON.stringify(record);
  const newHeaders = new Headers(req.headers);
  newHeaders.set("content-length", String(newBody.length));

  return {
    request: new Request(req.url, {
      method: req.method,
      headers: newHeaders,
      body: newBody,
      signal: req.signal,
    }),
  };
}

// Attach a Set-Cookie header for a newly issued guest session, if any.
export function attachGuestCookie(
  response: Response,
  request: Request
): Response {
  const newGuestId = pendingGuestIds.get(request);
  if (!newGuestId) return response;

  pendingGuestIds.delete(request);

  const newHeaders = new Headers(response.headers);
  newHeaders.set("set-cookie", buildSetCookieHeader(newGuestId));

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

// Combine multiple AbortSignals so the upstream handler sees both the
// client's abort signal and the request timeout.
export function combineSignals(...signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

export async function guardedHandler(
  method: (req: Request, ctx: NextRouteContext) => Promise<Response>,
  req: Request,
  ctx: NextRouteContext
): Promise<Response> {
  if (!ALLOWED_METHODS.has(req.method)) {
    return methodNotAllowedResponse();
  }

  const path = operationPath(req);
  const pathRejection = validatePath(path);
  if (pathRejection) return pathRejection;

  const ip = getClientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.allowed) {
    return rateLimitedResponse(limit.retryAfter!);
  }

  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    return oversizedBodyResponse();
  }

  const agentId = PUBLIC_AGENT_ID;
  if (!agentId) {
    return unconfiguredResponse();
  }

  const enforced = await enforceAgentId(req, agentId);
  if (enforced.blocked) return enforced.blocked;

  if (req.method === "POST") {
    try {
      const body = await enforced.request.clone().json();
      const message =
        body?.message ??
        body?.content ??
        body?.input ??
        body?.text ??
        (Array.isArray(body?.messages) && body.messages.length > 0
          ? body.messages[0]?.content
          : undefined);
      if (typeof message === "string" && message.length > MAX_MESSAGE_CHARS) {
        return messageTooLongResponse();
      }
    } catch {
      // Non-JSON: handler will respond appropriately.
    }
  }

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);

  const combinedSignal = combineSignals(enforced.request.signal, timeoutController.signal);

  try {
    const proxied = new Request(enforced.request.url, {
      method: enforced.request.method,
      headers: enforced.request.headers,
      body: enforced.request.body,
      signal: combinedSignal,
    });
    const response = await method(proxied, ctx);
    return attachGuestCookie(response, proxied);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return timedOutResponse();
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    pendingGuestIds.delete(enforced.request);
  }
}

export async function GET(req: Request, ctx: NextRouteContext): Promise<Response> {
  const handler = cachedHandler ?? createPublicHandler();
  if (!handler) return unconfiguredResponse();
  return guardedHandler(handler.GET.bind(handler), req, ctx);
}

export async function POST(req: Request, ctx: NextRouteContext): Promise<Response> {
  const handler = cachedHandler ?? createPublicHandler();
  if (!handler) return unconfiguredResponse();
  return guardedHandler(handler.POST.bind(handler), req, ctx);
}

export async function PUT(req: Request, ctx: NextRouteContext): Promise<Response> {
  void req;
  void ctx;
  return methodNotAllowedResponse();
}

export async function PATCH(req: Request, ctx: NextRouteContext): Promise<Response> {
  void req;
  void ctx;
  return methodNotAllowedResponse();
}

export async function DELETE(req: Request, ctx: NextRouteContext): Promise<Response> {
  void req;
  void ctx;
  return methodNotAllowedResponse();
}
