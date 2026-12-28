import { createRoot } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ProjectsPage from "@/app/dashboard/projects/projects-client";
import { DashboardProvider } from "@/components/dashboard/dashboard-provider";
import { QueryProvider } from "@/components/shared/query-provider";
import { ThemeProvider } from "@/components/shared/theme-provider";
import { TooltipProvider } from "@/components/ui/tooltip";

createRoot(document.getElementById("fixture")!).render(
  <AppRouterContext.Provider value={{
    bfcacheId: "public-git-fixture", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {},
  }}>
    <ThemeProvider forcedTheme="dark">
      <QueryProvider>
        <TooltipProvider>
          <DashboardProvider><ProjectsPage /></DashboardProvider>
        </TooltipProvider>
      </QueryProvider>
    </ThemeProvider>
  </AppRouterContext.Provider>,
);
