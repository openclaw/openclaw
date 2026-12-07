import { expect, it } from "vitest";
import { type OperatorRefusalCause, operatorRefusalText } from "./operator-refusal.js";

const SENTENCES = {
  "automation-command-admin-only":
    "I did not start this request. Changing command or on-exit automations needs a Control UI administrator or the configured channel owner. Ask one of them in chat, or use the Automations page.",
  "automation-agent-admin-only":
    "I did not start this request. Only a Control UI administrator or the configured channel owner can assign an automation to another agent. Ask one of them in chat, or use the Automations page.",
  "access-ended":
    "I did not start this request. Your access to this Gateway has ended. Ask a Gateway admin to restore it.",
  "access-check-unavailable":
    "I did not start this request. Your access to this Gateway cannot be checked right now. Try again in a moment.",
  "role-denies":
    "I did not start this request. Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role.",
  "channel-unverified":
    "I did not change Codex permissions. This channel cannot confirm who you are. Use Control UI, Discord or Telegram for this. If you are not the Gateway owner, ask an admin to link your channel account to your Gateway profile first.",
  "automation-channel-settings":
    "I did not start this request. An agent created this automation in a conversation, so it cannot change channel settings. Ask the Gateway owner to create it in the Control UI or with the openclaw CLI.",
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

it("explains why a conversation automation cannot change channel settings", () => {
  expect(operatorRefusalText("automation-channel-settings")).toBe(
    SENTENCES["automation-channel-settings"],
  );
});

it("explains why an unverified channel cannot change Codex permissions", () => {
  expect(operatorRefusalText("channel-unverified", "change Codex permissions")).toBe(
    SENTENCES["channel-unverified"],
  );
});
