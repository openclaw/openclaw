import { afterEach, expect, it, vi } from "vitest";
import { attachCliReplyBackend } from "../agents/cli-runner/execution-target.js";
import { bindWorkerToolPreparation } from "../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../agents/harness/tool-authority-preparation.js";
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
  sourceTool?: "subagent_announce" | "subagent_settle" | "sessions_send";
  sender?: string;
  ingress?: "telegram" | "discord";
  collaborative?: true;
  toolsAllow?: string[];
  hidden?: true;
  backend?: "embedded" | "cli";
  sameChat?: true;
  thread?: number;
  settleCwd?: "workspace" | "other";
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
  ["requester guides a public announce", "accepted", { sourceTool: "subagent_announce" }],
  ["requester guides a CLI settle continuation", "accepted", { backend: "cli" }],
  ["group participant cannot guide it", "deferred", { sender: "bob", collaborative: true }],
  [
    "collaborator in the same chat cannot guide it",
    "deferred",
    { sender: "bob", collaborative: true, sameChat: true },
  ],
  ["requester on another surface keeps a followup", "deferred", { ingress: "discord" }],
  ["requester in another topic keeps a followup", "deferred", { thread: 99 }],
  ["tool-restricted completion keeps a followup", "deferred", { toolsAllow: ["message"] }],
  [
    "requester in the same topic waits for a tool-restricted CLI completion",
    "deferred",
    { backend: "cli", sameChat: true, toolsAllow: ["message"] },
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
    const run = createQueueTestRun({ prompt: "child finished", originatingChannel: "telegram" });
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
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:subagent:child",
        sourceTool: c.sourceTool ?? "subagent_settle",
      },
      requesterOrigin: {
        sessionKey: key,
        messageProvider: "telegram",
        conversationId: "requester-chat",
        messageThreadId: 42,
        senderId: "alice",
      },
      ...(c.sameChat ? { conversationId: "requester-chat", messageThreadId: 42 } : {}),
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
      await operation.bindToolAuthoritySnapshotAsync(prepareReplyRunToolAuthority(run, entry));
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
      const ingress = c.ingress ?? "telegram";
      const incoming: typeof run = {
        ...run,
        prompt: "also check the docs",
        originatingChannel: ingress,
        toolsAllow: undefined,
        run: {
          ...run.run,
          cwd: undefined,
          messageProvider: ingress,
          senderId: c.sender ?? "alice",
          conversationId: "requester-chat",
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
          ChatId: "requester-chat",
          MessageThreadId: c.thread ?? 42,
        }),
        sessionEntry: entry,
        senderIsOwner: true,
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
        expect(joined).toMatchObject({
          kind: "prepared",
          continuationKind: "completion-requester",
          allowPendingUserInputAnswer: false,
        });
        if (joined.kind !== "prepared") {
          return;
        }
        const attempt = await beginReplyMessageInjectionTarget(target, incoming.prompt, {
          isInboundUserMessage: true,
          allowPendingUserInputAnswer: false,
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
