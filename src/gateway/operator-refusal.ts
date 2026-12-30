import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { isGatewayOperatorAccessRetryable } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { readMissingScopeError } from "../../packages/gateway-protocol/src/missing-scope-error.js";
import type { GatewayOperatorAccessDeniedError } from "../infra/operator-authority-error.js";
import { hasGatewayAdminScope } from "./operator-scopes.js";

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
  "node-session-read-required": {
    why: "This device has no connected operator that can read the session.",
    nextStep: "Reconnect the companion app with session read access, then subscribe again.",
  },
  "role-denies": {
    why: "Your role on this Gateway does not allow it.",
    nextStep: "Ask a Gateway admin to do it, or to add the permission to your role.",
  },
  "owner-only": {
    why: "It needs the Gateway owner's authority, and this turn does not run with it.",
    nextStep: "Ask the Gateway owner to do it.",
  },
  "session-owner-required": {
    why: "The trusted agent cannot act for the Gateway owner on this request.",
    nextStep:
      "Ask the Gateway owner to start a non-sandboxed turn with the trusted agent. Omit the user field.",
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
  "managed-skill-read-only": {
    why: "This run is read-only.",
    nextStep: "Present the proposed skill change in your reply for later authorized application.",
  },
  "tool-policy-denies": {
    why: "This session's current tool policy does not allow it.",
    nextStep: "Ask a Gateway admin to change the session's tool policy, or use another session.",
  },
  "gateway-tool-policy-denies": {
    why: "This Gateway's tool policy does not allow it.",
    nextStep: "Ask a Gateway admin to change the Gateway-wide tool policy.",
  },
  "portal-session-required": {
    why: "An environment ID does not grant access to its conversation.",
    nextStep:
      "Open the preview from its conversation, or call portal.session.open with that conversation's sessionKey and environmentId.",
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
    why: "Your Gateway profile has no linked GitHub account, so OpenClaw can’t verify that the PR is yours.",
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
  "automation-gateway-secret-changed": {
    why: "OpenClaw's sign-in token or password changed, which stops automations approved before then.",
    nextStep: "Its owner needs to sign in with the new one, then turn this automation on again.",
  },
  "automation-channel-settings": {
    why: "An agent created this automation in a conversation, so it cannot change channel settings.",
    nextStep: "Ask the Gateway owner to create it in the Control UI or with the openclaw CLI.",
  },
  "automation-command-admin-only": {
    why: "Changing command or on-exit automations needs a Control UI administrator or the configured channel owner.",
    nextStep: "Ask one of them in chat, or use the Automations page.",
  },
  "automation-host-command-admin-only": {
    why: "Running, enabling, or changing a host command requires administrator access.",
    nextStep: "Ask an administrator with operator.admin to perform this action.",
  },
  "automation-owner-account-run": {
    why: "This automation runs on its owner's personal account.",
    nextStep: "Ask its owner or an administrator to run it.",
  },
  "automation-shared-owner-required": {
    why: "Only the OpenClaw ID owner signed in as Shared owner with administrator access can take ownership this way.",
    nextStep: "Select an available personal profile instead.",
  },
  "automation-shared-acceptance-required": {
    why: "Only the OpenClaw ID owner signed in as Shared owner with administrator access can accept this offer.",
    nextStep: "Ask that administrator to open this automation and accept the transfer.",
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
  "automation-turn-limited": {
    why: "This turn has limited access to automations.",
    nextStep:
      "If you can normally do this in this chat, ask again when the chat is idle. Otherwise, use the Automations page if you have access.",
  },
  "automation-account-missing": {
    why: "Its pinned inference account no longer exists.",
    nextStep:
      "Pick another account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or remove the pin with `--model <provider/model>`.",
  },
  "automation-channel-and-gateway": {
    why: "This automation has no recorded creator channel. Chat access alone can't renew its original Gateway authorization.",
    nextStep:
      'To run under the channel account, pause the original on the Automations page. Then recreate it in the original chat with the same tools and toolsAllowMode set to "exact".',
  },
  "automation-owner-unrecorded": {
    why: "The automation's human owner is not recorded.",
    nextStep:
      "Run openclaw doctor --fix, or ask an administrator to select an owner on the Automations page.",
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
    nextStep: "Ask again in a Draft session, which only you can read.",
  },
} as const satisfies Record<string, { why: string; nextStep: string }>;

export type OperatorRefusalCause = keyof typeof refusalCauses;

const operatorRefusalPrefix = "OpenClaw did not ";
const legacyOperatorRefusalPrefix = "I did not ";

// Cron stores refusal text. Match the original full guidance where the wording changed.
const legacyRefusalGuidance: Partial<Record<OperatorRefusalCause, string>> = {
  "github-not-linked":
    "Your Gateway profile has no linked GitHub account, so I cannot check that the PR is yours. Link it once in the Control UI under Settings → Profile → Identity, on the configured GitHub host, then ask again.",
  "creator-read-shared-audience":
    "Other people can read this conversation, and your other sessions may be private to you. Ask me again in a Draft session, which only you can read.",
};

export function operatorRefusalGuidance(cause: OperatorRefusalCause): string {
  const { why, nextStep } = refusalCauses[cause];
  return `${why} ${nextStep}`;
}

export function operatorRefusalText(cause: OperatorRefusalCause, action = "start this request") {
  return `${operatorRefusalPrefix}${action}. ${operatorRefusalGuidance(cause)}`;
}

export function readOperatorRefusalCause(
  error: string | undefined,
): OperatorRefusalCause | undefined {
  const text = error?.split(" | ")[0]?.trim();
  if (!text) {
    return undefined;
  }
  const isLegacy = text.startsWith(legacyOperatorRefusalPrefix);
  if (!isLegacy && !text.startsWith(operatorRefusalPrefix)) {
    return undefined;
  }
  return Object.keys(refusalCauses).find((cause): cause is OperatorRefusalCause => {
    if (!isOperatorRefusalCause(cause)) {
      return false;
    }
    const guidance =
      (isLegacy ? legacyRefusalGuidance[cause] : undefined) ?? operatorRefusalGuidance(cause);
    return text.endsWith(`. ${guidance}`);
  });
}

// Cron incident and streak hashes persisted the original wording. Keep their preimage without
// changing the stored error or losing the action and any appended diagnostic detail.
export function operatorRefusalHashInput(error: string | undefined): string | undefined {
  const text = error?.trim();
  if (!text?.startsWith(operatorRefusalPrefix)) {
    return text;
  }
  const cause = readOperatorRefusalCause(text);
  if (!cause) {
    return text;
  }
  const legacyGuidance = legacyRefusalGuidance[cause];
  if (!legacyGuidance) {
    return legacyOperatorRefusalPrefix + text.slice(operatorRefusalPrefix.length);
  }
  const separator = text.indexOf(" | ");
  const primary = separator < 0 ? text : text.slice(0, separator).trimEnd();
  const guidanceStart = primary.length - operatorRefusalGuidance(cause).length;
  return (
    legacyOperatorRefusalPrefix +
    primary.slice(operatorRefusalPrefix.length, guidanceStart) +
    legacyGuidance +
    text.slice(primary.length)
  );
}

function isOperatorRefusalCause(cause: string): cause is OperatorRefusalCause {
  return Object.hasOwn(refusalCauses, cause);
}

const automationEditMessages = {
  reviewHere:
    "This automation is paused because your previous sign-in ended. Choose Edit to review and save it on this device.",
  askOwner:
    "This automation is paused because the owner’s sign-in ended. Ask the owner to review and save it again.",
  transfer:
    "This automation is paused until the new owner accepts it. Ask them to choose “Accept and use my account”.",
  changed:
    "This automation changed after it was approved. Create a new one with the instructions you want.",
  owner: "Only this automation’s owner or an administrator can change it.",
  takeOwnership:
    "To change what this automation does, take ownership of it on the Automations page first.",
  separately: "Change this automation’s owner and what it does in separate saves.",
  enableSeparately: "Save this change first, then turn the automation on.",
  ownerApproval:
    "This automation changed after its owner approved it. Ask the owner to review and save it again.",
  ownAuthorization:
    "This automation has its own script, app or process authorization, so only its owner can change what it does. Make your own copy instead.",
  device:
    "You can’t save this automation on this device. Open it on a device signed in to the owner’s account.",
};

export class AutomationEditError extends TypeError {
  constructor(reason: keyof typeof automationEditMessages) {
    super(automationEditMessages[reason]);
  }
}

export function accessLossStopText(runs: number, name: string): string {
  return `Stopped ${runs} ${runs === 1 ? "run" : "runs"} started by ${name}: their access to this session changed.`;
}

export const AUTOMATION_ROLE_LOWERED_TEXT =
  "Stopped because the role of the person this automation runs as was lowered. A repeating automation runs again on its schedule. Start a one-time automation again yourself.";

export class OperatorRefusalError extends Error {
  constructor(
    readonly refusal: OperatorRefusalCause,
    options?: ErrorOptions & { action?: string },
  ) {
    super(operatorRefusalText(refusal, options?.action), options);
    this.name = "OperatorRefusalError";
  }
}

export function refuseGatewayOperatorAccess(
  cause: GatewayOperatorAccessDeniedError,
): OperatorRefusalError {
  return new OperatorRefusalError(
    isGatewayOperatorAccessRetryable(cause) ? "access-check-unavailable" : "access-ended",
    { cause },
  );
}

export class GatewaySecretChangedRefusal extends OperatorRefusalError {
  constructor() {
    super("sign-in-ended");
  }
}

export class CronPermissionRefusal extends OperatorRefusalError {}

export function refuseCronOwnerAccountRun(): CronPermissionRefusal {
  return new CronPermissionRefusal("automation-owner-account-run", {
    action: "run this automation",
  });
}

export function refuseMissingCronPinnedAccount(cause: unknown): OperatorRefusalError {
  return new OperatorRefusalError("automation-account-missing", {
    action: "run this automation",
    cause,
  });
}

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
