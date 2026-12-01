import { DashboardPageShell } from "@/components/dashboard/page-shell";
import { InfrastructureWorkspacePage } from "./infrastructure-dashboard";

export default function InfrastructurePage() {
  return (
    <DashboardPageShell breadcrumb="Infrastructure">
      <InfrastructureWorkspacePage />
    </DashboardPageShell>
  );
}
