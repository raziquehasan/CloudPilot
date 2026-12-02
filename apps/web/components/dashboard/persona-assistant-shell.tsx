"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { PersonaProvider } from "@personaai/react";
import { PersonaChatFab } from "@/components/persona/chat-sdk";
import { useDashboard } from "./dashboard-provider";
import { assistantPrompts } from "./assistant-workspace";

const DEFAULT_AGENT_ID = process.env.NEXT_PUBLIC_PERSONA_AGENT_ID;

export function PersonaAssistantShell({ children }: { children: ReactNode }) {
  const { user, activeWorkspace, switchingWorkspace } = useDashboard();
  const pathname = usePathname();
  if (!user || !activeWorkspace || switchingWorkspace) return children;
  const workspaceId = activeWorkspace.id;

  return (
    <PersonaProvider
      key={`${user.id}:${workspaceId}`}
      baseUrl={`/api/persona/workspace/${encodeURIComponent(workspaceId)}`}
      defaultAgentId={DEFAULT_AGENT_ID}
      logLevel="warn"
    >
      {children}
      {pathname !== "/dashboard/ai-assistant" && (
        <PersonaChatFab
          agentId={DEFAULT_AGENT_ID}
          context={{ workspaceId }}
          readOnlyAssistant
          title="CloudPilot AI"
          launcherLabel="Open CloudPilot AI assistant"
          emptyTitle="How can I help with your infrastructure?"
          starterPrompts={assistantPrompts}
        />
      )}
    </PersonaProvider>
  );
}
