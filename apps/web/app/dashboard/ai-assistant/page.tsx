"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { CloudIcon, GitBranchIcon, RocketLaunchIcon } from "@phosphor-icons/react";
import { useDashboard } from "@/components/dashboard/dashboard-provider";
import { DashboardTopbar } from "@/components/dashboard/topbar";
import { AssistantFrame, AssistantWelcome, assistantPrompts } from "@/components/dashboard/assistant-workspace";
import { PersonaChatView } from "@/components/persona/chat-sdk";
import { apiFetch } from "@/lib/api";
import { useAssistantAgent } from "@/components/dashboard/persona-assistant-shell";
import { PersonaProvider } from "@personaai/react";

const selectClass = "min-w-0 flex-1 bg-transparent py-1 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-blue-500 [&>option]:bg-background";

function ScopedAssistant({ workspaceId, userId, agentId }: { workspaceId: string; userId: string; agentId: string }) {
  const [projectId, setProjectId] = React.useState("");
  const [deploymentId, setDeploymentId] = React.useState("");
  const [includeInfrastructure, setIncludeInfrastructure] = React.useState(false);
  const projects = useQuery({
    queryKey: ["assistant-projects", userId, workspaceId],
    queryFn: async ({ signal }) => {
      const rows = await apiFetch<{ id: string; name: string; workspaceId: string }[]>("/projects", { signal });
      if (rows.some((row) => row.workspaceId !== workspaceId)) {
        throw new Error("The active workspace changed.");
      }
      return rows;
    },
    staleTime: 30_000,
    retry: false,
  });
  const activeProject = projects.data?.find((project) => project.id === projectId);
  const deployments = useQuery({
    queryKey: ["assistant-deployments", userId, workspaceId, activeProject?.id],
    enabled: Boolean(activeProject),
    queryFn: ({ signal }) =>
      apiFetch<{ items: { id: string; status: string; environment: string }[] }>(
        `/projects/${encodeURIComponent(projectId)}/deployments?perPage=25`, { signal },
      ),
    staleTime: 30_000,
    retry: false,
  });
  const activeDeployment = deployments.data?.items.find((deployment) => deployment.id === deploymentId);
  const context = {
    workspaceId,
    projectId: activeProject?.id,
    deploymentId: activeDeployment?.id,
    includeInfrastructure,
  };

  return (
    <AssistantFrame>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card/55 p-2.5 sm:px-4" aria-label="Conversation context">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-background px-2.5 text-muted-foreground sm:max-w-64">
          <GitBranchIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">Project</span>
          <select
            className={selectClass} value={activeProject?.id ?? ""}
            onChange={(event) => { setProjectId(event.target.value); setDeploymentId(""); }}
            disabled={projects.isPending || projects.isError}
          >
            <option value="">{projects.isPending ? "Loading projects…" : "All workspace projects"}</option>
            {projects.data?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-background px-2.5 text-muted-foreground sm:max-w-72">
          <RocketLaunchIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">Deployment</span>
          <select
            className={selectClass} value={activeDeployment?.id ?? ""}
            disabled={!activeProject || deployments.isPending || deployments.isError}
            onChange={(event) => setDeploymentId(event.target.value)}
          >
            <option value="">{activeProject && deployments.isPending ? "Loading deployments…" : "Any deployment"}</option>
            {deployments.data?.items.map((deployment) => (
              <option key={deployment.id} value={deployment.id}>{deployment.environment} · {deployment.status} · {deployment.id.slice(0, 8)}</option>
            ))}
          </select>
        </label>
        <label className="flex h-8 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground sm:ml-auto">
          <CloudIcon className="size-4" aria-hidden="true" />
          <input type="checkbox" checked={includeInfrastructure} onChange={(event) => setIncludeInfrastructure(event.target.checked)} className="accent-blue-600" />
          Include AWS summary
        </label>
        {(projects.isError || (activeProject && deployments.isError)) && (
          <div className="basis-full text-xs text-destructive" role="status">
            Couldn’t load conversation context.{" "}
            <button type="button" className="font-medium underline" onClick={() => {
              if (projects.isError) void projects.refetch();
              if (activeProject && deployments.isError) void deployments.refetch();
            }}>Retry</button>
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1">
        <PersonaChatView
          agentId={agentId}
          title="Conversations"
          context={context}
          readOnlyAssistant
          threadListCollapsible
          classNames={{ threadList: "md:w-56 lg:w-64" }}
          emptyTitle="What are you working on?"
          starterPrompts={assistantPrompts}
          components={{ EmptyState: AssistantWelcome }}
          placeholder="Ask about your deployments or infrastructure…"
        />
      </div>
    </AssistantFrame>
  );
}

export default function AiAssistantPage() {
  const { user, activeWorkspace, switchingWorkspace } = useDashboard();
  const agent = useAssistantAgent();
  return (
    <>
      <DashboardTopbar breadcrumb="AI Assistant" />
      {switchingWorkspace || !user || !activeWorkspace ? (
        <AssistantFrame>
          <div className="grid flex-1 place-content-center px-4 text-center text-sm text-muted-foreground">
            {switchingWorkspace ? "Switching workspaces…" : "Choose an active workspace to use the assistant."}
          </div>
        </AssistantFrame>
      ) : !agent.id ? (
        <AssistantFrame>
          <div className="grid flex-1 place-content-center px-4 text-center text-sm text-muted-foreground" role="status">
            {agent.loading ? "Checking assistant availability…" : "The AI assistant is unavailable for this release."}
          </div>
        </AssistantFrame>
      ) : (
        <PersonaProvider key={`${user.id}:${activeWorkspace.id}:${agent.id}`}
          baseUrl={agent.baseUrl} defaultAgentId={agent.id} logLevel="off">
          <ScopedAssistant userId={user.id} workspaceId={activeWorkspace.id} agentId={agent.id} />
        </PersonaProvider>
      )}
    </>
  );
}
