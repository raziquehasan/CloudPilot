import assert from "node:assert/strict";
import test from "node:test";

import {
  isTrustedLocalEligible,
  isIsolatedExecutionEligible,
} from "../src/services/repository-authorization.service.ts";

const TRUSTED = ["raziquehasan/cloudpilot-demo-app"];

test("trusted-local eligibility matches the allowlist exactly", () => {
  assert.equal(
    isTrustedLocalEligible("raziquehasan/cloudpilot-demo-app", TRUSTED),
    true,
  );
  assert.equal(
    isTrustedLocalEligible(
      "RaziqueHasan/CloudPilot-Demo-App",
      TRUSTED,
    ),
    true,
  );
  assert.equal(
    isTrustedLocalEligible("raziquehasan/other-repo", TRUSTED),
    false,
  );
  assert.equal(isTrustedLocalEligible("", TRUSTED), false);
});

test("allowlist entries never act as wildcards", () => {
  assert.equal(
    isTrustedLocalEligible("raziquehasan/anything", [
      "raziquehasan/*",
      "*",
    ]),
    false,
  );
  assert.equal(
    isTrustedLocalEligible("evil/raziquehasan/cloudpilot-demo-app", TRUSTED),
    false,
  );
});

test("isolated execution eligibility requires a verified backend", () => {
  assert.equal(isIsolatedExecutionEligible(false), false);
  assert.equal(isIsolatedExecutionEligible(true), true);
});
