// Public automation notifications must not expose the stored account from the receipt.
export const automationAccountUnrecordedRefusalText =
  "I did not start this request. It has no recorded inference account, so OpenClaw refused the selected credentials. " +
  "Select an authorized stored account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or use a configured provider key. " +
  "For eligible host-managed accounts, `openclaw doctor --fix` can record the account.";

const refusalCauses = {
  "access-ended": {
    why: "Your access to this Gateway has ended.",
    nextStep: "Ask a Gateway admin to restore it.",
  },
  "access-check-unavailable": {
    why: "Your access to this Gateway cannot be checked right now.",
    nextStep: "Try again in a moment.",
  },
  "role-denies": {
    why: "Your role on this Gateway does not allow it.",
    nextStep: "Ask a Gateway admin to do it, or to add the permission to your role.",
  },
  "automation-command-admin-only": {
    why: "Changing command or on-exit automations needs a Control UI administrator or the configured channel owner.",
    nextStep: "Ask one of them in chat, or use the Automations page.",
  },
  "automation-agent-admin-only": {
    why: "Only a Control UI administrator or the configured channel owner can assign an automation to another agent.",
    nextStep: "Ask one of them in chat, or use the Automations page.",
  },
  "channel-unverified": {
    why: "This channel cannot confirm who you are.",
    nextStep:
      "Use Control UI, Discord or Telegram for this. If you are not the Gateway owner, ask an admin to link your channel account to your Gateway profile first.",
  },
  "automation-channel-settings": {
    why: "An agent created this automation in a conversation, so it cannot change channel settings.",
    nextStep: "Ask the Gateway owner to create it in the Control UI or with the openclaw CLI.",
  },
  "automation-owner-unrecorded": {
    why: "The automation's human owner is not recorded.",
    nextStep:
      "Run openclaw doctor --fix, or ask an administrator to select an owner on the Automations page.",
  },
  "automation-owner-catalog-unavailable": {
    why: "The automation's human owner could not be checked because the profile catalog is not ready.",
    nextStep: "Retry when the Gateway is ready.",
  },
  "automation-owner-removed": {
    why: "The automation's human owner no longer exists.",
    nextStep:
      "Ask an administrator to select a new owner on the Automations page before running it again.",
  },
} as const satisfies Record<string, { why: string; nextStep: string }>;

export type OperatorRefusalCause = keyof typeof refusalCauses;

/** The person-facing sentence for one refusal. `action` names the refused work in their words. */
export function operatorRefusalText(cause: OperatorRefusalCause, action = "start this request") {
  const { why, nextStep } = refusalCauses[cause];
  return `I did not ${action}. ${why} ${nextStep}`;
}

/** A definite refusal of operator work. Its message is the sentence the person sees. */
export class OperatorRefusalError extends Error {
  constructor(
    readonly refusal: OperatorRefusalCause,
    options?: ErrorOptions & { action?: string },
  ) {
    super(operatorRefusalText(refusal, options?.action), options);
    this.name = "OperatorRefusalError";
  }
}
