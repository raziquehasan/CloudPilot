"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { HostingDetails, type ApplicationHosting } from "./application-hosting-details";
import { useDashboard } from "./dashboard-provider";

export { HostingDetails, verifiedApplicationUrl } from "./application-hosting-details";
export type { ApplicationHosting } from "./application-hosting-details";

export function ApplicationHostingCard({ projectId, deploymentId }: { projectId: string; deploymentId?: string }) {
  const { activeWorkspace } = useDashboard();
  const path = "/projects/" + encodeURIComponent(projectId) +
    (deploymentId ? "/deployments/" + encodeURIComponent(deploymentId) : "") + "/hosting";
  const hosting = useQuery({
    queryKey: ["application-hosting", activeWorkspace?.id, projectId, deploymentId],
    queryFn: ({ signal }) => apiFetch<ApplicationHosting>(path, { signal }),
    enabled: !!activeWorkspace?.id,
    refetchInterval: query => ["PENDING", "PROVISIONING", "VERIFYING"].includes(query.state.data?.status ?? "") ||
      query.state.data?.promotionPending ? 4_000 : 15_000,
  });
  const action = useMutation({
    mutationFn: (command: "publish" | "promote") => apiFetch(path + "/" + command, {
      method: "POST",
      ...(command === "promote" ? { body: JSON.stringify({ revision: hosting.data?.routeRevision }) } : {}),
    }),
    onSettled: () => { void hosting.refetch(); },
  });
  return <HostingDetails
    hosting={hosting.isError ? undefined : hosting.data}
    preview={!!deploymentId} loading={hosting.isPending} failed={hosting.isError}
    pending={action.isPending} actionError={action.error?.message}
    onAction={command => action.mutate(command)}
  />;
}
