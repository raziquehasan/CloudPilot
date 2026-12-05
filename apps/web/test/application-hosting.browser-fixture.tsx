import { createRoot } from "react-dom/client";
import { HostingDetails, type ApplicationHosting } from "../components/dashboard/application-hosting-details";

const query = new URLSearchParams(location.search);
const preview = query.get("kind") === "preview";
const verified = !query.has("pending");
const hosting: ApplicationHosting = {
  status: verified ? "ACTIVE" : "VERIFYING",
  kind: preview ? "PREVIEW" : "STABLE",
  url: query.get("url"),
  httpsVerified: verified,
  verifiedAt: verified ? new Date().toISOString() : null,
  routeRevision: verified ? 0 : null,
  deploymentId: "test-deployment", environment: "DEVELOPMENT", canPublish: false,
  canPromote: false, promotionPending: false, failure: null,
};

createRoot(document.getElementById("fixture")!).render(
  <><HostingDetails hosting={hosting} preview={preview} /><label>Clipboard fixture <input id="clipboard" /></label></>,
);
