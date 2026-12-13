/**
 * CloudPilot — Build Configuration Generator
 *
 * Generates deterministic, platform-managed build plans
 * for detected frameworks when the repository does not
 * provide its own Dockerfile.
 *
 * Security properties:
 *
 * - Generated files are written only inside the
 *   attempt-scoped prepared source workspace.
 * - Base images are pinned to maintained official
 *   images.
 * - Runtime stages run as non-root users where the base
 *   image provides one.
 * - No secrets are embedded in generated files.
 * - Generated plans never execute repository-controlled
 *   detection or build scripts on the control plane;
 *   they only describe what the isolated/trusted build
 *   backend will run inside the build container.
 * - Unsupported or ambiguous applications return null so
 *   the caller can surface an actionable error.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { FrameworkDetectionResult } from "./framework-detector.js";

// ==================================================
// Contracts
// ==================================================

export const GENERATED_DOCKERFILE_DIR = ".cloudpilot";

export const GENERATED_DOCKERFILE_NAME = "Dockerfile";

export interface GeneratedBuildPlan {
  /**
   * Files to write, keyed by path relative to the
   * application root directory.
   */
  files: Record<string, string>;

  /**
   * Dockerfile path relative to the build context root.
   */
  dockerfilePath: string;

  /**
   * Port the generated application listens on inside
   * the container. Must match the runtime container
   * port enforced by the runtime executor.
   */
  applicationPort: number;

  framework: FrameworkDetectionResult["framework"];

  /** Human-readable notes for logs and diagnostics. */
  notes: string[];
}

export class BuildPlanError extends Error {
  readonly code: "UNSUPPORTED_FRAMEWORK" | "AMBIGUOUS_APPLICATION";

  constructor(
    code: "UNSUPPORTED_FRAMEWORK" | "AMBIGUOUS_APPLICATION",
    message: string,
  ) {
    super(message);
    this.name = "BuildPlanError";
    this.code = code;
  }
}

// ==================================================
// Constants
// ==================================================

const NODE_IMAGE = "node:22-alpine";
const NGINX_IMAGE = "nginx:1.27-alpine";
const PYTHON_IMAGE = "python:3.12-slim";

function installCommand(
  packageManager: string | null,
  hasLockfile: boolean,
): string | null {
  switch (packageManager) {
    case "npm":
      // --include=dev guarantees build-time dependencies are
      // installed even if the build environment injects
      // NODE_ENV=production or an npm omit=dev configuration.
      return hasLockfile
        ? "npm ci --include=dev"
        : "npm install --include=dev";
    case "pnpm":
      return hasLockfile
        ? "corepack enable && pnpm install --frozen-lockfile"
        : "corepack enable && pnpm install";
    case "yarn":
      return hasLockfile
        ? "corepack enable && yarn install --immutable"
        : "corepack enable && yarn install";
    default:
      return null;
  }
}

function copySources(
  detection: FrameworkDetectionResult,
): string {
  const sources = ["package.json"];
  if (detection.lockfile) {
    sources.push(detection.lockfile);
  }
  return sources.join(" ");
}

// CloudPilot runs managed containers with a read-only
// root filesystem and as a non-root user. nginx must
// write its pid and temp paths somewhere writable, so
// generated configs redirect them into tmpfs-backed
// directories. The pid directive is only valid in the
// main context, so generated plans replace the entire
// /etc/nginx/nginx.conf rather than only conf.d.
const NGINX_MAIN_CONF = `worker_processes auto;
pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events {
    worker_connections 1024;
}
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log /dev/stdout;
    client_body_temp_path /tmp/nginx-client-body;
    proxy_temp_path /tmp/nginx-proxy;
    fastcgi_temp_path /tmp/nginx-fastcgi;
    uwsgi_temp_path /tmp/nginx-uwsgi;
    scgi_temp_path /tmp/nginx-scgi;
    server {
        listen __PORT__;
        server_name _;
        root /usr/share/nginx/html;
        index index.html;
__LOCATION__
    }
}
`;

const SPA_LOCATION = `        location / {
            try_files $uri $uri/ /index.html;
        }`;

const STATIC_LOCATION = `        location / {
            try_files $uri $uri/ =404;
        }`;

function nginxConf(port: number, spa: boolean): string {
  return NGINX_MAIN_CONF.replace(
    "__PORT__",
    String(port),
  ).replace("__LOCATION__", spa ? SPA_LOCATION : STATIC_LOCATION);
}

// ==================================================
// Plan generators
// ==================================================

function staticPlan(
  port: number,
): GeneratedBuildPlan {
  const confPath = `${GENERATED_DOCKERFILE_DIR}/nginx.conf`;
  const dockerfilePath = `${GENERATED_DOCKERFILE_DIR}/${GENERATED_DOCKERFILE_NAME}`;

  return {
    framework: "static",
    applicationPort: port,
    dockerfilePath,
    notes: [
      "Static site detected. Serving HTML/CSS/JavaScript assets with nginx.",
    ],
    files: {
      [confPath]: nginxConf(port, false),
      [dockerfilePath]: [
        `FROM ${NGINX_IMAGE}`,
        `COPY ${confPath} /etc/nginx/nginx.conf`,
        "COPY . /usr/share/nginx/html",
        `RUN rm -rf /usr/share/nginx/html/${GENERATED_DOCKERFILE_DIR}`,
        "USER nginx",
        `EXPOSE ${port}`,
        "",
      ].join("\n"),
    },
  };
}

function spaPlan(
  detection: FrameworkDetectionResult,
  port: number,
  outputDirOverride?: string,
): GeneratedBuildPlan | null {
  const buildScript = detection.scripts?.build;
  if (!buildScript) {
    return null;
  }

  const manager = detection.packageManager;
  if (manager === "bun" || manager === null && !detection.hasPackageJson) {
    return null;
  }
  const install = installCommand(
    manager ?? "npm",
    detection.lockfile !== null,
  );
  if (!install) {
    return null;
  }

  const outputDir =
    outputDirOverride ??
    (detection.framework === "react" ? "build" : "dist");

  const confPath = `${GENERATED_DOCKERFILE_DIR}/nginx.conf`;
  const dockerfilePath = `${GENERATED_DOCKERFILE_DIR}/${GENERATED_DOCKERFILE_NAME}`;

  const managerRun =
    (manager ?? "npm") === "npm"
      ? "npm run build"
      : manager === "pnpm"
        ? "pnpm run build"
        : "yarn build";

  return {
    framework: detection.framework,
    applicationPort: port,
    dockerfilePath,
    notes: [
      `Detected ${detection.framework}. Building static assets and serving them with nginx.`,
    ],
    files: {
      [confPath]: nginxConf(port, true),
      [dockerfilePath]: [
        `FROM ${NODE_IMAGE} AS build`,
        "WORKDIR /app",
        `COPY ${copySources(detection)} ./`,
        // Build stages must see development dependencies
        // (vite, typescript, compilers) regardless of any
        // production npm configuration in the environment.
        "ENV NODE_ENV=development",
        `RUN ${install}`,
        "COPY . .",
        `RUN ${managerRun}`,
        `FROM ${NGINX_IMAGE}`,
        `COPY ${confPath} /etc/nginx/nginx.conf`,
        `COPY --from=build /app/${outputDir} /usr/share/nginx/html`,
        "USER nginx",
        `EXPOSE ${port}`,
        "",
      ].join("\n"),
    },
  };
}

function nodePlan(
  detection: FrameworkDetectionResult,
  port: number,
): GeneratedBuildPlan | null {
  const manager = detection.packageManager;
  if (manager === "bun") {
    return null;
  }
  const install = installCommand(
    manager ?? "npm",
    detection.lockfile !== null,
  );
  if (!install) {
    return null;
  }

  const startScript = detection.scripts?.start;
  const buildScript = detection.scripts?.build;
  const isNext = detection.framework === "nextjs";

  let cmd: string[];
  if (startScript) {
    cmd = ["npm", "run", "start"];
  } else {
    return null;
  }

  const managerName = manager ?? "npm";
  const buildRun =
    managerName === "npm"
      ? "npm run build"
      : managerName === "pnpm"
        ? "pnpm run build"
        : "yarn build";

  const dockerfilePath = `${GENERATED_DOCKERFILE_DIR}/${GENERATED_DOCKERFILE_NAME}`;

  const lines: string[] = [];

  if (isNext) {
    lines.push(
      `FROM ${NODE_IMAGE} AS build`,
      "WORKDIR /app",
      `COPY ${copySources(detection)} ./`,
      "ENV NODE_ENV=development",
      `RUN ${install}`,
      "COPY . .",
      `RUN ${buildRun}`,
      // Ship only production dependencies in the runtime
      // stage for npm-managed projects.
      ...(managerName === "npm" ? ["RUN npm prune --omit=dev"] : []),
      `FROM ${NODE_IMAGE}`,
      "ENV NODE_ENV=production",
      `ENV PORT=${port}`,
      "ENV HOSTNAME=0.0.0.0",
      "WORKDIR /app",
      "COPY --from=build /app /app",
      "USER node",
      `EXPOSE ${port}`,
      `CMD ${JSON.stringify(cmd)}`,
      "",
    );
  } else {
    lines.push(
      `FROM ${NODE_IMAGE}`,
      "WORKDIR /app",
      `COPY ${copySources(detection)} ./`,
      // Install every dependency (including devDependencies)
      // before switching to the production runtime mode.
      "ENV NODE_ENV=development",
      `RUN ${install}`,
      "COPY --chown=node:node . .",
      // Compile TypeScript and other build steps while the
      // toolchain is still installed.
      ...(buildScript ? [`RUN ${buildRun}`] : []),
      "ENV NODE_ENV=production",
      `ENV PORT=${port}`,
      "USER node",
      `EXPOSE ${port}`,
      `CMD ${JSON.stringify(cmd)}`,
      "",
    );
  }

  return {
    framework: detection.framework,
    applicationPort: port,
    dockerfilePath,
    notes: [
      `Detected ${detection.framework}. Installing dependencies and running the declared start script.`,
    ],
    files: {
      [dockerfilePath]: lines.join("\n"),
    },
  };
}

async function pythonPlan(
  detection: FrameworkDetectionResult,
  port: number,
  appRootDir: string,
): Promise<GeneratedBuildPlan | null> {
  const entry = detection.pythonEntryFile;
  if (!entry) {
    return null;
  }

  const module = entry.replace(/\.py$/u, "");
  const requirementsPath = join(appRootDir, "requirements.txt");
  const hasRequirements = await readFile(requirementsPath, "utf8")
    .then(() => true)
    .catch(() => false);

  const isFastApi = detection.framework === "python-fastapi";

  const dockerfilePath = `${GENERATED_DOCKERFILE_DIR}/${GENERATED_DOCKERFILE_NAME}`;

  const lines: string[] = [
    `FROM ${PYTHON_IMAGE}`,
    "ENV PYTHONDONTWRITEBYTECODE=1",
    "ENV PYTHONUNBUFFERED=1",
    `ENV PORT=${port}`,
    "WORKDIR /app",
  ];

  if (hasRequirements) {
    lines.push(
      "COPY requirements.txt ./",
      "RUN pip install --no-cache-dir -r requirements.txt",
    );
  } else {
    lines.push(
      "COPY pyproject.toml ./",
      'RUN pip install --no-cache-dir "."',
    );
  }

  if (isFastApi) {
    // uvicorn is required to serve ASGI applications; install
    // it explicitly so applications that only declare
    // fastapi still produce a runnable image.
    lines.push("RUN pip install --no-cache-dir uvicorn");
  }

  lines.push(
    "COPY . .",
    "RUN useradd --create-home --uid 10001 appuser && chown -R appuser:appuser /app",
    "USER appuser",
    `EXPOSE ${port}`,
    isFastApi
      ? `CMD ${JSON.stringify(["uvicorn", `${module}:app`, "--host", "0.0.0.0", "--port", String(port)])}`
      : `CMD ${JSON.stringify(["python", entry])}`,
    "",
  );

  return {
    framework: detection.framework,
    applicationPort: port,
    dockerfilePath,
    notes: [
      isFastApi
        ? `Detected FastAPI. Serving ${module}:app with uvicorn on port ${port}.`
        : `Detected Flask. Running ${entry}; the application must bind to 0.0.0.0:${port}.`,
    ],
    files: {
      [dockerfilePath]: lines.join("\n"),
    },
  };
}

// ==================================================
// Public API
// ==================================================

/**
 * Generate a platform-managed build plan for a detected
 * framework.
 *
 * @param detection Result of detectFramework().
 * @param applicationRoot Absolute path of the detected
 *   application directory inside the prepared source
 *   workspace.
 * @param applicationPort Port the runtime will publish.
 *
 * @returns A plan describing files to write, or null
 *   when the framework has no verified generated plan.
 *   Throws BuildPlanError for ambiguous applications.
 */
export async function generateBuildPlan(
  detection: FrameworkDetectionResult,
  applicationRoot: string,
  applicationPort: number,
): Promise<GeneratedBuildPlan | null> {
  switch (detection.framework) {
    case "static":
      return staticPlan(applicationPort);

    case "vite":
    case "react":
      return spaPlan(detection, applicationPort);

    case "nodejs":
    case "express":
      return nodePlan(detection, applicationPort);

    case "nextjs":
      // `output: 'export'` produces a static `out/`
      // directory; `next start` cannot serve it, so it
      // must be deployed like a static SPA.
      return detection.nextStaticExport
        ? spaPlan(detection, applicationPort, "out")
        : nodePlan(detection, applicationPort);

    case "python-flask":
    case "python-fastapi":
      return pythonPlan(
        detection,
        applicationPort,
        applicationRoot,
      );

    case "dockerfile":
    case "unknown":
    default:
      return null;
  }
}

/**
 * Write a generated build plan into the application
 * root. Returns the Dockerfile path relative to the
 * build context root.
 */
export async function writeGeneratedBuildPlan(
  plan: GeneratedBuildPlan,
  applicationRoot: string,
): Promise<string> {
  for (const [relativePath, content] of Object.entries(
    plan.files,
  )) {
    if (
      relativePath.startsWith("/") ||
      relativePath.split("/").includes("..")
    ) {
      throw new BuildPlanError(
        "AMBIGUOUS_APPLICATION",
        "Generated build plan contains an unsafe path.",
      );
    }

    const target = join(applicationRoot, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }

  return plan.dockerfilePath;
}
