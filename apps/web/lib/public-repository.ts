"use client";

import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

export type PublicRepositoryValidation = {
  repository: {
    id: string;
    fullName: string;
    canonicalUrl: string;
    defaultBranch: string;
    visibility: "public";
    archived: boolean;
    language: string | null;
  };
  branches: { name: string; sha: string }[];
  hasMoreBranches: boolean;
  commits: { sha: string; message: string }[];
  branch: string;
  commitSha: string;
  framework: string | null;
  deploymentAllowed: boolean;
};

export function usePublicRepositoryRefs(project: string, workspace: string | undefined, branch: string, enabled = true) {
  return useQuery({
    queryKey: ["public-repository-refs", workspace, project, branch],
    queryFn: ({ signal }) => {
      const query = branch ? `?branch=${encodeURIComponent(branch)}` : "";
      return apiFetch<PublicRepositoryValidation>(`/github/public/projects/${encodeURIComponent(project)}/refs${query}`, { signal });
    },
    enabled: Boolean(enabled && workspace),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
