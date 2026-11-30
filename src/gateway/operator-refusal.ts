// Public automation notifications must not expose the stored account from the receipt.
export const automationAccountUnrecordedRefusalText =
  "I did not start this request. It has no recorded inference account, so OpenClaw refused the selected credentials. " +
  "Select an authorized stored account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or use a configured provider key. " +
  "For eligible host-managed accounts, `openclaw doctor --fix` can record the account.";

const refusalCauses = {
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
