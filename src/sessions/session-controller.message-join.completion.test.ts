import { afterEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { attachCliReplyBackend } from "../agents/cli-runner/execution-target.js";
import { bindWorkerToolPreparation } from "../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../agents/harness/tool-authority-preparation.js";
import { withImageCompletionSteering } from "../agents/image-completion-steering.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import { withMessageInjectionAdmission } from "../auto-reply/reply/message-injection-authority.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../auto-reply/reply/reply-tool-authority-inbound.js";
import { prepareReplyRunToolAuthority } from "../auto-reply/reply/reply-tool-authority.js";
import { createQueueTestRun } from "../auto-reply/reply/reply-tool-authority.test-support.js";
import { prepareSteeringDelivery } from "../auto-reply/reply/steering-delivery-preparation.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { claimAgentRunContext } from "../infra/agent-run-registry.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { internalSessionConversationId } from "../utils/message-channel-constants.js";
import { readReplyOperationAcceptedUserReply } from "./reply-operation-accepted-reply.js";
import { hasUnansweredSteeredUserInput } from "./reply-operation-steered-input.js";
import { withSessionTurn } from "./session-controller.admission.js";
import type { ReplyBackendHandle } from "./session-controller.contracts.js";
import { captureReplyExecutionSelection } from "./session-controller.execution-selection.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
} from "./session-controller.message-injection.js";
import { prepareReplyMessageJoin } from "./session-controller.message-join.js";
import { getSessionControllerOperation } from "./session-controller.state.js";
import { testing } from "./session-controller.test-support.js";

afterEach(() => testing.resetSessionControllerForTest());

type Case = {
  wake?: "exec" | "cron";
  sourceTool?: "subagent_announce" | "sessions_send" | "image_generate";
  sender?: string;
  senderIsOwner?: boolean;
  ingress?: "telegram" | "discord" | "webchat";
  collaborative?: true;
  toolsAllow?: string[];
  scheduledToolPolicy?: true;
  omitOrigin?: true;
  incumbentOrigin?: true;
  hidden?: true;
  backend?: "embedded" | "cli";
  sameChat?: true;
  runConversationId?: string;
  thread?: number;
  settleCwd?: "workspace" | "other";
  ordinary?: true;
  unattested?: true;
  controlUi?: true;
  operator?: "owner" | "member";
  allowedModels?: string[];
};

const webchatBob: Case = {
  wake: "exec",
  ingress: "webchat",
  sender: "bob",
  collaborative: true,
  incumbentOrigin: true,
};

it.each<[string, "accepted" | "deferred" | "rejected", Case]>([
  [
    "requester guides a public settle continuation from the default directory",
    "accepted",
    { settleCwd: "workspace" },
  ],
  [
    "requester in a different working directory keeps a followup",
    "deferred",
    { settleCwd: "other" },
  ],
  ["requester guides an image completion", "accepted", { sourceTool: "image_generate" }],
  ["requester guides a public announce", "accepted", { sourceTool: "subagent_announce" }],
  ["requester guides a CLI settle continuation", "accepted", { backend: "cli" }],
  [
    "non-owner guides exec wake with toolsAllow",
    "accepted",
    { wake: "exec", senderIsOwner: false, toolsAllow: ["read", "exec", "message"] },
  ],
  ["requester guides a CLI exec wake", "accepted", { wake: "exec", backend: "cli" }],
  [
    "webchat wake keeps ordinary continuation",
    "accepted",
    { wake: "exec", ingress: "webchat", sameChat: true, ordinary: true },
  ],
  ["group participant cannot guide it", "deferred", { sender: "bob", collaborative: true }],
  [
    "collaborator in the same chat cannot guide it",
    "deferred",
    { sender: "bob", collaborative: true, sameChat: true },
  ],
  ["collaborator cannot guide requester-bound exec wake", "deferred", webchatBob],
  [
    "collaborator keeps base steering without wake custody",
    "accepted",
    { ...webchatBob, omitOrigin: true, ordinary: true },
  ],
  [
    "exec wake with conflicting conversationId keeps followup",
    "deferred",
    { wake: "exec", runConversationId: "other-chat" },
  ],
  ["requester on another surface keeps a followup", "deferred", { ingress: "discord" }],
  ["requester in another topic keeps a followup", "deferred", { thread: 99 }],
  ["tool-restricted completion keeps a followup", "deferred", { toolsAllow: ["message"] }],
  [
    "scheduled-policy exec wake keeps a followup",
    "deferred",
    { wake: "exec", scheduledToolPolicy: true },
  ],
  ["cron wake keeps a followup", "deferred", { wake: "cron" }],
  ["exec wake without origin keeps a followup", "deferred", { wake: "exec", omitOrigin: true }],
  ["unattested exec wake keeps a followup", "deferred", { wake: "exec", unattested: true }],
  [
    "unattested exec wake with toolsAllow keeps a followup",
    "deferred",
    { wake: "exec", unattested: true, toolsAllow: ["read", "exec", "message"] },
  ],
  [
    "collaborator cannot guide an unattested requester-bound wake",
    "deferred",
    { ...webchatBob, unattested: true },
  ],
  [
    "requester in the same topic waits for a tool-restricted CLI completion",
    "deferred",
    { backend: "cli", sameChat: true, toolsAllow: ["message"] },
  ],
  [
    "owner in web chat guides a completion that answers on Telegram",
    "accepted",
    { controlUi: true, operator: "owner" },
  ],
  [
    "owner in web chat guides a public announce",
    "accepted",
    { controlUi: true, operator: "owner", sourceTool: "subagent_announce" },
  ],
  [
    "owner whose role allows the active model guides a completion",
    "accepted",
    { controlUi: true, operator: "owner", allowedModels: ["openai/*"] },
  ],
  [
    "owner whose role denies the active model keeps a followup",
    "deferred",
    { controlUi: true, operator: "owner", allowedModels: ["anthropic/*"] },
  ],
  [
    "member in web chat keeps a followup",
    "deferred",
    { controlUi: true, operator: "member", collaborative: true },
  ],
  [
    "owner in web chat waits for a tool-restricted completion",
    "deferred",
    { controlUi: true, operator: "owner", toolsAllow: ["message"] },
  ],
  [
    "owner in web chat waits for a private completion",
    "rejected",
    { controlUi: true, operator: "owner", hidden: true },
  ],
  [
    "owner in web chat keeps a followup for other inter-session input",
    "deferred",
    { controlUi: true, operator: "owner", sourceTool: "sessions_send" },
  ],
  ["other inter-session input keeps a followup", "deferred", { sourceTool: "sessions_send" }],
  ["private completion keeps a followup", "rejected", { hidden: true }],
])("steers a requester completion turn: %s", async (name, outcome, c) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const key = `agent:main:completion-${name.replaceAll(" ", "-")}`;
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      ...(c.collaborative ? { messages: { queue: { allowCollaborativeSteering: true } } } : {}),
    };
    setRuntimeConfigSnapshot(cfg);
    const entry: SessionEntry = {
      sessionId: "completion-session",
      lifecycleRevision: "completion-revision",
      updatedAt: 1,
      permissionMode: "full",
    };
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
    const address = { agentId: "main", sessionKey: key, storePath };
    await upsertSessionEntryCore({ agentId: "main", sessionKey: key }, entry);
    const isWebchat = c.ingress === "webchat";
    const provider = isWebchat ? "webchat" : "telegram";
    const conversationId = isWebchat
      ? internalSessionConversationId("webchat", key)
      : "requester-chat";
    const threadId = isWebchat ? undefined : 42;
    const run = createQueueTestRun({ prompt: "child finished", originatingChannel: provider });
    const aliceOrigin = {
      sessionKey: key,
      messageProvider: provider,
      conversationId,
      messageThreadId: threadId,
      senderId: "alice",
    };
    const origin = c.omitOrigin ? undefined : aliceOrigin;
    const isWake = Boolean(c.wake);
    const image = c.sourceTool === "image_generate";
    const sourceSessionKey = image ? "image_generate:sample" : "agent:main:subagent:child";
    Object.assign(run.run, {
      agentId: "main",
      agentDir: state.agentDir(),
      sessionKey: key,
      sessionId: entry.sessionId,
      workspaceDir: state.workspaceDir,
      senderIsOwner: false,
      permissionMode: undefined,
      config: cfg,
      traceAuthorized: false,
      senderId: undefined,
      messageProvider: provider,
      inputProvenance: {
        kind: isWake ? "internal_system" : "inter_session",
        ...(isWake ? {} : { sourceSessionKey }),
        sourceTool: c.wake ?? c.sourceTool ?? "subagent_settle",
      },
      requesterOrigin:
        image || (isWake && !c.sameChat && !c.incumbentOrigin) ? undefined : aliceOrigin,
      ...(isWake && origin
        ? {
            internalEventExecution: {
              requesterOrigin: origin,
              ...(c.unattested ? {} : { requesterSteerEligible: true }),
              onStarted: () => {},
              onTerminal: () => {},
            },
          }
        : {}),
      ...(c.scheduledToolPolicy ? { scheduledToolPolicy: { version: 1, mode: "trusted" } } : {}),
      ...(isWake && threadId !== undefined ? { messageThreadId: threadId } : {}),
      ...(c.sameChat ? { conversationId, messageThreadId: threadId } : {}),
      ...(c.runConversationId ? { conversationId: c.runConversationId } : {}),
    });
    if (c.settleCwd) {
      run.run.cwd =
        c.settleCwd === "workspace" ? state.workspaceDir : `${state.workspaceDir}/other`;
    }
    run.toolsAllow = c.toolsAllow;
    await withSessionTurn({ ...address, sessionId: entry.sessionId }, async (operation) => {
      if (!operation) {
        throw new Error("Expected completion execution owner");
      }
      const prepare = () => prepareReplyRunToolAuthority(run, entry);
      const snapshot = image
        ? withImageCompletionSteering(
            { origin: aliceOrigin, sourceSessionKey, sessionId: entry.sessionId },
            prepare,
          )
        : prepare();
      await operation.bindToolAuthoritySnapshotAsync(snapshot);
      if (image) {
        expect(operation.requesterPrincipalKey).toBeUndefined();
      }
      const fingerprint = await operation.bindToolAuthorityRouteAsync(run.run);
      const runId = `announce:requester-settle:${name}`;
      claimAgentRunContext(runId, {
        sessionKey: key,
        isControlUiVisible: !c.hidden,
        ...(c.hidden ? { projectSessionMessages: false } : {}),
      });
      const delivered = vi.fn();
      const cancel = vi.fn();
      const messageInjectionV2: NonNullable<ReplyBackendHandle["messageInjectionV2"]> = {
        version: 2,
        isAvailable: () => true,
        async queueMessage() {
          throw new Error("Expected prepared admission");
        },
        async queueMessageAsync(text, options, preparation) {
          await withMessageInjectionAdmission(preparation.prepareCurrent, () => {
            preparation.assertCurrent();
            delivered(text);
            options?.onQueueAccepted?.(true);
          });
        },
      };
      if (c.backend === "cli") {
        attachCliReplyBackend(
          {
            sessionId: entry.sessionId,
            sessionKey: key,
            sessionFile: "completion.jsonl",
            workspaceDir: state.workspaceDir,
            prompt: "child finished",
            provider: "claude-cli",
            runId,
            timeoutMs: 10_000,
            replyOperation: operation,
            toolAuthorityFingerprint: fingerprint,
            terminalReplyExpectation: "optional",
          },
          cancel,
          { messageInjectionV2 },
        );
      } else {
        operation.attachBackend({
          kind: "embedded",
          runId,
          toolAuthorityFingerprint: fingerprint,
          terminalReplyExpectation: "optional",
          supportsUserReplyPromotion: !c.hidden,
          cancel,
          messageInjectionV2,
        });
      }
      operation.setPhase("running");
      const target = captureReplyMessageInjectionTarget(operation);
      if (!target) {
        throw new Error("Expected captured completion target");
      }
      const ingress = c.controlUi ? "webchat" : (c.ingress ?? "telegram");
      const incomingConversationId = c.controlUi
        ? internalSessionConversationId("webchat", key)
        : conversationId;
      const operatorAuthority = c.operator
        ? createTestOperatorAuthority({
            profileId: `${c.operator}-profile`,
            scopes: [
              "operator.read",
              "operator.write",
              ...(c.operator === "owner" ? ["operator.admin"] : []),
            ],
            modelPolicy: prepareOperatorModelPolicy({
              cfg,
              policy: c.allowedModels && { allow: c.allowedModels },
            }),
          })
        : undefined;
      const incoming: typeof run = {
        ...run,
        prompt: "also check the docs",
        originatingChannel: ingress,
        operatorAuthority,
        toolsAllow: undefined,
        run: {
          ...run.run,
          cwd: undefined,
          messageProvider: ingress,
          senderId: c.sender ?? "alice",
          conversationId: incomingConversationId,
          traceAuthorized: true,
          inputProvenance: undefined,
          requesterOrigin: undefined,
        },
      };
      const inbound = resolveInboundReplyToolAuthorityOverlay({
        ctx: finalizeInboundContext({
          Provider: ingress,
          OriginatingChannel: ingress,
          SenderId: incoming.run.senderId,
          SessionKey: key,
          ChatId: incomingConversationId,
          ...(ingress === "webchat" ? {} : { MessageThreadId: c.thread ?? 42 }),
        }),
        operatorAuthority,
        sessionEntry: entry,
        senderIsOwner: c.senderIsOwner ?? true,
        disableTools: false,
      });
      const {
        traceAuthorized: _trace,
        allowCollaborativeSteering: _collaboration,
        ...caller
      } = inbound;
      const delivery = prepareSteeringDelivery({ ...address, entry, assertCurrent() {} });
      const joined = await prepareReplyMessageJoin({
        followupRun: incoming,
        operation,
        target,
        assertCurrent() {},
        delivery,
        collaborativeCaller: c.collaborative ? inbound : undefined,
        continuation: {
          kind: "continuation",
          caller,
          config: cfg,
          executionSelection: captureReplyExecutionSelection({
            run: incoming.run,
            sessionEntry: entry,
          }),
        },
      });
      try {
        if (outcome === "deferred") {
          expect(joined.kind).toBe("deferred");
          if (c.settleCwd === "other") {
            expect(joined).toMatchObject({ reason: "execution-settings-changed" });
          }
          expect(delivered).not.toHaveBeenCalled();
          return;
        }
        const expectedKind = c.ordinary
          ? undefined
          : c.operator
            ? "owner-guidance"
            : "completion-requester";
        expect(joined).toMatchObject({
          kind: "prepared",
          continuationKind: expectedKind,
          allowPendingUserInputAnswer: expectedKind ? false : undefined,
        });
        if (joined.kind !== "prepared") {
          return;
        }
        const attempt = await beginReplyMessageInjectionTarget(target, incoming.prompt, {
          isInboundUserMessage: true,
          allowPendingUserInputAnswer: joined.allowPendingUserInputAnswer,
          terminalReplyExpectation: "required",
          toolAuthorityFingerprint: joined.toolAuthorityFingerprint,
          toolAuthorityPreparation: bindPreparedToolAuthority(
            bindWorkerToolPreparation({
              authorityKind: "source-bound" as const,
              assertCurrent: joined.toolAuthority.read,
              compatAssertCurrent: joined.toolAuthority.read,
              prepareCurrent: joined.prepareCurrent,
            }),
          ),
        });
        const result = await attempt.outcome;
        expect(result.status).toBe(outcome);
        if (outcome === "rejected") {
          expect(result).toMatchObject({ reason: "input_visibility_mismatch" });
        }
        expect(delivered).toHaveBeenCalledTimes(outcome === "accepted" ? 1 : 0);
        expect(readReplyOperationAcceptedUserReply(operation)).toBe(
          outcome === "accepted" ? "required" : undefined,
        );
        expect(hasUnansweredSteeredUserInput(operation)).toBe(outcome === "accepted");
        operation.markSourceReplyDelivered();
        expect(hasUnansweredSteeredUserInput(operation)).toBe(false);
        expect(operation.toolAuthorityFingerprint).toBe(fingerprint);
        expect(cancel).not.toHaveBeenCalled();
        expect(getSessionControllerOperation("agent:main:subagent:child")).toBeUndefined();
      } finally {
        if (joined.kind === "prepared") {
          joined.toolAuthority.release();
        }
        delivery.release();
      }
    });
  });
});
