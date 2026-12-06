import { redactAssistantText } from "../assistant-policy";

const runError = { type: "RUN_ERROR", message: "The assistant could not complete this request." };

function publicEvent(event: Record<string, unknown>) {
  if (event.type === "RUN_STARTED" && typeof event.runId === "string" && /^[\w-]{1,128}$/.test(event.runId)) {
    return { type: event.type, runId: event.runId };
  }
  if (event.type === "TEXT_MESSAGE_CHUNK" && typeof event.delta === "string") {
    return { type: event.type, delta: redactAssistantText(event.delta) };
  }
  if (event.type === "title" && typeof event.title === "string") {
    return { type: event.type, title: redactAssistantText(event.title).slice(0, 120) };
  }
  if (event.type === "RUN_FINISHED") return { type: event.type };
  if (event.type === "RUN_ERROR") return runError;
}

export function assistantStream(
  upstream: Response, headers: Headers, signal: AbortSignal,
  read: (reader: ReadableStreamDefaultReader<Uint8Array>) => Promise<ReadableStreamReadResult<Uint8Array>>,
) {
  if (!upstream.body || upstream.headers.get("Content-Type")?.split(";")[0] !== "text/event-stream") {
    void upstream.body?.cancel().catch(() => {});
    return new Response(null, { status: 502, headers });
  }
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  let pending = "";
  let received = 0;
  let bufferedText = "";
  let terminalEvent = false;
  let terminalOutput = "";

  const flushText = () => {
    if (!bufferedText) return "";
    const event = {
      type: "TEXT_MESSAGE_CHUNK",
      delta: redactAssistantText(bufferedText),
    };
    bufferedText = "";
    return `data: ${JSON.stringify(event)}\n\n`;
  };
  const abort = () => { void reader.cancel().catch(() => {}); };
  const cleanup = () => signal.removeEventListener("abort", abort);
  signal.addEventListener("abort", abort, { once: true });

  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          signal.throwIfAborted();
          const { done, value } = await read(reader);
          signal.throwIfAborted();
          if (done) {
            if (pending.trim() || decoder.decode()) throw new Error("Incomplete assistant event");
            if (!terminalEvent) {
              throw new Error("Assistant stream ended before completion");
            }
            if (terminalOutput) {
              controller.enqueue(encoder.encode(terminalOutput));
            }
            cleanup();
            controller.close();
            return;
          }
          received += value.byteLength;
          if (received > 2_000_000) throw new Error("Assistant stream too large");
          pending += decoder.decode(value, { stream: true });
          if (pending.length > 256_000) throw new Error("Assistant event too large");
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          let output = "";
          for (const line of lines) {
            if (line.startsWith(":")) output += ": heartbeat\n\n";
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "[DONE]") continue;
            const parsed = JSON.parse(data);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("Invalid assistant event");
            }
            if (terminalEvent) {
              if (parsed.type === "title" &&
                  typeof parsed.title === "string") {
                continue;
              }
              throw new Error("Unexpected event after completion");
            }
            if (parsed?.type === "TEXT_MESSAGE_CHUNK" &&
                typeof parsed.delta === "string") {
              bufferedText += parsed.delta;
              if (bufferedText.length > 256_000) {
                throw new Error("Assistant text too large");
              }
              continue;
            }
            if (parsed.type === "RUN_FINISHED") {
              terminalEvent = true;
              terminalOutput += flushText();
            }
            if (parsed.type === "RUN_ERROR") {
              terminalEvent = true;
              bufferedText = "";
            }
            const event = publicEvent(parsed);
            if (event) {
              const encoded = `data: ${JSON.stringify(event)}\n\n`;
              if (terminalEvent) terminalOutput += encoded;
              else output += encoded;
            }
          }
          if (output) {
            controller.enqueue(encoder.encode(output));
            return;
          }
        }
      } catch {
        cleanup();
        abort();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(runError)}\n\n`));
        controller.close();
      }
    },
    cancel() {
      cleanup();
      return reader.cancel();
    },
  }), { status: upstream.status, headers });
}
