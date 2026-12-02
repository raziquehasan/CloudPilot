"use client";

import type { ReactNode } from "react";
import {
  ArrowDownRightIcon,
  CloudIcon,
  CodeIcon,
  PulseIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "@phosphor-icons/react";
import type { ChatStarterPrompt } from "@/components/persona/chat-sdk/chat-empty-state";

export const assistantPrompts: ChatStarterPrompt[] = [
  { label: "Analyze a failed deployment", icon: PulseIcon, template: "Analyze the selected deployment failure. Separate observed evidence from likely causes and suggest next checks." },
  { label: "Trace a Docker startup issue", icon: TerminalIcon, template: "Use the selected deployment's available build and runtime logs to troubleshoot its container startup." },
  { label: "Review project configuration", icon: CodeIcon, template: "Review my selected project's available configuration for reliability and security improvements. Explain why and prioritize the changes." },
  { label: "Check infrastructure health", icon: CloudIcon, template: "Review the available infrastructure summary and tell me which signals need attention. Flag any missing data." },
];

export function AssistantFrame({ children, preview = false }: { children: ReactNode; preview?: boolean }) {
  return (
    <main className="mx-auto flex w-full max-w-[1440px] flex-col gap-5 px-3 pb-4 pt-4 sm:px-6 sm:pt-6 lg:px-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[28px] font-semibold tracking-tight text-foreground sm:text-[32px]">AI Assistant</h1>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">Investigate deployments, interpret logs, and plan your next steps.</p>
        </div>
        <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
          <ShieldCheckIcon className="size-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
          {preview ? "Development preview" : "Read-only analysis"}
        </div>
      </header>
      <div className="flex h-[calc(100dvh-10.5rem)] min-h-[34rem] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-sm">
        {children}
      </div>
    </main>
  );
}

export function AssistantWelcome({
  title = "What are you working on?",
  description = "Select a project or deployment for more specific guidance, or start with a general DevOps question.",
  starterPrompts = assistantPrompts,
  onSelectPrompt,
}: {
  title?: string;
  description?: string;
  starterPrompts?: ChatStarterPrompt[];
  onSelectPrompt?: (template: string) => void;
}) {
  return (
    <section className="flex flex-1 items-center overflow-auto px-4 py-7 sm:px-8" aria-label="Start a conversation">
      <div className="mx-auto w-full max-w-2xl">
        <div className="mb-4 flex size-11 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900/70 dark:bg-blue-950/50 dark:text-blue-300">
          <TerminalIcon className="size-5" aria-hidden="true" />
        </div>
        <h2 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">{title}</h2>
        <p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">{description}</p>
        {starterPrompts.length > 0 && (
          <div className="mt-6 grid gap-2 sm:grid-cols-2">
            {starterPrompts.map(({ icon: Icon, label, template }) => (
              <button
                key={label}
                type="button"
                onClick={() => onSelectPrompt?.(template)}
                className="group flex w-full items-center gap-3 rounded-lg border border-border bg-card px-3 py-3 text-left text-sm font-medium text-foreground transition-colors hover:border-blue-400/70 hover:bg-accent focus-visible:outline-2 focus-visible:outline-blue-500"
              >
                <Icon className="size-4 shrink-0 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                <span className="min-w-0 flex-1">{label}</span>
                <ArrowDownRightIcon className="size-3.5 shrink-0 text-muted-foreground group-hover:text-blue-600 dark:group-hover:text-blue-400" aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
