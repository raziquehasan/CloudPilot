import { notFound } from "next/navigation";
import { InfrastructureDashboard } from "../dashboard/infrastructure/infrastructure-dashboard";

export default function InfrastructurePreviewPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <div className="mx-auto w-full max-w-[1440px] min-w-0 px-4 sm:px-6 lg:px-8"><InfrastructureDashboard preview /></div>;
}
