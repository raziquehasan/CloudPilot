import { Activity, Cloud, Rocket, Sparkles } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

const features = [
  { label: "Deployments", Icon: Rocket },
  { label: "Monitoring", Icon: Activity },
  { label: "AI Assistant", Icon: Sparkles },
];

function Brand() {
  return (
    <Link href="/" className="inline-flex w-fit items-center gap-2.5 rounded-lg font-semibold tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-blue-600 dark:focus-visible:ring-blue-400">
      <span className="grid size-9 place-items-center rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
        <Cloud className="size-[18px]" aria-hidden="true" />
      </span>
      CloudPilot
    </Link>
  );
}

function InfrastructureNetwork() {
  return (
    <svg viewBox="0 0 480 180" className="mt-8 hidden h-auto w-full max-w-[480px] lg:block" aria-hidden="true" focusable="false">
      <defs>
        <pattern id="auth-network-grid" width="24" height="24" patternUnits="userSpaceOnUse">
          <path d="M24 0H0v24" fill="none" stroke="currentColor" strokeOpacity=".16" />
        </pattern>
        <linearGradient id="auth-network-line" x1="0" x2="480" gradientUnits="userSpaceOnUse">
          <stop stopColor="#60a5fa" stopOpacity=".28" />
          <stop offset=".52" stopColor="#3b82f6" stopOpacity=".9" />
          <stop offset="1" stopColor="#60a5fa" stopOpacity=".4" />
        </linearGradient>
      </defs>
      <rect width="480" height="180" rx="12" fill="url(#auth-network-grid)" className="text-zinc-400 dark:text-zinc-600" />
      <path d="M74 90h60m0 0 42-44h64m-106 44 42 44h64m0-88 44 44m-44 44 44-44m0 0h53m0 0 39-44h30m-69 44 39 44h30" fill="none" stroke="url(#auth-network-line)" strokeWidth="1.5" strokeLinecap="round" />
      <g className="fill-white stroke-blue-500/50 dark:fill-zinc-900 dark:stroke-blue-400/50">
        <rect x="49" y="65" width="50" height="50" rx="12" />
        <rect x="220" y="26" width="40" height="40" rx="9" />
        <rect x="220" y="114" width="40" height="40" rx="9" />
        <rect x="265" y="71" width="38" height="38" rx="10" className="fill-blue-50 stroke-blue-500 dark:fill-blue-950" />
        <rect x="395" y="35" width="22" height="22" rx="6" />
        <rect x="395" y="123" width="22" height="22" rx="6" />
      </g>
      <g className="stroke-blue-600 dark:stroke-blue-400" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M67 96h14a4 4 0 0 0 0-8h-1a6 6 0 0 0-12-1 5 5 0 0 0-1 9Z" />
        <path d="m234 46 6-6 6 6m-6-6v13m-7 82h4l2-5 3 8 2-4h3" />
        <path d="m284 84 7 6-7 6-7-6 7-6Z" />
      </g>
      <g className="fill-blue-500">
        <circle cx="134" cy="90" r="3" />
        <circle cx="337" cy="90" r="3" />
        <circle cx="406" cy="46" r="2" />
        <circle cx="406" cy="134" r="2" />
      </g>
    </svg>
  );
}

export function AuthShell({ title, description, children }: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <main className="grid min-h-dvh bg-white md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] dark:bg-zinc-950">
      <aside aria-labelledby="auth-product-heading" className="hidden flex-col justify-between gap-10 border-r border-zinc-200 bg-zinc-50 px-7 py-8 md:flex lg:px-12 lg:py-10 xl:px-16 dark:border-zinc-800 dark:bg-zinc-900">
        <Brand />
        <div className="max-w-[510px]">
          <h2 id="auth-product-heading" className="text-balance text-3xl leading-[1.1] font-semibold tracking-[-0.045em] lg:text-4xl xl:text-5xl">
            Deploy smarter. Monitor better. Build with confidence.
          </h2>
          <p className="mt-5 max-w-[43ch] text-sm leading-relaxed text-zinc-600 lg:text-base dark:text-zinc-400">
            CloudPilot brings deployments, infrastructure monitoring, and AI-assisted troubleshooting into one workspace.
          </p>
          <InfrastructureNetwork />
          <ul className="mt-6 flex flex-wrap gap-x-5 gap-y-3 text-xs font-medium text-zinc-600 dark:text-zinc-300" aria-label="CloudPilot features">
            {features.map(({ label, Icon }) => (
              <li key={label} className="flex items-center gap-2">
                <Icon className="size-3.5 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                {label}
              </li>
            ))}
          </ul>
        </div>
        <p className="text-xs text-zinc-600 dark:text-zinc-400">© 2026 CloudPilot. All rights reserved.</p>
      </aside>

      <section aria-labelledby="auth-title" className="flex min-w-0 flex-col items-center justify-center px-6 py-9 sm:px-10 md:px-7 lg:px-12">
        <div className="w-full max-w-[390px]">
          <div className="mb-10 md:hidden"><Brand /></div>
          <h1 id="auth-title" className="text-3xl font-semibold tracking-[-0.04em]">{title}</h1>
          <p className="mt-2 text-sm leading-6 text-zinc-600 dark:text-zinc-400">{description}</p>
          {children}
          <p className="mt-10 text-center text-xs text-zinc-600 md:hidden dark:text-zinc-400">© 2026 CloudPilot. All rights reserved.</p>
        </div>
      </section>
    </main>
  );
}
