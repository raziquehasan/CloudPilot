"use client";

import * as React from "react";
import {
  DotsThreeVerticalIcon,
  FolderOpenIcon,
  ListIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  SidebarSimpleIcon,
  TerminalIcon,
  TrashIcon,
  XIcon,
} from "@phosphor-icons/react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChatScroller, ChatScrollerItem } from "./chat-scroller";
import { ChatMessage } from "./chat-message";
import { ChatComposer } from "./chat-composer";
import { ChatEmptyState, type ChatStarterPrompt } from "./chat-empty-state";
import { Spinner } from "@/components/ui/spinner";
import { InterruptPanel } from "./interrupt-panel";
import { TodoChecklist } from "./todo-checklist";
import { SubagentSheet } from "./subagent-sheet";
import { MemoryWorkspaceDialog } from "./memory-workspace-dialog";
import { SandboxTerminalDialog } from "./sandbox-terminal-dialog";
import { AgentPicker, type PersonaAgentOption } from "./agent-picker";
import { flattenSubagentActivity } from "./message-grouping";
import {
  type PersonaMessage,
  type PersonaStreamingEvent,
} from "@personaai/react";
import {
  usePersonaChatWidget,
  type UsePersonaChatWidgetOptions,
} from "./use-persona-chat-widget";

// "New chat" glyph — an open rounded square with an angled pencil, matching
// the requested icon. Uses currentColor so the color can be adjusted via the
// surrounding text color / className.
function NewChatIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {/* Open rounded square */}
      <path d="M10.5 4H7.5C5.567 4 4 5.567 4 7.5V16.5C4 18.433 5.567 20 7.5 20H16.5C18.433 20 20 18.433 20 16.5V13.5" />
      {/* Angled pencil */}
      <path d="M16.38 4.62A2.121 2.121 0 0 1 19.38 7.62L13 14L9 15L10 11Z" />
    </svg>
  );
}


export interface PersonaChatViewClassNames {
  root?: string;
  threadList?: string;
  scroller?: string;
  composer?: string;
}

export interface PersonaMessageSlotProps {
  message: PersonaMessage;
  reasoningPhases?: PersonaMessage[];
  onOpenSubagent?: (toolCallId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
  onSendMessage?: (text: string) => void;
}

export interface PersonaChatViewComponents {
  /** Replaces the whole per-message row (avatar/bubble/tool-trace/markdown). */
  Message?: React.ComponentType<PersonaMessageSlotProps>;
  /** Replaces the empty-conversation state. */
  EmptyState?: React.ComponentType<{
    title: string;
    description?: string;
    starterPrompts?: ChatStarterPrompt[];
    onSelectPrompt?: (template: string) => void;
  }>;
}

export interface PersonaChatViewProps extends UsePersonaChatWidgetOptions {
  title?: string;
  /**
   * Agents offered in the header's top-left picker. When provided (2+),
   * picking one stops any in-flight stream, starts a fresh conversation and
   * sends subsequent messages to the picked Agent (`agentId` prop becomes
   * the initial selection only). Omit for a single-Agent chat with no picker.
   */
  agents?: PersonaAgentOption[];
  emptyTitle?: string;
  emptyDescription?: string;
  starterPrompts?: ChatStarterPrompt[];
  placeholder?: string;
  /** @default "sidebar-main" */
  layout?: "sidebar-main" | "stacked";
  /** @default true — ignored when layout is "stacked". */
  showThreadList?: boolean;
  /** Which edge the desktop thread list sits on. @default "left" */
  threadListSide?: "left" | "right";
  /** Show a control to collapse the desktop thread list. @default false */
  threadListCollapsible?: boolean;
  /**
   * Render the thread list as a drawer over the conversation instead of a
   * column that shrinks it — the panel keeps its width when it opens.
   * @default false
   */
  threadListOverlay?: boolean;
  /** Controlled collapsed state for the desktop thread list. */
  threadListCollapsed?: boolean;
  /** Initial collapsed state when `threadListCollapsed` isn't supplied. @default false */
  defaultThreadListCollapsed?: boolean;
  onThreadListCollapsedChange?: (collapsed: boolean) => void;
  /** Pinned below the thread rows — e.g. the signed-in account's avatar. */
  threadListFooter?: React.ReactNode;
  /** @default true */
  showComposer?: boolean;
  /** Renders a "Files" button that opens the active Agent's memory + workspace files (read/write/delete). @default true */
  showFiles?: boolean;
  /** Renders a "Terminal" button — only shown when the active Agent has `sandboxEnabled: true` — replaying its live `execute` tool calls. @default true */
  showTerminal?: boolean;
  /** Renders a "Connected accounts" button (only when the Agent has user-mode MCP connectors) listing each one with Connect/Reconnect and Revoke. @default true */
  showConnections?: boolean;
  /** Extra controls appended to the main header's right-side action group. */
  headerActions?: React.ReactNode;
  /**
   * CSS custom properties that override this app's shadcn tokens for just
   * this view (`--primary`, `--radius`, `--background`, …) — every visual
   * surface underneath is already bound to these vars via Tailwind, so
   * theming never means forking a component.
   */
  theme?: React.CSSProperties;
  classNames?: PersonaChatViewClassNames;
  /** Slot overrides — each receives the same props the default component gets. */
  components?: PersonaChatViewComponents;
  /** Wrap or replace a message's default render without losing the default. */
  renderMessage?: (
    message: PersonaMessage,
    reasoningPhases: PersonaMessage[] | undefined,
    defaultRender: () => React.ReactNode
  ) => React.ReactNode;
  emptyState?: React.ReactNode;
  loadingState?: React.ReactNode;
  errorState?: React.ReactNode | ((error: Error) => React.ReactNode);
  /** Raw AG-UI event passthrough (tool calls, steps, subagent activity). */
  onEvent?: (event: PersonaStreamingEvent) => void;
  className?: string;
}

/**
 * Assembled chat widget — thread list + message feed + composer — built
 * entirely on `usePersonaChatWidget` (itself built on `@personaai/react`'s
 * `useChat`/`useThreads`/`useFiles`/`useVoice`). Every component underneath
 * (`ChatMessage`, `ChatComposer`, …) consumes `@personaai/react`'s own types
 * directly, no parallel vocabulary; this file is the SDK-first glue + the
 * configurability seams (`layout`, `theme`, `classNames`, `components`,
 * `render*`) on top of it.
 *
 * Throws (via `usePersonaContext`, called deep inside `useChat`) with a
 * clear message if rendered outside `<PersonaProvider baseUrl>`.
 */
export function PersonaChatView({
  agentId,
  chatAgentVersion,
  context,
  readOnlyAssistant = false,
  threadId,
  onThreadChange,
  agents,
  onEvent,
  title = "Assistant",
  emptyTitle = "How can I help?",
  emptyDescription,
  starterPrompts,
  placeholder,
  layout = "sidebar-main",
  showThreadList = true,
  threadListSide = "left",
  threadListCollapsible = false,
  threadListOverlay = false,
  threadListCollapsed: controlledThreadsCollapsed,
  defaultThreadListCollapsed = false,
  onThreadListCollapsedChange,
  threadListFooter,
  showComposer = true,
  showFiles = true,
  showTerminal = true,
  headerActions,
  theme,
  classNames = {},
  components = {},
  renderMessage,
  emptyState,
  loadingState,
  errorState,
  className,
}: PersonaChatViewProps) {
  // The picker's controlled selection — starts at the `agentId` prop and
  // changes only through the picker, so switching agents doesn't fight
  // whatever re-renders the prop came from.
  const [selectedAgentId, setSelectedAgentId] = React.useState(agentId);
  const canShowAgentPicker = !!agents && agents.length > 1;

  const {
    activeThreadId,
    threads,
    threadsLoading,
    threadsError,
    refreshThreads,
    handleSelectThread,
    handleNewChat,
    deleteThread,
    renameThread,
    messages,
    input,
    setInput,
    isStreaming,
    isLoadingHistory,
    error,
    interrupt,
    todos,
    handleSend,
    handleDecideHitl,
    handleSubmitClarification,
    stop,
    reload,
    openWorkspaceFile,
    presentedFile,
    dismissPresentedFile,
    sandboxCommands,
    attachments,
  } = usePersonaChatWidget({
    agentId: selectedAgentId,
    context,
    readOnlyAssistant,
    chatAgentVersion,
    threadId,
    onThreadChange,
    onEvent,
  });

  // Opening a thread started with another Agent (deep link, sidebar, browser
  // back/forward) moves the picker to that Agent. Adjusting during render —
  // guarded so it happens once per thread change — avoids a paint with the
  // wrong Agent, and a pending switch isn't undone before the URL follows.
  const activeThreadAgentId = React.useMemo(() => {
    if (!activeThreadId) return undefined;
    const thread = threads.find((t) => t._id === activeThreadId);
    if (!thread) return undefined;
    return typeof thread.agentId === "string" ? thread.agentId : thread.agentId?._id;
  }, [activeThreadId, threads]);
  const [syncedThreadId, setSyncedThreadId] = React.useState<string | undefined>(undefined);
  if (activeThreadId !== syncedThreadId) {
    if (!activeThreadId) {
      setSyncedThreadId(undefined);
    } else if (activeThreadAgentId) {
      setSyncedThreadId(activeThreadId);
      if (activeThreadAgentId !== selectedAgentId) setSelectedAgentId(activeThreadAgentId);
    }
  }

  const [openSubagentFor, setOpenSubagentFor] = React.useState<string | null>(null);
  const [filesOpen, setFilesOpen] = React.useState(false);
  const [terminalOpen, setTerminalOpen] = React.useState(false);
  const isFilesSheetOpen = filesOpen || !!presentedFile;
  // Workspace files are Agent-scoped, not Thread-scoped (shared across every
  // conversation with that Agent) — prefer the active thread's own agentId
  // (authoritative for which agent this conversation is actually with) over
  // the `agentId` prop, which only matters before any thread exists yet.
  // The Thread's own populated agentId already carries sandboxEnabled (same
  // place name/avatar come from) — deliberately NOT sourced from Agent
  // discovery (`useAgents()`), which only ever lists Agents that are either
  // `visibility: "public"` or owned by this external user; a Project-owned,
  // non-public Agent this Subject is already authorized to chat with (they
  // have a real Thread with it) would never show up there.
  const { activeAgentId, activeThreadSandboxEnabled } = React.useMemo(() => {
    const thread = threads.find((t) => t._id === activeThreadId);
    if (!thread) return { activeAgentId: agentId, activeThreadSandboxEnabled: false };
    if (typeof thread.agentId === "string") {
      return { activeAgentId: thread.agentId || agentId, activeThreadSandboxEnabled: false };
    }
    return {
      activeAgentId: thread.agentId?._id || agentId,
      activeThreadSandboxEnabled: !!thread.agentId?.sandboxEnabled,
    };
  }, [threads, activeThreadId, agentId]);
  const canShowTerminal = !readOnlyAssistant && showTerminal && activeThreadSandboxEnabled;
  const subagentMessages: PersonaMessage[] = React.useMemo(() => {
    if (!openSubagentFor) return [];
    for (const { message } of messages) {
      const call = message.toolCalls?.find((tc) => tc.toolCallId === openSubagentFor);
      if (call?.subagentActivity) return flattenSubagentActivity(call.toolCallId, call.subagentActivity);
    }
    return [];
  }, [messages, openSubagentFor]);

  const MessageComponent = components.Message;
  const EmptyStateComponent = components.EmptyState ?? ChatEmptyState;

  const renderOneMessage = (message: PersonaMessage, reasoningPhases: PersonaMessage[] | undefined) => {
    const defaultRender = () =>
      MessageComponent ? (
        <MessageComponent
          message={message}
          reasoningPhases={reasoningPhases}
          onOpenSubagent={setOpenSubagentFor}
          onOpenWorkspaceFile={openWorkspaceFile}
          onSendMessage={handleSend}
        />
      ) : (
        <ChatMessage
          readOnlyAssistant={readOnlyAssistant}
          message={message}
          reasoningPhases={reasoningPhases}
          todos={todos}
          onOpenSubagent={setOpenSubagentFor}
          onOpenWorkspaceFile={openWorkspaceFile}
          onSendMessage={handleSend}
        />
      );
    return renderMessage ? renderMessage(message, reasoningPhases, defaultRender) : defaultRender();
  };

  const showThreads = layout === "sidebar-main" && showThreadList;
  // Below `md` the thread list moves into a slide-over sheet; this tracks it.
  const [threadsOpen, setThreadsOpen] = React.useState(false);
  // Desktop-only collapse; the mobile sheet has its own dismiss.
  const [uncontrolledThreadsCollapsed, setUncontrolledThreadsCollapsed] = React.useState(
    defaultThreadListCollapsed
  );
  const threadsCollapsed =
    controlledThreadsCollapsed ?? uncontrolledThreadsCollapsed;
  const setThreadsCollapsed = React.useCallback(
    (collapsed: boolean) => {
      if (controlledThreadsCollapsed === undefined) {
        setUncontrolledThreadsCollapsed(collapsed);
      }
      onThreadListCollapsedChange?.(collapsed);
    },
    [controlledThreadsCollapsed, onThreadListCollapsedChange]
  );

  const [renamingThreadId, setRenamingThreadId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState("");
  // Escape unmounts the input, which also fires onBlur — skip the commit then.
  const renameCancelledRef = React.useRef(false);

  // Rows reflect these immediately while the request runs; the SDK patches
  // `threads` on success, and dropping the override is a no-op rollback on
  // failure because `threads` still holds the previous title.
  const [titleOverrides, setTitleOverrides] = React.useState<Record<string, string>>({});
  const [pendingDeleteIds, setPendingDeleteIds] = React.useState<ReadonlySet<string>>(new Set());
  const [threadSearch, setThreadSearch] = React.useState("");
  const displayThreads = React.useMemo(
    () =>
      threads
        .filter((t) => !pendingDeleteIds.has(t._id))
        .map((t) => (titleOverrides[t._id] ? { ...t, title: titleOverrides[t._id] } : t)),
    [threads, pendingDeleteIds, titleOverrides]
  );
  const filteredThreads = React.useMemo(() => {
    if (!threadSearch.trim()) return displayThreads;
    const q = threadSearch.toLowerCase();
    return displayThreads.filter((t) => (t.title || "New chat").toLowerCase().includes(q));
  }, [displayThreads, threadSearch]);

  const startRename = (threadId: string, currentTitle?: string) => {
    renameCancelledRef.current = false;
    setRenameDraft(currentTitle ?? "");
    setRenamingThreadId(threadId);
  };

  const commitRename = () => {
    const threadId = renamingThreadId;
    if (!threadId) return;
    setRenamingThreadId(null);
    if (renameCancelledRef.current) {
      renameCancelledRef.current = false;
      return;
    }
    const title = renameDraft.trim();
    // Compare with what the row shows, so retyping the pending title is a no-op.
    const current = displayThreads.find((t) => t._id === threadId);
    if (!title || title === (current?.title ?? "")) return;
    setTitleOverrides((prev) => ({ ...prev, [threadId]: title }));
    void renameThread(threadId, title)
      .catch(() => {})
      .finally(() => {
        setTitleOverrides((prev) => {
          if (prev[threadId] !== title) return prev; // a newer rename owns it
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
      });
  };

  const cancelRename = () => {
    renameCancelledRef.current = true;
    setRenamingThreadId(null);
  };

  const deleteThreadOptimistically = (threadId: string) => {
    setPendingDeleteIds((prev) => new Set(prev).add(threadId));
    void deleteThread(threadId)
      .catch(() => {})
      .finally(() => {
        setPendingDeleteIds((prev) => {
          if (!prev.has(threadId)) return prev;
          const next = new Set(prev);
          next.delete(threadId);
          return next;
        });
      });
  };

  const handleAgentSwitch = React.useCallback(
    (nextAgentId: string) => {
      if (nextAgentId === selectedAgentId) return;
      // A fresh conversation with the new Agent; the old one stays in the
      // thread list. handleNewChat aborts any in-flight stream and resets.
      setSelectedAgentId(nextAgentId);
      handleNewChat();
    },
    [selectedAgentId, handleNewChat]
  );

  // One thread list for both the desktop sidebar and the mobile slide-over.
  // `onNavigate` lets the mobile sheet close itself after a pick.
  const renderThreadList = (onNavigate?: () => void) => (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-border p-2">
        <span className="min-w-0 truncate px-1 text-sm font-semibold">{title}</span>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant={readOnlyAssistant ? "outline" : "ghost"}
            size={readOnlyAssistant ? "sm" : "icon-sm"}
            aria-label="New chat"
            onClick={() => {
              handleNewChat();
              onNavigate?.();
            }}
          >
            <NewChatIcon className="size-4" />
            {readOnlyAssistant && <span>New chat</span>}
          </Button>
          {threadListCollapsible && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Collapse chat list"
              onClick={() => {
                if (onNavigate) onNavigate();
                else setThreadsCollapsed(true);
              }}
            >
              <SidebarSimpleIcon className="size-4" />
            </Button>
          )}
        </div>
      </div>
      {(readOnlyAssistant || displayThreads.length > 5) && (
        <div className="shrink-0 border-b border-border/50 p-2">
          <div className="relative">
            <MagnifyingGlassIcon className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={threadSearch}
              onChange={(e) => setThreadSearch(e.target.value)}
              aria-label="Search conversations"
              placeholder="Search chats…"
              className="h-7 pl-7 pr-7 text-xs bg-muted/40"
            />
            {threadSearch && (
              <button
                type="button"
                aria-label="Clear conversation search"
                onClick={() => setThreadSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>
        </div>
      )}
      <ScrollArea className="flex-1 min-h-0">
        <div className="flex flex-col gap-0.5 p-1.5">
          {threadsError && readOnlyAssistant && (
            <div role="alert" className="px-2 py-3 text-xs text-muted-foreground">
              Unable to load conversations.
              <Button type="button" variant="ghost" size="sm" onClick={() => void refreshThreads()}>
                Try again
              </Button>
            </div>
          )}
          {threadsLoading && displayThreads.length === 0 && (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">Loading…</div>
          )}
          {filteredThreads.length === 0 && !threadsLoading && (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              {threadSearch ? "No matching chats" : "No chats yet"}
            </div>
          )}
          {filteredThreads.map((t) => (
            <div key={t._id} className="group/thread flex items-center gap-1">
              {renamingThreadId === t._id ? (
                <input
                  autoFocus
                  value={renameDraft}
                  aria-label="Thread title"
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={commitRename}
                  onFocus={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                  className="min-w-0 flex-1 rounded-sm border border-input bg-background px-2 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      handleSelectThread(t._id);
                      onNavigate?.();
                    }}
                    onDoubleClick={() => startRename(t._id, t.title)}
                    className={cn(
                      "min-w-0 flex-1 truncate rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent",
                      activeThreadId === t._id && "bg-accent font-medium"
                    )}
                  >
                    {t.title || "New chat"}
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={`Actions for ${t.title || "New chat"}`}
                        className="flex size-7 shrink-0 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:opacity-100 data-popup-open:opacity-100 md:opacity-0 md:group-hover/thread:opacity-100"
                      >
                        <DotsThreeVerticalIcon className="size-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-40">
                      <DropdownMenuItem onClick={() => startRename(t._id, t.title)}>
                        <PencilSimpleIcon className="size-3.5" />
                        Rename
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => {
                          if (t._id === activeThreadId) handleNewChat();
                          deleteThreadOptimistically(t._id);
                        }}
                      >
                        <TrashIcon className="size-3.5" />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              )}
            </div>
          ))}
        </div>
      </ScrollArea>
      {threadListFooter && (
        <div className="shrink-0 border-t border-border">{threadListFooter}</div>
      )}
    </div>
  );

  return (
    <div
      style={theme}
      className={cn(
        "relative flex h-full min-h-0 w-full overflow-hidden bg-background text-foreground",
        threadListSide === "right" && "flex-row-reverse",
        classNames.root,
        className
      )}
    >
      {showThreads && threadListOverlay && (
        <>
          <div
            aria-hidden
            onClick={() => setThreadsCollapsed(true)}
            className={cn(
              "absolute inset-0 z-20 bg-foreground/20 transition-opacity duration-200",
              threadsCollapsed
                ? "pointer-events-none opacity-0"
                : "opacity-100"
            )}
          />
          <div
            role="dialog"
            aria-label="Chats"
            aria-hidden={threadsCollapsed}
            inert={threadsCollapsed}
            className={cn(
              "absolute inset-y-0 z-30 flex h-full w-64 max-w-[85%] min-h-0 flex-col overflow-hidden bg-card shadow-xl transition-transform duration-200 ease-out",
              threadListSide === "right"
                ? "right-0 border-l border-border"
                : "left-0 border-r border-border",
              threadsCollapsed
                ? threadListSide === "right"
                  ? "translate-x-full"
                  : "-translate-x-full"
                : "translate-x-0",
              classNames.threadList
            )}
          >
            {renderThreadList(() => setThreadsCollapsed(true))}
          </div>
        </>
      )}

      {showThreads && !threadListOverlay && (!threadListCollapsible || !threadsCollapsed) && (
        <div
          className={cn(
            "hidden h-full w-64 min-h-0 shrink-0 flex-col overflow-hidden bg-card md:flex",
            threadListSide === "right" ? "border-l" : "border-r",
            "border-border",
            classNames.threadList
          )}
        >
          {renderThreadList()}
        </div>
      )}

      {showThreads && !threadListOverlay && (
        <Sheet open={threadsOpen} onOpenChange={setThreadsOpen}>
          <SheetContent
            side="left"
            showCloseButton={false}
            className="flex h-full min-h-0 flex-col overflow-hidden p-0 data-[side=left]:w-72 data-[side=left]:max-w-[85vw]"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Chats</SheetTitle>
            </SheetHeader>
            {renderThreadList(() => setThreadsOpen(false))}
          </SheetContent>
        </Sheet>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
          {showThreads && threadListOverlay && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Chats"
              aria-expanded={!threadsCollapsed}
              onClick={() => setThreadsCollapsed(!threadsCollapsed)}
            >
              <SidebarSimpleIcon />
            </Button>
          )}
          {showThreads && !threadListOverlay && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="md:hidden"
              aria-label="Chats"
              aria-expanded={threadsOpen}
              onClick={() => setThreadsOpen(true)}
            >
              <ListIcon />
            </Button>
          )}
          {showThreads &&
            !threadListOverlay &&
            threadListCollapsible &&
            threadsCollapsed && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="hidden md:inline-flex"
              aria-label="Show chat list"
              aria-expanded={false}
              onClick={() => setThreadsCollapsed(false)}
            >
              <SidebarSimpleIcon />
            </Button>
          )}
          {readOnlyAssistant && showThreads && !threadListOverlay && (
            <Button type="button" variant="ghost" size="sm" className="md:hidden" onClick={handleNewChat}>
              <NewChatIcon className="size-4" />
              New chat
            </Button>
          )}
          {canShowAgentPicker && (
            <AgentPicker agents={agents!} value={selectedAgentId} onChange={handleAgentSwitch} className="mr-auto" />
          )}
          <div className={cn("flex items-center gap-1", !canShowAgentPicker && "ml-auto")}>
            {showFiles && !readOnlyAssistant && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Memory & workspace files"
                onClick={() => setFilesOpen(true)}
              >
                <FolderOpenIcon />
              </Button>
            )}
            {canShowTerminal && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Sandbox terminal"
                onClick={() => setTerminalOpen(true)}
              >
                <TerminalIcon />
              </Button>
            )}
            {headerActions}
          </div>
        </div>
        {isLoadingHistory && messages.length === 0 ? (
          loadingState ?? (
            <div className="flex flex-1 items-center justify-center">
              <Spinner className="size-5 text-muted-foreground" />
            </div>
          )
        ) : messages.length === 0 ? (
          emptyState ?? (
            <EmptyStateComponent
              title={emptyTitle}
              description={emptyDescription}
              starterPrompts={messages.length === 0 ? starterPrompts : undefined}
              onSelectPrompt={(template) => void handleSend(template)}
            />
          )
        ) : (
          <ChatScroller className={classNames.scroller}>
            {messages.map(({ message, reasoningPhases }) => (
              <ChatScrollerItem key={message.id}>
                {renderOneMessage(message, reasoningPhases)}
              </ChatScrollerItem>
            ))}
          </ChatScroller>
        )}

        {error &&
          (errorState ? (
            typeof errorState === "function" ? errorState(error) : errorState
          ) : (
            <div role="alert" className="mx-auto mb-2 w-full max-w-3xl px-4 text-xs text-destructive">
              {readOnlyAssistant ? "The assistant could not complete this request." : error.message || "Failed to communicate with agent."}
            </div>
          ))}

        {readOnlyAssistant && error && !isStreaming && !isLoadingHistory && messages.some(({ message }) => message.role === "user") && (
          <div className="mx-auto w-full max-w-3xl px-3 pb-2 sm:px-4">
            <Button type="button" variant="ghost" size="sm" onClick={() => void reload()}>
              Retry response
            </Button>
          </div>
        )}

        {interrupt && !readOnlyAssistant && (
          <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-2">
            <InterruptPanel
              interrupt={interrupt}
              onDecideHitl={handleDecideHitl}
              onSubmitClarification={handleSubmitClarification}
            />
          </div>
        )}

        {todos.length > 0 && !readOnlyAssistant && (
          <div className="mx-auto w-full max-w-3xl shrink-0 px-4">
            <TodoChecklist todos={todos} className="pb-2" />
          </div>
        )}

        {showComposer && (
          <div
            className={cn(
              // Keep the composer clear of the iOS home indicator.
              "mx-auto w-full max-w-3xl shrink-0 px-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-4",
              classNames.composer
            )}
          >
            <ChatComposer
              value={input}
              onChange={setInput}
              onSend={() => void handleSend()}
              onStop={stop}
              isStreaming={isStreaming}
              placeholder={placeholder}
              attachments={attachments.attachments}
              onAddAttachments={readOnlyAssistant ? undefined : attachments.add}
              disabled={isLoadingHistory}
              onRemoveAttachment={attachments.remove}
              isUploadingAttachments={attachments.isUploading}
              attachmentError={attachments.error}
            />
            {readOnlyAssistant ? (
              <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                Review suggested commands before running them.
              </p>
            ) : (
              <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                Powered by{" "}
                <a
                  href="https://persona.hasanraiyan.me"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium underline underline-offset-2 hover:text-foreground"
                >
                  persona.hasanraiyan.me
                </a>
              </p>
            )}
          </div>
        )}
      </div>

      <SubagentSheet
        open={openSubagentFor !== null}
        onOpenChange={(open) => !open && setOpenSubagentFor(null)}
        messages={subagentMessages}
      />

      {showFiles && !readOnlyAssistant && (
        <MemoryWorkspaceDialog
          open={isFilesSheetOpen}
          onOpenChange={(open) => {
            setFilesOpen(open);
            if (!open) dismissPresentedFile();
          }}
          agentId={activeAgentId}
          initialOpenPath={presentedFile?.path}
        />
      )}

      {canShowTerminal && (
        <SandboxTerminalDialog
          open={terminalOpen}
          onOpenChange={setTerminalOpen}
          commands={sandboxCommands}
        />
      )}
    </div>
  );
}
export { NewChatIcon };
