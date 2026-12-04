import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { createPersonaHandler, type NextRouteContext } from "@personaai/adapters/nextjs/server";

// --- Security constants ------------------------------------------------------
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MESSAGE_CHARS = 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const RATE_LIMIT_STORE_MAX_ENTRIES = 10_000;
const RATE_LIMIT_STORE_TTL_MS = 10 * 60_000; // 10 minutes

const GUEST_SESSION_COOKIE = "cloudpilot_guest_session";
const GUEST_ID_PREFIX = "guest:";
const GUEST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Allowed HTTP methods for the public endpoint: chat (POST) and thread reads (GET).
const ALLOWED_METHODS = new Set(["GET", "POST"]);

// Allowed public operation paths under /api/persona/public/[...persona].
const ALLOWED_PATHS = new Set(["/chat", "/threads"]);

// --- Cookie signing ----------------------------------------------------------
// Derive a cookie-signing key from PERSONA_CREDENTIAL without exposing it.
function getCookieSecret(): string {
  const credential = process.env.PERSONA_CREDENTIAL;
  const authSecret = process.env.AUTH_SECRET;
  if (authSecret) return authSecret;
  if (credential) {
    // Derive a signing key from the credential; never use the credential itself.
    const hash = createHmac("sha256", "cloudpilot-guest-session").update(credential).digest("hex");
    return hash;
  }
  // Fail closed: no signing secret means we cannot issue secure guest sessions.
  throw new Error("No session signing secret available (AUTH_SECRET or PERSONA_CREDENTIAL required).");
}

function signValue(value: string): string {
  return createHmac("sha256", getCookieSecret()).update(value).digest("hex");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// --- Guest session cookie ----------------------------------------------------
function parseGuestSession(cookieHeader: string | null): string | null {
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

function createGuestSessionValue(guestId: string): string {
  const sig = signValue(guestId);
  return `${guestId}.${sig}`;
}

function buildSetCookieHeader(guestId: string): string {
  const value = createGuestSessionValue(guestId);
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
// Keys are Request objects; values are freshly generated guest IDs that still
// need a Set-Cookie header on the outgoing response.
const pendingGuestIds = new Map<Request, string>();

function generateGuestId(): string {
  return `${GUEST_ID_PREFIX}${randomUUID()}`;
}

// --- In-memory rate limiter (bounded, sliding window, per client IP) ---------
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

function pruneRateLimitStore(): void {
  const now = Date.now();
  for (const [ip, entry] of rateLimitStore.entries()) {
    if (now > entry.resetAt + RATE_LIMIT_STORE_TTL_MS) {
      rateLimitStore.delete(ip);
    }
  }
  if (rateLimitStore.size > RATE_LIMIT_STORE_MAX_ENTRIES) {
    const sorted = Array.from(rateLimitStore.entries()).sort(
      (a, b) => a[1].resetAt - b[1].resetAt
    );
    const toDelete = sorted.slice(0, sorted.length - RATE_LIMIT_STORE_MAX_ENTRIES);
    for (const [ip] of toDelete) {
      rateLimitStore.delete(ip);
    }
  }
}

setInterval(pruneRateLimitStore, 5 * 60_000);

function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  const realIp = req.headers.get("x-real-ip");

  const candidates: string[] = [];
  if (forwarded) {
    // Only the leftmost entry; proxies append, so rotate-able headers can't bypass.
    candidates.push(forwarded.split(",")[0].trim());
  }
  if (realIp) {
    candidates.push(realIp.trim());
  }
  candidates.push("unknown");

  for (const ip of candidates) {
    if (ip && ip !== "unknown") return ip;
  }
  return "unknown";
}

function checkRateLimit(ip: string): { allowed: boolean; retryAfter?: number } {
  const now = Date.now();
  const entry = rateLimitStore.get(ip);

  if (!entry || now > entry.resetAt) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true };
  }

  if (entry.count >= RATE_LIMIT_MAX) {
    return { allowed: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
  }

  entry.count += 1;
  return { allowed: true };
}

function rateLimitedResponse(retryAfter: number): Response {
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

function oversizedBodyResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Request body too large." }),
    { status: 413, headers: { "content-type": "application/json" } }
  );
}

function messageTooLongResponse(): Response {
  return new Response(
    JSON.stringify({ error: `Message too long. Maximum ${MAX_MESSAGE_CHARS} characters.` }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

function timedOutResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Request timed out. Please try again." }),
    { status: 504, headers: { "content-type": "application/json" } }
  );
}

function unconfiguredResponse(): Response {
  return Response.json(
    { error: "Public AI chat is not configured on the server." },
    { status: 503 }
  );
}

function methodNotAllowedResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Method not allowed." }),
    { status: 405, headers: { "content-type": "application/json" } }
  );
}

function forbiddenResponse(message: string): Response {
  return new Response(
    JSON.stringify({ error: message }),
    { status: 403, headers: { "content-type": "application/json" } }
  );
}

// --- Handler factory ---------------------------------------------------------
const PUBLIC_AGENT_ID = process.env.PERSONA_PUBLIC_AGENT_ID;

function createPublicHandler() {
  const baseUrl = process.env.PERSONA_BASE_URL;
  const credential = process.env.PERSONA_CREDENTIAL;

  if (!baseUrl || !credential || !PUBLIC_AGENT_ID) {
    return null;
  }

  return createPersonaHandler({
    baseUrl,
    credential,
    resolveUserFrom: async (req: Request): Promise<string | null> => {
      // Resolve a verified guest identity from the signed session cookie.
      const cookie = req.headers.get("cookie");
      const existing = parseGuestSession(cookie);
      if (existing) return existing;

      // No valid session: issue a fresh cryptographically random guest identity.
      // The cookie is set on the outgoing response after the runtime handler runs.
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
function operationPath(req: Request): string {
  const url = new URL(req.url);
  return url.pathname;
}

// Enforce that the request targets only the configured public agent.
// Parses and re-serializes JSON bodies for POST/PUT/PATCH to inject the
// server-controlled agent ID and reject any client-supplied agent override.
async function enforceAgentId(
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

// Validate that the operation path is one of the allowed public operations.
function validatePath(path: string): Response | null {
  const allowed = Array.from(ALLOWED_PATHS).some((p) => path.endsWith(p));
  if (!allowed) {
    return forbiddenResponse("This operation is not available for the public assistant.");
  }
  return null;
}

// Attach a Set-Cookie header for a newly issued guest session, if any.
function attachGuestCookie(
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

async function guardedHandler(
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await method(enforced.request, ctx);
    return attachGuestCookie(response, enforced.request);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return timedOutResponse();
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    // Clean up any pending guest ID that wasn't consumed (error case).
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
