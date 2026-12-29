"use client";

import { Suspense, createContext, useContext, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePathname, useSearchParams } from "next/navigation";
import { PersonaProvider } from "@personaai/react";
import { PersonaChatFab } from "@/components/persona/chat-sdk";
import { useDashboard } from "./dashboard-provider";
import { assistantPrompts } from "./assistant-workspace";
import { discoverPersonaAgent } from "@/lib/persona/discover-agent";

const AssistantAgent = createContext({ id: null as string | null, baseUrl: "", loading: false });

export function useAssistantAgent() {
  return useContext(AssistantAgent);
}

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function readUuidParam(value: string | null): string | undefined {
  return value && uuidPattern.test(value) ? value : undefined;
}

/**
 * Route-derived assistant context. The floating assistant always carries
 * the workspace; project and deployment selections are added only when
 * the current route unambiguously identifies them, so navigating away
 * never retains a stale selection.
 */
function routeAssistantContext(pathname: string, searchParams: URLSearchParams | null) {
  const context: Record<string, string> = {};
  const projectMatch = /^\/dashboard\/projects\/([0-9a-f-]{36})(?:\/|$)/i.exec(pathname);
  if (projectMatch && uuidPattern.test(projectMatch[1])) {
    context.projectId = projectMatch[1];
  }
  if (pathname === "/dashboard/logs" && searchParams) {
    const projectId = readUuidParam(searchParams.get("project"));
    const deploymentId = readUuidParam(searchParams.get("deployment"));
    if (projectId) context.projectId = projectId;
    if (deploymentId && projectId) context.deploymentId = deploymentId;
  }
  return context;
}

function DashboardAssistantFab({ userId, workspaceId, agentId }: {
  userId: string; workspaceId: string; agentId: string;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const context = {
    workspaceId,
    ...routeAssistantContext(pathname, searchParams),
  };
  return (
    <PersonaProvider key={`${userId}:${workspaceId}:${agentId}`} baseUrl={`/api/persona/workspace/${encodeURIComponent(workspaceId)}`} defaultAgentId={agentId} logLevel="off">
      <PersonaChatFab
        agentId={agentId}
        context={context}
        readOnlyAssistant
        title="CloudPilot AI"
        launcherLabel="Open CloudPilot AI assistant"
        emptyTitle="How can I help with your infrastructure?"
        starterPrompts={assistantPrompts}
      />
    </PersonaProvider>
  );
}

export function PersonaAssistantShell({ children }: { children: ReactNode }) {
  const { user, activeWorkspace, switchingWorkspace } = useDashboard();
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
  const pathname = usePathname();

  return (
    <AssistantAgent.Provider value={{ id: agentId, baseUrl, loading: canDiscover && agent.isPending }}>
      {children}
      {agentId && user && workspaceId && pathname !== "/dashboard/ai-assistant" && (
        <Suspense fallback={null}>
          <DashboardAssistantFab userId={user.id} workspaceId={workspaceId} agentId={agentId} />
        </Suspense>
      )}
    </AssistantAgent.Provider>
  );
}
