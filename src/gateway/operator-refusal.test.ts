import { expect, it } from "vitest";
import { type OperatorRefusalCause, operatorRefusalText } from "./operator-refusal.js";

const SENTENCES = {
  "automation-owner-unrecorded":
    "I did not start this request. The automation's human owner is not recorded. Run openclaw doctor --fix, or ask an administrator to select an owner on the Automations page.",
  "automation-owner-catalog-unavailable":
    "I did not start this request. The automation's human owner could not be checked because the profile catalog is not ready. Retry when the Gateway is ready.",
  "automation-owner-removed":
    "I did not start this request. The automation's human owner no longer exists. Ask an administrator to select a new owner on the Automations page before running it again.",
} satisfies Record<OperatorRefusalCause, string>;

it.each([
  "automation-owner-unrecorded",
  "automation-owner-catalog-unavailable",
  "automation-owner-removed",
] as const)("explains automation owner refusal (%s)", (cause) => {
  expect(operatorRefusalText(cause)).toBe(SENTENCES[cause]);
});
