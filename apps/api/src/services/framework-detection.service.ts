/**
 * CloudPilot — API Framework Detection
 *
 * Pre-deployment framework detection for Dockerfile-less
 * repositories. Runs against the GitHub Git Trees and
 * Contents APIs using the project's GitHub App
 * installation — no repository-controlled code is ever
 * executed and no archive is downloaded.
 *
 * The result is advisory metadata used to pre-populate
 * build configuration and power readiness display. The
 * worker re-runs deterministic detection against the
 * immutable resolved commit at build time, so a stale or
 * forged detection result can never change what is
 * actually built.
 */

import {
  createInstallationOctokit,
  GitHubServiceError,
} from "./github-app.service.js";

import { logger } from "../config/logger.js";

// ==================================================
// Contracts
// ==================================================

export type ApiDetectedFramework =
  | "dockerfile"
  | "static"
  | "nodejs"
  | "express"
  | "react"
  | "vite"
  | "nextjs"
  | "python-flask"
  | "python-fastapi"
  | "unknown";

export interface FrameworkDetection {
  framework: ApiDetectedFramework;
  /** Path of the detected application root, "." for repo root. */
  applicationRoot: string;
  dockerfilePath: string | null;
  packageManager: string | null;
  lockfile: string | null;
  staticEntryFile: string | null;
  pythonEntryFile: string | null;
  hasPackageJson: boolean;
  hasPythonRequirements: boolean;
  confidence: "high" | "medium" | "low";
  detectedFiles: string[];
  /** Commit SHA the detection ran against. */
  commitSha: string;
}

export class FrameworkDetectionError extends Error {
  readonly code:
    | "REPOSITORY_NOT_CONNECTED"
    | "GITHUB_UNAVAILABLE"
    | "GITHUB_RATE_LIMITED"
    | "DETECTION_FAILED";

  constructor(
    code: FrameworkDetectionError["code"],
    message: string,
  ) {
    super(message);
    this.name = "FrameworkDetectionError";
    this.code = code;
  }
}

// ==================================================
// Limits
// ==================================================

const MAX_TREE_ENTRIES = 50_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_CANDIDATE_ROOTS = 40;

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "vendor",
  "__pycache__",
]);

const FRAMEWORK_PRIORITY: Record<ApiDetectedFramework, number> = {
  dockerfile: 0,
  nextjs: 1,
  vite: 2,
  react: 3,
  express: 4,
  nodejs: 5,
  "python-fastapi": 6,
  "python-flask": 7,
  static: 8,
  unknown: 9,
};

// ==================================================
// Tree listing
// ==================================================

export interface TreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
}

async function listTreeRecursive(
  octokit: Awaited<ReturnType<typeof createInstallationOctokit>>,
  owner: string,
  repo: string,
  ref: string,
): Promise<{ entries: TreeEntry[]; truncated: boolean; sha: string }> {
  // Resolve the ref to a commit SHA first so detection is
  // pinned to an immutable identity.
  const refResult = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${ref}`,
  });

  const commitSha = refResult.data.object.sha;

  const tree = await octokit.rest.git.getTree({
    owner,
    repo,
    tree_sha: commitSha,
    recursive: "true",
  });

  const entries: TreeEntry[] = [];

  for (const item of tree.data.tree) {
    if (entries.length >= MAX_TREE_ENTRIES) {
      return { entries, truncated: true, sha: commitSha };
    }

    if (item.type === "blob" || item.type === "tree") {
      entries.push({
        path: item.path,
        type: item.type as "blob" | "tree",
      });
    }
  }

  return {
    entries,
    truncated: tree.data.truncated === true,
    sha: commitSha,
  };
}

// ==================================================
// Manifest fetching
// ==================================================

async function fetchFileContent(
  octokit: Awaited<ReturnType<typeof createInstallationOctokit>>,
  owner: string,
  repo: string,
  path: string,
  ref: string,
): Promise<string | null> {
  try {
    const result = await octokit.rest.repos.getContent({
      owner,
      repo,
      path,
      ref,
    });

    const data = result.data;

    if (
      Array.isArray(data) ||
      data.type !== "file" ||
      typeof data.content !== "string"
    ) {
      return null;
    }

    if (data.size > MAX_MANIFEST_BYTES) {
      return null;
    }

    const decoded = Buffer.from(data.content, "base64").toString("utf8");
    return decoded.slice(0, MAX_MANIFEST_BYTES);
  } catch {
    return null;
  }
}

// ==================================================
// Per-directory detection (path-list + manifests)
// ==================================================

interface DirDetection {
  framework: ApiDetectedFramework;
  dockerfilePath: string | null;
  hasPackageJson: boolean;
  hasPythonRequirements: boolean;
  staticEntryFile: string | null;
  packageManager: string | null;
  lockfile: string | null;
  pythonEntryFile: string | null;
  detectedFiles: string[];
  confidence: "high" | "medium" | "low";
}

const EMPTY_DIR: DirDetection = {
  framework: "unknown",
  dockerfilePath: null,
  hasPackageJson: false,
  hasPythonRequirements: false,
  staticEntryFile: null,
  packageManager: null,
  lockfile: null,
  pythonEntryFile: null,
  detectedFiles: [],
  confidence: "low",
};

function parseManifest(content: string | null): {
  scripts: Record<string, string>;
  dependencies: Set<string>;
  packageManager: string | null;
} {
  const empty = {
    scripts: {} as Record<string, string>,
    dependencies: new Set<string>(),
    packageManager: null as string | null,
  };

  if (!content) {
    return empty;
  }

  try {
    const parsed: unknown = JSON.parse(content);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return empty;
    }

    const record = parsed as Record<string, unknown>;
    const scripts: Record<string, string> = {};

    if (
      typeof record.scripts === "object" &&
      record.scripts !== null &&
      !Array.isArray(record.scripts)
    ) {
      for (const [key, value] of Object.entries(
        record.scripts as Record<string, unknown>,
      )) {
        if (typeof value === "string") {
          scripts[key] = value;
        }
      }
    }

    const dependencies = new Set<string>();
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const map = record[field];
      if (
        typeof map === "object" &&
        map !== null &&
        !Array.isArray(map)
      ) {
        for (const name of Object.keys(map)) {
          dependencies.add(name.toLowerCase());
        }
      }
    }

    let packageManager: string | null = null;
    if (typeof record.packageManager === "string") {
      const name = record.packageManager.split("@")[0];
      if (
        name === "npm" ||
        name === "pnpm" ||
        name === "yarn" ||
        name === "bun"
      ) {
        packageManager = name;
      }
    }

    return { scripts, dependencies, packageManager };
  } catch {
    return empty;
  }
}

function hasDependency(
  content: string,
  dependency: string,
): boolean {
  const needle = dependency
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

  return new RegExp(
    `(^|[\\s"'])${needle}(?=[\\s"'<>=~!;]|$)`,
    "mu",
  ).test(content.toLowerCase());
}

async function detectInRoot(
  files: Set<string>,
  rootPrefix: string,
  fetchText: (path: string) => Promise<string | null>,
): Promise<DirDetection> {
  const inRoot = (name: string) =>
    rootPrefix === ""
      ? files.has(name)
      : files.has(`${rootPrefix}/${name}`);

  const dockerfile = [...files].find((path) => {
    if (path.toLowerCase() !== "dockerfile") {
      return false;
    }
    if (rootPrefix === "") {
      return !path.includes("/");
    }
    return path === `${rootPrefix}/Dockerfile` ||
      path === `${rootPrefix}/dockerfile` ||
      path.toLowerCase() === `${rootPrefix}/dockerfile`;
  });

  if (dockerfile) {
    const relative =
      rootPrefix === ""
        ? dockerfile
        : dockerfile.slice(rootPrefix.length + 1);
    return {
      ...EMPTY_DIR,
      framework: "dockerfile",
      dockerfilePath: relative,
      detectedFiles: [relative],
      confidence: "high",
    };
  }

  if (inRoot("package.json")) {
    const manifestPath =
      rootPrefix === ""
        ? "package.json"
        : `${rootPrefix}/package.json`;
    const packageJson = await fetchText(manifestPath);
    const manifest = parseManifest(packageJson);

    const lockfile = inRoot("pnpm-lock.yaml")
      ? "pnpm-lock.yaml"
      : inRoot("yarn.lock")
        ? "yarn.lock"
        : inRoot("package-lock.json")
          ? "package-lock.json"
          : inRoot("bun.lock") || inRoot("bun.lockb")
            ? inRoot("bun.lock")
              ? "bun.lock"
              : "bun.lockb"
            : null;

    const packageManager =
      manifest.packageManager ??
      (lockfile === "pnpm-lock.yaml"
        ? "pnpm"
        : lockfile === "yarn.lock"
          ? "yarn"
          : lockfile === "package-lock.json"
            ? "npm"
            : lockfile !== null
              ? "bun"
              : null);

    const deps = manifest.dependencies;
    let framework: ApiDetectedFramework = "nodejs";
    let confidence: DirDetection["confidence"] = "low";

    if (deps.has("next")) {
      framework = "nextjs";
      confidence = "high";
    } else if (deps.has("vite")) {
      framework = "vite";
      confidence = "high";
    } else if (deps.has("react")) {
      framework = "react";
      confidence = "high";
    } else if (deps.has("express")) {
      framework = "express";
      confidence = "high";
    } else if (
      "start" in manifest.scripts ||
      "dev" in manifest.scripts
    ) {
      framework = "nodejs";
      confidence = "medium";
    }

    return {
      framework,
      dockerfilePath: null,
      hasPackageJson: true,
      hasPythonRequirements: false,
      staticEntryFile: null,
      packageManager,
      lockfile,
      pythonEntryFile: null,
      detectedFiles: ["package.json"],
      confidence,
    };
  }

  const hasRequirements = inRoot("requirements.txt");
  const hasPyproject = inRoot("pyproject.toml");

  if (hasRequirements || hasPyproject || inRoot("Pipfile")) {
    const requirementsPath = rootPrefix === ""
      ? "requirements.txt"
      : `${rootPrefix}/requirements.txt`;
    const pyprojectPath = rootPrefix === ""
      ? "pyproject.toml"
      : `${rootPrefix}/pyproject.toml`;

    const [requirements, pyproject] = await Promise.all([
      hasRequirements ? fetchText(requirementsPath) : null,
      hasPyproject ? fetchText(pyprojectPath) : null,
    ]);

    const combined = `${requirements ?? ""}\n${pyproject ?? ""}`;

    const entryFile = inRoot("app.py")
      ? "app.py"
      : inRoot("main.py")
        ? "main.py"
        : null;

    let framework: ApiDetectedFramework = "unknown";
    let confidence: DirDetection["confidence"] = "low";

    if (hasDependency(combined, "fastapi")) {
      framework = "python-fastapi";
      confidence = "high";
    } else if (hasDependency(combined, "flask")) {
      framework = "python-flask";
      confidence = "high";
    }

    return {
      framework,
      dockerfilePath: null,
      hasPackageJson: false,
      hasPythonRequirements: true,
      staticEntryFile: null,
      packageManager: null,
      lockfile: null,
      pythonEntryFile: entryFile,
      detectedFiles: hasRequirements
        ? ["requirements.txt"]
        : hasPyproject
          ? ["pyproject.toml"]
          : ["Pipfile"],
      confidence,
    };
  }

  const htmlFiles = [...files].filter((path) => {
    if (rootPrefix !== "" && !path.startsWith(`${rootPrefix}/`)) {
      return false;
    }
    const base =
      rootPrefix === ""
        ? path
        : path.slice(rootPrefix.length + 1);
    return (
      !base.includes("/") &&
      (base.toLowerCase().endsWith(".html") ||
        base.toLowerCase().endsWith(".htm"))
    );
  });

  const hasIndex = htmlFiles.some(
    (path) =>
      path.toLowerCase().endsWith("index.html") ||
      path.toLowerCase().endsWith("index.htm"),
  );

  const hasCss = [...files].some((path) => {
    if (rootPrefix !== "" && !path.startsWith(`${rootPrefix}/`)) {
      return false;
    }
    const base =
      rootPrefix === ""
        ? path
        : path.slice(rootPrefix.length + 1);
    return !base.includes("/") && base.toLowerCase().endsWith(".css");
  });

  if (hasIndex || (htmlFiles.length > 0 && hasCss)) {
    const indexFile = htmlFiles.find((path) =>
      path.toLowerCase().endsWith("index.html") ||
      path.toLowerCase().endsWith("index.htm"),
    );

    return {
      ...EMPTY_DIR,
      framework: "static",
      staticEntryFile:
        indexFile === undefined
          ? null
          : rootPrefix === ""
            ? indexFile
            : indexFile.slice(rootPrefix.length + 1),
      detectedFiles: htmlFiles.slice(0, 20),
      confidence: hasIndex ? "medium" : "low",
    };
  }

  return EMPTY_DIR;
}

// ==================================================
// Public API
// ==================================================

/**
 * Detect the deployable framework for a project's
 * connected repository at its selected branch.
 *
 * Uses only GitHub metadata APIs — never executes
 * repository-controlled code.
 */
export async function detectProjectFramework(input: {
  installationId: bigint;
  owner: string;
  repo: string;
  branch: string;
}): Promise<FrameworkDetection> {
  const octokit = await createInstallationOctokit(
    input.installationId,
  );

  let tree: { entries: TreeEntry[]; truncated: boolean; sha: string };

  try {
    tree = await listTreeRecursive(
      octokit,
      input.owner,
      input.repo,
      input.branch,
    );
  } catch (error) {
    if (error instanceof GitHubServiceError) {
      throw new FrameworkDetectionError(
        error.status === 429
          ? "GITHUB_RATE_LIMITED"
          : "GITHUB_UNAVAILABLE",
        "GitHub repository metadata could not be retrieved.",
      );
    }
    throw new FrameworkDetectionError(
      "GITHUB_UNAVAILABLE",
      "GitHub repository metadata could not be retrieved.",
    );
  }

  return detectFrameworkFromTree(tree, (path) => fetchFileContent(octokit, input.owner, input.repo, path, tree.sha),
    `${input.owner}/${input.repo}`);
}

export async function detectFrameworkFromTree(
  tree: { entries: TreeEntry[]; truncated: boolean; sha: string },
  fetchText: (path: string) => Promise<string | null>,
  fullName: string,
): Promise<FrameworkDetection> {
  if (tree.truncated) {
    logger.warn(
      { repo: fullName },
      "Repository tree truncated during framework detection",
    );
  }

  const blobPaths = new Set(
    tree.entries
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path),
  );

  // Candidate roots: repository root plus depth-1 and
  // depth-2 directories (monorepo layouts).
  const dirSet = new Set<string>();
  for (const entry of tree.entries) {
    if (entry.type !== "tree") {
      continue;
    }
    const segments = entry.path.split("/");
    if (segments.length > 2) {
      continue;
    }
    const top = segments[0]!.toLowerCase();
    if (
      top.startsWith(".") ||
      SKIP_DIRECTORIES.has(top)
    ) {
      continue;
    }
    dirSet.add(entry.path);
    if (dirSet.size >= MAX_CANDIDATE_ROOTS) {
      break;
    }
  }

  const roots = ["", ...[...dirSet].sort()];

  const results: Array<{
    root: string;
    detection: DirDetection;
  }> = [];

  for (const root of roots) {
    const detection = await detectInRoot(
      blobPaths,
      root,
      fetchText,
    );

    if (detection.framework === "unknown") {
      continue;
    }

    results.push({ root, detection });
  }

  if (results.length === 0) {
    return {
      framework: "unknown",
      applicationRoot: ".",
      dockerfilePath: null,
      packageManager: null,
      lockfile: null,
      staticEntryFile: null,
      pythonEntryFile: null,
      hasPackageJson: false,
      hasPythonRequirements: false,
      confidence: "low",
      detectedFiles: [],
      commitSha: tree.sha,
    };
  }

  results.sort((a, b) => {
    const priority =
      FRAMEWORK_PRIORITY[a.detection.framework] -
      FRAMEWORK_PRIORITY[b.detection.framework];
    if (priority !== 0) {
      return priority;
    }
    return a.root === "" ? -1 : 1;
  });

  const winner = results[0]!;
  const d = winner.detection;

  return {
    framework: d.framework,
    applicationRoot: winner.root === "" ? "." : winner.root,
    dockerfilePath: d.dockerfilePath,
    packageManager: d.packageManager,
    lockfile: d.lockfile,
    staticEntryFile: d.staticEntryFile,
    pythonEntryFile: d.pythonEntryFile,
    hasPackageJson: d.hasPackageJson,
    hasPythonRequirements: d.hasPythonRequirements,
    confidence: d.confidence,
    detectedFiles: d.detectedFiles,
    commitSha: tree.sha,
  };
}
