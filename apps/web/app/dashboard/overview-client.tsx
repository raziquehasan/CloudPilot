"use client";

import { useCallback, useEffect, useState } from "react";
import { Activity, GitBranch, Rocket, CircleCheck, CircleX, RefreshCw } from "lucide-react";
import Link from "next/link";
import { DashboardPageShell } from "@/components/dashboard/page-shell";
import { useDashboard } from "@/components/dashboard/dashboard-provider";
import { apiFetch } from "@/lib/api";

type Overview = {
  projects: number;
  deployments: number;
  succeeded: number;
  failed: number;
  recentDeployments: { id: string; status: string; environment: string; createdAt: string; project: { name: string } }[];
  platform?: {
    accessMode: "RESTRICTED_EDGE" | "LOCAL_OR_PRIVATE";
    deployment: "READY" | "MAINTENANCE" | "UNAVAILABLE";
    workerAvailable: boolean;
    monitoring: "ENABLED" | "DISABLED" | "UNAVAILABLE" | "STALE" | "UNKNOWN";
    github: "CONNECTED" | "NOT_CONNECTED" | "CONNECTION_FAILED" | "INSTALLATION_UNAVAILABLE";
    githubAccountCount: number;
  };
};
const connectionLabels = {
  CONNECTED: "Connected", NOT_CONNECTED: "Not connected",
  CONNECTION_FAILED: "Connection failed", INSTALLATION_UNAVAILABLE: "Installation unavailable",
};
const deploymentLabels = { READY: "Ready", MAINTENANCE: "Maintenance mode", UNAVAILABLE: "Unavailable" };
const empty: Overview = { projects: 0, deployments: 0, succeeded: 0, failed: 0, recentDeployments: [] };

export default function DashboardOverviewPage() {
  const { user, activeWorkspace } = useDashboard();
  const [data, setData] = useState<Overview>(empty);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const current = await apiFetch<Overview>("/overview", { signal });
      if (!signal?.aborted) { setData(current); setError(""); }
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof Error ? cause.message : "Could not load workspace data.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void load(controller.signal); }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [load, activeWorkspace?.id]);

  const platform = error || loading ? undefined : data.platform;
  const gitHub = platform
    ? connectionLabels[platform.github] + (platform.github === "CONNECTED" ? " · " + platform.githubAccountCount + " authorized" : "")
    : loading ? "Checking connection…" : "Unavailable";
  const deploy = platform ? deploymentLabels[platform.deployment] : loading ? "Checking availability…" : "Unavailable";
  const recent = data.recentDeployments;
  const cards = [[GitBranch, "Projects", data.projects], [Rocket, "Deployments", data.deployments], [CircleCheck, "Successful", data.succeeded], [CircleX, "Failed", data.failed]] as const;
  return <DashboardPageShell breadcrumb="Overview" title={`Welcome${user?.name ? `, ${user.name.split(" ")[0]}` : ""}`} description={`Workspace overview for ${activeWorkspace?.name ?? "your personal workspace"}.`}>
    {error && <div role="alert" className="mb-4 flex items-center justify-between rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
      {error}<button type="button" onClick={() => void load()} className="inline-flex items-center gap-2"><RefreshCw className="size-3" />Retry</button>
    </div>}
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{cards.map(([Icon, label, value]) => <article key={label} className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
      <Icon className="size-4 text-blue-600" /><p className="mt-5 text-[11px] text-zinc-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{loading ? <span className="inline-block h-7 w-10 animate-pulse rounded bg-zinc-100 dark:bg-zinc-800" /> : value}</p>
    </article>)}</div>
    <div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_0.6fr]">
      <section className="rounded-xl border bg-white p-5 dark:bg-zinc-950">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Recent deployments</h2><Link href="/dashboard/deployments" prefetch={false} className="text-xs text-blue-600">View all</Link>
        </div>
        {loading ? <div className="mt-4 h-48 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-900" /> :
          recent.length ? <div className="mt-4 divide-y">{recent.map(item => <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
            <span className="min-w-0 truncate font-medium">{item.project.name}</span>
            <span className="capitalize text-muted-foreground">{item.environment.toLowerCase()}</span>
            <span className="rounded-full bg-muted px-2 py-1 capitalize">{item.status.toLowerCase()}</span>
            <time className="text-muted-foreground" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleDateString()}</time>
          </div>)}</div> : <div className="mt-4 flex min-h-40 flex-col items-center justify-center rounded-lg border border-dashed text-center">
            <Rocket className="size-5 text-muted-foreground" /><p className="mt-2 text-sm font-medium">No deployments yet</p>
          </div>}
      </section>
      <section className="rounded-xl border bg-white p-5 dark:bg-zinc-950">
        <h2 className="text-sm font-semibold">Getting started</h2>
        <div className="mt-4 space-y-3">
          <Link className="flex items-center gap-3 rounded-lg border p-3 text-xs hover:bg-muted" href="/dashboard/projects" prefetch={false}>
            <GitBranch className="size-4 text-blue-600" /><b>Create a project</b>
          </Link>
          <Link className="flex items-center gap-3 rounded-lg border p-3 text-xs hover:bg-muted" href="/dashboard/projects?connect=1" prefetch={false}>
            <Activity className="size-4 text-blue-600" /><span><b className="block">Connect a repository</b><span className="text-muted-foreground">{gitHub}</span></span>
          </Link>
          <Link className="flex items-center gap-3 rounded-lg border p-3 text-xs hover:bg-muted" href="/dashboard/projects" prefetch={false}>
            <Rocket className="size-4 text-blue-600" /><span><b className="block">Deploy your first project</b><span className="text-muted-foreground">{deploy}</span></span>
          </Link>
        </div>
        {platform && <dl className="mt-4 grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 border-t pt-3 text-xs">
          <dt className="text-muted-foreground">Deployment worker</dt><dd>{platform.workerAvailable ? "Available" : "Unavailable"}</dd>
          <dt className="text-muted-foreground">Monitoring</dt><dd className="capitalize">{["DISABLED", "ENABLED"].includes(platform.monitoring) ? platform.monitoring.toLowerCase() : "Unavailable"}</dd>
          <dt className="text-muted-foreground">Console access</dt><dd>{platform.accessMode === "RESTRICTED_EDGE" ? "Restricted edge" : "Local or private"}</dd>
        </dl>}
      </section>
    </div>
  </DashboardPageShell>;
}
