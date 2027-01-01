"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, GitBranch, Globe2, LoaderCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { GitHubIcon } from "@/components/shared/github-icon";
import { useDashboard } from "@/components/dashboard/dashboard-provider";
import { apiFetch } from "@/lib/api";
import type { PublicRepositoryValidation } from "@/lib/public-repository";

type Props = {
  onCancel: () => void;
  onImporting: (value: boolean) => void;
  onImported: (repository: string, projectName: string) => void;
};

export function PublicRepositoryImport({ onCancel, onImporting, onImported }: Props) {
  const { activeWorkspace, switchingWorkspace, workspaceVersion } = useDashboard();
  const id = useId();
  const current = useRef<AbortController | null>(null);
  const [url, setUrl] = useState("");
  const [validation, setValidation] = useState<PublicRepositoryValidation | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [hasMoreBranches, setHasMoreBranches] = useState(false);
  const [commit, setCommit] = useState("");
  const [projectName, setProjectName] = useState("");
  const [pending, setPending] = useState<"validate" | "refs" | "more" | "import" | null>(null);
  const [error, setError] = useState("");
  const workspaceId = activeWorkspace?.id;
  const canManage = activeWorkspace?.role === "OWNER" || activeWorkspace?.role === "ADMIN";
  const disabled = Boolean(pending || switchingWorkspace || !canManage);

  useEffect(() => () => current.current?.abort(), []);

  function startRequest(action: NonNullable<typeof pending>) {
    if (current.current || !workspaceId || !canManage) return null;
    const version = workspaceVersion(workspaceId);
    if (version === undefined) return null;
    const controller = new AbortController();
    current.current = controller;
    setPending(action);
    setError("");
    return {
      workspaceId,
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted && workspaceVersion(workspaceId) === version,
      finish: () => {
        current.current = null;
        if (!controller.signal.aborted) setPending(null);
      },
    };
  }

  function changeUrl(next: string) {
    setUrl(next);
    setValidation(null);
    setBranches([]);
    setPage(1);
    setHasMoreBranches(false);
    setCommit("");
    setProjectName("");
    setError("");
  }

  async function validate(action: "validate" | "refs" | "more", branch?: string, selectedCommit = "") {
    const request = startRequest(action);
    if (!request) return;
    try {
      const requestedPage = action === "more" ? page + 1 : 1;
      const result = await apiFetch<PublicRepositoryValidation>("/github/public/validate", {
        method: "POST",
        signal: request.signal,
        body: JSON.stringify({
          url: action === "validate" ? url.trim() : validation?.repository.canonicalUrl,
          workspaceId: request.workspaceId,
          branch,
          commit: selectedCommit || undefined,
          page: requestedPage,
        }),
      });
      if (!request.isCurrent()) return;
      if (action !== "validate" && result.repository.id !== validation?.repository.id) {
        setValidation(null);
        setError("This URL now identifies a different repository. Validate the URL again.");
        return;
      }
      setValidation(result);
      setCommit(selectedCommit);
      setBranches((previous) => Array.from(new Set([
        ...(action === "validate" ? [] : previous),
        result.repository.defaultBranch,
        ...result.branches.map(({ name }) => name),
        result.branch,
      ])));
      if (action !== "refs") {
        setPage(requestedPage);
        setHasMoreBranches(result.hasMoreBranches);
      }
      if (action === "validate") setProjectName(result.repository.fullName.split("/").at(-1)?.slice(0, 80) ?? "");
    } catch (cause) {
      if (request.isCurrent()) {
        if (action === "validate") setValidation(null);
        setError(cause instanceof Error ? cause.message : "Could not validate this repository.");
      }
    } finally {
      request.finish();
    }
  }

  async function importRepository(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = projectName.trim();
    if (!validation || !name) return;
    const request = startRequest("import");
    if (!request) return;
    onImporting(true);
    try {
      const project = await apiFetch<{ id: string; name: string; slug: string }>("/github/public/import", {
        method: "POST",
        signal: request.signal,
        body: JSON.stringify({
          url: validation.repository.canonicalUrl,
          repositoryId: validation.repository.id,
          workspaceId: request.workspaceId,
          branch: validation.branch,
          commit: validation.commitSha,
          projectName: name,
        }),
      });
      if (request.isCurrent()) onImported(validation.repository.fullName, project.name);
    } catch (cause) {
      if (request.isCurrent()) setError(cause instanceof Error ? cause.message : "Could not import this repository.");
    } finally {
      request.finish();
      onImporting(false);
    }
  }

  return <>
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5" aria-busy={Boolean(pending)}>
      <form onSubmit={(event) => { event.preventDefault(); void validate("validate"); }} className="grid gap-2">
        <Label htmlFor={`${id}-url`}>Public GitHub repository URL</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input id={`${id}-url`} className="h-9" type="url" inputMode="url" required maxLength={300}
            placeholder="https://github.com/owner/repository" autoComplete="off" spellCheck={false}
            aria-describedby={`${id}-url-help`} value={url} disabled={disabled} onChange={(event) => changeUrl(event.target.value)} />
          <Button type="submit" variant="outline" size="lg" className="min-w-28" disabled={disabled || !url.trim()}>
            {pending === "validate" ? <><LoaderCircle className="animate-spin" />Validating…</> : "Validate"}
          </Button>
        </div>
        <p id={`${id}-url-help`} className="text-xs text-muted-foreground">Use an HTTPS repository URL on github.com.</p>
      </form>
      {!canManage && <p className="text-sm text-muted-foreground">Workspace administrator access is required to import a repository.</p>}
      <div aria-live="polite" className="sr-only">
        {pending === "validate" ? "Validating repository." : pending === "refs" || pending === "more" ? "Loading repository references." : ""}
      </div>
      {validation && <>
        <section aria-label="Repository preview" className="min-w-0 overflow-hidden rounded-lg border">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/35 px-3 py-2.5 sm:px-4">
            <a href={validation.repository.canonicalUrl} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold underline-offset-4 hover:underline">
              <GitHubIcon className="size-4 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{validation.repository.fullName}</span>
              <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </a>
            <div className="flex items-center gap-1.5">
              <Badge variant="outline"><Globe2 aria-hidden="true" />Public</Badge>
              {validation.repository.archived && <Badge variant="outline">Archived</Badge>}
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-3 px-3 py-3 text-sm sm:px-4">
            <div className="min-w-0"><dt className="text-xs text-muted-foreground">Default branch</dt><dd className="mt-1 flex items-start gap-1.5 font-mono [overflow-wrap:anywhere]"><GitBranch className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />{validation.repository.defaultBranch}</dd></div>
            <div className="min-w-0"><dt className="text-xs text-muted-foreground">Detected framework</dt><dd className="mt-1 [overflow-wrap:anywhere]">{validation.framework && validation.framework !== "unknown" ? validation.framework : "Undetected"}</dd></div>
          </dl>
        </section>
        <form id={`${id}-import`} onSubmit={(event) => void importRepository(event)} className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`${id}-branch`}>Branch</Label>
            <NativeSelect id={`${id}-branch`} className="w-full font-mono" value={validation.branch} disabled={disabled}
              onChange={(event) => void validate("refs", event.target.value)}>
              {branches.map((name) => <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>)}
            </NativeSelect>
            {hasMoreBranches && <Button type="button" size="xs" variant="outline" disabled={disabled}
              onClick={() => void validate("more", validation.branch, commit)}>
              {pending === "more" ? "Loading branches…" : "Load more branches"}
            </Button>}
          </div>
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`${id}-commit`}>Commit</Label>
            <NativeSelect id={`${id}-commit`} className="w-full" value={commit} disabled={disabled}
              onChange={(event) => void validate("refs", validation.branch, event.target.value)}>
              <NativeSelectOption value="">Latest on selected branch</NativeSelectOption>
              {commit && !validation.commits.some(({ sha }) => sha === commit) && <NativeSelectOption value={commit}>{commit.slice(0, 7)}</NativeSelectOption>}
              {validation.commits.map(({ sha, message }) => <NativeSelectOption key={sha} value={sha}>{sha.slice(0, 7)} · {message.split("\n")[0]?.slice(0, 75)}</NativeSelectOption>)}
            </NativeSelect>
            <p className="text-xs text-muted-foreground">Import commit <code title={validation.commitSha}>{validation.commitSha.slice(0, 12)}</code></p>
          </div>
          <div className="min-w-0 space-y-2 sm:col-span-2">
            <Label htmlFor={`${id}-name`}>Project name</Label>
            <Input id={`${id}-name`} value={projectName} disabled={disabled} required maxLength={80} onChange={(event) => setProjectName(event.target.value)} />
          </div>
        </form>
        <p className="text-xs leading-5 text-muted-foreground">
          {validation.deploymentAllowed ? "Manual deployments are available." : "Public repository deployment is disabled by policy."} Automatic deployments are unavailable.
        </p>
      </>}
      {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">{error}</p>}
    </div>
    <DialogFooter className="!mx-0 !mb-0 shrink-0 flex-col-reverse gap-2 border-t bg-background px-4 py-3 sm:flex-row sm:px-5">
      <Button type="button" variant="outline" size="lg" onClick={onCancel} disabled={pending === "import"}>Cancel</Button>
      <Button type="submit" size="lg" form={`${id}-import`} disabled={disabled || !validation || !projectName.trim()}>
        {pending === "import" ? "Importing…" : "Import project"}
      </Button>
    </DialogFooter>
  </>;
}
