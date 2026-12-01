"use client";

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity, AlertTriangle, ArrowDownToLine, ArrowUpRight, ChevronLeft,
  ChevronRight, CircleHelp, Cloud, Cpu, Database, HardDrive,
  Layers3, LoaderCircle, LockKeyhole, Network, RefreshCw, Search, Server,
  Settings2, ShieldCheck, ShieldX, TriangleAlert, Wifi,
} from "lucide-react";
import {
  Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from "recharts";
import { apiFetch } from "@/lib/api";
import { useDashboard } from "@/components/dashboard/dashboard-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";

type Connection = {
  state: "DISABLED" | "NOT_CONFIGURED" | "CONFIGURED";
  enabled: boolean;
  region: string;
  roleArn: string | null;
  accountId: string | null;
  externalId: string | null;
  lastVerifiedAt: string | null;
  canManage: boolean;
};
type ComputeResource = {
  id: string; name: string | null; type: string | null; region: string;
  availabilityZone: string | null; state: string | null;
};
type StorageResource = { name: string; region: string | null; createdAt: string | null };
type VpcResource = { id: string; cidrBlock: string | null; state: string | null; isDefault: boolean; name: string | null };
type SubnetResource = { id: string; vpcId: string | null; cidrBlock: string | null; availabilityZone: string | null; availableIpAddressCount: number | null; name: string | null };
type SecurityGroupResource = { id: string; name: string | null; description: string | null; vpcId: string | null };
type NetworkData = { vpcs: VpcResource[]; subnets: SubnetResource[]; securityGroups: SecurityGroupResource[]; truncated?: boolean };
type AlarmResource = { name: string; state: string | null; description: string | null; metricName: string | null; namespace: string | null; updatedAt: string | null };
type MetricSeries = { id: string; label: string; points: Array<{ timestamp: string; value: number }> };
type DetailResource = Record<string, string | number | boolean | null> & { id: string; kind: string };
type TabKey = "overview" | "compute" | "storage" | "networking" | "monitoring" | "terraform";

const demoCompute: ComputeResource[] = [
  { id: "i-0a12bc34de56f7890", name: "api-prod-01", type: "m7i.large", region: "ap-southeast-2", availabilityZone: "ap-southeast-2a", state: "running" },
  { id: "i-0b23cd45ef67a8901", name: "worker-prod-02", type: "c7i.xlarge", region: "ap-southeast-2", availabilityZone: "ap-southeast-2b", state: "running" },
  { id: "i-0c34de56fa78b9012", name: "staging-web-01", type: "t3.medium", region: "ap-southeast-2", availabilityZone: "ap-southeast-2a", state: "stopped" },
  { id: "i-0d45ef67ab89c0123", name: "queue-consumer-01", type: "m7i.large", region: "ap-southeast-2", availabilityZone: "ap-southeast-2c", state: "running" },
];
const demoStorage: StorageResource[] = [
  { name: "cloudpilot-app-assets", region: "ap-southeast-2", createdAt: "2025-03-14T03:12:00.000Z" },
  { name: "cloudpilot-prod-exports", region: "ap-southeast-2", createdAt: "2025-01-08T22:40:00.000Z" },
  { name: "cloudpilot-archive", region: "ap-southeast-2", createdAt: "2024-11-02T10:06:00.000Z" },
];
const demoNetwork: NetworkData = {
  vpcs: [
    { id: "vpc-08a1b2c3d4e5f6789", cidrBlock: "10.20.0.0/16", state: "available", isDefault: false, name: "production" },
    { id: "vpc-092b3c4d5e6f78901", cidrBlock: "172.31.0.0/16", state: "available", isDefault: true, name: "default" },
  ],
  subnets: [
    { id: "subnet-03a1b2c3d4e5f6789", vpcId: "vpc-08a1b2c3d4e5f6789", cidrBlock: "10.20.1.0/24", availabilityZone: "ap-southeast-2a", availableIpAddressCount: 218, name: "public-a" },
    { id: "subnet-04b2c3d4e5f6789012", vpcId: "vpc-08a1b2c3d4e5f6789", cidrBlock: "10.20.2.0/24", availabilityZone: "ap-southeast-2b", availableIpAddressCount: 191, name: "private-b" },
  ],
  securityGroups: [
    { id: "sg-0a1b2c3d4e5f67890", name: "app-ingress", description: "Application tier ingress", vpcId: "vpc-08a1b2c3d4e5f6789" },
    { id: "sg-0b2c3d4e5f6789012", name: "database-private", description: "Private database access", vpcId: "vpc-08a1b2c3d4e5f6789" },
  ],
};
const demoNetworkData: NetworkData = { ...demoNetwork, truncated: false };
const emptyCompute: ComputeResource[] = [];
const emptyStorage: StorageResource[] = [];
const emptyNetwork: NetworkData = { vpcs: [], subnets: [], securityGroups: [], truncated: false };
const emptyAlarms: AlarmResource[] = [];
const demoAlarms: AlarmResource[] = [
  { name: "api-high-cpu", state: "OK", description: "API CPU utilization above 80% for 10 minutes", metricName: "CPUUtilization", namespace: "AWS/EC2", updatedAt: "2025-04-04T02:11:00.000Z" },
  { name: "queue-depth-warning", state: "ALARM", description: "Queue depth above the expected operating range", metricName: "ApproximateNumberOfMessagesVisible", namespace: "AWS/SQS", updatedAt: "2025-04-04T01:57:00.000Z" },
];
function buildDemoMetrics(instanceId: string, hours: number): MetricSeries[] {
  const offset = Math.max(0, demoCompute.findIndex(instance => instance.id === instanceId));
  const timestamp = (index: number) => new Date(Date.UTC(2025, 3, 4, 12) - (23 - index) * hours * 3_600_000 / 23).toISOString();
  return [
    { id: "cpu0", label: "CPU utilization", points: Array.from({ length: 24 }, (_, index) => ({
      timestamp: timestamp(index), value: Math.round(30 + offset * 6 + Math.sin((index + offset) / 2.8) * 11 + (index % 5) * 2),
    })) },
    { id: "net0", label: "Network in", points: Array.from({ length: 24 }, (_, index) => ({
      timestamp: timestamp(index), value: Math.round(1_500_000 + offset * 150_000 + Math.cos((index + offset) / 3) * 600_000 + (index % 4) * 90_000),
    })) },
  ];
}

const labels: Record<TabKey, string> = {
  overview: "Overview", compute: "Compute", storage: "Storage", networking: "Networking",
  monitoring: "Monitoring", terraform: "Terraform",
};
const palette = ["#62a5ff", "#6f7ee8", "#76c6ae", "#d4a35a"];
const cardClass = "rounded-xl border border-border/70 bg-card/60 shadow-[0_1px_0_rgba(255,255,255,0.015)]";
const eyebrowClass = "text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground";
const quietButton = "focus-visible:ring-2 focus-visible:ring-blue-500/60";

function DemoMark() {
  return <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wider text-amber-700 dark:text-amber-300"><span className="size-1 rounded-full bg-amber-500" />DEMO</span>;
}

function EmptyState({ icon: Icon, title, description, action }: { icon: typeof Cloud; title: string; description: string; action?: ReactNode }) {
  return <div className="flex min-h-44 flex-col items-center justify-center px-6 py-10 text-center">
    <div className="mb-3 grid size-9 place-items-center rounded-lg border border-border bg-muted/40 text-muted-foreground"><Icon className="size-4" /></div>
    <h3 className="text-sm font-medium">{title}</h3>
    <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">{description}</p>
    {action && <div className="mt-4">{action}</div>}
  </div>;
}

function Panel({ title, icon: Icon, meta, children, className = "" }: {
  title: string; icon: typeof Cloud; meta?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={`${cardClass} min-w-0 ${className}`}>
    <div className="flex min-h-12 items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <h2 className="truncate text-[12px] font-semibold tracking-tight">{title}</h2>
      </div>
      {meta && <div className="shrink-0">{meta}</div>}
    </div>
    {children}
  </section>;
}

function LoadingRows({ count = 3 }: { count?: number }) {
  return <div className="space-y-3 p-4" aria-label="Loading resources" role="status">{Array.from({ length: count }, (_, i) =>
    <div key={i} className="h-8 animate-pulse rounded-md bg-muted/50" />)}</div>;
}

function ErrorState({ onRetry }: { onRetry?: () => void }) {
  return <EmptyState icon={ShieldX} title="Inventory could not be loaded" description="Check the workspace role permissions and try again. No demo data is used as a fallback." action={onRetry && <Button variant="outline" size="sm" onClick={onRetry}><RefreshCw className="size-3.5" />Try again</Button>} />;
}

function StateBadge({ state }: { state: string | null }) {
  const tone = state === "running" || state === "OK" ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
    : state === "ALARM" ? "border-red-500/25 bg-red-500/10 text-red-700 dark:text-red-300"
      : state === "stopped" || state === "INSUFFICIENT_DATA" ? "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300"
        : "border-border bg-muted/40 text-muted-foreground";
  return <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[10px] ${tone}`}><span className="size-1.5 rounded-full bg-current" />{state ?? "Unknown"}</span>;
}

function ChartTooltipContent({ active, payload, label, unit = "" }: { active?: boolean; payload?: Array<{ value?: number; color?: string; name?: string }>; label?: string; unit?: string }) {
  if (!active || !payload?.length) return null;
  return <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-lg">
    <p className="mb-1.5 text-muted-foreground">{label ? new Date(label).toLocaleString([], { hour: "2-digit", minute: "2-digit", month: "short", day: "numeric" }) : "Metric"}</p>
    {payload.map((point, index) => <p key={index} className="font-mono font-medium"><span className="mr-1.5 inline-block size-1.5 rounded-full" style={{ backgroundColor: point.color }} />{point.name}: {typeof point.value === "number" ? point.value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—"}{unit}</p>)}
  </div>;
}

function workspacePath(path: string, workspaceId: string | null) {
  if (!workspaceId) throw new Error("Choose a workspace before accessing infrastructure.");
  return `${path}${path.includes("?") ? "&" : "?"}expectedWorkspaceId=${encodeURIComponent(workspaceId)}`;
}

function usePageData(workspaceId: string | null, preview: boolean) {
  const enabled = Boolean(workspaceId && !preview);
  const connection = useQuery({
    queryKey: ["infrastructure", workspaceId, "connection"],
    queryFn: () => apiFetch<Connection>(workspacePath("/infrastructure/connection", workspaceId)),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
  const compute = useQuery({
    queryKey: ["infrastructure", workspaceId, "compute"],
    queryFn: () => apiFetch<{ items: ComputeResource[]; truncated: boolean }>(workspacePath("/infrastructure/compute", workspaceId)),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  const storage = useQuery({
    queryKey: ["infrastructure", workspaceId, "storage"],
    queryFn: () => apiFetch<{ items: StorageResource[]; truncated: boolean }>(workspacePath("/infrastructure/storage", workspaceId)),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  const networking = useQuery({
    queryKey: ["infrastructure", workspaceId, "networking"],
    queryFn: () => apiFetch<NetworkData>(workspacePath("/infrastructure/networking", workspaceId)),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  const monitoring = useQuery({
    queryKey: ["infrastructure", workspaceId, "monitoring"],
    queryFn: () => apiFetch<{ items: AlarmResource[]; truncated: boolean }>(workspacePath("/infrastructure/monitoring", workspaceId)),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
  return { connection, compute, storage, networking, monitoring };
}

function DashboardWorkspace() {
  const { activeWorkspace } = useDashboard();
  return <InfrastructureDashboard key={activeWorkspace?.id ?? "no-workspace"} workspaceId={activeWorkspace?.id ?? null} workspaceName={activeWorkspace?.name ?? null} preview={false} />;
}

export function InfrastructureWorkspacePage() {
  return <DashboardWorkspace />;
}

export function InfrastructureDashboard({
  preview,
  workspaceId = null,
  workspaceName = null,
}: {
  preview: boolean;
  workspaceId?: string | null;
  workspaceName?: string | null;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<TabKey>("overview");
  const [region, setRegion] = useState("all");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [computeSort, setComputeSort] = useState("name");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<DetailResource | null>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [roleArn, setRoleArn] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [savingConnection, setSavingConnection] = useState(false);
  const [monitorInstanceId, setMonitorInstanceId] = useState("");
  const [monitoringHours, setMonitoringHours] = useState(24);
  const [monitoringFilter, setMonitoringFilter] = useState("all");
  const [monitoringNamespace, setMonitoringNamespace] = useState("all");
  const data = usePageData(workspaceId, preview);

  const connection: Connection | null = preview
    ? { state: "CONFIGURED", enabled: false, region: "ap-southeast-2", roleArn: null, accountId: null, externalId: null, lastVerifiedAt: null, canManage: false }
    : data.connection.data ?? null;
  const computeItems = preview ? demoCompute : data.compute.data?.items ?? emptyCompute;
  const storageItems = preview ? demoStorage : data.storage.data?.items ?? emptyStorage;
  const networkData = preview ? demoNetworkData : data.networking.data ?? emptyNetwork;
  const alarmItems = preview ? demoAlarms : data.monitoring.data?.items ?? emptyAlarms;
  const computeInRegion = region === "all" ? computeItems : computeItems.filter(instance => instance.region === region);
  const storageInRegion = region === "all" ? storageItems : storageItems.filter(bucket => bucket.region === region);
  const networkInRegion = region === "all" || region === "ap-southeast-2" ? networkData : emptyNetwork;
  const visibleInstances = computeInRegion.slice(0, 8);
  const monitorInstance = visibleInstances.find(instance => instance.id === monitorInstanceId) ?? visibleInstances[0];
  const metricInstance = tab === "monitoring" ? monitorInstance : visibleInstances[0];
  const metricId = metricInstance?.id ?? "";
  const metricHours = tab === "monitoring" ? monitoringHours : 24;
  const metricQuery = useQuery({
    queryKey: ["infrastructure", workspaceId, "metrics", metricHours, metricId],
    queryFn: () => apiFetch<MetricSeries[]>(workspacePath(`/infrastructure/metrics?hours=${metricHours}&instanceIds=${encodeURIComponent(metricId)}`, workspaceId)),
    enabled: Boolean(workspaceId && !preview && metricId && connection?.enabled && (tab === "overview" || tab === "monitoring")),
    staleTime: 60_000,
    retry: false,
  });
  const detailId = selected?.kind === "EC2 instance" ? selected.id : "";
  const detailMetrics = useQuery({
    queryKey: ["infrastructure", workspaceId, "metrics", 24, detailId],
    queryFn: () => apiFetch<MetricSeries[]>(workspacePath(`/infrastructure/metrics?hours=24&instanceIds=${encodeURIComponent(detailId)}`, workspaceId)),
    enabled: Boolean(workspaceId && !preview && detailId && connection?.enabled),
    staleTime: 60_000,
    retry: false,
  });
  const metrics = preview ? buildDemoMetrics(metricId, metricHours) : metricQuery.data ?? [];
  const selectedMetrics = preview ? buildDemoMetrics(detailId, 24) : detailMetrics.data ?? [];
  const cpuSeries = metrics.find(series => series.id === "cpu0");
  const networkSeries = metrics.find(series => series.id === "net0");
  const cpuPoints = cpuSeries?.points ?? [];
  const successfulLiveRead = !preview && [data.compute, data.storage, data.networking, data.monitoring].some(query => query.isSuccess);
  const liveEnabled = Boolean(connection?.enabled);
  const connected = connection?.enabled && connection.state === "CONFIGURED" && successfulLiveRead;
  const lastSyncMs = Math.max(...[data.compute, data.storage, data.networking, data.monitoring]
    .filter(query => query.isSuccess)
    .map(query => query.dataUpdatedAt), 0);
  const lastSyncLabel = preview ? "DEMO fixtures" : lastSyncMs ? new Date(lastSyncMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Not synced";
  const activeError = [data.connection.error, data.compute.error, data.storage.error, data.networking.error, data.monitoring.error]
    .find(error => Boolean(error));
  const allLoading = !preview && Boolean(workspaceId) && (data.connection.isLoading || data.compute.isLoading || data.storage.isLoading || data.networking.isLoading || data.monitoring.isLoading);
  const partialInventory = !preview && Boolean(data.compute.data?.truncated || data.storage.data?.truncated || data.networking.data?.truncated || data.monitoring.data?.truncated);
  const totalResources = computeInRegion.length + storageInRegion.length + networkInRegion.vpcs.length + networkInRegion.subnets.length + networkInRegion.securityGroups.length;
  const runningInstances = computeInRegion.filter(instance => instance.state === "running").length;
  const alarmCount = alarmItems.filter(alarm => alarm.state === "ALARM").length;
  const distribution = [
    { name: "Compute", value: computeInRegion.length },
    { name: "Storage", value: storageInRegion.length },
    { name: "Networking", value: networkInRegion.vpcs.length + networkInRegion.subnets.length + networkInRegion.securityGroups.length },
  ].filter(item => item.value > 0);

  const refresh = async () => {
    if (preview || !workspaceId) return;
    await queryClient.invalidateQueries({ queryKey: ["infrastructure", workspaceId] });
  };
  const retryQuery = () => { void refresh(); };
  const resetFilters = () => { setSearch(""); setStatusFilter("all"); setPage(0); };
  const openDetails = (kind: string, id: string, fields: Record<string, string | number | boolean | null>) => {
    detailTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelected({ kind, id, ...fields });
  };

  const saveRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setConnectionError("");
    setSavingConnection(true);
    try {
      const result = await apiFetch<Connection>(workspacePath("/infrastructure/connection", workspaceId), {
        method: "PUT",
        body: JSON.stringify({ roleArn: roleArn.trim() }),
      });
      await queryClient.invalidateQueries({ queryKey: ["infrastructure", workspaceId] });
      setRoleArn(result.roleArn ?? roleArn.trim());
      setConnectionOpen(false);
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : "Connection settings could not be saved.");
    } finally {
      setSavingConnection(false);
    }
  };
  const removeRole = async () => {
    setConnectionError("");
    setSavingConnection(true);
    try {
      await apiFetch(workspacePath("/infrastructure/connection", workspaceId), { method: "DELETE", body: "{}" });
      await queryClient.invalidateQueries({ queryKey: ["infrastructure", workspaceId] });
      setRoleArn("");
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : "Connection settings could not be removed.");
    } finally {
      setSavingConnection(false);
    }
  };

  const pageSize = 8;
  const computeFiltered = useMemo(() => computeItems.filter(instance =>
    (region === "all" || instance.region === region) &&
    (statusFilter === "all" || instance.state === statusFilter) &&
    `${instance.name ?? ""} ${instance.id} ${instance.type ?? ""} ${instance.availabilityZone ?? ""}`.toLowerCase().includes(search.toLowerCase()),
  ).sort((a, b) => {
    const left = computeSort === "type" ? a.type : computeSort === "state" ? a.state : computeSort === "id" ? a.id : a.name ?? a.id;
    const right = computeSort === "type" ? b.type : computeSort === "state" ? b.state : computeSort === "id" ? b.id : b.name ?? b.id;
    return (left ?? "").localeCompare(right ?? "");
  }), [computeItems, region, statusFilter, search, computeSort]);
  const storageFiltered = useMemo(() => storageItems.filter(bucket =>
    (region === "all" || bucket.region === region) && bucket.name.toLowerCase().includes(search.toLowerCase()),
  ).sort((a, b) => a.name.localeCompare(b.name)), [storageItems, region, search]);
  const networkFiltered = useMemo(() => ({
    vpcs: networkInRegion.vpcs.filter(item => `${item.name ?? ""} ${item.id} ${item.cidrBlock ?? ""}`.toLowerCase().includes(search.toLowerCase())),
    subnets: networkInRegion.subnets.filter(item => `${item.name ?? ""} ${item.id} ${item.vpcId ?? ""} ${item.cidrBlock ?? ""}`.toLowerCase().includes(search.toLowerCase())),
    securityGroups: networkInRegion.securityGroups.filter(item => `${item.name ?? ""} ${item.id} ${item.vpcId ?? ""}`.toLowerCase().includes(search.toLowerCase())),
  }), [networkInRegion, search]);
  const monitorFiltered = useMemo(() => alarmItems.filter(alarm =>
    (monitoringFilter === "all" || alarm.state === monitoringFilter) &&
    (monitoringNamespace === "all" || alarm.namespace === monitoringNamespace) &&
    `${alarm.name} ${alarm.namespace ?? ""} ${alarm.metricName ?? ""}`.toLowerCase().includes(search.toLowerCase()),
  ), [alarmItems, monitoringFilter, monitoringNamespace, search]);

  const errorFor = (key: keyof typeof data) => data[key].isError;
  const connectionStatus = preview ? "Demo data" : connected && !activeError ? "Connected" : connected ? "Partial access" : connection?.state === "DISABLED" ? "Disabled" : connection?.state === "CONFIGURED" ? "Unverified" : "Disconnected";
  const connectionTone = preview ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
    : connected ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : "border-border bg-muted/40 text-muted-foreground";

  const toolbar = <div className="flex min-w-0 flex-wrap items-center gap-2">
    <label className="sr-only" htmlFor="infra-region">Filter by AWS region</label>
    <select id="infra-region" value={region} onChange={event => { setRegion(event.target.value); setPage(0); }}
      className={`h-8 rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60 ${quietButton}`}>
      <option value="all">All regions</option><option value="ap-southeast-2">ap-southeast-2</option>
    </select>
    {!preview && <Button size="sm" variant="outline" onClick={() => void refresh()} disabled={!workspaceId} aria-label="Refresh infrastructure inventory" className={quietButton}>
      <RefreshCw className="size-3.5" />Refresh
    </Button>}
    {!preview && <Button size="sm" variant="outline" onClick={() => { setRoleArn(connection?.roleArn ?? ""); setConnectionError(""); setConnectionOpen(true); }}
      disabled={preview || !connection?.canManage} aria-label="Open AWS connection settings" className={quietButton}>
      <Settings2 className="size-3.5" />Connection
    </Button>}
  </div>;

  return <main className="min-h-screen min-w-0 max-w-full pb-10">
    {preview && <div className="mt-4 flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
      <AlertTriangle className="size-4 shrink-0" /><span><strong>DEMO · Sample data only.</strong> This development preview makes no API, database, Redis, or AWS requests and never represents a live connection.</span>
    </div>}

    <header className="flex flex-col justify-between gap-5 py-7 sm:flex-row sm:items-end">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold tracking-[-0.04em] sm:text-[30px]">Infrastructure</h1>
        <p className="mt-1 max-w-2xl text-[13px] leading-5 text-muted-foreground">A workspace-scoped view of AWS resources, health, and performance signals.</p>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-[11px]">
        <div className="flex items-center gap-2"><span className={`grid size-7 place-items-center rounded-lg border border-border bg-card/70 ${preview ? "text-amber-500" : "text-orange-500"}`}><Cloud className="size-3.5" /></span><span className="font-medium">Amazon Web Services</span></div>
        <div className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 ${connectionTone}`}><span className="size-1.5 rounded-full bg-current" /><span>{connectionStatus}</span></div>
        <span className="text-muted-foreground">{lastSyncMs && !preview ? `Synced ${lastSyncLabel}` : lastSyncLabel}</span>
        {workspaceName && <span className="min-w-0 truncate text-muted-foreground">{workspaceName}</span>}
        {toolbar}
      </div>
    </header>

    {!preview && !workspaceId && <div className="mb-5 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm">
      <div className="flex items-center gap-2 font-medium"><TriangleAlert className="size-4 text-amber-500" />No active workspace selected</div>
      <p className="mt-1 text-xs text-muted-foreground">Choose a workspace from the dashboard navigation to view its infrastructure.</p>
    </div>}

    {!preview && data.connection.data?.state === "DISABLED" && <div className="mb-5 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-muted/20 p-4">
      <div className="flex gap-3"><LockKeyhole className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><div><p className="text-sm font-medium">Live AWS inventory is disabled</p><p className="mt-1 text-xs text-muted-foreground">An operator must enable AWS_INVENTORY_ENABLED in an approved environment. Saving a role here does not enable access or modify IAM.</p></div></div>
      <span className="rounded border border-border px-2 py-1 font-mono text-[10px] text-muted-foreground">disabled by default</span>
    </div>}
    {!preview && data.connection.data?.state === "NOT_CONFIGURED" && <div className="mb-5 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-muted/20 p-4">
      <div className="flex gap-3"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><div><p className="text-sm font-medium">No AWS role is configured for this workspace</p><p className="mt-1 text-xs text-muted-foreground">Workspace owners and admins can connect an existing customer-managed read-only role. CloudPilot will not change IAM.</p></div></div>
      {connection?.canManage && <Button size="sm" variant="outline" onClick={() => { setRoleArn(""); setConnectionOpen(true); }}><Settings2 className="size-3.5" />Configure role</Button>}
    </div>}
    {!preview && activeError && !allLoading && <div className="mb-5 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-800 dark:text-amber-200" role="status">
      <div className="flex items-center gap-2"><CircleHelp className="size-4 shrink-0" /><span>{activeError instanceof Error ? activeError.message : "Infrastructure data is currently unavailable."}</span></div>
    </div>}
    {partialInventory && <div className="mb-5 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200" role="status">
      <div className="flex items-center gap-2"><TriangleAlert className="size-3.5 shrink-0" /><span>Partial inventory: a result limit was reached. Counts and charts may not include every resource.</span></div>
    </div>}

    <Tabs value={tab} onValueChange={value => { setTab(value as TabKey); setPage(0); setSearch(""); }} className="gap-0">
      <div className="-mx-4 overflow-x-auto border-b border-border/70 px-4 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
        <TabsList variant="line" aria-label="Infrastructure sections" className="h-11 w-max min-w-full justify-start gap-1 rounded-none p-0">
          {(Object.keys(labels) as TabKey[]).map((key, index) => {
            const Icon = [Activity, Cpu, Database, Network, ShieldCheck, Layers3][index]!;
            return <TabsTrigger key={key} value={key} className="h-11 flex-none gap-2 rounded-none px-3 text-[12px] after:bottom-0 after:h-0.5">
              <Icon className="size-3.5" />{labels[key]}
            </TabsTrigger>;
          })}
        </TabsList>
      </div>

      <TabsContent value={tab} className="min-w-0 pt-5">
        {tab === "overview" && <OverviewTab
          preview={preview} allLoading={allLoading} hasWorkspace={preview || Boolean(workspaceId)} connection={connection} total={totalResources}
          computeCount={computeInRegion.length} storageCount={storageInRegion.length} running={runningInstances}
          alarms={alarmItems} alarmCount={alarmCount} distribution={distribution} cpuPoints={cpuPoints}
          networkSeries={networkSeries} compute={computeInRegion} metricLoading={metricQuery.isLoading} metricError={metricQuery.isError}
          computeError={errorFor("compute")} storageError={errorFor("storage")} networkingError={errorFor("networking")}
          monitoringError={errorFor("monitoring")} retry={retryQuery} openDetails={openDetails} setTab={setTab} />
        }
        {tab === "compute" && <section className={cardClass}>
          <InventoryHeader icon={Cpu} title="Compute instances" demo={preview} count={computeItems.length} search={search} setSearch={value => { setSearch(value); setPage(0); }}
            statusFilter={statusFilter} setStatusFilter={value => { setStatusFilter(value); setPage(0); }} statusOptions={["running", "stopped", "pending", "terminated"]} reset={resetFilters}
            sort={computeSort} setSort={setComputeSort} sortOptions={[["name", "Name"], ["id", "Instance ID"], ["type", "Type"], ["state", "Status"]]} />
          {allLoading ? <LoadingRows /> : errorFor("compute") ? <ErrorState onRetry={retryQuery} /> : computeItems.length === 0 ? <EmptyState icon={Server} title="No compute instances found" description="No EC2 instances were returned for this workspace and region." /> :
            <ResourceTable
              columns={["Instance", "Instance ID", "Type", "Region", "Availability zone", "Status"]}
              rows={computeFiltered.slice(page * pageSize, (page + 1) * pageSize).map(item => [
                <span key="name" className="font-medium">{item.name ?? "Unnamed instance"}</span>,
                <code key="id" className="font-mono text-[10px] text-muted-foreground">{item.id}</code>,
                item.type ?? "—", item.region, item.availabilityZone ?? "—", <StateBadge key="state" state={item.state} />,
              ])}
              onRowClick={index => { const item = computeFiltered[page * pageSize + index]; if (item) openDetails("EC2 instance", item.id, { Name: item.name, Type: item.type, Region: item.region, "Availability zone": item.availabilityZone, State: item.state }); }}
              emptyText="No instances match these filters."
              pagination={{ count: computeFiltered.length, page, pageSize, setPage }} />
          }
        </section>}
        {tab === "storage" && <section className={cardClass}>
          <InventoryHeader icon={Database} title="S3 buckets" demo={preview} count={storageItems.length} search={search} setSearch={value => { setSearch(value); setPage(0); }} reset={resetFilters} />
          {allLoading ? <LoadingRows /> : errorFor("storage") ? <ErrorState onRetry={retryQuery} /> : storageItems.length === 0 ? <EmptyState icon={HardDrive} title="No buckets found" description="No S3 buckets were returned for this workspace." /> :
            <ResourceTable columns={["Bucket", "Region", "Created"]} rows={storageFiltered.slice(page * pageSize, (page + 1) * pageSize).map(item => [
              <span key="bucket" className="font-medium">{item.name}</span>,
              item.region ?? "Region unavailable",
              item.createdAt ? new Date(item.createdAt).toLocaleDateString() : "Not returned",
            ])} onRowClick={index => { const item = storageFiltered[page * pageSize + index]; if (item) openDetails("S3 bucket", item.name, { Region: item.region, "Created at": item.createdAt }); }}
              emptyText="No buckets match this search." pagination={{ count: storageFiltered.length, page, pageSize, setPage }} />
          }
        </section>}
        {tab === "networking" && <div className="space-y-4">
          <InventoryHeader icon={Network} title="Networking inventory" demo={preview} count={networkData.vpcs.length + networkData.subnets.length + networkData.securityGroups.length} search={search} setSearch={value => { setSearch(value); setPage(0); }} reset={resetFilters} />
          {allLoading ? <div className="grid gap-4 xl:grid-cols-2"><LoadingRows /><LoadingRows /></div> : errorFor("networking") ? <div className={cardClass}><ErrorState onRetry={retryQuery} /></div> :
            networkData.vpcs.length + networkData.subnets.length + networkData.securityGroups.length === 0 ? <div className={cardClass}><EmptyState icon={Network} title="No networking resources found" description="VPCs, subnets, and security groups will appear here when the workspace role can read them." /></div> :
              <div className="grid gap-4 xl:grid-cols-2">
                <NetworkPanel title="Virtual private clouds" rows={networkFiltered.vpcs.map(item => [<span key="name" className="font-medium">{item.name ?? "Unnamed VPC"}</span>, <code key="id" className="font-mono text-[10px]">{item.id}</code>, item.cidrBlock ?? "—", item.state ?? "Unknown"])}
                  onClick={index => { const item = networkFiltered.vpcs[index]; if (item) openDetails("VPC", item.id, { Name: item.name, "CIDR block": item.cidrBlock, State: item.state, "Default VPC": item.isDefault }); }} />
                <NetworkPanel title="Subnets" rows={networkFiltered.subnets.map(item => [<span key="name" className="font-medium">{item.name ?? "Unnamed subnet"}</span>, <code key="id" className="font-mono text-[10px]">{item.id}</code>, item.cidrBlock ?? "—", item.availabilityZone ?? "—"])}
                  onClick={index => { const item = networkFiltered.subnets[index]; if (item) openDetails("Subnet", item.id, { "VPC ID": item.vpcId, "CIDR block": item.cidrBlock, "Availability zone": item.availabilityZone, "Available IP addresses": item.availableIpAddressCount }); }} />
                <NetworkPanel title="Security groups" rows={networkFiltered.securityGroups.map(item => [<span key="name" className="font-medium">{item.name ?? "Unnamed group"}</span>, <code key="id" className="font-mono text-[10px]">{item.id}</code>, item.description ?? "—", item.vpcId ?? "—"])}
                  onClick={index => { const item = networkFiltered.securityGroups[index]; if (item) openDetails("Security group", item.id, { Name: item.name, Description: item.description, "VPC ID": item.vpcId }); }} />
                <div className={`${cardClass} flex flex-col justify-between p-4`}>
                  <div><p className={eyebrowClass}>Relationship view</p><h3 className="mt-2 text-sm font-medium">VPC → subnet → security group</h3><p className="mt-1 text-xs leading-5 text-muted-foreground">Relationships are shown only when AWS returns the linked identifiers. Route tables, gateways, and network ACLs are not included in this inventory.</p></div>
                  <div className="mt-6 grid grid-cols-3 gap-2 text-center">
                    {[["VPCs", networkData.vpcs.length], ["Subnets", networkData.subnets.length], ["Groups", networkData.securityGroups.length]].map(([label, count]) => <div key={label} className="rounded-lg border border-border/70 bg-muted/20 px-2 py-3"><p className="font-mono text-lg tabular-nums">{count}</p><p className="text-[10px] text-muted-foreground">{label}</p></div>)}
                  </div>
                </div>
              </div>}
        </div>}
        {tab === "monitoring" && <div className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div><p className={eyebrowClass}>CloudWatch</p><h2 className="mt-1 text-lg font-semibold tracking-tight">Monitoring signals {preview && <DemoMark />}</h2><p className="mt-1 text-xs text-muted-foreground">Read-only alarms and basic EC2 metrics available through the workspace role.</p></div>
            <div className="flex min-w-0 flex-wrap gap-2">
              <select aria-label="Select EC2 instance for metrics" value={monitorInstance?.id ?? ""} onChange={event => setMonitorInstanceId(event.target.value)} disabled={!visibleInstances.length} className="h-8 max-w-full rounded-lg border border-border bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60">
                {!visibleInstances.length && <option value="">No EC2 instances</option>}
                {visibleInstances.map(instance => <option value={instance.id} key={instance.id}>{instance.name ?? instance.id}</option>)}
              </select>
              <Input value={search} onChange={event => { setSearch(event.target.value); setPage(0); }} placeholder="Search alarms" aria-label="Search CloudWatch alarms" className="h-8 w-40 text-xs" />
              <select aria-label="Filter alarms by state" value={monitoringFilter} onChange={event => { setMonitoringFilter(event.target.value); setPage(0); }} className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60">
                <option value="all">All alarm states</option><option value="ALARM">Alarm</option><option value="OK">OK</option><option value="INSUFFICIENT_DATA">Insufficient data</option>
              </select>
              <select aria-label="Filter alarms by service namespace" value={monitoringNamespace} onChange={event => { setMonitoringNamespace(event.target.value); setPage(0); }} className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60">
                <option value="all">All resources</option><option value="AWS/EC2">EC2</option><option value="AWS/S3">S3</option><option value="AWS/ELB">Load balancers</option><option value="AWS/SQS">SQS</option>
              </select>
              <select aria-label="CloudWatch metric time range" value={monitoringHours} onChange={event => setMonitoringHours(Number(event.target.value))} className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60">
                {[1, 6, 24, 72, 168].map(value => <option key={value} value={value}>{value < 24 ? `${value}h` : `${value / 24}d`}</option>)}
              </select>
            </div>
          </div>
          <div className="grid gap-4 xl:grid-cols-[1.25fr_0.75fr]">
            <Panel title="Alarm inventory" icon={ShieldCheck} meta={<span className="font-mono text-[10px] text-muted-foreground">{monitorFiltered.length} signals</span>}>
              {allLoading ? <LoadingRows /> : errorFor("monitoring") ? <ErrorState onRetry={retryQuery} /> : alarmItems.length === 0 ? <EmptyState icon={Wifi} title="No CloudWatch alarms returned" description="There are no alarms visible to this workspace role, or the required read permission is unavailable." /> :
                <ResourceTable columns={["Alarm", "Metric", "Namespace", "State", "Updated"]} rows={monitorFiltered.slice(page * pageSize, (page + 1) * pageSize).map(item => [
                  <span key="name" className="font-medium">{item.name}</span>, item.metricName ?? "—", item.namespace ?? "—", <StateBadge key="state" state={item.state} />, item.updatedAt ? new Date(item.updatedAt).toLocaleString() : "—",
                ])} onRowClick={index => { const item = monitorFiltered[page * pageSize + index]; if (item) openDetails("CloudWatch alarm", item.name, { State: item.state, Description: item.description, Metric: item.metricName, Namespace: item.namespace, "Last updated": item.updatedAt }); }}
                  emptyText="No alarms match these filters." pagination={{ count: monitorFiltered.length, page, pageSize, setPage }} />
              }
            </Panel>
            <Panel title="EC2 CPU utilization" icon={Activity} meta={<span className="font-mono text-[10px] text-muted-foreground">AVERAGE · {monitoringHours}H</span>}>
              {metricQuery.isLoading && !preview ? <LoadingRows count={4} /> : metricQuery.isError && !preview ? <ErrorState onRetry={() => void metricQuery.refetch()} /> : cpuPoints.length === 0 ? <EmptyState icon={Activity} title="No CPU datapoints available" description="CloudWatch may not have recent metrics, or no EC2 instance has published data for this interval." /> :
                <div className="p-3"><div className="mb-2 flex items-end justify-between"><span className="font-mono text-2xl tracking-tight">{cpuPoints.at(-1)?.value.toFixed(1)}<span className="ml-1 text-xs text-muted-foreground">%</span></span><span className="text-[10px] text-muted-foreground">{monitorInstance?.name ?? monitorInstance?.id ?? "EC2"}</span></div>
                  <div className="h-[200px] w-full"><ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 112, height: 120 }}><AreaChart data={cpuPoints} margin={{ top: 8, right: 4, left: -24, bottom: 0 }}>
                    <defs><linearGradient id="cpuFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#62a5ff" stopOpacity={0.28} /><stop offset="100%" stopColor="#62a5ff" stopOpacity={0.01} /></linearGradient></defs>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="2 5" vertical={false} />
                    <XAxis dataKey="timestamp" tickFormatter={value => new Date(value).toLocaleTimeString([], { hour: "2-digit" })} tickLine={false} axisLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} minTickGap={28} />
                    <YAxis domain={[0, 100]} tickLine={false} axisLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} tickFormatter={value => `${value}%`} />
                    <Tooltip content={<ChartTooltipContent unit="%" />} />
                    <Area type="monotone" dataKey="value" name="CPU" stroke="#62a5ff" strokeWidth={2} fill="url(#cpuFill)"  />
                  </AreaChart></ResponsiveContainer></div>
                </div>}
            </Panel>
          </div>
        </div>}
        {tab === "terraform" && <TerraformTab preview={preview} connection={connection} />}
      </TabsContent>
    </Tabs>

    {tab === "overview" && <div className="mt-5 flex items-center gap-2 border-t border-border/60 pt-4 text-[10px] text-muted-foreground">
      <CircleHelp className="size-3.5 shrink-0" /><span>CloudTrail activity, Terraform state, and deployment history are not connected to this inventory.</span>
      {preview && <DemoMark />}
    </div>}

    <Dialog open={connectionOpen} onOpenChange={open => { setConnectionOpen(open); if (!open) setConnectionError(""); }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <div className="mb-1 flex items-center gap-2"><span className="grid size-8 place-items-center rounded-lg border border-orange-500/20 bg-orange-500/5 text-orange-500"><Cloud className="size-4" /></span><span className={eyebrowClass}>Workspace connection</span></div>
          <DialogTitle>Connect an AWS role</DialogTitle>
          <DialogDescription>CloudPilot assumes a customer-managed, read-only role for this workspace. Saving does not create or change IAM resources.</DialogDescription>
        </DialogHeader>
        <form onSubmit={event => void saveRole(event)} className="space-y-4">
          <div className="space-y-1.5"><label htmlFor="role-arn" className="text-xs font-medium">IAM role ARN</label><Input id="role-arn" value={roleArn} onChange={event => setRoleArn(event.target.value)} autoComplete="off" placeholder="arn:aws:iam::123456789012:role/CloudPilotInventory" required maxLength={512} aria-describedby="role-arn-hint" className="font-mono text-xs" />
            <p id="role-arn-hint" className="text-[11px] leading-5 text-muted-foreground">Use the role ARN from your AWS account. The 12-digit AWS account ID is derived from this ARN and is verified against STS on every inventory request.</p></div>
          {connection?.externalId && <div className="rounded-lg border border-border bg-muted/25 p-3">
            <p className="text-xs font-medium">Customer-side trust policy</p>
            <p className="mt-1 text-[11px] leading-5 text-muted-foreground">Add the CloudPilot service role as the trusted principal and require this external ID. CloudPilot cannot edit the trust policy for you.</p>
            <code className="mt-2 block break-all rounded bg-background px-2 py-2 font-mono text-[10px] text-foreground">{connection.externalId}</code>
          </div>}
          {!liveEnabled && <div className="flex gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 text-[11px] leading-5 text-amber-800 dark:text-amber-200"><LockKeyhole className="mt-0.5 size-3.5 shrink-0" />Live AWS calls remain disabled until an authorized operator explicitly enables AWS_INVENTORY_ENABLED. This setting only saves workspace role details.</div>}
          {connectionError && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">{connectionError}</p>}
          <DialogFooter className="gap-2 sm:justify-between">
            {connection?.roleArn && <Button type="button" variant="destructive" size="sm" disabled={savingConnection} onClick={() => void removeRole()}><ShieldX className="size-3.5" />Remove role</Button>}
            <div className="flex justify-end gap-2 sm:ml-auto"><Button type="button" variant="outline" size="sm" onClick={() => setConnectionOpen(false)}>Cancel</Button><Button type="submit" size="sm" disabled={!roleArn.trim() || savingConnection}><>{savingConnection && <LoaderCircle className="size-3.5 animate-spin" />}Save role</></Button></div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <Sheet open={selected !== null} onOpenChange={open => { if (!open) setSelected(null); }}>
      <SheetContent side="right" onCloseAutoFocus={event => {
        if (detailTrigger.current?.isConnected) {
          event.preventDefault();
          detailTrigger.current.focus();
        }
      }} className="w-full gap-0 overflow-y-auto border-l border-border bg-background p-0 sm:max-w-lg">
        {selected && <>
          <SheetHeader className="border-b border-border/70 p-5 pr-14">
            <div className="mb-2 flex items-center gap-2"><span className="rounded border border-blue-500/20 bg-blue-500/5 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-blue-600 dark:text-blue-300">{selected.kind}</span>{preview && <DemoMark />}</div>
            <SheetTitle className="break-all font-mono text-base">{selected.id}</SheetTitle>
            <SheetDescription>{preview ? "Sample metadata and metrics for this demo resource." : "Read-only AWS metadata for this resource."}</SheetDescription>
          </SheetHeader>
          <div className="space-y-5 p-5">
            <div><p className={eyebrowClass}>Resource details</p><dl className="mt-3 divide-y divide-border/60 rounded-lg border border-border/70">
              {Object.entries(selected).filter(([key]) => key !== "id" && key !== "kind").map(([key, value]) => <div key={key} className="grid grid-cols-[minmax(120px,0.7fr)_1fr] gap-3 px-3 py-2.5 text-xs"><dt className="text-muted-foreground">{key}</dt><dd className="break-all text-right font-mono">{value === null || value === "" ? "Not returned" : String(value)}</dd></div>)}
            </dl></div>
            {selected.kind === "EC2 instance" && <div className="space-y-3">
              <p className={eyebrowClass}>CloudWatch · Last 24 hours</p>
              {detailMetrics.isLoading && !preview ? <LoadingRows /> : detailMetrics.isError && !preview ? <ErrorState onRetry={() => void detailMetrics.refetch()} /> : !selectedMetrics.some(series => series.points.length > 0) ? <EmptyState icon={Activity} title="No datapoints available" description="CloudWatch has not returned metrics for this instance." /> : selectedMetrics.filter(series => series.points.length > 0).map(series => <Panel key={series.id} title={series.label} icon={Activity}>
                <div className="h-32 min-w-0 p-2"><ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 112, height: 120 }}><AreaChart data={series.points} margin={{ left: 4, right: 10, top: 5 }}>
                  <CartesianGrid stroke="var(--border)" strokeDasharray="2 5" vertical={false} />
                  <XAxis dataKey="timestamp" tickFormatter={value => new Date(value).toLocaleTimeString([], { hour: "2-digit" })} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} minTickGap={30} />
                  <Tooltip content={<ChartTooltipContent unit={series.id.startsWith("cpu") ? "%" : " bytes"} />} />
                  <Area dataKey="value" type="monotone" name={series.label} stroke="#62a5ff" fill="#62a5ff" fillOpacity={0.12} />
                </AreaChart></ResponsiveContainer></div>
              </Panel>)}
            </div>}
          </div>
        </>}
      </SheetContent>
    </Sheet>
  </main>;
}

function MetricCard({ label, value, note, icon: Icon, accent, loading }: { label: string; value: number | string | null; note: string; icon: typeof Cloud; accent: string; loading: boolean }) {
  return <div className={`${cardClass} relative overflow-hidden p-4`}>
    <div className="flex items-start justify-between gap-2"><p className={eyebrowClass}>{label}</p><Icon className={`size-3.5 ${accent}`} /></div>
    {loading ? <div className="mt-3 h-8 w-20 animate-pulse rounded bg-muted/60" /> : <p className="mt-2 font-mono text-[27px] leading-none tracking-[-0.06em] tabular-nums">{value ?? "—"}</p>}
    <p className="mt-3 text-[10px] leading-snug text-muted-foreground">{note}</p>
    <span className="pointer-events-none absolute -right-4 -bottom-6 size-16 rounded-full border border-border/30" />
  </div>;
}

function OverviewTab(props: {
  preview: boolean; allLoading: boolean; hasWorkspace: boolean; connection: Connection | null; total: number; computeCount: number; storageCount: number;
  running: number; alarms: AlarmResource[]; alarmCount: number; distribution: Array<{ name: string; value: number }>;
  cpuPoints: Array<{ timestamp: string; value: number }>;
  networkSeries: MetricSeries | undefined; compute: ComputeResource[]; computeError: boolean; storageError: boolean;
  networkingError: boolean; monitoringError: boolean; metricLoading: boolean; metricError: boolean; retry: () => void;
  openDetails: (kind: string, id: string, fields: Record<string, string | number | boolean | null>) => void;
  setTab: (tab: TabKey) => void;
}) {
  const { preview, allLoading, hasWorkspace, connection, total, computeCount, storageCount, running, alarms, alarmCount, distribution, cpuPoints, networkSeries, compute, computeError, storageError, networkingError, monitoringError, metricLoading, metricError, retry, openDetails, setTab } = props;
  const cpuLast = cpuPoints.at(-1)?.value;
  const recentAlarmChanges = alarms.filter(alarm => alarm.updatedAt)
    .sort((a, b) => Date.parse(b.updatedAt!) - Date.parse(a.updatedAt!))
    .slice(0, 3);
  const totalError = !hasWorkspace || (!preview && (computeError || storageError || networkingError));
  return <div className="space-y-4">
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <MetricCard label="Total resources" value={totalError ? null : total} note={connection?.state === "DISABLED" ? "Live inventory disabled" : "Across supported inventory"} icon={Layers3} accent="text-blue-500" loading={allLoading} />
      <MetricCard label="Compute instances" value={!hasWorkspace || computeError ? null : computeCount} note={!hasWorkspace ? "Select a workspace" : computeError ? "Inventory unavailable" : `${running} running`} icon={Cpu} accent="text-sky-500" loading={allLoading} />
      <MetricCard label="S3 buckets" value={!hasWorkspace || storageError ? null : storageCount} note={!hasWorkspace ? "Select a workspace" : storageError ? "Inventory unavailable" : "Bucket metadata only"} icon={Database} accent="text-indigo-400" loading={allLoading} />
      <MetricCard label="Active alarms" value={!hasWorkspace || monitoringError ? null : alarmCount} note={!hasWorkspace ? "Select a workspace" : monitoringError ? "Signals unavailable" : `${alarms.length} alarms visible`} icon={ShieldCheck} accent={alarmCount ? "text-amber-500" : "text-emerald-500"} loading={allLoading} />
    </div>
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(280px,0.8fr)]">
      <Panel title="CPU utilization" icon={Activity} meta={<span className="font-mono text-[10px] text-muted-foreground">EC2 · AVERAGE</span>}>
        {allLoading || metricLoading ? <LoadingRows count={4} /> : computeError || metricError ? <ErrorState onRetry={retry} /> : cpuPoints.length === 0 ? <EmptyState icon={Activity} title="No CPU metrics available" description="CPU utilization appears here when CloudWatch has published datapoints for an instance." /> :
          <div className="p-4"><div className="mb-2 flex items-end justify-between"><div><p className="font-mono text-3xl tracking-[-0.06em]">{cpuLast?.toFixed(1)}<span className="ml-1 text-sm text-muted-foreground">%</span></p><p className="mt-1 text-[10px] text-muted-foreground">Most recent datapoint · first visible instance</p></div><div className="flex items-center gap-1.5 text-[10px] text-muted-foreground"><span className="size-1.5 rounded-full bg-blue-400" />CPU utilization</div></div>
            <div className="h-[230px] w-full"><ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 112, height: 120 }}><AreaChart data={cpuPoints} margin={{ top: 8, right: 5, left: -24, bottom: 0 }}>
              <defs><linearGradient id="overviewCpuFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#62a5ff" stopOpacity={0.25} /><stop offset="100%" stopColor="#62a5ff" stopOpacity={0.01} /></linearGradient></defs>
              <CartesianGrid stroke="var(--border)" strokeDasharray="2 5" vertical={false} />
              <XAxis dataKey="timestamp" tickFormatter={value => new Date(value).toLocaleTimeString([], { hour: "2-digit" })} tickLine={false} axisLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} minTickGap={30} />
              <YAxis domain={[0, 100]} tickFormatter={value => `${value}%`} tickLine={false} axisLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
              <Tooltip content={<ChartTooltipContent unit="%" />} />
              <Area type="monotone" dataKey="value" name="CPU" stroke="#62a5ff" strokeWidth={2} fill="url(#overviewCpuFill)"  />
            </AreaChart></ResponsiveContainer></div>
          </div>}
      </Panel>
      <Panel title="Resource distribution" icon={Layers3}>
        {allLoading ? <LoadingRows count={4} /> : totalError ? <ErrorState onRetry={retry} /> : distribution.length === 0 ? <EmptyState icon={Layers3} title="No resources to summarize" description="A distribution appears after supported inventory is available." /> :
          <div className="grid grid-cols-[minmax(0,1fr)_112px] items-center gap-1 p-4 sm:grid-cols-[minmax(0,1fr)_135px]">
            <div className="space-y-3">{distribution.map((item, index) => <div key={item.name} className="flex items-center justify-between gap-2 text-xs"><span className="flex items-center gap-2"><span className="size-2 rounded-sm" style={{ background: palette[index % palette.length] }} />{item.name}</span><span className="font-mono tabular-nums">{item.value}</span></div>)}</div>
            <div className="relative h-[150px] w-full"><ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 112, height: 120 }}><PieChart><Pie data={distribution} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="88%" paddingAngle={3} stroke="none">{distribution.map((entry, index) => <Cell key={entry.name} fill={palette[index % palette.length]} />)}</Pie><Tooltip content={({ active, payload }) => active && payload?.length ? <div className="rounded-lg border border-border bg-popover px-2 py-1.5 text-xs shadow">{payload[0]?.name}: {payload[0]?.value}</div> : null} /></PieChart></ResponsiveContainer><div className="pointer-events-none absolute inset-0 grid place-items-center"><div className="text-center"><p className="font-mono text-xl leading-none">{total}</p><p className="mt-1 text-[9px] text-muted-foreground">items</p></div></div></div>
          </div>}
      </Panel>
    </div>
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(280px,0.85fr)]">
      <Panel title="Network traffic" icon={Wifi} meta={<span className="font-mono text-[10px] text-muted-foreground">NETWORK IN · BYTES</span>}>
        {allLoading || metricLoading ? <LoadingRows count={3} /> : metricError ? <ErrorState onRetry={retry} /> : !networkSeries?.points.length ? <EmptyState icon={ArrowDownToLine} title="No network datapoints available" description="CloudWatch network metrics are sampled only for the first visible instances." /> :
          <div className="px-3 py-3"><div className="flex h-[180px] w-full"><ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 112, height: 120 }}><AreaChart data={networkSeries.points} margin={{ top: 8, right: 4, left: -15, bottom: 0 }}>
            <defs><linearGradient id="overviewNetFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#76c6ae" stopOpacity={0.24} /><stop offset="100%" stopColor="#76c6ae" stopOpacity={0.01} /></linearGradient></defs>
            <CartesianGrid stroke="var(--border)" strokeDasharray="2 5" vertical={false} /><XAxis dataKey="timestamp" tickFormatter={value => new Date(value).toLocaleTimeString([], { hour: "2-digit" })} tickLine={false} axisLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} minTickGap={30} />
            <YAxis tickFormatter={value => `${(Number(value) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 2 })}M`} tickLine={false} axisLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} /><Tooltip content={<ChartTooltipContent unit=" bytes" />} />
            <Area type="monotone" dataKey="value" name="Network in" stroke="#76c6ae" strokeWidth={1.8} fill="url(#overviewNetFill)" />
          </AreaChart></ResponsiveContainer></div><p className="mt-1 px-2 text-[9px] text-muted-foreground">Average NetworkIn · first visible instance · missing points are not interpolated</p></div>}
      </Panel>
      <Panel title="Health summary" icon={ShieldCheck} meta={<span className={`rounded border px-1.5 py-0.5 font-mono text-[9px] ${alarmCount ? "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300" : "border-border text-muted-foreground"}`}>{alarmCount} active</span>}>
        {allLoading ? <LoadingRows count={3} /> : monitoringError ? <ErrorState onRetry={retry} /> : alarms.length === 0 ? <EmptyState icon={ShieldCheck} title="No alarms reported" description="No CloudWatch alarm data is available. This is not a health guarantee." /> :
          <div className="divide-y divide-border/60">{alarms.slice(0, 4).map(alarm => <button key={alarm.name} type="button" onClick={() => openDetails("CloudWatch alarm", alarm.name, { State: alarm.state, Description: alarm.description, Metric: alarm.metricName, Namespace: alarm.namespace })} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/60">
            <div className="min-w-0"><p className="truncate text-xs font-medium">{alarm.name}</p><p className="mt-1 truncate text-[10px] text-muted-foreground">{alarm.namespace ?? "CloudWatch"}{alarm.metricName ? ` · ${alarm.metricName}` : ""}</p></div><StateBadge state={alarm.state} />
          </button>)}</div>}
      </Panel>
    </div>
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(250px,0.75fr)]">
      <Panel title="Compute inventory" icon={Server} meta={<button type="button" className="flex items-center gap-1 text-[10px] text-blue-600 hover:text-blue-500 dark:text-blue-300" onClick={() => setTab("compute")}>View all <ArrowUpRight className="size-3" /></button>}>
        {allLoading ? <LoadingRows /> : computeError ? <ErrorState onRetry={retry} /> : compute.length === 0 ? <EmptyState icon={Server} title="No compute inventory" description="EC2 instances are not available for this workspace." /> :
          <div className="divide-y divide-border/60">{compute.slice(0, 4).map(instance => <button key={instance.id} type="button" onClick={() => openDetails("EC2 instance", instance.id, { Name: instance.name, Type: instance.type, Region: instance.region, "Availability zone": instance.availabilityZone, State: instance.state })} className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-4 py-3 text-left hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/60 sm:grid-cols-[minmax(0,1.2fr)_minmax(90px,0.7fr)_auto]">
            <div className="min-w-0"><p className="truncate text-xs font-medium">{instance.name ?? "Unnamed instance"}</p><p className="mt-1 truncate font-mono text-[9px] text-muted-foreground">{instance.id}</p></div><span className="hidden font-mono text-[10px] text-muted-foreground sm:block">{instance.type ?? "Unknown type"}</span><StateBadge state={instance.state} />
          </button>)}</div>}
      </Panel>
      <Panel title="Recent activity" icon={Activity} meta={<span className="text-[10px] text-muted-foreground">CloudWatch</span>}>
        {allLoading ? <LoadingRows /> : monitoringError ? <ErrorState onRetry={retry} /> : recentAlarmChanges.length === 0 ? <EmptyState icon={Activity} title="No recent alarm updates" description="Activity reflects the last update reported for each visible CloudWatch alarm." /> :
          <ul className="divide-y divide-border/60">{recentAlarmChanges.map(alarm => <li key={alarm.name}>
            <button type="button" className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/60" onClick={() => openDetails("CloudWatch alarm", alarm.name, { State: alarm.state, Metric: alarm.metricName, "Last updated": alarm.updatedAt })}>
              <span className="min-w-0"><span className="block truncate text-xs font-medium">{alarm.name}</span><time dateTime={alarm.updatedAt!} className="mt-1 block text-[10px] text-muted-foreground">{new Date(alarm.updatedAt!).toLocaleString()}</time></span>
              <StateBadge state={alarm.state} />
            </button>
          </li>)}</ul>}
      </Panel>
    </div>
  </div>;
}

function InventoryHeader({ icon: Icon, title, demo, count, search, setSearch, statusFilter, setStatusFilter, statusOptions = [], reset, sort, setSort, sortOptions = [] }: {
  icon: typeof Cloud; title: string; demo: boolean; count: number; search: string; setSearch: (value: string) => void;
  statusFilter?: string; setStatusFilter?: (value: string) => void; statusOptions?: string[]; reset: () => void;
  sort?: string; setSort?: (value: string) => void; sortOptions?: Array<[string, string]>;
}) {
  return <div className={`${cardClass} mb-4 p-4`}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2.5"><Icon className="size-4 text-muted-foreground" /><h2 className="text-sm font-semibold">{title}</h2>{demo && <DemoMark />}<span className="rounded border border-border bg-muted/30 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground">{count}</span></div>
      <div className="flex w-full flex-wrap gap-2 sm:w-auto">
        <div className="relative min-w-[180px] flex-1 sm:w-64 sm:flex-none"><Search className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" /><Input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search resources…" aria-label={`Search ${title}`} className="h-8 pl-8 text-xs" /></div>
        {setStatusFilter && <select aria-label="Filter by resource status" value={statusFilter} onChange={event => setStatusFilter(event.target.value)} className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60"><option value="all">All statuses</option>{statusOptions.map(value => <option key={value} value={value}>{value}</option>)}</select>}
        {sort && setSort && <select aria-label={`Sort ${title}`} value={sort} onChange={event => setSort(event.target.value)} className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60">{sortOptions.map(([value, label]) => <option key={value} value={value}>Sort: {label}</option>)}</select>}
        <Button size="sm" variant="ghost" onClick={reset} className="text-muted-foreground">Clear</Button>
      </div>
    </div>
  </div>;
}

function ResourceTable({ columns, rows, onRowClick, emptyText, pagination }: {
  columns: string[]; rows: ReactNode[][]; onRowClick: (index: number) => void; emptyText: string;
  pagination: { count: number; page: number; pageSize: number; setPage: (page: number) => void };
}) {
  const pages = Math.max(1, Math.ceil(pagination.count / pagination.pageSize));
  return <div>
    {rows.length ? <div className="max-w-full overflow-x-auto">
      <table className="w-full min-w-[690px] border-collapse text-left text-xs">
        <thead><tr className="border-b border-border/60 bg-muted/10">{columns.map(column => <th key={column} className="px-4 py-2.5 text-[9px] font-medium uppercase tracking-[0.12em] text-muted-foreground">{column}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index} className="border-b border-border/50 last:border-0 transition-colors hover:bg-muted/20">
          {row.map((cell, cellIndex) => <td key={cellIndex} className="max-w-[260px] px-4 py-3 align-middle text-foreground/90">{cellIndex === 0 ? <button type="button" onClick={() => onRowClick(index)} className="rounded text-left underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500/60"><span className="sr-only">Details for </span>{cell}</button> : cell}</td>)}
        </tr>)}</tbody>
      </table>
    </div> : <EmptyState icon={Search} title="No matches" description={emptyText} />}
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-3 text-[10px] text-muted-foreground">
      <span>{pagination.count ? `${pagination.page * pagination.pageSize + 1}–${Math.min((pagination.page + 1) * pagination.pageSize, pagination.count)} of ${pagination.count}` : "0 resources"}</span>
      <div className="flex items-center gap-1"><Button variant="outline" size="icon-sm" aria-label="Previous page" disabled={pagination.page <= 0} onClick={() => pagination.setPage(pagination.page - 1)}><ChevronLeft className="size-3.5" /></Button><span className="min-w-12 text-center font-mono">{pagination.page + 1} / {pages}</span><Button variant="outline" size="icon-sm" aria-label="Next page" disabled={pagination.page + 1 >= pages} onClick={() => pagination.setPage(pagination.page + 1)}><ChevronRight className="size-3.5" /></Button></div>
    </div>
  </div>;
}

function NetworkPanel({ title, rows, onClick }: { title: string; rows: ReactNode[][]; onClick: (index: number) => void }) {
  return <Panel title={title} icon={Network}>
    {rows.length ? <div className="divide-y divide-border/60">{rows.map((row, index) => <button key={index} type="button" onClick={() => onClick(index)} className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] gap-x-3 gap-y-1.5 px-4 py-3 text-left transition-colors hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/60">
      <span className="truncate text-xs">{row[0]}</span><span className="break-words text-right text-[10px] text-muted-foreground">{row[2]}</span><span className="truncate font-mono text-[9px] text-muted-foreground">{row[1]}</span><span className="truncate text-right text-[9px] text-muted-foreground">{row[3]}</span>
    </button>)}</div> : <div className="px-4 py-8 text-center text-xs text-muted-foreground">No matching resources.</div>}
  </Panel>;
}

function TerraformTab({ preview, connection }: { preview: boolean; connection: Connection | null }) {
  return <div className="space-y-4">
    <div><p className={eyebrowClass}>Infrastructure as code</p><h2 className="mt-1 text-lg font-semibold tracking-tight">Terraform integration {preview && <DemoMark />}</h2><p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">Only verified workspace integration facts are shown. AWS resource inventory does not imply access to Terraform configuration or state.</p></div>
    <section className={`${cardClass} overflow-hidden`}>
      <div className="border-b border-border/60 px-4 py-3"><p className="text-xs font-semibold">Workspace integration status {preview && <DemoMark />}</p></div>
      <div className="grid gap-0 divide-y divide-border/60 sm:grid-cols-2 sm:divide-y-0 sm:divide-x">
        <div className="p-4"><p className={eyebrowClass}>AWS inventory connection</p><p className="mt-2 text-sm font-medium">{preview ? "DEMO · sample only" : connection?.state === "CONFIGURED" ? "Role configured; not a Terraform integration" : connection?.state === "DISABLED" ? "Inventory disabled" : "Not configured"}</p><p className="mt-1 text-xs text-muted-foreground">A saved role grants no proof of Terraform files, state, or deployment activity.</p></div>
        <div className="p-4"><p className={eyebrowClass}>Terraform state & history</p><p className="mt-2 flex items-center gap-2 text-sm font-medium"><LockKeyhole className="size-3.5 text-muted-foreground" />Not integrated</p><p className="mt-1 text-xs text-muted-foreground">State files, plans, resource ownership, and apply history are unavailable in this product.</p></div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 bg-muted/15 p-4">
        <div className="max-w-lg">
          <p className="text-xs font-semibold">CloudPilot reference configuration</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">The CloudPilot repository includes reference AWS networking, IAM, and compute configuration. Customer files, plans, and state require a separate integration.</p>
        </div>
        <a href="https://github.com/raziquehasan/CloudPilot/tree/main/infrastructure/terraform/aws" className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-blue-600 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500/60 dark:text-blue-300">View reference files <ArrowUpRight className="size-3.5" /></a>
      </div>
    </section>
  </div>;
}
