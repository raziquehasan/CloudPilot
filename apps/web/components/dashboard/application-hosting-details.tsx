"use client";

import { useState } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export interface ApplicationHosting {
  status: "UNPUBLISHED" | "PENDING" | "PROVISIONING" | "VERIFYING" | "ACTIVE" | "FAILED" | "DISABLED";
  kind: "STABLE" | "PREVIEW";
  url: string | null;
  httpsVerified: boolean;
  verifiedAt: string | null;
  routeRevision: number | null;
  deploymentId: string | null;
  environment: string | null;
  canPublish: boolean;
  canPromote: boolean;
  promotionPending: boolean;
  failure: string | null;
}

const statusText: Record<ApplicationHosting["status"], string> = {
  UNPUBLISHED: "Awaiting publication",
  PENDING: "Waiting for verification",
  PROVISIONING: "Checking application readiness",
  VERIFYING: "Verifying public HTTPS",
  ACTIVE: "Public HTTPS verified",
  FAILED: "Publication failed",
  DISABLED: "Public hosting unavailable",
};

export function verifiedApplicationUrl(hosting?: ApplicationHosting) {
  if (hosting?.status !== "ACTIVE" || !hosting.httpsVerified || !hosting.url) return null;
  try {
    const url = new URL(hosting.url);
    return url.protocol === "https:" && url.href === url.origin + "/" && !url.username && !url.password
      ? hosting.url : null;
  } catch {
    return null;
  }
}

export function HostingDetails({ hosting, preview, loading, failed, pending, actionError, onAction }: {
  hosting?: ApplicationHosting | undefined;
  preview: boolean;
  loading?: boolean;
  failed?: boolean;
  pending?: boolean;
  actionError?: string | undefined;
  onAction?: (action: "publish" | "promote") => void;
}) {
  const url = verifiedApplicationUrl(hosting);
  const [copyResult, setCopyResult] = useState<{ url: string; message: string } | null>(null);
  const linkLabel = preview ? "Open Deployment" : "Visit Site";
  return <Card size="sm">
    <CardHeader className="border-b">
      <CardTitle className="text-sm">{preview ? "Deployment preview" : "Application URL"}</CardTitle>
    </CardHeader>
    <CardContent className="space-y-3">
      <div aria-live="polite">
        <p className="text-sm font-medium">
          {failed ? "Hosting status unavailable" : loading ? "Loading hosting status…" :
            hosting ? statusText[hosting.status] : statusText.UNPUBLISHED}
        </p>
        {url && <p className="mt-1 break-all font-mono text-sm">{url}</p>}
        {hosting?.promotionPending && <p className="mt-1 text-xs text-muted-foreground">Stable URL promotion pending.</p>}
        {hosting?.failure && <p className="mt-1 text-xs text-muted-foreground">{hosting.failure}</p>}
      </div>
      {hosting?.verifiedAt && <dl className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
        {hosting.environment && <div><dt className="text-muted-foreground">Environment</dt><dd className="capitalize">{hosting.environment.toLowerCase()}</dd></div>}
        {!preview && hosting.deploymentId && <div><dt className="text-muted-foreground">Deployment</dt><dd className="font-mono">{hosting.deploymentId.slice(0, 8)}</dd></div>}
        <div><dt className="text-muted-foreground">Last HTTPS verification</dt><dd><time dateTime={hosting.verifiedAt}>{new Date(hosting.verifiedAt).toLocaleString()}</time></dd></div>
      </dl>}
      <div className="flex flex-wrap items-center gap-2">
        {url ? <Button size="sm" asChild>
          <a href={url} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden="true" />{linkLabel}</a>
        </Button> : <Button size="sm" disabled><ExternalLink aria-hidden="true" />{linkLabel}</Button>}
        <Button size="sm" variant="outline" disabled={!url} onClick={async () => {
          if (!url) return;
          try {
            await navigator.clipboard.writeText(url);
            setCopyResult({ url, message: "URL copied." });
          } catch {
            setCopyResult({ url, message: "Could not copy automatically. Select the URL to copy it." });
          }
        }}><Copy aria-hidden="true" />Copy URL</Button>
        {hosting?.canPublish && <Button size="sm" variant="outline" disabled={pending} onClick={() => onAction?.("publish")}>
          {hosting.status === "UNPUBLISHED" ? "Publish running deployment" : "Retry publication"}
        </Button>}
        {hosting?.canPromote && <Button size="sm" variant="outline" disabled={pending} onClick={() => onAction?.("promote")}>
          Promote to stable URL
        </Button>}
      </div>
      {url && copyResult?.url === url && <p role="status" className="text-xs text-muted-foreground">{copyResult.message}</p>}
      {actionError && <p role="alert" className="text-xs text-destructive">{actionError}</p>}
    </CardContent>
  </Card>;
}
