import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { readMissingScopeError } from "../../packages/gateway-protocol/src/missing-scope-error.js";
import { hasGatewayAdminScope } from "./operator-scopes.js";

/** Explicit input attribution belongs to the producing host or an admin, not a write grant. */
export function gatewayInputOriginScopeError(
  client: Parameters<typeof hasGatewayAdminScope>[0],
  trustedSystemInput: boolean | undefined,
  fields: "system provenance" | "originating route",
): string | undefined {
  return trustedSystemInput || hasGatewayAdminScope(client)
    ? undefined
    : `${fields} fields require admin scope`;
}

const makeNewScriptCopy = "Choose Clone from the menu to run a new copy with your permissions.";

/**
 * The one owner of refusal text for operator work. A refusal says what was not done, whose
 * access stopped it and why, and the one next step that can help that person.
 */
const refusalCauses = {
  "access-ended": {
    why: "Your access to this Gateway has ended.",
    nextStep: "Ask a Gateway admin to restore it.",
  },
  "access-check-unavailable": {
    why: "Your access to this Gateway cannot be checked right now.",
    nextStep: "Try again in a moment.",
  },
  "sign-in-ended": {
    why: "The sign-in it was started with is no longer valid.",
    nextStep: "Reconnect to the Gateway, then send your message again.",
  },
  "role-denies": {
    why: "Your role on this Gateway does not allow it.",
    nextStep: "Ask a Gateway admin to do it, or to add the permission to your role.",
  },
  "owner-only": {
    why: "It needs the Gateway owner's authority, and this turn does not run with it.",
    nextStep: "Ask the Gateway owner to do it.",
  },
  "channel-unverified": {
    why: "This channel cannot confirm who you are.",
    nextStep:
      "Use Control UI, Discord or Telegram for this. If you are not the Gateway owner, ask an admin to link your channel account to your Gateway profile first.",
  },
  "agent-not-in-role": {
    why: "Your role on this Gateway does not include this agent.",
    nextStep: "Choose an allowed agent, or ask a Gateway admin to add it to your role.",
  },
  "sandbox-required": {
    why: "Your role requires a sandboxed session.",
    nextStep: "Create a new sandboxed session, then start the task there.",
  },
  "automation-host-sandbox-required": {
    why: "This automation runs on the computer running OpenClaw, but your role requires a sandbox.",
    nextStep: "Create an agent-turn automation in a sandboxed session.",
  },
  "tool-policy-denies": {
    why: "This session's current tool policy does not allow it.",
    nextStep: "Ask a Gateway admin to change the session's tool policy, or use another session.",
  },
  "channel-access-ended": {
    why: "The sender no longer has access to this channel.",
    nextStep: "Review the channel access settings, then ask the sender to send it again.",
  },
  "owner-removed": {
    why: "Your channel account is no longer listed as a Gateway owner.",
    nextStep:
      "Ask the Gateway owner to add it back to commands.ownerAllowFrom, then send a new message.",
  },
  "requester-access-ended": {
    why: "The access of the person who started it has ended.",
    nextStep: "Ask them or a Gateway admin to restore that access, then start the task again.",
  },
  "requester-source-unavailable": {
    why: "The original requester's sign-in was not saved, so its permissions cannot be checked.",
    nextStep: "Send a new message to start the task with your current permissions.",
  },
  "invitation-ended": {
    why: "The invitation you joined this session with has ended.",
    nextStep: "Ask the session owner to invite you again.",
  },
  "github-not-linked": {
    why: "Your Gateway profile has no linked GitHub account, so I cannot check that the PR is yours.",
    nextStep:
      "Link it once in the Control UI under Settings → Profile → Identity, on the configured GitHub host, then ask again.",
  },
  "automation-script-source-required": {
    why: "This copy needs the permissions of the person who made it.",
    nextStep: makeNewScriptCopy,
  },
  "automation-script-sign-in-ended": {
    why: "The sign-in used to make this copy is no longer valid.",
    nextStep: makeNewScriptCopy,
  },
  "automation-script-source-unsupported": {
    why: "This script runs outside a chat and cannot use the restricted environment your session requires.",
    nextStep: "Use a conversation automation that supports these restrictions instead.",
  },
  "automation-channel-settings": {
    why: "An agent created this automation in a conversation, so it cannot change channel settings.",
    nextStep: "Ask the Gateway owner to create it in the Control UI or with the openclaw CLI.",
  },
  "automation-command-admin-only": {
    why: "Changing command or on-exit automations needs a Control UI administrator or the configured channel owner.",
    nextStep: "Ask one of them in chat, or use the Automations page.",
  },
  "automation-agent-admin-only": {
    why: "Only a Control UI administrator or the configured channel owner can assign an automation to another agent.",
    nextStep: "Ask one of them in chat, or use the Automations page.",
  },
  "automation-create-agent-scope": {
    why: "This chat can only create automations for the agent you’re talking to.",
    nextStep:
      "Create it on the Automations page and choose the other agent. [Learn more](https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#creating-an-automation-for-another-agent).",
  },
  "automation-account-missing": {
    why: "Its pinned inference account no longer exists.",
    nextStep:
      "Pick another account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or remove the pin with `--model <provider/model>`.",
  },
  "automation-owner-unrecorded": {
    why: "The automation's human owner is not recorded.",
    nextStep:
      "Run openclaw doctor --fix, or ask an administrator to select an owner on the Automations page.",
  },
  "automation-requester-source-required": {
    why: "The automation’s original Gateway access wasn’t saved, so it can’t be checked.",
    nextStep: "Open it on the Automations page and enable it again while signed in.",
  },
  "automation-edit-sign-in": {
    why: "I can’t confirm the sign-in used to run this automation.",
    nextStep:
      "Use the original device connection and authorizing account, then choose Edit on the Automations page. On a replacement or reconnected device, review and change what runs before saving to authorize it again. [Learn more](https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#editing-an-automation-from-chat).",
  },
  "automation-edit-chat-unrecorded": {
    why: "This automation isn’t linked to a chat for editing.",
    nextStep:
      "To change its instructions or tools, open it on the Automations page and choose Edit. You can still pause, resume, reschedule or remove it here, or create a new automation in this chat. [Learn more](https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#editing-an-automation-from-chat).",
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
  "workspace-not-owned": {
    why: "Only the person who started this conversation or an administrator can restore its workspace.",
    nextStep: "Ask an administrator to restore this workspace, or start a new conversation.",
  },
  "creator-read-shared-audience": {
    why: "Other people can read this conversation, and your other sessions may be private to you.",
    nextStep: "Ask me again in a Draft session, which only you can read.",
  },
} as const satisfies Record<string, { why: string; nextStep: string }>;

export type OperatorRefusalCause = keyof typeof refusalCauses;

/** The person-facing sentence for one refusal. `action` names the refused work in their words. */
export function operatorRefusalText(cause: OperatorRefusalCause, action = "start this request") {
  const { why, nextStep } = refusalCauses[cause];
  return `I did not ${action}. ${why} ${nextStep}`;
}

export function operatorRefusalTypeError(cause: OperatorRefusalCause, action: string): TypeError {
  return Object.assign(new TypeError(operatorRefusalText(cause, action)), { code: cause });
}

/**
 * The session's timeline line for runs stopped because their starter lost access. Every viewer
 * of the session sees it, so it names the person instead of addressing them.
 */
export function accessLossStopText(runs: number, name: string): string {
  return `Stopped ${runs} ${runs === 1 ? "run" : "runs"} started by ${name}: their access to this session changed.`;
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

/** A scheduled run stops once, before inference, when the job's own pinned account is gone. */
export function refuseMissingCronPinnedAccount(cause: unknown): OperatorRefusalError {
  return new OperatorRefusalError("automation-account-missing", {
    action: "run this automation",
    cause,
  });
}

/** The model gets the person's sentence and is told not to retry, so it invents no other reason. */
export function readOperatorRefusalToolText(error: unknown, toolName: string): string | undefined {
  const refusal = collectNestedErrorCandidates(error).find(
    (candidate) => candidate instanceof OperatorRefusalError,
  );
  if (refusal) {
    return `${refusal.message} Do not retry.`;
  }
  return readMissingScopeError(error)
    ? `${operatorRefusalText("role-denies", `run this ${toolName} action`)} Do not retry.`
    : undefined;
}
