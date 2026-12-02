"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useChat,
  useThreads,
  useFiles,
  useAttachments,
  type PersonaStreamingEvent,
  type SendMessageOverride,
} from "@personaai/react";
import { groupReasoning } from "./message-grouping";

export interface UsePersonaChatWidgetOptions {
  agentId?: string;
  context?: Record<string, unknown>;
  readOnlyAssistant?: boolean;
  /** Optional pinned Agent version for text chat. If omitted, runs the active production deployment. */
  chatAgentVersion?: number;
  /**
   * Controlled active thread. When `onThreadChange` is supplied the consumer
   * owns selection, so `undefined` means "new chat"; otherwise the hook keeps
   * the selected thread internally.
   */
  threadId?: string;
  onThreadChange?: (threadId: string | undefined) => void;
  /** Raw AG-UI event passthrough — see `PersonaChatView`'s `onEvent` prop. */
  onEvent?: (event: PersonaStreamingEvent) => void;
}

/**
 * Every stateful/behavioral piece `PersonaChatView` is built on: thread
 * selection, lazy thread creation on the first message, HITL/clarification
 * decision accumulation, and mapping `@personaai/react`'s wire-accurate
 * types onto the `chat` registry item's presentational shapes (see
 * `./adapter`). A consumer assembling its own layout can call this
 * directly instead of reimplementing the same wiring against the raw
 * `useChat`/`useThreads` hooks.
 */
export function usePersonaChatWidget(options: UsePersonaChatWidgetOptions = {}) {
  const {
    agentId,
    context,
    readOnlyAssistant = false,
    chatAgentVersion,
    threadId: controlledThreadId,
    onThreadChange,
    onEvent,
  } = options;

  const [internalThreadId, setInternalThreadId] = useState<string | undefined>(undefined);
  // A supplied onThreadChange means the consumer drives selection (our URL
  // does), so `threadId: undefined` is a real "new chat", not "decide for me".
  const isControlled = onThreadChange !== undefined;
  const activeThreadId = isControlled ? controlledThreadId : internalThreadId;

  const {
    threads,
    createThread,
    deleteThread,
    renameThread,
    refetch: refreshThreads,
    isLoading: threadsLoading,
    error: threadsError,
  } = useThreads();
  const { files: uploadedFiles, uploadFile, deleteFile, isLoading: filesLoading } = useFiles(!readOnlyAssistant);

  const setActiveThread = useCallback(
    (id: string | undefined) => {
      setInternalThreadId(id);
      onThreadChange?.(id);
    },
    [onThreadChange]
  );

  // The SDK mints a real thread on the first message of a new chat; surface it
  // to the consumer (URL) and refresh the sidebar so the row appears.
  const handleThreadCreated = useCallback(
    (id: string) => {
      setActiveThread(id);
      void refreshThreads();
    },
    [setActiveThread, refreshThreads]
  );

  // The runtime auto-titles a thread after the first exchange; refetch so the
  // sidebar row stops saying "New chat".
  const handleTitle = useCallback(() => {
    void refreshThreads();
  }, [refreshThreads]);

  const handleStreamEvent = useCallback(
    (event: PersonaStreamingEvent) => {
      onEvent?.(event);
    },
    [onEvent]
  );

  const {
    messages: rawMessages,
    todos: rawTodos,
    interrupt: rawInterrupt,
    files: workspaceFiles,
    resumeInterrupt,
    sendMessage,
    startNewChat,
    clear,
    ...restChat
  } = useChat({
    agentId,
    context,
    threadId: activeThreadId,
    agentVersion: chatAgentVersion,
    onEvent: handleStreamEvent,
    onThreadCreated: handleThreadCreated,
    onTitle: handleTitle,
  });

  // Attachments (image input) via useAttachments hook
  const attachments = useAttachments();

  // Back/forward changes the URL without going through handleSelectThread or
  // handleNewChat, so keep the chat state in step with the controlled id.
  const prevThreadIdRef = useRef<string | undefined>(controlledThreadId);
  useEffect(() => {
    if (!isControlled || controlledThreadId === prevThreadIdRef.current) return;
    const prev = prevThreadIdRef.current;
    prevThreadIdRef.current = controlledThreadId;
    if (controlledThreadId === undefined) {
      // Back to the new-chat URL: drop the thread we came from.
      attachments.clear();
      startNewChat();
    } else if (prev !== undefined) {
      // Moved between two threads: useChat auto-loads the new history.
      attachments.clear();
      clear();
    }
    // prev === undefined && id set is the first-message mint: keep its live messages.
  }, [controlledThreadId, isControlled, startNewChat, clear, attachments]);

  const handleSelectThread = useCallback(
    (id: string | undefined) => {
      attachments.clear();
      clear();
      setActiveThread(id);
    },
    [clear, setActiveThread, attachments]
  );

  const handleNewChat = useCallback(() => {
    // startNewChat (unlike clear) also resets the composer draft.
    attachments.clear();
    startNewChat();
    setActiveThread(undefined);
  }, [startNewChat, setActiveThread, attachments]);

  const handleSend = useCallback(
    (content?: string, overrideOptions?: SendMessageOverride) => {
      // With no active thread the SDK mints one itself and reports it through
      // onThreadCreated; no client-side createThread needed.
      if (readOnlyAssistant) {
        void sendMessage(content);
        return;
      }
      const atts =
        overrideOptions?.attachments ??
        (attachments.ready.length > 0 ? attachments.ready : undefined);
      void sendMessage(content, { ...overrideOptions, attachments: atts });
      attachments.clear();
    },
    [sendMessage, attachments, readOnlyAssistant]
  );

  // HITL actions are decided one at a time by InterruptPanel's
  // onDecideHitl(actionName, decision) but the backend expects every
  // actionRequest's decision resumed together, in the same order the
  // interrupt listed them — accumulate by tool name (the only identifier
  // `PersonaHitlActionRequest` carries) until all are decided, then resume.
  const hitlDecisions = useRef<Map<string, "approve" | "reject">>(new Map());
  const handleDecideHitl = useCallback(
    (actionName: string, decision: "approve" | "reject") => {
      if (!rawInterrupt || rawInterrupt.kind !== "hitl") return;
      hitlDecisions.current.set(actionName, decision);
      const total = rawInterrupt.actionRequests.length;
      if (hitlDecisions.current.size >= total) {
        const decisions = rawInterrupt.actionRequests.map((a) => ({
          type: hitlDecisions.current.get(a.name) ?? ("reject" as const),
        }));
        hitlDecisions.current.clear();
        const display = decisions.every((d) => d.type === "approve") ? "Approved" : "Rejected";
        void resumeInterrupt({ decisions }, display);
      }
    },
    [rawInterrupt, resumeInterrupt]
  );

  const handleSubmitClarification = useCallback(
    (answers: Record<string, string>) => {
      if (!rawInterrupt || rawInterrupt.kind !== "clarification") return;
      const ordered = rawInterrupt.questions.map((q) => answers[q.id] ?? "");
      void resumeInterrupt({ answers: ordered }, ordered.filter(Boolean).join(", "));
    },
    [rawInterrupt, resumeInterrupt]
  );

  const messages = useMemo(() => groupReasoning(rawMessages), [rawMessages]);

  return {
    // thread selection
    activeThreadId,
    setActiveThread,
    // threads
    threads,
    threadsLoading,
    threadsError,
    refreshThreads,
    createThread,
    deleteThread,
    renameThread,
    // uploaded files
    uploadedFiles,
    filesLoading,
    uploadFile,
    deleteFile,
    // chat — every other useChat field (isStreaming, stop, reload, etc.)
    ...restChat,
    sendMessage,
    startNewChat,
    clear,
    workspaceFiles,
    // messages grouped for rendering (reasoning nested under its assistant
    // message) — todos/interrupt are the SDK's own PersonaTodo[]/PersonaInterrupt, unmodified
    messages,
    todos: rawTodos,
    interrupt: rawInterrupt,
    resumeInterrupt,
    // image attachments
    attachments,
    // composed handlers
    handleSelectThread,
    handleNewChat,
    handleSend,
    handleDecideHitl,
    handleSubmitClarification,
  };
}
