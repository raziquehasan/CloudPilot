import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { HostingDetails, verifiedApplicationUrl, type ApplicationHosting } from "../components/dashboard/application-hosting";

const fixture: ApplicationHosting = {
  status: "ACTIVE", kind: "STABLE", url: "https://p-demo-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pilot-example.com",
  httpsVerified: true, verifiedAt: "2026-12-05T06:00:00.000Z", deploymentId: "a".repeat(36),
  routeRevision: 0,
  environment: "DEVELOPMENT", canPublish: false, canPromote: false, promotionPending: false, failure: null,
};

test("verified routes expose their actual HTTPS URL with Visit Site and Copy URL actions", () => {
  const html = renderToStaticMarkup(<HostingDetails hosting={fixture} preview={false} />);
  assert.match(html, /Visit Site/u);
  assert.match(html, /Copy URL/u);
  assert.ok(html.includes('href="' + fixture.url + '"'));
  assert.ok(html.includes("noopener noreferrer"));
  assert.match(html, /development/u);
});

test("verifying or invalid routes expose no URL and disable navigation and copy", () => {
  const html = renderToStaticMarkup(<HostingDetails hosting={{ ...fixture, status: "VERIFYING" }} preview />);
  assert.doesNotMatch(html, /href=/u);
  assert.match(html, /Verifying public HTTPS/u);
  assert.equal((html.match(/disabled=""/gu) ?? []).length, 2);
  assert.equal(verifiedApplicationUrl({ ...fixture, url: "http://localhost:3000" }), null);
  assert.equal(verifiedApplicationUrl({ ...fixture, httpsVerified: false }), null);
});
