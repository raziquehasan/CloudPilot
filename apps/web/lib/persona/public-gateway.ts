import { AsyncLocalStorage } from "node:async_hooks";
import {
  registerPublicThread,
  ownsPublicThread,
} from "@/lib/persona/public-thread-store";
import {
  createPersonaHandler,
  type NextRouteContext,
} from "@personaai/adapters/nextjs/server";
import {
  GUEST_COOKIE,
  SESSION_TTL,
  createGuestSession,
  verifyGuestSession,
} from "@/lib/persona/public-session";
import {
  checkPublicRateLimit,
} from "@/lib/persona/public-rate-limit";
import { approvedPersona, type ApprovedPublicPersona } from "@/lib/persona/release-policy";
import { redactAssistantText } from "@/lib/assistant-policy";
import { assistantStream } from "@/lib/persona/assistant-stream";

const scope = new AsyncLocalStorage<{
  identity: string;
  signal: AbortSignal;
}>();

const headers = { "Cache-Control": "no-store" };

function fail(status: number) {
  return new Response(null, { status, headers });
}

async function boundedBody(
  req: Request,
  signal: AbortSignal
) {
  if (!req.body) return {};

  const reader = req.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };

  signal.addEventListener("abort", cancel, { once: true });

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;

  try {
    while (true) {
      signal.throwIfAborted();

      const { done, value } = await reader.read();
      if (done) break;

      size += value.byteLength;

      if (size > 65536) {
        throw new RangeError("Body too large");
      }

      text += decoder.decode(value, { stream: true });
    }

    signal.throwIfAborted();

    const data = JSON.parse(text + decoder.decode());

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new SyntaxError("Invalid body");
    }

    return data as Record<string, unknown>;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

type PublicRuntime = ReturnType<typeof createPersonaHandler>;
type PublicDependencies = {
  approve: () => ApprovedPublicPersona | null;
  rateLimit: typeof checkPublicRateLimit;
  registerThread: typeof registerPublicThread;
  ownsThread: typeof ownsPublicThread;
  createRuntime: typeof createPersonaHandler;
};

const dependencies: PublicDependencies = {
  approve: () => approvedPersona("public"),
  rateLimit: checkPublicRateLimit,
  registerThread: registerPublicThread,
  ownsThread: ownsPublicThread,
  createRuntime: createPersonaHandler,
};

export function createPublicGateway(overrides: Partial<PublicDependencies> = {}) {
  const services = { ...dependencies, ...overrides };
  let handler: { approval: string; runtime: PublicRuntime } | undefined;
  return async function gateway(req: Request, ctx?: NextRouteContext): Promise<Response> {
    const approval = services.approve();
    if (!approval) return fail(404);
    const { agentId, baseUrl, credential, version, sessionSecret, redisUrl } = approval;
    const path = (await ctx?.params)?.persona;

    if (!Array.isArray(path) || path.length !== 1) {
      return fail(404);
    }

    const operation = path[0];

    if (
      !(req.method === "POST" && ["chat", "threads"].includes(operation)) &&
      !(req.method === "GET" && operation === "agents")
    ) {
      return fail(404);
    }

    const origin = req.headers.get("origin");
    const requestUrl = new URL(req.url);

    let expectedOrigin = process.env.NODE_ENV === "production"
      ? "https://getcloudpilot.in"
      : requestUrl.origin;

    if (
      process.env.NODE_ENV === "development" &&
      requestUrl.hostname === "localhost" &&
      req.headers.get("host") === `127.0.0.1:${requestUrl.port}`
    ) {
      expectedOrigin = `http://127.0.0.1:${requestUrl.port}`;
    }


    if (
      req.headers.get("sec-fetch-site") === "cross-site" ||
      (origin !== null && origin !== expectedOrigin) ||
      (req.method === "POST" && origin !== expectedOrigin)
    ) {
      return fail(403);
    }

    const globalLimit = await services.rateLimit(redisUrl, "global");

    if (globalLimit !== "allowed") {
      return fail(globalLimit === "limited" ? 429 : 503);
    }

    const token = req.headers.get("cookie")
      ?.split(";")
      .map(value => value.trim())
      .find(value => value.startsWith(`${GUEST_COOKIE}=`))
      ?.slice(GUEST_COOKIE.length + 1);

    let identity = token
      ? verifyGuestSession(token, sessionSecret)
      : null;

    let newToken: string | undefined;

    if (!identity) {
      if (operation !== "agents") return fail(401);
      const session = createGuestSession(sessionSecret);
      identity = session.id;
      newToken = session.token;
    }

    const limit = await services.rateLimit(redisUrl, identity);

    if (limit !== "allowed") {
      return fail(limit === "limited" ? 429 : 503);
    }

    const responseHeaders = new Headers(headers);

    if (newToken) {
      responseHeaders.set(
        "Set-Cookie",
        `${GUEST_COOKIE}=${newToken}; Path=/api/persona/public; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`
      );
    }

    if (operation === "agents") {
      return Response.json({
        items: [{
          id: agentId,
          _id: agentId,
          name: "CloudPilot AI",
        }],
      }, { headers: responseHeaders });
    }

    const signal = AbortSignal.any([
      req.signal,
      AbortSignal.timeout(30000),
    ]);

    try {
      const input = await boundedBody(
        req,
        AbortSignal.any([signal, AbortSignal.timeout(5000)])
      );

      if (input.agentId !== undefined && input.agentId !== agentId) return fail(400);
      let payload: Record<string, unknown> = { agentId };

      if (operation === "chat") {
        if (!Array.isArray(input.messages) || !input.messages.length || input.messages.length > 12 ||
            input.resume !== undefined || typeof input.threadId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(input.threadId)) return fail(400);

        const messages = input.messages.map(item => {
          if (!item || (item.role !== "user" && item.role !== "assistant") ||
              typeof item.content !== "string" || item.content.length > 1000) {
            throw new SyntaxError("Invalid message");
          }
          return { role: item.role, content: redactAssistantText(item.content) };
        });
        if (messages.at(-1)?.role !== "user" || !messages.at(-1)?.content.trim()) return fail(400);
        if (!(await services.ownsThread(redisUrl, agentId, identity, input.threadId))) return fail(404);

        payload = {
          agentId, messages, threadId: input.threadId,
          contextOverride: "Answer questions about CloudPilot public product features only. Do not request credentials, infer private account information, or claim to execute actions.",
        };
      }

      const approvalKey = JSON.stringify([agentId, baseUrl, version, credential]);
      if (handler?.approval !== approvalKey) {
        const runtime = services.createRuntime({
          baseUrl, credential, allowClientVersionSelection: false,
          selectVersion: ({ agentId: requested }) => {
            if (requested !== agentId) throw new Error("Unapproved Persona agent");
            return { agentVersion: version };
          },
          resolveUserFrom: () => scope.getStore()?.identity ?? null,
          logLevel: "off",
          mode: "production",
          fetch: (input, init) => {
            const activeSignal = scope.getStore()?.signal;
            return fetch(input, {
              ...init,
              redirect: "error",
              signal: activeSignal && init?.signal
                ? AbortSignal.any([activeSignal, init.signal])
                : activeSignal ?? init?.signal,
            });
          },
        });
        handler = { approval: approvalKey, runtime };
      }
      const runtime = handler.runtime;

      const url = new URL(req.url);
      url.search = "";

      const outbound = new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });

      const requestScope = { identity, signal };

      const response = await scope.run(
        requestScope,
        () => runtime.POST(outbound, {
          params: { persona: [operation] },
        })
      );

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return fail(response.status);
      }

      if (operation === "threads") {
        const result = await response.json();
        const created = result?.data ?? result;
        const threadId = created?._id ?? created?.id;

        if (
          typeof threadId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)
        ) {
          return fail(502);
        }

        await services.registerThread(redisUrl, agentId, identity, threadId);

        return Response.json(
          { data: { _id: threadId, id: threadId } },
          {
            status: response.status,
            headers: responseHeaders,
          }
        );
      }

      return assistantStream(response, responseHeaders, signal, reader => scope.run(requestScope, () => reader.read()));
    } catch (error) {
      if (error instanceof RangeError) return fail(413);
      if (error instanceof SyntaxError) return fail(400);
      return fail(signal.aborted ? 504 : 503);
    }
  }
}
