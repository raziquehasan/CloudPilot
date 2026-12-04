import {
  Activity,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Box,
  Check,
  Cloud,
  Code2,
  GitBranch,
  Layers3,
  LockKeyhole,
  ScanLine,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { Metadata } from "next";
import { PublicChatPanel } from "@/components/persona/chat-sdk/public-chat-panel";
import { GitHubIcon } from "@/components/shared/github-icon";
import { LandingArchitecture, LandingAssistant, LandingFaq } from "./landing-sections";
import { LandingTheme } from "./landing-theme";
import styles from "./landing.module.css";

export const metadata: Metadata = {
  title: "CloudPilot | GitHub deployments and infrastructure visibility",
  description:
    "Import a GitHub repository, deploy trusted workloads with Docker, and inspect logs, health, and AWS inventory from one workspace.",
};

const sourceUrl = "https://github.com/raziquehasan/CloudPilot";
const signupUrl = "/signup";
const loginUrl = "/login";

const workflow = [
  {
    title: "Import from GitHub",
    text: "Authorize the GitHub App and pick a repository and branch for your project.",
    icon: GitBranch,
  },
  {
    title: "Build the image",
    text: "Set the build configuration and build the selected commit into a Docker image.",
    icon: Box,
  },
  {
    title: "Deploy the container",
    text: "Track the deployment as it moves through the queue and comes up on the trusted runtime.",
    icon: Layers3,
  },
  {
    title: "Verify the rollout",
    text: "Follow build and runtime output. Check deployment health before handing off.",
    icon: Activity,
  },
];

const pipeline = [
  { name: "Source", detail: "Commit resolved", icon: GitBranch },
  { name: "Build", detail: "Image built", icon: Box },
  { name: "Runtime", detail: "Container started", icon: Server },
];

const sampleLogs = [
  { time: "10:42:03", source: "source", text: "Resolved main at d2e8f91" },
  { time: "10:42:04", source: "build", text: "Building image from Dockerfile" },
  { time: "10:42:17", source: "build", text: "Tagged storefront:d2e8f91" },
  { time: "10:42:18", source: "runtime", text: "Listening on port 3000" },
  { time: "10:42:19", source: "health", text: "GET /health → 200 OK" },
];

function Wordmark() {
  return (
    <a href="#top" className={styles.brand} aria-label="CloudPilot home">
      <span className={styles.brandMark}><Cloud size={19} strokeWidth={2.2} aria-hidden="true" /></span>
      CloudPilot
    </a>
  );
}

function SignupLink({ compact = false }: { compact?: boolean }) {
  return (
    <a href={signupUrl} className={compact ? styles.smallButton : styles.primaryButton}>
      Sign up <ArrowUpRight size={16} aria-hidden="true" />
    </a>
  );
}

function DeploymentPreview() {
  return (
    <figure id="preview" className={styles.preview} aria-labelledby="preview-label">
      <figcaption id="preview-label" className={styles.previewFrame}>
        <span><ScanLine size={15} aria-hidden="true" /> Dashboard preview</span>
        <span>Sample deployment</span>
      </figcaption>

      <div className={styles.console}>
        <div className={styles.consoleBar}>
          <div className={styles.windowControls} aria-hidden="true"><i /><i /><i /></div>
          <span>workspace / deployments</span>
          <LockKeyhole size={13} aria-hidden="true" />
        </div>
        <div className={styles.consoleBody}>
          <div className={styles.deploymentHeading}>
            <div className={styles.projectIcon}><Box size={22} strokeWidth={1.65} aria-hidden="true" /></div>
            <div>
              <p className={styles.projectPath}>example-labs /</p>
              <p className={styles.projectName}>storefront</p>
            </div>
            <span className={styles.healthy}><i aria-hidden="true" /> Healthy</span>
          </div>

          <div className={styles.commit}>
            <span><GitHubIcon className={styles.commitIcon} /> GitHub</span>
            <span><GitBranch size={13} aria-hidden="true" /> main</span>
            <code>d2e8f91</code>
          </div>

          <ol className={styles.pipeline} aria-label="Deployment stages">
            {pipeline.map(({ name, detail, icon: Icon }) => (
              <li key={name}>
                <div>
                  <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
                  <span>{name}</span>
                  <Check className={styles.pipelineCheck} size={13} aria-hidden="true" />
                </div>
                <p>{detail}</p>
              </li>
            ))}
          </ol>

          <div className={styles.terminal}>
            <div className={styles.terminalHeader}>
              <span><Terminal size={14} aria-hidden="true" /> Deployment logs</span>
              <span>UTC</span>
            </div>
            <ol aria-label="Sample deployment log entries">
              {sampleLogs.map(({ time, source, text }) => (
                <li key={time}>
                  <span className={styles.logTime}>{time}</span>
                  <span className={source === "health" ? styles.logHealth : styles.logSource}>{source}</span>
                  <span>{text}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </figure>
  );
}

export default function Home() {
  return (
    <div id="top" className={styles.landing}>
      <a className={styles.skipLink} href="#main-content">Skip to content</a>
      <header className={styles.header}>
        <nav className={`${styles.container} ${styles.navigation}`} aria-label="Main navigation">
          <Wordmark />
          <div className={styles.navLinks}>
            <a href="#workflow">Workflow</a>
            <a href="#platform">Platform</a>
            <a href="#roadmap">Roadmap</a>
            <a href="#faq">FAQ</a>
          </div>
          <div className={styles.navActions}>
            <LandingTheme />
            <a href={loginUrl} className={styles.loginLink}>Log in</a>
            <SignupLink compact />
          </div>
        </nav>
      </header>

      <main id="main-content" tabIndex={-1}>
        <section className={styles.hero} aria-labelledby="hero-title">
          <div className={`${styles.container} ${styles.heroGrid}`}>
            <div className={styles.heroCopy}>
              <p className={styles.kicker}><span aria-hidden="true" /> DevOps for engineering teams</p>
              <h1 id="hero-title">From commit<br className={styles.heroBreak} /> to <em>container.</em></h1>
              <p className={styles.heroLead}>
                Deploy from GitHub, follow every build, and see how your application runs. Built in India for teams that own their infrastructure.
              </p>
              <div className={styles.heroActions}>
                <SignupLink />
                <a href="#preview" className={styles.secondaryButton}>See the dashboard <ArrowDownRight size={17} aria-hidden="true" /></a>
              </div>
              <p className={styles.accessNote}><LockKeyhole size={14} aria-hidden="true" /> Account access is currently restricted.</p>
            </div>

            <DeploymentPreview />
          </div>
        </section>

        <div className={`${styles.container} ${styles.content}`}>
          <section id="workflow" className={styles.section} aria-labelledby="workflow-title">
            <div className={styles.sectionIntro}>
              <div>
                <p className={styles.eyebrow}>Workflow</p>
                <h2 id="workflow-title">From GitHub to a running app</h2>
              </div>
              <p>CloudPilot implements this workflow for approved repositories on the trusted runtime.</p>
            </div>
            <ol className={styles.steps}>
              {workflow.map(({ title, text, icon: Icon }) => (
                <li key={title}>
                  <span className={styles.stepIcon}><Icon size={23} strokeWidth={1.7} aria-hidden="true" /></span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
          </section>

          <section id="platform" className={styles.section} aria-labelledby="platform-title">
            <div className={styles.sectionIntro}>
              <div>
                <p className={styles.eyebrow}>Implemented in the trusted workspace</p>
                <h2 id="platform-title">Build, observe, and investigate</h2>
              </div>
              <p>Logs, infrastructure, and assistant features depend on workspace access and operator configuration.</p>
            </div>
            <div className={styles.capabilities}>
              <article className={styles.monitoringFeature}>
                <Activity size={24} strokeWidth={1.7} aria-hidden="true" />
                <h3>Deployment logs and health</h3>
                <p>Tail deployment logs in real time, inspect earlier output, and track health checks and alerts in your workspace.</p>
                <dl className={styles.telemetry}>
                  <div><dt><Terminal size={15} aria-hidden="true" /> Build output</dt><dd>History and live stream</dd></div>
                  <div><dt><Layers3 size={15} aria-hidden="true" /> Runtime output</dt><dd>Per deployment</dd></div>
                  <div><dt><ShieldCheck size={15} aria-hidden="true" /> Health checks</dt><dd>Status and alerts</dd></div>
                </dl>
              </article>
              <article className={styles.feature}>
                <Server size={23} strokeWidth={1.7} aria-hidden="true" />
                <h3>AWS infrastructure inventory</h3>
                <p>Inspect compute, storage, and alarms with workspace-scoped, read-only access.</p>
              </article>
              <article className={styles.feature}>
                <Sparkles size={23} strokeWidth={1.7} aria-hidden="true" />
                <h3>AI assistant for triage</h3>
                <p>Ask about failed builds and unhealthy deployments. Get explanations and diagnostic suggestions from authorized deployment evidence.</p>
              </article>
              <article className={styles.developerFeature}>
                <Code2 size={23} strokeWidth={1.7} aria-hidden="true" />
                <div>
                  <h3>Developer controls</h3>
                  <p>Set branch and build configuration, manage encrypted environment variables, and inspect commits and deployment history by project.</p>
                </div>
              </article>
            </div>
          </section>

          <LandingArchitecture />
          <LandingAssistant />

          <section id="roadmap" className={styles.roadmap} aria-labelledby="roadmap-title">
            <div>
              <p className={styles.eyebrow}>Upcoming</p>
              <h2 id="roadmap-title">Customer application hosting</h2>
            </div>
            <ul>
              <li><ShieldCheck size={19} aria-hidden="true" /> Isolated customer builds and Docker runtimes</li>
              <li><LockKeyhole size={19} aria-hidden="true" /> Unique application URLs with managed HTTPS</li>
              <li><GitBranch size={19} aria-hidden="true" /> Opt-in automatic deployments from GitHub</li>
            </ul>
          </section>

          <LandingFaq sourceUrl={sourceUrl} />

          <section className={styles.bottomCall} aria-labelledby="access-title">
            <div>
              <h2 id="access-title">Start with CloudPilot</h2>
              <p>Already have access to the trusted workspace? Log in to continue.</p>
            </div>
            <div className={styles.heroActions}>
              <SignupLink />
              <a href={loginUrl} className={styles.secondaryButton}>Log in <ArrowRight size={16} aria-hidden="true" /></a>
            </div>
          </section>
        </div>
      </main>

      <footer className={styles.footer}>
        <div className={`${styles.container} ${styles.footerInner}`}>
          <Wordmark />
          <nav className={styles.footerLinks} aria-label="Footer navigation">
            <a href="#architecture">Architecture</a>
            <a href="#ai-assistant">AI assistant</a>
            <a href="#faq">FAQ</a>
          </nav>
          <a href={sourceUrl} className={styles.sourceLink}><GitHubIcon /> View source on GitHub <ArrowUpRight size={14} aria-hidden="true" /></a>
        </div>
      </footer>
      <PublicChatPanel />
    </div>
  );
}
