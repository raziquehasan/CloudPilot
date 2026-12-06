"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { PersonaProvider } from "@personaai/react";
import { PersonaChatFab } from "@/components/persona/chat-sdk";
import { useDashboard } from "./dashboard-provider";
import { assistantPrompts } from "./assistant-workspace";
import { discoverPersonaAgent } from "@/lib/persona/discover-agent";

const AssistantAgent = createContext({ id: null as string | null, baseUrl: "", loading: false });

export function useAssistantAgent() {
  return useContext(AssistantAgent);
}

export function PersonaAssistantShell({ children }: { children: ReactNode }) {
  const { user, activeWorkspace, switchingWorkspace } = useDashboard();
  const pathname = usePathname();
  const workspaceId = activeWorkspace?.id;
  const baseUrl = workspaceId ? `/api/persona/workspace/${encodeURIComponent(workspaceId)}` : "";
  const canDiscover = Boolean(user && workspaceId && !switchingWorkspace);
  const agent = useQuery({
    queryKey: ["assistant-agent", user?.id, activeWorkspace?.id],
    enabled: canDiscover,
    queryFn: ({ signal }) => discoverPersonaAgent(baseUrl, signal),
    staleTime: 30_000,
    retry: false,
  });
  const agentId = canDiscover && agent.isSuccess ? agent.data : null;

  return (
    <AssistantAgent.Provider value={{ id: agentId, baseUrl, loading: canDiscover && agent.isPending }}>
      {children}
      {agentId && pathname !== "/dashboard/ai-assistant" && (
        <PersonaProvider key={`${user?.id}:${workspaceId}:${agentId}`} baseUrl={baseUrl} defaultAgentId={agentId} logLevel="off">
          <PersonaChatFab
            agentId={agentId}
            context={{ workspaceId }}
            readOnlyAssistant
            title="CloudPilot AI"
            launcherLabel="Open CloudPilot AI assistant"
            emptyTitle="How can I help with your infrastructure?"
            starterPrompts={assistantPrompts}
          />
        </PersonaProvider>
      )}
    </AssistantAgent.Provider>
  );
}
