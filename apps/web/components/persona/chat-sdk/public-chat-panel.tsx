"use client";

import * as React from "react";
import { XIcon, ArrowUpIcon, SquareIcon } from "@phosphor-icons/react";
import { ArrowRight } from "lucide-react";
import { PersonaProvider, useChat, type PersonaMessage } from "@personaai/react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { PersonaLauncherIcon } from "./persona-launcher-icon";
import { discoverPersonaAgent } from "@/lib/persona/discover-agent";

// --- Simple markdown renderer (no external dependency) ----------------------
// Handles bold, italic, inline code, fenced code blocks, links, and paragraphs.
// Escapes HTML to prevent XSS from user-controlled model output.
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderMarkdown(text: string): React.ReactNode {
  // Split into lines to handle block-level constructs.
  const lines = text.split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const codeFence = line.startsWith("```");
    if (codeFence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing ```
      blocks.push(
        <div key={blocks.length} className="relative my-2">
          <pre className="rounded-lg border border-zinc-200 bg-zinc-950 p-3 text-xs font-mono text-zinc-300 overflow-x-auto dark:bg-zinc-900 dark:border-zinc-800">
            <code className="language-">{escapeHtml(codeLines.join("\n"))}</code>
          </pre>
        </div>
      );
      continue;
    }

    // Collect paragraph lines until blank line or code fence
    const paraLines: string[] = [];
    while (i < lines.length && lines[i] !== "" && !lines[i].match(/^```/)) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      const paraHtml = renderInlineMarkdown(paraLines.join("\n"));
      blocks.push(
        <p key={blocks.length} className="leading-relaxed">
          {paraHtml}
        </p>
      );
    }
    if (i < lines.length && lines[i] === "") i++; // skip blank line
  }

  if (blocks.length === 0) {
    blocks.push(renderInlineMarkdown(text));
  }

  return blocks;
}

function renderInlineMarkdown(text: string): React.ReactNode {
  // Tokenize: preserve order of bold, italic, code, and links.
  const tokenRegex =
    /(\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  const parts = text.split(tokenRegex);

  return parts.map((part, index) => {
    if (!part) return null;

    // Bold: **text** or __text__
    const boldMatch = part.match(/^\*\*(.+)\*\*$|^__(.+)__$/);
    if (boldMatch) {
      return (
        <strong key={index} className="font-semibold">
          {escapeHtml(boldMatch[1] ?? boldMatch[2])}
        </strong>
      );
    }

    // Italic: *text* or _text_ (but not already handled by bold above)
    const italicMatch = part.match(/^\*(.+)\*$|^_(.+)_$/);
    if (italicMatch) {
      return (
        <em key={index} className="italic">
          {escapeHtml(italicMatch[1] ?? italicMatch[2])}
        </em>
      );
    }

    // Inline code: `code`
    const codeMatch = part.match(/^`(.+)$/);
    if (codeMatch && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={index}
          className="rounded bg-zinc-100 px-[0.2rem] py-[0.1rem] font-mono text-zinc-900 dark:bg-zinc-900 dark:text-zinc-300"
        >
          {escapeHtml(part.slice(1, -1))}
        </code>
      );
    }

    // Link: [text](url)
    const linkMatch = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const url = URL.canParse(linkMatch[2]) ? new URL(linkMatch[2]) : null;
      if (!url || url.protocol !== "https:" || url.username || url.password) {
        return <span key={index}>{linkMatch[1]}</span>;
      }
      return (
        <a
          key={index}
          href={url.href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-600 underline underline-offset-4 hover:text-blue-500 dark:text-blue-400 dark:hover:text-blue-300"
        >
          {escapeHtml(linkMatch[1])}
        </a>
      );
    }

    return <span key={index}>{escapeHtml(part)}</span>;
  });
}

const WELCOME_MESSAGE =
  "Hi! I'm CloudPilot AI. How can I help you today?";

const SUGGESTED_QUESTIONS = [
  "What is CloudPilot?",
  "How do I deploy an application?",
  "What monitoring features are available?",
  "How does CloudPilot recovery work?",
];

function PublicChatBubble({ message }: { message: PersonaMessage }) {
  const isUser = message.role === "user";
  const isStreaming = message.isStreaming === true;

  return (
    <div
      className={cn(
        "flex gap-3 mb-3",
        isUser ? "justify-end" : "justify-start"
      )}
    >
      <div
        className={cn(
          "max-w-[80%] rounded-lg border px-3 py-2 text-sm leading-relaxed break-words shadow-xs",
          isUser
            ? "bg-zinc-900 text-zinc-50 dark:bg-zinc-800 dark:text-zinc-100 border-zinc-800 dark:border-zinc-600"
            : "bg-zinc-50 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50 border-zinc-200 dark:border-zinc-800"
        )}
      >
        {isUser ? (
          message.content
        ) : (
          <span className="leading-relaxed">{renderMarkdown(message.content)}</span>
        )}
        {isStreaming && <span className="animate-pulse">…</span>}
      </div>
    </div>
  );
}

function PublicEmptyState({ onSelectPrompt }: { onSelectPrompt: (text: string) => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center pt-6 text-zinc-500 dark:text-zinc-400">
      <div className="flex flex-col items-center gap-3 mb-6">
        <p className="text-sm font-semibold">{`Hi! I'm CloudPilot AI.`}</p>
        <p className="text-xs text-zinc-400 dark:text-zinc-500">
          Your DevOps assistant
        </p>
      </div>
      <p className="text-sm max-w-[240px] text-center">
        {WELCOME_MESSAGE}
      </p>
      <div className="mt-6 flex flex-col gap-2 w-full max-w-[260px]">
        {SUGGESTED_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => void onSelectPrompt(q)}
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 transition-colors"
          >
            <span>{q}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function PublicUnavailableState({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center pt-6 text-zinc-500 dark:text-zinc-400">
      <div className="flex flex-col items-center gap-3 mb-6">
        <p className="text-sm font-semibold text-zinc-600 dark:text-zinc-400">
          Public AI assistant unavailable
        </p>
      </div>
      <p className="text-sm max-w-[240px] text-center text-zinc-500 dark:text-zinc-500">
        The public chatbot is not configured on this server. Please try again later.
      </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          className="mt-6 text-[12px]"
        >
          <ArrowRight className="size-4 shrink-0" />
          Retry
        </Button>
    </div>
  );
}

function PublicChatView({
  isOpen,
  setOpen,
}: {
  isOpen: boolean;
  setOpen: (open: boolean) => void;
}) {
  const {
    messages,
    input,
    setInput,
    sendMessage,
    isStreaming,
    isLoading,
    error,
    stop,
    startNewChat,
  } = useChat();

  const [suggestedVisible, setSuggestedVisible] = React.useState(true);
  const [isSending, setIsSending] = React.useState(false);
  const messagesEndRef = React.useRef<HTMLDivElement>(null);

  const handleSendPrompt = (text: string) => {
    setSuggestedVisible(false);
    setIsSending(true);
    void sendMessage(text).finally(() => setIsSending(false));
  };

  const handleSubmit = (content: string) => {
    setSuggestedVisible(false);
    setIsSending(true);
    void sendMessage(content).finally(() => setIsSending(false));
  };

  // Scroll to bottom when messages change
  React.useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  React.useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, setOpen]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="CloudPilot AI"
      className={cn(
        "fixed z-50 flex flex-col",
        "bottom-[92px] right-4 sm:bottom-[104px] sm:right-8",
        "w-full sm:max-w-[420px] h-[min(85dvh,560px)] sm:max-h-[600px]",
        "rounded-2xl border border-zinc-200 bg-white text-zinc-950 shadow-2xl ring-1 ring-zinc-950/10",
        "dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50",
        "transition-all duration-300 ease-out"
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div className="flex items-center gap-2">
          <div className="size-6 rounded-lg bg-zinc-100 flex items-center justify-center dark:bg-zinc-800">
            <PersonaLauncherIcon />
          </div>
          <div>
            <p className="text-sm font-semibold leading-none">CloudPilot AI</p>
            <p className="text-[11px] font-medium text-zinc-500 leading-none dark:text-zinc-400">
              Your DevOps assistant
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close chat"
          onClick={() => setOpen(false)}
          className="rounded-full size-8"
        >
          <XIcon className="size-4" />
        </Button>
      </div>

      <div className="flex-1 min-h-0 relative overflow-hidden">
        <ScrollArea className="h-full p-4">
          {isLoading && messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center pt-16">
              <Spinner className="size-5 text-muted-foreground" />
              <p className="mt-2 text-xs text-muted-foreground">Connecting…</p>
            </div>
          ) : messages.length === 0 && suggestedVisible ? (
            <PublicEmptyState onSelectPrompt={handleSendPrompt} />
          ) : (
            <>
              <div className="flex flex-col gap-3">
                {messages.map((m) => (
                  <PublicChatBubble key={m.id} message={m} />
                ))}
                <div ref={messagesEndRef} />
              </div>
              {error && (
                <div className="mt-3 rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
                  The assistant could not complete this request.
                  <button
                    type="button"
                    onClick={() => startNewChat()}
                    className="ml-2 text-xs underline underline-offset-2 hover:opacity-80"
                  >
                    Start over
                  </button>
                </div>
              )}
            </>
          )}
        </ScrollArea>
        {isStreaming && (
          <div className="absolute bottom-[100px] left-0 right-0 px-4 pb-1 sm:bottom-[112px]">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              <span>Assistant is typing…</span>
            </div>
          </div>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!input.trim() || isSending) return;
          handleSubmit(input);
          setInput("");
        }}
        className="flex shrink-0 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800"
      >
        <div className="relative flex items-center gap-2 w-full">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!input.trim() || isSending) return;
                handleSubmit(input);
                setInput("");
              }
            }}
            placeholder="Ask anything…"
            className={cn(
              "flex-1 min-h-[34px] max-h-[100px] resize-none border-0 bg-transparent px-0 py-1.5 text-sm font-normal text-zinc-950 placeholder-zinc-500 outline-none focus:ring-0",
              "dark:text-zinc-50 dark:placeholder-zinc-500"
            )}
            rows={1}
            disabled={isStreaming || isSending}
            style={{ minHeight: "34px" }}
          />
          {isStreaming ? (
            <Button
              type="button"
              variant="destructive"
              size="icon-sm"
              aria-label="Stop generating"
              disabled={isSending}
              onClick={stop}
              className="size-9"
            >
              <SquareIcon weight="fill" className="size-4" />
            </Button>
          ) : (
            <Button
              type="submit"
              variant="default"
              size="icon-sm"
              disabled={!input.trim() || isSending}
              className={cn(
                "size-9",
                (!input.trim() || isSending) && "pointer-events-none opacity-40"
              )}
            >
              <ArrowUpIcon className="size-4" />
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}

export function PublicChatPanel({
  open,
  defaultOpen = false,
  onOpenChange,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const isControlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const [retryKey, setRetryKey] = React.useState(0);
  const isOpen = isControlled ? open : uncontrolledOpen;
  const [discovery, setDiscovery] = React.useState<{ key: number; id: string | null }>();
  React.useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    void discoverPersonaAgent("/api/persona/public", controller.signal).then(
      id => { if (!controller.signal.aborted) setDiscovery({ key: retryKey, id }); },
      () => { if (!controller.signal.aborted) setDiscovery({ key: retryKey, id: null }); },
    );
    return () => controller.abort();
  }, [isOpen, retryKey]);
  const agentId = discovery?.key === retryKey ? discovery.id : null;

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange]
  );

  const launcherButton = (
    <button
      type="button"
      aria-label="Open CloudPilot AI assistant"
      aria-expanded={false}
      onClick={() => setOpen(true)}
      className="fixed bottom-4 right-4 z-50 flex size-14 items-center justify-center rounded-full bg-zinc-900 text-white shadow-xl shadow-black/20 ring-1 ring-zinc-900/10 transition-transform duration-150 hover:scale-105 focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none active:scale-95 sm:bottom-6 sm:right-6 dark:bg-white dark:text-zinc-900 dark:shadow-zinc-900/20 dark:ring-zinc-900/10"
    >
      <PersonaLauncherIcon />
    </button>
  );

  // When the public agent ID is not configured, show an unavailable state
  // inside the chat panel instead of silently hiding the launcher. This
  // ensures visitors are aware the feature exists but is not operational.
  if (!agentId) {
    return (
      <>
        {launcherButton}
        {isOpen && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="CloudPilot AI"
            className={cn(
              "fixed z-50 flex flex-col",
              "bottom-[92px] right-4 sm:bottom-[104px] sm:right-8",
              "w-full sm:max-w-[420px] h-[min(85dvh,560px)] sm:max-h-[600px]",
              "rounded-2xl border border-zinc-200 bg-white text-zinc-950 shadow-2xl ring-1 ring-zinc-950/10",
              "dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50",
              "transition-all duration-300 ease-out"
            )}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <div className="size-6 rounded-lg bg-zinc-100 flex items-center justify-center dark:bg-zinc-800">
                  <PersonaLauncherIcon />
                </div>
                <div>
                  <p className="text-sm font-semibold leading-none">CloudPilot AI</p>
                  <p className="text-[11px] font-medium text-zinc-500 leading-none dark:text-zinc-400">
                    Your DevOps assistant
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Close chat"
                onClick={() => setOpen(false)}
                className="rounded-full size-8"
              >
                <XIcon className="size-4" />
              </Button>
            </div>
            {discovery?.key !== retryKey ? <p role="status" className="p-4 text-sm">Checking assistant availability…</p> :
            <PublicUnavailableState
              onRetry={() => {
                setRetryKey((k) => k + 1);
              }}
            />}
          </div>
        )}
      </>
    );
  }

  return (
    <PersonaProvider
      key={retryKey}
      baseUrl="/api/persona/public"
      defaultAgentId={agentId}
      logLevel="off"
    >
      {!isOpen && launcherButton}
      <PublicChatView isOpen={isOpen} setOpen={setOpen} />
    </PersonaProvider>
  );
}
