import { describe, expect, it } from "vitest";
import { ErrorCodes } from "../../packages/gateway-protocol/src/index.js";
import { toToolDefinitions } from "../agents/agent-tool-definition-adapter.js";
import { errorShapeFromError } from "./error-shape.js";
import {
  OperatorRefusalError,
  operatorRefusalHashInput,
  readOperatorRefusalCause,
  type OperatorRefusalCause,
} from "./operator-refusal.js";
import { unwrapGatewayMethodDispatchResponse } from "./server-in-process-dispatch.js";

const SENTENCES = {
  "access-ended":
    "OpenClaw did not start this request. Your access to this Gateway has ended. Ask a Gateway admin to restore it.",
  "access-check-unavailable":
    "OpenClaw did not start this request. Your access to this Gateway cannot be checked right now. Try again in a moment.",
  "sign-in-ended":
    "OpenClaw did not start this request. The sign-in it was started with is no longer valid. Reconnect to the Gateway, then send your message again.",
  "node-session-read-required":
    "OpenClaw did not start this request. This device has no connected operator that can read the session. Reconnect the companion app with session read access, then subscribe again.",
  "role-denies":
    "OpenClaw did not start this request. Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role.",
  "owner-only":
    "OpenClaw did not start this request. It needs the Gateway owner's authority, and this turn does not run with it. Ask the Gateway owner to do it.",
  "session-owner-required":
    "OpenClaw did not start this request. The trusted agent cannot act for the Gateway owner on this request. Ask the Gateway owner to start a non-sandboxed turn with the trusted agent. Omit the user field.",
  "channel-unverified":
    "OpenClaw did not start this request. This channel cannot confirm who you are. Use Control UI, Discord or Telegram for this. If you are not the Gateway owner, ask an admin to link your channel account to your Gateway profile first.",
  "agent-not-in-role":
    "OpenClaw did not start this request. Your role on this Gateway does not include this agent. Choose an allowed agent, or ask a Gateway admin to add it to your role.",
  "sandbox-required":
    "OpenClaw did not start this request. Your role requires a sandboxed session. Create a new sandboxed session, then start the task there.",
  "automation-host-sandbox-required":
    "OpenClaw did not start this request. This automation runs on the computer running OpenClaw, but your role requires a sandbox. Create an agent-turn automation in a sandboxed session.",
  "managed-skill-read-only":
    "OpenClaw did not start this request. This run is read-only. Present the proposed skill change in your reply for later authorized application.",
  "tool-policy-denies":
    "OpenClaw did not start this request. This session's current tool policy does not allow it. Ask a Gateway admin to change the session's tool policy, or use another session.",
  "gateway-tool-policy-denies":
    "OpenClaw did not start this request. This Gateway's tool policy does not allow it. Ask a Gateway admin to change the Gateway-wide tool policy.",
  "portal-session-required":
    "OpenClaw did not start this request. An environment ID does not grant access to its conversation. Open the preview from its conversation, or call portal.session.open with that conversation's sessionKey and environmentId.",
  "channel-access-ended":
    "OpenClaw did not start this request. The sender no longer has access to this channel. Review the channel access settings, then ask the sender to send it again.",
  "owner-removed":
    "OpenClaw did not start this request. Your channel account is no longer listed as a Gateway owner. Ask the Gateway owner to add it back to commands.ownerAllowFrom, then send a new message.",
  "requester-access-ended":
    "OpenClaw did not start this request. The access of the person who started it has ended. Ask them or a Gateway admin to restore that access, then start the task again.",
  "requester-source-unavailable":
    "OpenClaw did not start this request. The original requester's sign-in was not saved, so its permissions cannot be checked. Send a new message to start the task with your current permissions.",
  "invitation-ended":
    "OpenClaw did not start this request. The invitation you joined this session with has ended. Ask the session owner to invite you again.",
  "github-not-linked":
    "OpenClaw did not start this request. Your Gateway profile has no linked GitHub account, so OpenClaw can’t verify that the PR is yours. Link it once in the Control UI under Settings → Profile → Identity, on the configured GitHub host, then ask again.",
  "automation-script-source-required":
    "OpenClaw did not start this request. This copy needs the permissions of the person who made it. Choose Clone from the menu to run a new copy with your permissions.",
  "automation-script-sign-in-ended":
    "OpenClaw did not start this request. The sign-in used to make this copy is no longer valid. Choose Clone from the menu to run a new copy with your permissions.",
  "automation-script-source-unsupported":
    "OpenClaw did not start this request. This script runs outside a chat and cannot use the restricted environment your session requires. Use a conversation automation that supports these restrictions instead.",
  "automation-gateway-secret-changed":
    "OpenClaw did not start this request. OpenClaw's sign-in token or password changed, which stops automations approved before then. Its owner needs to sign in with the new one, then turn this automation on again.",
  "automation-channel-settings":
    "OpenClaw did not start this request. An agent created this automation in a conversation, so it cannot change channel settings. Ask the Gateway owner to create it in the Control UI or with the openclaw CLI.",
  "automation-command-admin-only":
    "OpenClaw did not start this request. Changing command or on-exit automations needs a Control UI administrator or the configured channel owner. Ask one of them in chat, or use the Automations page.",
  "automation-host-command-admin-only":
    "OpenClaw did not start this request. Running, enabling, or changing a host command requires administrator access. Ask an administrator with operator.admin to perform this action.",
  "automation-shared-owner-required":
    "OpenClaw did not start this request. Only the OpenClaw ID owner signed in as Shared owner with administrator access can take ownership this way. Select an available personal profile instead.",
  "automation-shared-acceptance-required":
    "OpenClaw did not start this request. Only the OpenClaw ID owner signed in as Shared owner with administrator access can accept this offer. Ask that administrator to open this automation and accept the transfer.",
  "automation-agent-admin-only":
    "OpenClaw did not start this request. Only a Control UI administrator or the configured channel owner can assign an automation to another agent. Ask one of them in chat, or use the Automations page.",
  "automation-create-agent-scope":
    "OpenClaw did not start this request. This chat can only create automations for the agent you’re talking to. Create it on the Automations page and choose the other agent. [Learn more](https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#creating-an-automation-for-another-agent).",
  "automation-turn-limited":
    "OpenClaw did not start this request. This turn has limited access to automations. If you can normally do this in this chat, ask again when the chat is idle. Otherwise, use the Automations page if you have access.",
  "automation-subscription-unavailable":
    "OpenClaw did not start this request. The saved subscription is unavailable. Sign in again under Models or choose another account for this automation. [Learn more](https://docs.openclaw.ai/automation/cron-jobs/payloads#inference-account-continuity)",
  "automation-account-missing":
    "OpenClaw did not start this request. Its pinned inference account no longer exists. Pick another account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or remove the pin with `--model <provider/model>`.",
  "automation-channel-and-gateway":
    'OpenClaw did not start this request. This automation has no recorded creator channel. Chat access alone can\'t renew its original Gateway authorization. To run under the channel account, pause the original on the Automations page. Then recreate it in the original chat with the same tools and toolsAllowMode set to "exact".',
  "automation-owner-unrecorded":
    "OpenClaw did not start this request. The automation's human owner is not recorded. Run openclaw doctor --fix, or ask an administrator to select an owner on the Automations page.",
  "automation-edit-chat-unrecorded":
    "OpenClaw did not start this request. This automation isn’t linked to a chat for editing. To change its instructions or tools, open it on the Automations page and choose Edit. You can still pause, resume, reschedule or remove it here, or create a new automation in this chat. [Learn more](https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#editing-an-automation-from-chat).",
  "automation-owner-catalog-unavailable":
    "OpenClaw did not start this request. The automation's human owner could not be checked because the profile catalog is not ready. Retry when the Gateway is ready.",
  "automation-owner-removed":
    "OpenClaw did not start this request. The automation's human owner no longer exists. Ask an administrator to select a new owner on the Automations page before running it again.",
  "workspace-not-owned":
    "OpenClaw did not start this request. Only the person who started this conversation or an administrator can restore its workspace. Ask an administrator to restore this workspace, or start a new conversation.",
  "creator-read-shared-audience":
    "OpenClaw did not start this request. Other people can read this conversation, and your other sessions may be private to you. Ask again in a Draft session, which only you can read.",
} satisfies Record<OperatorRefusalCause, string>;

async function runRefusedTool(failure: () => unknown) {
  const [definition] = toToolDefinitions([
    {
      name: "github_publish",
      label: "github_publish",
      description: "test tool",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        failure();
        return { content: [], details: {} };
      },
    },
  ]);
  const result = await definition!.execute("call-1", {}, undefined, undefined, {} as never);
  return result.details;
}

describe("operator refusals", () => {
  it.each(Object.entries(SENTENCES) as [OperatorRefusalCause, string][])(
    "%s tells the person the next step and the model not to retry",
    async (cause, sentence) => {
      const refusal = new OperatorRefusalError(cause);
      expect(refusal.message).toBe(sentence);
      expect(readOperatorRefusalCause(refusal.message)).toBe(cause);
      await expect(
        runRefusedTool(() => {
          throw refusal;
        }),
      ).resolves.toEqual({
        status: "error",
        tool: "github_publish",
        error: `${sentence} Do not retry.`,
      });
    },
  );

  it("keeps the refusal when a Gateway method returns it to an in-process tool", async () => {
    const refusal = new OperatorRefusalError("role-denies", {
      action: "run the merge action on this PR",
    });
    const response = {
      ok: false,
      error: errorShapeFromError(ErrorCodes.UNAVAILABLE, refusal, { message: refusal.message }),
    } as const;
    await expect(
      runRefusedTool(() => unwrapGatewayMethodDispatchResponse("sessions.github.action", response)),
    ).resolves.toMatchObject({
      error:
        "OpenClaw did not run the merge action on this PR. Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role. Do not retry.",
    });
  });
});

describe("reading persisted operator refusals", () => {
  it.each([
    [
      "access-ended",
      "start this request",
      "I did not start this request. Your access to this Gateway has ended. Ask a Gateway admin to restore it.",
    ],
    [
      "github-not-linked",
      "inspect this PR",
      "I did not inspect this PR. Your Gateway profile has no linked GitHub account, so I cannot check that the PR is yours. Link it once in the Control UI under Settings → Profile → Identity, on the configured GitHub host, then ask again.",
    ],
    [
      "creator-read-shared-audience",
      "search your sessions",
      "I did not search your sessions. Other people can read this conversation, and your other sessions may be private to you. Ask me again in a Draft session, which only you can read.",
    ],
  ] as const)(
    "recovers the %s cause and hash input from both wordings",
    (cause, action, legacy) => {
      const suffix = "  | Synthetic delivery detail | more detail";
      const original = legacy + suffix;
      const current = new OperatorRefusalError(cause, { action }).message;
      expect(readOperatorRefusalCause(`  ${original}`)).toBe(cause);
      expect(operatorRefusalHashInput(`  ${original}  `)).toBe(original);
      expect(operatorRefusalHashInput(`  ${current}${suffix}  `)).toBe(original);
      expect(operatorRefusalHashInput(current + " | Different detail")).toBe(
        legacy + " | Different detail",
      );
      const differentAction = new OperatorRefusalError(cause, { action: "retry this action" });
      expect(operatorRefusalHashInput(differentAction.message + suffix)).toBe(
        original.replace(action, "retry this action"),
      );
    },
  );

  it.each([
    undefined,
    "",
    "The provider failed. Your access to this Gateway has ended. Ask a Gateway admin to restore it.",
    "OpenClaw did not start this request. The provider did not respond.",
    "I did not start this request. The provider did not respond.",
    "OpenClaw did not search your sessions. Other people can read this conversation, and your other sessions may be private to you. Ask me again in a Draft session, which only you can read.",
  ])("does not infer a refusal from %j", (text) => {
    expect(readOperatorRefusalCause(text)).toBeUndefined();
    expect(operatorRefusalHashInput(text)).toBe(text);
  });
});
