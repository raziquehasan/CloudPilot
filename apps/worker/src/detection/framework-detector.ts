/**
 * CloudPilot — Framework Detector
 *
 * Detects supported project types for automatic build
 * configuration generation.
 *
 * This module analyzes extracted repository contents to
 * identify:
 *
 * - Dockerfile-based applications
 * - Static HTML/CSS/JavaScript websites
 * - Node.js applications
 * - Express applications
 * - React applications
 * - Vite applications
 * - Next.js applications
 * - Python Flask applications
 * - Python FastAPI applications
 *
 * Detection is deterministic and conservative: it only
 * inspects file names and manifest contents. It never
 * executes repository-controlled code. Only frameworks
 * with a verified generated build plan are reported as
 * supported.
 *
 * Monorepo support is limited to a single detected
 * application root one directory level below the
 * repository root.
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

// ==================================================
// Framework types
// ==================================================

export type DetectedFramework =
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

export interface FrameworkDetectionResult {
  /** Directory (relative to sourceDir) containing the app. */
  applicationRoot: string;

  framework: DetectedFramework;

  detectedFiles: string[];

  dockerfilePath: string | null;

  hasPackageJson: boolean;

  hasPythonRequirements: boolean;

  staticEntryFile: string | null;

  /** Parsed package.json scripts, when present. */
  scripts: Record<string, string> | null;

  /** Declared package manager, when detectable. */
  packageManager: string | null;

  /** Detected lockfile name, when present. */
  lockfile: string | null;

  /** Python application entry candidate, when detected. */
  pythonEntryFile: string | null;

  /**
   * Next.js static export (`output: 'export'` in
   * next.config), when detected. The build output is a
   * static `out/` directory rather than a runnable
   * server.
   */
  nextStaticExport: boolean;

  confidence: "high" | "medium" | "low";
}

// ==================================================
// Detection helpers
// ==================================================

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "vendor",
  "__pycache__",
]);

async function fileExists(path: string): Promise<boolean> {
  try {
    const stats = await stat(path);
    return stats.isFile();
  } catch {
    return false;
  }
}

async function readFileIfExists(
  path: string,
): Promise<string | null> {
  if (!(await fileExists(path))) {
    return null;
  }

  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function parsePackageJson(
  content: string | null,
): {
  scripts: Record<string, string> | null;
  dependencies: Set<string>;
  packageManager: string | null;
} {
  const empty = {
    scripts: null,
    dependencies: new Set<string>(),
    packageManager: null,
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

    return {
      scripts: Object.keys(scripts).length > 0 ? scripts : null,
      dependencies,
      packageManager,
    };
  } catch {
    return empty;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasDependency(
  content: string | null,
  dependency: string,
): boolean {
  if (!content) {
    return false;
  }

  const needle = escapeRegExp(dependency.toLowerCase());

  // Match the dependency name at a line start or after a
  // quote/space, followed by a version specifier or
  // line end. Avoids matching substrings like
  // "fastapi-cli" or comments mentioning the name.
  const pattern = new RegExp(
    `(^|[\\s"'])${needle}(?=[\\s"'<>=~!;]|$)`,
    "mu",
  );

  return pattern.test(content.toLowerCase());
}

// ==================================================
// Per-directory detection
// ==================================================

interface DirectoryDetection {
  framework: DetectedFramework;
  detectedFiles: string[];
  dockerfilePath: string | null;
  hasPackageJson: boolean;
  hasPythonRequirements: boolean;
  staticEntryFile: string | null;
  scripts: Record<string, string> | null;
  packageManager: string | null;
  lockfile: string | null;
  pythonEntryFile: string | null;
  nextStaticExport: boolean;
  confidence: "high" | "medium" | "low";
}

const EMPTY_DETECTION: DirectoryDetection = {
  framework: "unknown",
  detectedFiles: [],
  dockerfilePath: null,
  hasPackageJson: false,
  hasPythonRequirements: false,
  staticEntryFile: null,
  scripts: null,
  packageManager: null,
  lockfile: null,
  pythonEntryFile: null,
  nextStaticExport: false,
  confidence: "low",
};

const NEXT_CONFIG_NAMES = [
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
];

async function detectNextStaticExport(
  dir: string,
): Promise<boolean> {
  for (const name of NEXT_CONFIG_NAMES) {
    const content = await readFileIfExists(join(dir, name));
    if (content === null) {
      continue;
    }
    if (/output\s*:\s*["']export["']/u.test(content)) {
      return true;
    }
  }
  return false;
}

async function detectInDirectory(
  dir: string,
): Promise<DirectoryDetection> {
  const files = await readdir(dir).catch(() => [] as string[]);
  const names = new Set(files.map((f) => f.toLowerCase()));

  // ----------------------------------------------
  // Dockerfile-based applications take precedence
  // ----------------------------------------------

  const dockerfileName = files.find(
    (f) => f.toLowerCase() === "dockerfile",
  );

  if (dockerfileName) {
    return {
      ...EMPTY_DETECTION,
      framework: "dockerfile",
      detectedFiles: [dockerfileName],
      dockerfilePath: dockerfileName,
      confidence: "high",
    };
  }

  // ----------------------------------------------
  // Node.js applications
  // ----------------------------------------------

  const packageJsonContent = await readFileIfExists(
    join(dir, "package.json"),
  );

  if (packageJsonContent !== null) {
    const manifest = parsePackageJson(packageJsonContent);

    const lockfile = names.has("pnpm-lock.yaml")
      ? "pnpm-lock.yaml"
      : names.has("yarn.lock")
        ? "yarn.lock"
        : names.has("package-lock.json")
          ? "package-lock.json"
          : names.has("bun.lock") || names.has("bun.lockb")
            ? names.has("bun.lock")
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

    const dependencies = manifest.dependencies;

    let framework: DetectedFramework = "nodejs";
    let confidence: DirectoryDetection["confidence"] = "low";

    if (dependencies.has("next")) {
      framework = "nextjs";
      confidence = "high";
    } else if (dependencies.has("vite")) {
      framework = "vite";
      confidence = "high";
    } else if (dependencies.has("react")) {
      framework = "react";
      confidence = "high";
    } else if (dependencies.has("express")) {
      framework = "express";
      confidence = "high";
    } else if (
      manifest.scripts &&
      ("start" in manifest.scripts || "dev" in manifest.scripts)
    ) {
      framework = "nodejs";
      confidence = "medium";
    }

    const nextStaticExport =
      framework === "nextjs"
        ? await detectNextStaticExport(dir)
        : false;

    return {
      framework,
      detectedFiles: ["package.json"],
      dockerfilePath: null,
      hasPackageJson: true,
      hasPythonRequirements: false,
      staticEntryFile: null,
      scripts: manifest.scripts,
      packageManager,
      lockfile,
      pythonEntryFile: null,
      nextStaticExport,
      confidence,
    };
  }

  // ----------------------------------------------
  // Python applications
  // ----------------------------------------------

  const requirements = await readFileIfExists(
    join(dir, "requirements.txt"),
  );
  const pyproject = await readFileIfExists(
    join(dir, "pyproject.toml"),
  );

  const pythonManifest =
    requirements ?? pyproject ??
    (names.has("pipfile") ? "" : null);

  if (pythonManifest !== null) {
    const entryFile = names.has("app.py")
      ? "app.py"
      : names.has("main.py")
        ? "main.py"
        : null;

    const combined = `${requirements ?? ""}\n${pyproject ?? ""}`.toLowerCase();

    let framework: DetectedFramework = "unknown";
    let confidence: DirectoryDetection["confidence"] = "low";

    if (hasDependency(combined, "fastapi")) {
      framework = "python-fastapi";
      confidence = "high";
    } else if (hasDependency(combined, "flask")) {
      framework = "python-flask";
      confidence = "high";
    } else if (entryFile) {
      framework = "unknown";
      confidence = "low";
    }

    return {
      framework,
      detectedFiles: names.has("requirements.txt")
        ? ["requirements.txt"]
        : names.has("pyproject.toml")
          ? ["pyproject.toml"]
          : ["Pipfile"],
      dockerfilePath: null,
      hasPackageJson: false,
      hasPythonRequirements: true,
      staticEntryFile: null,
      scripts: null,
      packageManager: null,
      lockfile: null,
      pythonEntryFile: entryFile,
      nextStaticExport: false,
      confidence,
    };
  }

  // ----------------------------------------------
  // Static websites (HTML/CSS/JS without manifests)
  // ----------------------------------------------

  const hasHtml = files.some(
    (f) =>
      f.toLowerCase().endsWith(".html") ||
      f.toLowerCase().endsWith(".htm"),
  );
  const hasIndexHtml = names.has("index.html") ||
    names.has("index.htm");
  const hasCss = files.some((f) => f.toLowerCase().endsWith(".css"));
  const hasJs = files.some((f) => f.toLowerCase().endsWith(".js"));

  if (hasIndexHtml || (hasHtml && hasCss)) {
    const indexFile = files.find(
      (f) =>
        f.toLowerCase() === "index.html" ||
        f.toLowerCase() === "index.htm",
    );

    return {
      ...EMPTY_DETECTION,
      framework: "static",
      detectedFiles: files.filter(
        (f) =>
          f.toLowerCase().endsWith(".html") ||
          f.toLowerCase().endsWith(".htm") ||
          f.toLowerCase().endsWith(".css") ||
          f.toLowerCase().endsWith(".js"),
      ),
      staticEntryFile: indexFile ?? null,
      confidence: hasIndexHtml ? "medium" : "low",
    };
  }

  return EMPTY_DETECTION;
}

// ==================================================
// Candidate roots (monorepo depth-1 scan)
// ==================================================

async function candidateRoots(
  sourceDir: string,
): Promise<string[]> {
  const roots = [sourceDir];

  const children = await readdir(sourceDir, {
    withFileTypes: true,
  }).catch(() => [] as import("node:fs").Dirent[]);

  const isAppDirectory = (name: string) =>
    !name.startsWith(".") &&
    !SKIP_DIRECTORIES.has(name.toLowerCase());

  for (const child of children) {
    if (!child.isDirectory() || !isAppDirectory(child.name)) {
      continue;
    }

    const childPath = join(sourceDir, child.name);
    roots.push(childPath);

    // Monorepo layouts commonly nest applications one
    // level deeper (apps/web, packages/api, services/x).
    const grandchildren = await readdir(childPath, {
      withFileTypes: true,
    }).catch(() => [] as import("node:fs").Dirent[]);

    for (const grandchild of grandchildren) {
      if (
        !grandchild.isDirectory() ||
        !isAppDirectory(grandchild.name)
      ) {
        continue;
      }

      roots.push(join(childPath, grandchild.name));

      if (roots.length >= 40) {
        return roots;
      }
    }

    if (roots.length >= 40) {
      return roots;
    }
  }

  return roots;
}

function toResult(
  applicationRoot: string,
  detection: DirectoryDetection,
): FrameworkDetectionResult {
  return {
    applicationRoot,
    framework: detection.framework,
    detectedFiles: detection.detectedFiles,
    dockerfilePath: detection.dockerfilePath,
    hasPackageJson: detection.hasPackageJson,
    hasPythonRequirements: detection.hasPythonRequirements,
    staticEntryFile: detection.staticEntryFile,
    scripts: detection.scripts,
    packageManager: detection.packageManager,
    lockfile: detection.lockfile,
    pythonEntryFile: detection.pythonEntryFile,
    nextStaticExport: detection.nextStaticExport,
    confidence: detection.confidence,
  };
}

// ==================================================
// Main detection function
// ==================================================

const FRAMEWORK_PRIORITY: Record<DetectedFramework, number> = {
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

export async function detectFramework(
  sourceDir: string,
): Promise<FrameworkDetectionResult> {
  const roots = await candidateRoots(sourceDir);

  const results: FrameworkDetectionResult[] = [];

  for (const root of roots) {
    const detection = await detectInDirectory(root);

    if (detection.framework === "unknown") {
      continue;
    }

    const relative =
      root === sourceDir
        ? "."
        : root.slice(sourceDir.length + 1).split(/[\\/]/u).join("/");

    results.push(toResult(relative, detection));
  }

  if (results.length === 0) {
    return {
      applicationRoot: ".",
      ...EMPTY_DETECTION,
      framework: "unknown",
    };
  }

  // Highest-priority framework wins; the repository root
  // wins ties so a stray nested manifest cannot shadow the
  // primary application.
  results.sort((a, b) => {
    const priority =
      FRAMEWORK_PRIORITY[a.framework] -
      FRAMEWORK_PRIORITY[b.framework];

    if (priority !== 0) {
      return priority;
    }

    return a.applicationRoot === "." ? -1 : 1;
  });

  return results[0]!;
}
