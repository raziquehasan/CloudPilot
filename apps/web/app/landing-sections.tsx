import {
  Activity,
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Box,
  ChevronDown,
  Cloud,
  Database,
  GitBranch,
  Layers3,
  LockKeyhole,
  Monitor,
  Server,
  Sparkles,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import styles from "./landing.module.css";
import sections from "./landing-sections.module.css";

const requestFlow = [
  { icon: GitBranch, title: "GitHub integration", description: "OAuth sign-in and GitHub App repository access." },
  { icon: Monitor, title: "Next.js frontend", description: "Select a repository, configure the build, and track the rollout." },
  { icon: Server, title: "Express API", description: "Authorize workspace requests and resolve approved source." },
];

const executionFlow = [
  { icon: Database, title: "PostgreSQL / Prisma", description: "Persist deployments and transactional outbox events." },
  { icon: Layers3, title: "Redis / BullMQ worker", description: "Dispatch queued jobs and process deployment work." },
  { icon: Box, title: "Docker build and runtime", description: "Build the image and run it on the trusted host." },
  { icon: Activity, title: "Health and recovery", description: "Check runtime health and apply recovery policy where enabled." },
];

const assistantTasks = [
  { icon: Terminal, title: "Troubleshoot builds", description: "Interpret signals from failed builds and get suggestions for the next diagnostic check." },
  { icon: Activity, title: "Make sense of logs and health", description: "Review authorized deployment evidence and distinguish observed facts from possible causes." },
  { icon: Cloud, title: "Review infrastructure context", description: "Use scoped, read-only AWS inventory when the integration is enabled and your workspace has access." },
];

const questions = [
  ["What is CloudPilot?", "CloudPilot gives approved teams a workspace to import GitHub repositories, build and run Docker applications, and inspect deployment logs and health."],
  ["How do GitHub sign-in and repository import work?", "When console access is enabled, approved users sign in with GitHub OAuth. The GitHub App grants repository access for imports. Select an authorized repository and branch to start a project."],
  ["How do I configure and deploy an application?", "Configure the app’s build and runtime settings from an approved repository. CloudPilot builds an image from the selected commit, starts the Docker container on the trusted runtime, and records the deployment status."],
  ["Can I monitor deployments and inspect logs?", "The workspace shows build and runtime output, including live logs. Deployment health checks and alerts depend on the monitoring configuration. AWS inventory is a separate, read-only integration that must be enabled for authorized workspaces."],
  ["Can CloudPilot recover failed applications?", "Manual recovery and policy-based automatic recovery are implemented for eligible deployments. Both are disabled in the gated console configuration and require separate operator enablement."],
  ["How does the Persona AI assistant work?", "The authenticated assistant gives read-only DevOps guidance when enabled, using authorized deployment evidence and optional infrastructure context. Public chat is unavailable pending verified server configuration and security approval."],
  ["Which repositories can run on CloudPilot?", "Builds and runtime deployments are restricted to approved repositories on trusted infrastructure. Account access, repository authorization, and workspace permissions control what users can reach."],
  ["Does CloudPilot provide a public HTTPS application URL?", "An approved workload can use a separately configured hostname with its own HTTPS certificate. Managed per-app URLs, isolated customer hosting, and untrusted builds are outside the current rollout."],
] as const;

function ArchitectureFlow({ nodes, label }: {
  nodes: { icon: LucideIcon; title: string; description: string }[];
  label: string;
}) {
  return (
    <ol className={sections.flow} aria-label={label} role="list">
      {nodes.map(({ icon: Icon, title, description }, index) => (
        <li key={title}>
          <Icon className={sections.nodeIcon} size={21} strokeWidth={1.65} aria-hidden="true" />
          <div>
            <h3>{title}</h3>
            <p>{description}</p>
          </div>
          {index < nodes.length - 1 && <ArrowRight className={sections.flowArrow} size={16} aria-hidden="true" />}
        </li>
      ))}
    </ol>
  );
}

export function LandingArchitecture() {
  return (
    <section id="architecture" className={styles.section} aria-labelledby="architecture-title">
      <div className={styles.sectionIntro}>
        <div>
          <p className={styles.eyebrow}>System architecture</p>
          <h2 id="architecture-title">How a deployment moves through CloudPilot</h2>
        </div>
        <p>The API authorizes a deployment, then a background worker builds and runs the approved workload.</p>
      </div>
      <figure className={sections.architecture}>
        <div className={sections.deploymentFlow}>
          <ArchitectureFlow nodes={requestFlow} label="Source and workspace requests" />
          <p className={sections.flowConnector}>
            <ArrowDown size={16} aria-hidden="true" /> The API saves the deployment and outbox event
          </p>
          <ArchitectureFlow nodes={executionFlow} label="Deployment state, queue, runtime, and health" />
        </div>
        <dl className={sections.integrations} aria-label="Connected services">
          <div>
            <Sparkles size={21} strokeWidth={1.65} aria-hidden="true" />
            <div>
              <dt>Next.js <ArrowRight size={14} aria-hidden="true" /> Persona AI</dt>
              <dd>The authenticated gateway provides scoped evidence to the configured read-only assistant.</dd>
            </div>
          </div>
          <div>
            <Cloud size={21} strokeWidth={1.65} aria-hidden="true" />
            <div>
              <dt>Express API <ArrowRight size={14} aria-hidden="true" /> AWS inventory</dt>
              <dd>The API reads workspace-scoped inventory when authorized access is enabled.</dd>
            </div>
          </div>
        </dl>
        <figcaption className={sections.architectureCaption}>
          <LockKeyhole size={15} aria-hidden="true" /> Deployment execution is limited to approved repositories on the trusted runtime.
        </figcaption>
      </figure>
    </section>
  );
}

export function LandingAssistant() {
  return (
    <section id="ai-assistant" className={styles.section} aria-labelledby="assistant-title">
      <div className={styles.sectionIntro}>
        <div>
          <p className={styles.eyebrow}>Persona AI assistant</p>
          <h2 id="assistant-title">From deployment evidence to a next step</h2>
        </div>
        <p>Get deployment guidance and DevOps recommendations in an authorized workspace when the assistant is enabled.</p>
      </div>
      <div className={sections.assistantLayout}>
        <ul className={sections.assistantTasks} role="list">
          {assistantTasks.map(({ icon: Icon, title, description }) => (
            <li key={title}>
              <Icon className={sections.nodeIcon} size={21} strokeWidth={1.65} aria-hidden="true" />
              <div>
                <h3>{title}</h3>
                <p>{description}</p>
              </div>
            </li>
          ))}
        </ul>
        <div className={sections.assistantAccess}>
          <LockKeyhole size={22} strokeWidth={1.65} aria-hidden="true" />
          <h3>Read-only by design</h3>
          <p>The workspace assistant can suggest checks for an operator to review. Deployment and recovery actions stay with authorized operators. Approval-based AI automation is planned.</p>
          <p className={sections.assistantStatus}>Public chat requires verified server configuration and security approval.</p>
        </div>
      </div>
    </section>
  );
}

export function LandingFaq({ sourceUrl }: { sourceUrl: string }) {
  return (
    <section id="faq" className={`${styles.section} ${sections.faq}`} aria-labelledby="faq-title">
      <div className={styles.sectionIntro}>
        <div>
          <p className={styles.eyebrow}>FAQ</p>
          <h2 id="faq-title">Frequently asked questions</h2>
        </div>
      </div>
      <div className={sections.faqItems}>
        {questions.map(([question, answer]) => (
          <details name="cloudpilot-faq" key={question}>
            <summary>{question}<ChevronDown size={19} aria-hidden="true" /></summary>
            <p>{answer}</p>
          </details>
        ))}
        <details name="cloudpilot-faq">
          <summary>Where can I learn more or contribute?<ChevronDown size={19} aria-hidden="true" /></summary>
          <p>
            Read the project documentation in the <a href={sourceUrl}>CloudPilot repository <ArrowUpRight size={14} aria-hidden="true" /></a> or open an issue or pull request on GitHub.
          </p>
        </details>
      </div>
    </section>
  );
}
