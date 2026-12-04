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

let handler: ReturnType<typeof createPersonaHandler> | undefined;

async function gateway(
  req: Request,
  ctx?: NextRouteContext
): Promise<Response> {
  if (
    process.env.NODE_ENV !== "development" ||
    process.env.PERSONA_PUBLIC_ENABLED !== "true"
  ) {
    return fail(404);
  }

  const agentId = process.env.PERSONA_PUBLIC_AGENT_ID;
  const baseUrl = process.env.PERSONA_BASE_URL;
  const credential = process.env.PERSONA_CREDENTIAL;
  const secret = process.env.PERSONA_PUBLIC_SESSION_SECRET;

  if (
    !agentId || !baseUrl || !credential ||
    !secret || secret.length < 32 ||
    agentId === process.env.PERSONA_ASSISTANT_AGENT_ID
  ) {
    return fail(503);
  }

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

  let expectedOrigin = requestUrl.origin;

  if (
    process.env.NODE_ENV === "development" &&
    requestUrl.hostname === "localhost" &&
    req.headers.get("host") === `127.0.0.1:${requestUrl.port}`
  ) {
    expectedOrigin = `http://127.0.0.1:${requestUrl.port}`;
  }

  console.info("[Persona Public Origin]", {
    origin,
    requestOrigin: new URL(req.url).origin,
    host: req.headers.get("host"),
    fetchSite: req.headers.get("sec-fetch-site"),
  });

  if (
    req.headers.get("sec-fetch-site") === "cross-site" ||
    (req.method === "POST" && origin !== expectedOrigin)
  ) {
    return fail(403);
  }

  const globalLimit = await checkPublicRateLimit("global");

  if (globalLimit !== "allowed") {
    return fail(globalLimit === "limited" ? 429 : 503);
  }

  const token = req.headers.get("cookie")
    ?.split(";")
    .map(value => value.trim())
    .find(value => value.startsWith(`${GUEST_COOKIE}=`))
    ?.slice(GUEST_COOKIE.length + 1);

  let identity = token
    ? verifyGuestSession(token, secret)
    : null;

  let newToken: string | undefined;

  if (!identity) {
    const session = createGuestSession(secret);
    identity = session.id;
    newToken = session.token;
  }

  const limit = await checkPublicRateLimit(identity);

  if (limit !== "allowed") {
    return fail(limit === "limited" ? 429 : 503);
  }

  const responseHeaders = new Headers(headers);

  if (newToken) {
    responseHeaders.set(
      "Set-Cookie",
      `${GUEST_COOKIE}=${newToken}; Path=/api/persona/public; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL}`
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

    let payload: Record<string, unknown>;

    if (operation === "threads") {
      if (
        input.agentId !== undefined &&
        input.agentId !== agentId
      ) {
        return fail(400);
      }

      payload = { agentId };
    } else {
    if (
      !Array.isArray(input.messages) ||
      !input.messages.length ||
      input.messages.length > 12 ||
      input.resume !== undefined ||
      (input.agentId !== undefined && input.agentId !== agentId)
    ) {
      return fail(400);
    }

    const messages = input.messages.map(item => {
      if (
        !item || typeof item !== "object" ||
        !["user", "assistant"].includes(item.role) ||
        typeof item.content !== "string" ||
        item.content.length > 1000
      ) {
        throw new SyntaxError("Invalid message");
      }

      return {
        role: item.role,
        content: item.content,
      };
    });

    if (
      messages.at(-1)?.role !== "user" ||
      !messages.at(-1)?.content.trim()
    ) {
      return fail(400);
    }

      if (
        typeof input.threadId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(input.threadId)
      ) {
        return fail(400);
      }

      if (!(await ownsPublicThread(identity, input.threadId))) {
        return fail(404);
      }

      payload = {
        agentId,
        messages,
        threadId: input.threadId,
      };
    }

    handler ??= createPersonaHandler({
      baseUrl,
      credential,
      defaultEnvironment: "production",
      allowClientVersionSelection: false,
      resolveUserFrom: () => scope.getStore()?.identity ?? null,
      logLevel: "warn",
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
      () => handler!.POST(outbound, {
        params: { persona: [operation] },
      })
    );

    if (!response.ok) {
      console.warn("[Persona Upstream Status]", response.status);
      console.warn("[Persona Upstream Status]", response.status);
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

      await registerPublicThread(identity, threadId);

      return Response.json(
        { data: { _id: threadId, id: threadId } },
        {
          status: response.status,
          headers: responseHeaders,
        }
      );
    }

    const contentType = response.headers.get("content-type");

    if (contentType) {
      responseHeaders.set("Content-Type", contentType);
    }

    const reader = response.body?.getReader();

    if (!reader) {
      return new Response(null, {
        status: response.status,
        headers: responseHeaders,
      });
    }

    const abort = () => {
      void reader.cancel().catch(() => {});
    };

    signal.addEventListener("abort", abort, { once: true });

    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          signal.throwIfAborted();
          const chunk = await scope.run(
            requestScope,
            () => reader.read()
          );
          signal.throwIfAborted();

          if (chunk.done) {
            signal.removeEventListener("abort", abort);
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch {
          signal.removeEventListener("abort", abort);
          abort();
          controller.error(new Error("Chat connection ended"));
        }
      },
      cancel() {
        signal.removeEventListener("abort", abort);
        return reader.cancel();
      },
    }), {
      status: response.status,
      headers: responseHeaders,
    });
  } catch (error) {
    if (error instanceof RangeError) return fail(413);
    if (error instanceof SyntaxError) return fail(400);
    return fail(signal.aborted ? 504 : 503);
  }
}

function unavailable() {
  return fail(404);
}

export {
  gateway as GET,
  gateway as POST,
  unavailable as HEAD,
  unavailable as PUT,
  unavailable as PATCH,
  unavailable as DELETE,
  unavailable as OPTIONS,
};
