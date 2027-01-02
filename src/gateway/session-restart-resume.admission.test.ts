import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import {
  createAdmittedRunOperatorAuthority,
  prepareAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { resolveSenderToolPolicy } from "../agents/sender-tool-policy.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { prepareReplySubagentContinuation } from "../auto-reply/reply/agent-runner-subagent.js";
import { createTestFollowupRun } from "../auto-reply/reply/agent-runner.test-fixtures.js";
import { prepareInternalGetReplyOptions } from "../auto-reply/reply/get-reply.types.js";
import { createReplyActorFixture } from "../auto-reply/reply/reply-actor.test-support.js";
import { createReplyInputAdmission } from "../auto-reply/reply/reply-input-admission.js";
import { buildSessionEventContext } from "../auto-reply/reply/session-event-context.js";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import {
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetPermissionCeiling,
} from "../auto-reply/reply/session-event-target.js";
import { withAdminIngress } from "../channels/message-access/operator-authority.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import {
  loadExactSessionEntry,
  readLatestSessionTranscriptReport,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import {
  applySessionEntryOperation,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import * as entryReads from "../config/sessions/session-entry-read-runtime.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  beginGatewayBootLifecycle,
  completeGatewayBootLifecycle,
} from "../infra/gateway-boot-lifecycle.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import * as runErrors from "../sessions/session-run-error.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  readAgentDatabaseAdmissionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { readUserProfileId } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "./chat-abort.js";
import { setOpenClawIdTunnelPrincipalLookup } from "./openclaw-id/tunnel-principal.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { recoveryFixture } from "./operator-run-recovery.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { resolveStartupRestartMarker } from "./session-restart-resume-discovery.js";
import {
  prepareAgentRestartRecovery,
  resumeMarkedSessions,
  persistRunningSessionsForRestart,
} from "./session-restart-resume.js";
import { spyOnResumeSources } from "./session-restart-resume.lifecycle.test-support.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

const recordedRestartSource = {
  kind: "channel-owner",
  sender: { channelId: "discord", accountId: "default", senderId: "111" },
} as const;
const restartConfig = () => ({
  agents: { entries: { main: {} } },
  commands: { ownerAllowFrom: ["discord:111"] },
});

it("logs pendingShellCalls for resumed and early admission-failed turns, summing per agent without leaking call ids", ({
  signal,
}) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const seed = async (
      sessionKey: string,
      sessionId: string,
      sourceRunId: string,
      senderId: string,
      callIds: string[],
    ) => {
      const target = { agentId: "main", sessionKey };
      replaceSessionEntrySync(target, { sessionId, updatedAt: 1, activeWriterRunId: sourceRunId });
      await applySessionEntryOperation(target, {
        kind: "fields",
        patch: {
          resumeAfterRestart: {
            sourceRunId,
            operatorSource: {
              kind: "channel-owner",
              sender: { channelId: "discord", accountId: "default", senderId },
            },
          },
        },
      });
      for (const callId of callIds) {
        await applySessionEntryOperation(target, {
          kind: "shell-call",
          runId: sourceRunId,
          call: { callId, key: callId },
        });
      }
    };
    await seed("agent:main:shell-resumed", "shell-1", "run-1", "111", [
      "private-one",
      "private-two",
    ]);
    await seed("agent:main:shell-refused", "shell-2", "run-2", "999", ["private-three"]);
    await seed("agent:main:clean-resumed", "clean-1", "run-3", "111", []);
    const { resume } = spyOnResumeSources("resume-shell");
    const logs = createDiagnosticLogRecordCapture();
    setLoggerOverride({ level: "info", consoleLevel: "silent" });
    try {
      await resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal,
        log: { warn: vi.fn() },
      });
      await logs.flush();
      const messages = logs.records
        .map((r) => r.message)
        .filter((m) => m.startsWith("startup restart resume"));
      const outcomes = messages
        .filter((m) => m.startsWith("startup restart resume outcome: "))
        .map((m) => JSON.parse(m.slice("startup restart resume outcome: ".length)));
      const summaries = messages
        .filter((m) => m.startsWith("startup restart resume: "))
        .flatMap((m) => JSON.parse(m.slice("startup restart resume: ".length)));
      expect(outcomes).toEqual(
        expect.arrayContaining([
          {
            agentId: "main",
            sessionKey: "agent:main:shell-resumed",
            outcome: "resumed",
            pendingShellCalls: 2,
          },
          {
            agentId: "main",
            sessionKey: "agent:main:shell-refused",
            outcome: "skipped",
            reason: "admission-failed",
            pendingShellCalls: 1,
          },
          { agentId: "main", sessionKey: "agent:main:clean-resumed", outcome: "resumed" },
        ]),
      );
      expect(summaries).toEqual([
        {
          agentId: "main",
          resumed: 2,
          parked: 0,
          skipped: 1,
          reasons: { "admission-failed": 1 },
          pendingShellCalls: 3,
        },
      ]);
      expect(messages.join("\n")).not.toContain("private-");
    } finally {
      resume.mockRestore();
      logs.cleanup();
      setLoggerOverride(null);
      resetLogger();
    }
  }));

it("records a refusal when a saved Gateway requester has no snapshot", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const target = { agentId: "main", sessionKey: "agent:main:partial", sessionId: "partial" };
    const { snapshot } = await recoveryFixture(stateDir, ensureGatewayOwnerProfile(null).id, {
      config: cfg,
    });
    const operatorSource = { kind: "gateway" as const, snapshot };
    Reflect.deleteProperty(operatorSource, "snapshot");
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: { operatorSource },
    });
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    const report = await readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]);
    expect(report.ok && report.value).toBeTruthy();
    expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
  }));

it.each([
  {
    name: "channel",
    route: { channel: "telegram", to: "telegram:123", accountId: "default", threadId: 42 },
    expected: {
      deliver: undefined,
      deliveryContext: {
        channel: "telegram",
        to: "telegram:123",
        accountId: "default",
        threadId: 42,
      },
    },
  },
  {
    name: "channel with the answered message",
    route: { channel: "slack", to: "channel:D1", accountId: "default", replyToId: "1.1" },
    expected: {
      deliver: undefined,
      restartReplyToId: "1.1",
      deliveryContext: { channel: "slack", to: "channel:D1", accountId: "default" },
    },
  },
  {
    name: "internal",
    route: { channel: "webchat" },
    expected: { deliver: false, deliveryContext: { channel: "webchat", to: "agent:main:main" } },
  },
  {
    name: "channel without a recipient",
    route: { channel: "telegram", accountId: "default" },
    expected: { deliver: false, deliveryContext: { channel: "webchat", to: "agent:main:main" } },
  },
  {
    name: "recipient without a channel",
    route: { to: "telegram:123" },
    expected: { deliver: false, deliveryContext: { channel: "webchat", to: "agent:main:main" } },
  },
  {
    name: "older marker",
    route: undefined,
    expected: { deliver: undefined, deliveryContext: undefined },
  },
  {
    name: "a helper's result keeps its own",
    route: { channel: "webchat" },
    helper: { channel: "telegram", to: "telegram:456", accountId: "default", threadId: 7 },
    expected: {
      deliver: undefined,
      deliveryContext: {
        channel: "telegram",
        to: "telegram:456",
        accountId: "default",
        threadId: 7,
      },
    },
  },
])("picks the reply target of a crashed turn from its saved route: $name", (testCase) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { route, helper, expected } = testCase;
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const target = { agentId: "main", sessionKey: "agent:main:main" };
    replaceSessionEntrySync(target, {
      sessionId: "crashed-main",
      updatedAt: 110,
      startedAt: 110,
      lifecycleRunId: "crashed-run",
      delivery: {
        kind: "external",
        context: { channel: "telegram", to: "telegram:456", accountId: "default" },
        origin: { provider: "telegram" },
        route: { channel: "telegram", target: { to: "telegram:456" } },
      },
    });
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: {
        sourceRunId: "crashed-run",
        admittedSource: recordedRestartSource,
        route,
      },
    });
    if (helper) {
      subagentRuns.set(
        "read-helper",
        createSubagentRunRecord({
          runId: "read-helper",
          childSessionKey: "agent:main:subagent:read-helper",
          childAgentId: "main",
          requesterSessionKey: target.sessionKey,
          requesterAgentId: "main",
          requesterOrigin: helper,
          endedAt: 105,
          outcome: { status: "ok" },
          delivery: { status: "delivered", readByRunId: "crashed-run" },
        }),
      );
    }
    const { resume } = spyOnResumeSources("crashed-route-resume");
    const warn = vi.fn();
    try {
      const context = createContext([], () => cfg);
      context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
      await resumeMarkedSessions({
        context,
        signal: new AbortController().signal,
        log: { warn },
      });
      expect(resume, JSON.stringify(warn.mock.calls)).toHaveBeenCalledOnce();
      const options = resume.mock.calls[0]![1];
      expect(options.expectedTarget?.deliveryContext).toMatchObject({ to: "telegram:456" });
      expect({
        deliver: options.deliver,
        restartReplyToId: options.restartReplyToId,
        deliveryContext: options.deliveryContext,
      }).toEqual(expected);
    } finally {
      resume.mockRestore();
      subagentRuns.delete("read-helper");
    }
  }),
);

it.each([
  { chat: "group", visibleReplies: "message_tool", shown: false },
  { chat: "group", visibleReplies: "automatic", shown: true },
  { chat: "direct", visibleReplies: "message_tool", shown: true },
] as const)(
  "shows the resumed note in a $chat chat when group replies are $visibleReplies: $shown",
  ({ chat, visibleReplies, shown }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { ...restartConfig(), messages: { groupChat: { visibleReplies } } };
      setRuntimeConfigSnapshot(cfg);
      const group = chat === "group";
      const target = {
        agentId: "main",
        sessionKey: group ? "agent:main:discord:channel:123" : "agent:main:main",
      };
      const route = { channel: "discord", to: group ? "channel:123" : "user:111" };
      const entry = {
        sessionId: "resume-progress",
        updatedAt: 110,
        startedAt: 110,
        lifecycleRunId: "crashed-run",
        chatType: group ? ("channel" as const) : ("direct" as const),
      };
      replaceSessionEntrySync(target, entry);
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        resumeAfterRestart: {
          sourceRunId: "crashed-run",
          admittedSource: recordedRestartSource,
          route: { ...route, accountId: "default" },
        },
      });
      const { resume } = spyOnResumeSources("resume-progress");
      const startTyping = vi.fn();
      const warn = vi.fn();
      try {
        const context = createContext([], () => cfg);
        Object.assign(context, { lifecycleRuntime: { sendNotice: vi.fn(), startTyping } });
        context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
        await resumeMarkedSessions({
          context,
          signal: new AbortController().signal,
          log: { warn },
        });
        expect(resume, JSON.stringify(warn.mock.calls)).toHaveBeenCalledOnce();
        const progress = resume.mock.calls[0]![1].restartProgress;
        expect(Boolean(progress?.sendNotice)).toBe(shown);
        expect(progress?.startTyping).toBe(startTyping);
      } finally {
        resume.mockRestore();
      }
    }),
);

it.each([
  ["interrupted", "independent"],
  ["earlier", "independent"],
  ["interrupted", "handed-over"],
  ["interrupted", "taken-back"],
] as const)(
  "resumes a crashed session beside the registry row of its %s run (%s)",
  (rowRun, kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const worker = { agentId: "main", sessionKey: "agent:main:dashboard:independent" };
      const runId = "interrupted-follow-up";
      const rowRunId = rowRun === "interrupted" ? runId : "earlier-follow-up";
      const ownSource = { ...recordedRestartSource, permissionCeiling: "read-only" as const };
      replaceSessionEntrySync(worker, {
        sessionId: "independent",
        updatedAt: 110,
        startedAt: 110,
        lifecycleRunId: runId,
        ...(kind === "independent"
          ? {
              createdVia: "spawn" as const,
              createdIndependently: true as const,
              spawnedBy: "agent:main:dashboard:creator",
            }
          : kind === "handed-over"
            ? {
                $sidebarParentKey: "agent:main:dashboard:creator",
                $reportsToParent: "agent:main:dashboard:creator",
              }
            : {}),
      });
      if (rowRun === "earlier") {
        replaceSessionEntrySync(worker, {
          ...loadExactSessionEntry(worker)!.entry,
          resumeAfterRestart: { sourceRunId: runId, admittedSource: ownSource },
        });
      }
      subagentRuns.set(
        rowRunId,
        createSubagentRunRecord({
          runId: rowRunId,
          childSessionKey: worker.sessionKey,
          childAgentId: "main",
          childSessionIdentity: { sessionId: "independent" },
          requesterSessionKey: "agent:main:dashboard:creator",
          ...(kind === "independent" ? {} : { controllerSessionKey: worker.sessionKey }),
          requesterAgentId: "main",
          requesterOperatorSource: recordedRestartSource,
        }),
      );
      if (kind !== "independent") {
        subagentRuns.set(
          "waiting-follow-up",
          createSubagentRunRecord({
            runId: "waiting-follow-up",
            createdAt: Date.now() + 1_000,
            childSessionKey: worker.sessionKey,
            childAgentId: "main",
            childSessionIdentity: { sessionId: "independent" },
            requesterSessionKey: "agent:main:dashboard:creator",
            requesterAgentId: "main",
          }),
        );
      }
      const { resume, resumedSources } = spyOnResumeSources("older-registry-resume");
      const warn = vi.fn();
      try {
        const context = createContext([], () => cfg);
        context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
        await resumeMarkedSessions({
          context,
          signal: new AbortController().signal,
          log: { warn },
        });
        expect(resume, JSON.stringify(warn.mock.calls)).toHaveBeenCalledOnce();
        expect(resumedSources).toEqual([recordedRestartSource]);
        expect(
          readSessionEventTargetPermissionCeiling(resume.mock.calls[0]![1].expectedTarget!),
        ).toBe(rowRun === "earlier" ? "read-only" : undefined);

        const [text, options] = resume.mock.calls[0]!;
        const ctx = buildSessionEventContext({
          cfg,
          ...worker,
          text,
          options,
          occurrenceId: "restart-continuation",
          target: options.expectedTarget!,
          assertCurrent() {},
        });
        const followupRun = createTestFollowupRun({
          ...worker,
          config: cfg,
          sessionId: "independent",
          inputProvenance: ctx.InputProvenance,
        });
        await prepareReplySubagentContinuation(
          {
            followupRun,
            sessionCtx: ctx,
            sessionKey: worker.sessionKey,
            getActiveSessionEntry: () => loadExactSessionEntry(worker)?.entry,
          },
          "resumed-run",
          cfg,
          prepareAgentRunAdmission({
            cfg,
            operationalRunInstance: createOperationalRunInstanceRef("resumed-run"),
            facts: {
              runId: "resumed-run",
              agentId: "main",
              ingress: { kind: "system", boundary: "test", state: "present" },
            },
          }),
        );
        const creatorRuns = [...subagentRuns.values()].filter(
          (run) => run.childSessionKey === worker.sessionKey && run.runId !== "waiting-follow-up",
        );
        expect(creatorRuns).toMatchObject([
          {
            runId: rowRun === "interrupted" ? "resumed-run" : rowRunId,
            requesterSessionKey: "agent:main:dashboard:creator",
          },
        ]);
      } finally {
        resume.mockRestore();
        subagentRuns.delete(rowRunId);
        subagentRuns.delete("waiting-follow-up");
        subagentRuns.delete("resumed-run");
      }
    }),
);

it("keeps the result owner of an interrupted task and of each message waiting behind it", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const worker = { agentId: "main", sessionKey: "agent:main:dashboard:handed-over" };
    const supervisor = "agent:main:dashboard:supervisor";
    replaceSessionEntrySync(worker, {
      sessionId: "handed-over",
      updatedAt: 110,
      $sidebarParentKey: supervisor,
      $reportsToParent: supervisor,
    });
    const waiting = ["working", "send-first", "send-second"];
    for (const [index, runId] of waiting.entries()) {
      subagentRuns.set(
        runId,
        createSubagentRunRecord({
          runId,
          createdAt: 100 + index,
          childSessionKey: worker.sessionKey,
          childAgentId: "main",
          childSessionIdentity: { sessionId: "handed-over" },
          controllerSessionKey: worker.sessionKey,
          requesterSessionKey: supervisor,
          requesterTurnRunId: `turn-${runId}`,
          requesterAgentId: "main",
          requesterOperatorSource: recordedRestartSource,
        }),
      );
    }
    const resume = async (interrupted: string, runId: string, sourceTool = "sessions_send") => {
      const inputProvenance = {
        kind: sourceTool === "restart" ? ("internal_system" as const) : ("inter_session" as const),
        sourceTool,
        sourceSessionKey: supervisor,
        runId: interrupted,
      };
      await prepareReplySubagentContinuation(
        {
          followupRun: createTestFollowupRun({
            ...worker,
            config: cfg,
            sessionId: "handed-over",
            inputProvenance,
          }),
          sessionCtx: {
            MessageSid: `${interrupted}:readmission-1`,
            InputProvenance: inputProvenance,
          },
          sessionKey: worker.sessionKey,
          getActiveSessionEntry: () => loadExactSessionEntry(worker)?.entry,
        },
        runId,
        cfg,
        prepareAgentRunAdmission({
          cfg,
          operationalRunInstance: createOperationalRunInstanceRef(runId),
          facts: {
            runId,
            agentId: "main",
            ingress: { kind: "system", boundary: "test", state: "present" },
          },
        }),
      );
    };
    const owners = () =>
      [...subagentRuns.values()]
        .filter((run) => run.childSessionKey === worker.sessionKey)
        .map((run) => `${run.requesterTurnRunId}: ${run.runId}`)
        .toSorted();
    try {
      await resume("unknown", "rerun-unknown");
      await resume("working", "rerun-working", "restart");
      expect(owners()).toEqual([
        "turn-send-first: send-first",
        "turn-send-second: send-second",
        "turn-working: rerun-working",
      ]);
      await resume("send-first", "rerun-first");
      await resume("send-second", "rerun-second");
      expect(owners()).toEqual([
        "turn-send-first: rerun-first",
        "turn-send-second: rerun-second",
        "turn-working: rerun-working",
      ]);
    } finally {
      for (const runId of [...waiting, "rerun-working", "rerun-first", "rerun-second"]) {
        subagentRuns.delete(runId);
      }
    }
  }));

const answered = {
  originatingChannel: "slack",
  originatingReplyToMode: "first",
  messageId: "1.1",
  recoveryRoute: { channel: "slack", to: "channel:D1", accountId: "default" },
} as const;

it.each([
  { kind: "gateway", chat: "web chat", source: {} },
  { kind: "channel-owner", chat: "web chat", source: {} },
  { kind: "channel-owner", chat: "a first-reply thread", source: answered, replyToId: "1.1" },
  {
    kind: "channel-owner",
    chat: "a message quoting an older one",
    source: { ...answered, originatingReplyToId: "0.9" },
  },
  {
    kind: "channel-owner",
    chat: "a channel without reply threads",
    source: { ...answered, originatingReplyToMode: "off" },
  },
  {
    kind: "channel-owner",
    chat: "batched Discord messages",
    source: {
      ...answered,
      originatingChannel: "discord",
      originatingReplyToMode: "batched",
      originatingReplyThreading: { implicitCurrentMessage: "allow" },
      recoveryRoute: { channel: "discord", to: "user:1", accountId: "default" },
    },
    run: { messageProvider: "discord", inputProvenance: { kind: "external_user" } },
  },
  {
    kind: "channel-owner",
    chat: "a turn that already resumed once",
    source: { ...answered, messageId: "synthetic-event" },
    requester: { replyToId: "1.1" },
    replyToId: "1.1",
  },
  {
    kind: "channel-owner",
    chat: "a resumed turn without a saved reply target",
    source: { ...answered, messageId: "synthetic-event" },
    requester: {},
  },
] as const)(
  "saves a $kind sender's access and reply target when an approved opening message from $chat is committed by its recorder",
  ({ kind, source, replyToId, requester, run }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "policy-gate",
        hookName: "before_agent_run",
        handler: async () => ({ outcome: "pass" }),
        source: "test",
      });
      initializeGlobalHookRunner(registry);
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:opening",
        sessionId: "opening",
        storePath: resolveDefaultSessionStorePath("main"),
      };
      const operatorAuthority =
        kind === "gateway"
          ? (await recoveryFixture(stateDir, ensureGatewayOwnerProfile(null).id, { config: cfg }))
              .sourceAuthority
          : createTestOperatorAuthority({
              profileId: "gateway-owner",
              scopes: ["operator.admin"],
              channelOwner: { channelId: "telegram", accountId: "default", senderId: "owner" },
            });
      const entry = {
        sessionId: target.sessionId,
        updatedAt: Date.now(),
        createdVia: "spawn" as const,
        createdIndependently: true as const,
      };
      replaceSessionEntrySync(target, entry);
      const runId = "opening-run";
      const recorder = createUserTurnTranscriptRecorder({
        input: {
          text: "Do the work",
          idempotencyKey: `${runId}:user`,
          provenance: { kind: "inter_session", sourceTool: "sessions_create" },
        },
        target: { ...target, sessionEntry: entry },
      });
      await recorder.stageApproved!({
        runId,
        assertCurrent() {},
        recoverySource: captureQueuedOperatorRecoverySource(operatorAuthority),
      });
      await using actor = createReplyActorFixture({
        ...target,
        getSessionId: () => target.sessionId,
      });
      const { operation } = await actor.bind();
      const rpc = registerChatAbortController({
        ...target,
        runId,
        kind: "chat-send",
        timeoutMs: 30_000,
        target: captureSessionTarget({
          ...target,
          storeScope: target.storePath,
          physicalStorePath: target.storePath,
          incarnation: target.sessionId,
        }),
      });
      try {
        const followupRun = createTestFollowupRun({
          ...target,
          config: cfg,
          inputProvenance: { kind: "inter_session", sourceTool: "sessions_create" },
        });
        followupRun.controllerInput = rpc.entry!.input;
        followupRun.operatorAuthority = operatorAuthority;
        followupRun.originatingChannel = "webchat";
        followupRun.toolsAllow = ["read"];
        Object.assign(followupRun, source);
        Object.assign(followupRun.run, run);
        if (requester) {
          Object.assign(followupRun.run, {
            inputProvenance: { kind: "internal_system", sourceTool: "restart" },
            internalEventExecution: { restartRequester: requester },
          });
        }
        await createReplyInputAdmission({
          ...target,
          followupRun,
          replyOperation: operation,
          runId,
          setEntry() {},
        }).admitUserTurn(recorder);
        expect(recorder.hasPersisted()).toBe(false);
        await recorder.persistApproved();
        expect(loadExactSessionEntry(target)?.entry).toMatchObject({
          lifecycleRunId: runId,
          resumeAfterRestart: {
            sourceRunId: runId,
            admittedSource: { kind },
            sourcePolicy: { toolsAllow: ["read"] },
          },
        });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart?.route).toEqual(
          "recoveryRoute" in source ? { ...source.recoveryRoute, replyToId } : undefined,
        );
      } finally {
        rpc.cleanup();
        resetGlobalHookRunner();
      }
    }),
);

it("recovers an interrupted run after one transient discovery worker exit", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:restart-after-worker-exit",
      sessionId: "restart-after-worker-exit",
    };
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: {},
    });
    using _ = vi
      .spyOn(entryReads, "readSessionEntrySummariesInWorker")
      .mockRejectedValueOnce(
        new WorkerTaskError("synthetic transcript worker exit", "unavailable"),
      );
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    const report = await readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]);
    expect(report.ok && report.value?.content).toContain(
      "The original requester's sign-in was not saved",
    );
    expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
  }));

it("processes saved restart markers after the full inventory read queue drains", async (test) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:restart-after-inventory-overload",
      sessionId: "restart-after-inventory-overload",
    };
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: {},
    });
    const release = createDeferredCore();
    const refused = createDeferredCore<WorkerTaskError>();
    const pool = sessionStoreLane.pool;
    const blockers = Array.from({ length: 128 }, () =>
      pool.run(
        async () => {
          await release.promise;
          throw new Error("Synthetic capacity holder released");
        },
        { inputBytes: 1, timeoutMs: 60_000 },
      ),
    );
    const holders = Promise.allSettled(blockers);
    const realRun = pool.run.bind(pool);
    using _ = vi.spyOn(pool, "run").mockImplementation((input, options) =>
      realRun(input, options).catch((error: unknown) => {
        if (
          options.diagnosticOperation === "session-target-inventory" &&
          error instanceof WorkerTaskError &&
          error.code === "overloaded"
        ) {
          refused.resolve(error);
        }
        throw error;
      }),
    );
    const recovery = resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    const outcome = Promise.allSettled([recovery]);
    try {
      const error = await withinTest(
        Promise.race([
          refused.promise,
          recovery.then(() => {
            throw new Error("Restart recovery did not encounter the full inventory queue");
          }),
        ]),
        test.signal,
      );
      expect(error.message).toContain("pendingTasks=128 maxPendingTasks=128");
      expect(error.capacityAvailable).toBeInstanceOf(Promise);
      expect(pool.getSnapshot().pendingTasks).toBe(128);
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({});
      release.resolve();
      await withinTest(recovery, test.signal);
      const report = await readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]);
      expect(report.ok && report.value?.content).toContain(
        "The original requester's sign-in was not saved",
      );
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
      await holders;
      expect(pool.getSnapshot().pendingTasks).toBe(0);
    } finally {
      release.resolve();
      await holders;
      await outcome;
    }
  }));

it.for(["current-writer", undefined] as const)(
  "logs the interrupted writer (%s), not a historical run, with the refusal notice",
  (runId) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const target = {
        agentId: "main",
        sessionKey: "agent:main:unavailable-source",
        sessionId: "unavailable-source",
      };
      replaceSessionEntrySync(target, {
        sessionId: "unavailable-source",
        updatedAt: 1,
      });
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        activeWriterRunId: runId,
        lastRunId: "historical-run",
        resumeAfterRestart: {
          operatorSource: { kind: "unavailable", reason: "no-auth-method" },
        },
      });
      const warn = vi.fn();
      await resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal: new AbortController().signal,
        log: { warn },
      });
      const refusal =
        "OperatorRefusalError: OpenClaw did not run your saved work. The original requester's sign-in was not saved, so its permissions cannot be checked. Send a new message to start the task with your current permissions.";
      expect(warn).toHaveBeenCalledWith(
        `Skipped restart resume for ${target.sessionKey}: ${refusal} ${JSON.stringify({
          sessionId: "unavailable-source",
          runId,
          admissionStage: "principal",
          operatorRecoveryUnavailableReason: "no-auth-method",
        })}`,
      );
      const report = await readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]);
      expect(report).toMatchObject({
        ok: true,
        value: {
          content:
            "Before retrying, check whether earlier actions took effect or any workers are still running. " +
            "OpenClaw did not resume this run after the Gateway restarted. The original requester's sign-in was not saved, so its permissions cannot be checked. Send a new message to start the task with your current permissions.",
          details: { error: refusal },
        },
      });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    }),
);

it.each([
  "matching",
  "different run",
  "different incarnation",
  "different writer",
  "successor",
  "explicitly unavailable",
  "shell source",
])("selects the original subagent requester for an incomplete restart marker (%s)", (custody) => {
  const runId = "interrupted-child";
  const sessionId = "child-session";
  const lifecycleRevision = "child-generation";
  const marker = {
    sourceRunId: runId,
    ...(custody === "explicitly unavailable" && {
      operatorSource: { kind: "unavailable", reason: "no-source" } as const,
    }),
  };
  const retained = createSubagentRunRecord({
    runId: custody === "different run" ? "older-child" : runId,
    taskRunId: custody === "successor" ? "original-task" : runId,
    childSessionIdentity: {
      sessionId,
      lifecycleRevision: custody === "different incarnation" ? "previous" : lifecycleRevision,
    },
    requesterOperatorSource: recordedRestartSource,
  });

  expect(
    resolveStartupRestartMarker(
      {
        sessionId,
        lifecycleRevision,
        updatedAt: 1,
        status: "killed",
        lastRunId: runId,
        ...(custody === "different writer" && { activeWriterRunId: "later-writer" }),
        ...(custody === "shell source" && {
          pendingShellCalls: {
            runId,
            calls: [{ key: "shell-call", callId: "shell-call" }],
            notice: {
              channel: "test",
              to: "test-destination",
              operatorSource: { kind: "unavailable", reason: "no-source" },
            },
          },
        }),
        resumeAfterRestart: marker,
      },
      true,
      { retained, parked: undefined, skip: "subagent", windows: undefined },
    ).marker,
  ).toEqual(custody === "matching" ? { ...marker, operatorSource: recordedRestartSource } : marker);
});

it("resumes a helper whose task no turn had read before the crash", () => {
  const child = { sessionId: "queued-child", lifecycleRevision: "queued-generation" };
  const retained = createSubagentRunRecord({
    runId: "queued-run",
    createdAt: 150,
    childSessionIdentity: child,
    requesterOperatorSource: recordedRestartSource,
  });
  const resolve = (hasUnreadInput: boolean) =>
    resolveStartupRestartMarker({ ...child, updatedAt: 1 }, true, {
      retained,
      hasUnreadInput,
      parked: undefined,
      skip: "subagent",
      windows: [{ startedAt: 100, endedAt: 200 }],
    }).marker;
  expect(resolve(true)).toMatchObject({
    sourceRunId: "queued-run",
    operatorSource: recordedRestartSource,
  });
  expect(resolve(false)).toBeUndefined();
});

it.each([
  ["its own run", "child", true],
  ["an unnamed run", undefined, true],
  ["another run", "other", false],
])("keeps a helper's tool list for a saved turn of %s", (_label, sourceRunId, limited) => {
  const marker = {
    sourceRunId,
    operatorSource: recordedRestartSource,
    sourcePolicy: { sender: { senderId: "111" }, toolsAllow: ["exec"] },
  };
  const { marker: resolved } = resolveStartupRestartMarker(
    { sessionId: "child-session", updatedAt: 1, status: "killed", resumeAfterRestart: marker },
    true,
    {
      retained: createSubagentRunRecord({ runId: "child", toolsAllow: [] }),
      parked: undefined,
      skip: "subagent",
      windows: undefined,
    },
  );
  expect(resolved).toEqual(
    limited ? { ...marker, sourcePolicy: { sender: { senderId: "111" }, toolsAllow: [] } } : marker,
  );
});

it("records one refusal and ends a yielded run whose requester was not saved", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:subagent:missing-restart-source",
      sessionId: "missing-restart-source",
    };
    const runId = "yielded-run";
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: 120,
      startedAt: 100,
      endedAt: 120,
      lifecycleRunId: runId,
    });
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: { sourceRunId: runId },
    });
    const child = createSubagentRunRecord({
      runId: "stopped-child",
      childSessionKey: "agent:main:subagent:stopped-child",
      requesterSessionKey: target.sessionKey,
      requesterAgentId: target.agentId,
      endedAt: 110,
      endedReason: "subagent-killed",
      requesterTurnRunId: runId,
      requesterTurnYielded: true,
    });
    subagentRuns.set(child.runId, child);
    using enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
    const warn = vi.fn();
    const boot = () =>
      resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal: new AbortController().signal,
        log: { warn },
      });
    try {
      await boot();
      const settled = loadExactSessionEntry(target)?.entry;
      expect(settled?.resumeAfterRestart).toBeUndefined();
      const transcript = await loadSessionTranscriptEvents(target);
      const report = await readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]);
      expect(report.ok && report.value?.content).toContain(
        "The original requester's sign-in was not saved, so its permissions cannot be checked.",
      );
      await boot();
      expect(await loadSessionTranscriptEvents(target)).toEqual(transcript);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(settled).toMatchObject({ status: "killed", lastRunId: runId });
      expect(settled?.lifecycleRunId).toBeUndefined();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      subagentRuns.delete(child.runId);
    }
  }));

it.for(["aborted", "draining"] as const)(
  "retains restart custody while admission is %s by another restart",
  (mode, test) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const target = { agentId: "main", sessionKey: "agent:main:pending-resume" };
      replaceSessionEntrySync(target, {
        sessionId: "pending-resume",
        updatedAt: 110,
        lifecycleRunId: "predecessor",
        startedAt: 110,
      });
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        resumeAfterRestart: { sourceRunId: "predecessor", operatorSource: recordedRestartSource },
      });
      const controller = new AbortController();
      const entered = createDeferredCore();
      const accepted = createDeferredCore<Awaited<SessionEventReceipt["accepted"]>>();
      const enqueue = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation(() => {
          entered.resolve();
          return {
            id: "pending-resume-input",
            accepted: accepted.promise,
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        });
      const recovery = resumeMarkedSessions({
        context: {
          ...createContext([], () => cfg),
          restartResumeWindows: { main: [{ startedAt: 100, endedAt: 200 }] },
        },
        signal: controller.signal,
        log: { warn() {} },
      });
      void recovery.catch(() => {});
      try {
        await withinTest(entered.promise, test.signal);
        const predecessor = { sourceRunId: "predecessor", operatorSource: recordedRestartSource };
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(predecessor);
        if (mode === "aborted") {
          const error = new Error("Another restart interrupted admission");
          controller.abort(error);
          accepted.resolve({ ok: false, error: error.message, cause: error });
          await expect(recovery).rejects.toBe(error);
        } else {
          markGatewayRestartDraining();
          replaceSessionEntrySync(target, {
            ...loadExactSessionEntry(target)!.entry,
            resumeAfterRestart: { operatorSource: recordedRestartSource },
          });
          accepted.resolve({ ok: true });
          await recovery;
        }
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(
          mode === "aborted" ? predecessor : { operatorSource: recordedRestartSource },
        );
        expect(enqueue).toHaveBeenCalledOnce();
      } finally {
        accepted.resolve({ ok: true });
        await Promise.allSettled([recovery]);
        resetGatewayWorkAdmission();
        enqueue.mockRestore();
      }
    }),
);

it.for([true, false])(
  "retains an unmarked interruption until the requester can see it (crash window: %s)",
  (hasWindow) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const target = {
        agentId: "main",
        sessionKey: "agent:main:interrupted",
        sessionId: "session",
      };
      replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 110 });
      await persistGatewaySessionLifecycleEvent({
        sessionKey: target.sessionKey,
        event: {
          runId: "interrupted",
          sessionId: target.sessionId,
          ts: 110,
          data: { phase: "start", startedAt: 110 },
        },
      });
      using notice = vi
        .spyOn(runErrors, "recordGatewaySessionRunFailure")
        .mockRejectedValueOnce(new Error("Synthetic transcript writer failure"));
      using enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
      const resume = () => {
        const context = createContext([], () => cfg);
        if (hasWindow) {
          context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
        }
        return resumeMarkedSessions({
          context,
          signal: new AbortController().signal,
          log: { warn: vi.fn() },
        });
      };
      const readNotice = () =>
        readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]);

      await resume();
      expect(notice).toHaveBeenCalledOnce();
      expect(loadExactSessionEntry(target)?.entry).toMatchObject({
        status: "killed",
        resumeAfterRestart: { sourceRunId: "interrupted" },
      });
      await resume();
      expect(await readNotice()).toMatchObject({
        ok: true,
        value: {
          content: expect.stringContaining("The original requester's sign-in was not saved"),
          details: { runId: "restart-resume:interrupted" },
        },
      });
      await resume();
      expect(notice).toHaveBeenCalledTimes(2);
      expect(enqueue).not.toHaveBeenCalled();
    }),
);

it("records the missing-requester refusal after deferred crash recovery becomes available", async (test) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const target = (name: string) => ({ agentId: "main", sessionKey: `agent:main:${name}` });
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    await beginGatewayBootLifecycle(process.env, 100);
    for (const [name, startedAt] of [
      ["predecessor", 110],
      ["older", 90],
      ["intermediate", 250],
    ] as const) {
      replaceSessionEntrySync(target(name), {
        sessionId: name,
        updatedAt: startedAt,
      });
      await persistGatewaySessionLifecycleEvent({
        sessionKey: target(name).sessionKey,
        event: {
          runId: name,
          sessionId: name,
          ts: startedAt,
          data: { phase: "start", startedAt },
        },
      });
      expect(loadExactSessionEntry(target(name))?.entry.lifecycleRunId).toBe(name);
    }
    const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      accepted: Promise.resolve({ ok: true }),
      id: "restart-input",
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
      cancel: () => false,
    });
    const log = { warn: vi.fn() };
    const recover = async (
      boot: Awaited<ReturnType<typeof beginGatewayBootLifecycle>>,
      mode: "failed" | "retry",
    ) => {
      await withAgentDatabaseStartupAdmission(async (admission) => {
        const context = Object.assign(
          createContext([], () => cfg),
          boot,
        );
        context.agentDatabaseStartup = admission.observation;
        context.resolveGatewayContext = () => context;
        const params = { context, signal: admission.signal, log };
        const opening = createDeferredCore();
        const release = createDeferredCore();
        const refusal = admission.defer({
          env: process.env,
          reason: "Synthetic deferred database preparation",
          inspections: [
            {
              target: { agentId: "main", path: database.path },
              result: Promise.resolve({ incompatible: [], indeterminate: [] }),
            },
          ],
        });
        recordAgentDatabaseAdmissions(refusal, { source: "startup" });
        const owner = admission.adopt();
        let attempts = 0;
        admission.activate({
          isCurrent: () => true,
          preparationReady: Promise.resolve(),
          publishAgent: async () => {},
          openAgent: async () => {
            attempts++;
            if (mode === "failed") {
              throw new Error("Synthetic admission failure");
            }
            if (attempts === 1) {
              throw new WorkerTaskError("worker task capacity reached", "overloaded");
            }
            opening.resolve();
            await release.promise;
          },
          migrateAgent: async ({ assertCurrent }) => ({
            recoverInputs: await prepareAgentRestartRecovery({
              ...params,
              agentId: "main",
              env: process.env,
              assertCurrent,
            }),
          }),
        });
        const preparation = admission.pendingPreparation;
        let startup: Promise<void> | undefined;
        try {
          startup = resumeMarkedSessions(params);
          if (mode === "retry") {
            await withinTest(opening.promise, test.signal);
            expect(resume).not.toHaveBeenCalled();
            expect(readAgentDatabaseAdmissionRefusal("main")?.code).toBe(
              "agent-database-inspection-pending",
            );
            release.resolve();
          }
          await withinTest(Promise.all([startup, preparation]), test.signal);
          await resumeMarkedSessions(params);
          expect(attempts).toBe(mode === "failed" ? 1 : 2);
        } finally {
          release.resolve();
          await owner.stop();
          await Promise.allSettled(startup ? [startup] : []);
        }
      });
    };
    try {
      const failed = await beginGatewayBootLifecycle(process.env, 200);
      expect(failed.id).toBeDefined();
      expect(failed.restartResumeWindow).toEqual({ startedAt: 100, endedAt: 200 });
      await recover(failed, "failed");
      expect(resume).not.toHaveBeenCalled();
      expect(readAgentDatabaseAdmissionRefusal("main")?.code).toBe(
        "agent-database-inspection-failed",
      );
      await completeGatewayBootLifecycle(failed.id, { outcome: "clean_stop" }, process.env, 300);
      const recovered = await beginGatewayBootLifecycle(process.env, 400);
      expect(recovered.id).toBeDefined();
      expect(recovered.restartResumeWindow).toBeUndefined();
      await recover(recovered, "retry");
      expect(resume).not.toHaveBeenCalled();
      const report = await readLatestSessionTranscriptReport(
        { ...target("predecessor"), sessionId: "predecessor" },
        ["run-failed-before-reply"],
      );
      expect(report.ok && report.value?.content).toContain(
        "The original requester's sign-in was not saved, so its permissions cannot be checked.",
      );
      expect(loadExactSessionEntry(target("predecessor"))?.entry.lifecycleRunId).toBeUndefined();
      for (const name of ["older", "intermediate"]) {
        expect(loadExactSessionEntry(target(name))?.entry).toMatchObject({
          status: "killed",
          lastRunId: name,
        });
      }
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /main.*resume deferred: agent database unavailable|resume deferred: agent database unavailable.*main/u,
        ),
      );
      await completeGatewayBootLifecycle(recovered.id, { outcome: "clean_stop" }, process.env, 500);
      const next = await beginGatewayBootLifecycle(process.env, 600);
      const context = Object.assign(
        createContext([], () => cfg),
        next,
      );
      await resumeMarkedSessions({ context, signal: new AbortController().signal, log });
      expect(resume).not.toHaveBeenCalled();
    } finally {
      resume.mockRestore();
    }
  }));

it.each([
  "shared-main",
  "different-owner",
  "revoked",
  "read-only",
  "own-session",
  "foreign-session",
] as const)(
  "preserves the interrupted channel requester rather than the session principal (%s)",
  (mode) =>
    withAdminIngress(async ({ admins, context, cfg, gateway }) => {
      const person = expectDefined(admins[0], "original requester");
      const other = expectDefined(admins[1], "other administrator");
      const turn = await context(person.identity.senderId);
      const original = createAdmittedRunOperatorAuthority({
        ...expectDefined(
          prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority,
          "authenticated channel requester",
        ),
        scopes:
          mode === "read-only"
            ? ["operator.read"]
            : mode === "own-session" || mode === "foreign-session"
              ? ["operator.sessions.write"]
              : ["operator.read", "operator.write"],
      });
      const target = { agentId: "main", sessionKey: "agent:main:main", sessionId: "shared-main" };
      await replaceSessionEntry(target, {
        sessionId: target.sessionId,
        updatedAt: Date.now(),
        ...(mode === "shared-main"
          ? {}
          : {
              createdActor: {
                type: "human" as const,
                source: "profile" as const,
                id: mode === "own-session" ? person.profile.id : other.profile.id,
              },
            }),
      });
      const otherTurn = await context(other.identity.senderId);
      const otherAuthority = expectDefined(
        prepareInternalGetReplyOptions(undefined, otherTurn)?.operatorAuthority,
        "other participant",
      );
      await withSessionTurn(target, async (operation) => {
        const active = expectDefined(operation, "active shared-main operation");
        await active.bindToolAuthoritySnapshotAsync({
          personalToolOwner: { operatorAuthority: original },
          fingerprint: () => "restart-policy",
          fingerprintAsync: async () => "restart-policy",
          project: () => "restart-policy",
          projectAsync: async () => "restart-policy",
        });
        active.personalToolParticipants?.accept({ operatorAuthority: otherAuthority });
        await persistRunningSessionsForRestart({ cfg });
      });
      expect((await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart).toBeDefined();
      if (mode === "revoked") {
        setUserProfileRole(person.profile.id, "reader");
      }
      const resumed: Array<{ profileId?: string; scopes?: readonly string[]; sender?: string }> =
        [];
      const enqueue = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation((text, options) => {
          const authority =
            options.expectedTarget &&
            readSessionEventTargetOperatorAuthority(options.expectedTarget);
          const ctx = buildSessionEventContext({
            cfg,
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            text,
            options,
            occurrenceId: "restored-occurrence",
            deliveryContext: {
              channel: person.identity.channelId,
              to: "channel:maintainers",
              accountId: person.identity.accountId,
            },
            target: expectDefined(options.expectedTarget, "captured restart target"),
            assertCurrent() {},
          });
          resumed.push({
            profileId: authority?.profileId,
            scopes: authority?.scopes,
            sender: ctx.SenderId,
          });
          return {
            id: "restored-input",
            accepted: Promise.resolve({ ok: true }),
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        });
      const warn = vi.fn();
      try {
        gateway.resolveGatewayContext = () => gateway;
        await resumeMarkedSessions({
          context: gateway,
          signal: new AbortController().signal,
          log: { warn },
        });
        if (mode === "revoked" || mode === "read-only" || mode === "foreign-session") {
          expect(resumed).toEqual([]);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipped restart resume"));
          if (mode === "revoked") {
            const report = await readLatestSessionTranscriptReport(target, [
              "run-failed-before-reply",
            ]);
            expect(report.ok && report.value?.content).toContain(
              "OpenClaw did not resume this run after the Gateway restarted.",
            );
          }
        } else {
          expect(resumed, JSON.stringify(warn.mock.calls)).toEqual([
            {
              profileId: person.profile.id,
              scopes:
                mode === "own-session"
                  ? ["operator.sessions.write"]
                  : ["operator.read", "operator.write"],
              sender: person.identity.senderId,
            },
          ]);
          const senderDeny = resolveSenderToolPolicy({
            config: {
              tools: {
                toolsBySender: { [`id:${person.identity.senderId}`]: { deny: ["exec"] } },
              },
            },
            senderId: resumed[0]?.sender,
          });
          expect(senderDeny?.deny).toContain("exec");
        }
      } finally {
        enqueue.mockRestore();
      }
    }),
);

it.each(["current", "revoked", "replaced"] as const)(
  "readmits the interrupted writer only through its original access grant (%s)",
  (state) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const original = { pluginId: "restart-access", grantId: "accepted-original" };
      let acceptNew = true;
      const grant = {
        grantId: original.grantId,
        signal: new AbortController().signal,
        assertCurrent() {},
      };
      const authorize = vi.fn(() => (acceptNew ? grant : undefined));
      const registry = createEmptyPluginRegistry();
      registry.plugins.push(createPluginRecord({ id: original.pluginId }));
      registry.gatewayAccessPolicies.push({
        pluginId: original.pluginId,
        source: "fixture",
        policy: { authorize },
      });
      const previous = captureActivePluginRegistrySnapshot();
      stageActivePluginRegistry(registry, null, "default");
      try {
        const cfg: OpenClawConfig = {
          gateway: gatewayWithRole("writer", {
            scopes: ["operator.read", "operator.write"],
            agents: "*",
            sessions: { others: "write" },
            accessPolicyPlugin: original.pluginId,
          }),
        };
        setRuntimeConfigSnapshot(cfg);
        const person = ensureProfileForEmail("restart-grant@example.test");
        const fixture = await recoveryFixture(stateDir, person.id, {
          config: cfg,
          gatewayAccessGrant: original,
          scopes: ["operator.write"],
        });
        const allowed = state === "current";
        acceptNew = state !== "revoked";
        if (state === "replaced") {
          grant.grantId = "newly-admitted";
        }
        const effect = vi.fn();
        const restart = async (assertCurrent?: () => void) => {
          const restored = expectDefined(
            await prepareSessionSystemTurnAuthority({
              context: fixture.context,
              ...fixture.target,
              assertCurrent,
              operatorSource: { kind: "gateway", snapshot: fixture.snapshot },
            }),
            "restored original requester",
          );
          try {
            expect(restored.authority.scopes).toEqual(["operator.write"]);
            effect();
          } finally {
            restored.release();
          }
        };
        if (allowed) {
          authorize.mockImplementationOnce(() => {
            queueMicrotask(fixture.retire);
            return grant;
          });
          await expect(restart(fixture.assertCurrent)).rejects.toThrow("Recovery claim retired");
          expect(readUserProfileId(person.id)).toBeUndefined();
          await restart();
        } else {
          await expect(restart()).rejects.toThrow();
        }
        expect(effect).toHaveBeenCalledTimes(allowed ? 1 : 0);
      } finally {
        restoreActivePluginRegistrySnapshot(previous);
      }
    }),
);

it("recovers a current owner certificate independently of the linked profile's reader role", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const cfg: OpenClawConfig = {
      gateway: gatewayWithRole("reader", {
        scopes: ["operator.read"],
        agents: "*",
        sessions: { others: "view" },
      }),
    };
    setRuntimeConfigSnapshot(cfg);
    const principal = {
      kind: "owner" as const,
      peerKey: `iroh:${"ab".repeat(32)}`,
      authority: { clawId: "claw", rootPub: "root", listedSeq: 1, ownerDevice: "owner-device" },
    };
    setOpenClawIdTunnelPrincipalLookup(() => principal);
    try {
      const person = ensureProfileForEmail("restart-owner@example.test");
      setUserProfileRole(person.id, "reader");
      const fixture = await recoveryFixture(stateDir, person.id, {
        config: cfg,
        scopes: ["operator.read", "operator.write"],
        openclawIdPrincipal: principal,
      });
      const restored = expectDefined(
        await prepareSessionSystemTurnAuthority({
          context: fixture.context,
          ...fixture.target,
          operatorSource: { kind: "gateway", snapshot: fixture.snapshot },
        }),
        "restored owner certificate",
      );
      try {
        expect(restored.authority.scopes).toEqual(["operator.read", "operator.write"]);
        expect(restored.authority.profileId).toBe(person.id);
        expect(restored.authority.rolePolicy).toBeUndefined();
        setUserProfileRole(person.id, null);
        setOpenClawIdTunnelPrincipalLookup(() => undefined);
        await expect(
          prepareSessionSystemTurnAuthority({
            context: fixture.context,
            ...fixture.target,
            operatorSource: { kind: "gateway", snapshot: fixture.snapshot },
          }),
        ).rejects.toThrow();
      } finally {
        restored.release();
      }
    } finally {
      setOpenClawIdTunnelPrincipalLookup(undefined);
    }
  }));

it.for([true, false])(
  "resumes a run from a restricted sender under its saved ceiling (ceiling=%s)",
  (restricted) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const target = { agentId: "main", sessionKey: "agent:main:ceiling-resume" };
      replaceSessionEntrySync(target, {
        sessionId: "ceiling-resume",
        updatedAt: 110,
        lifecycleRunId: "predecessor",
        startedAt: 110,
      });
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        resumeAfterRestart: {
          sourceRunId: "predecessor",
          operatorSource: restricted
            ? { ...recordedRestartSource, permissionCeiling: "workspace" }
            : recordedRestartSource,
        },
      });
      const enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
        id: "ceiling-resume-input",
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
        cancel: () => false,
      });
      try {
        await resumeMarkedSessions({
          context: {
            ...createContext([], () => cfg),
            restartResumeWindows: { main: [{ startedAt: 100, endedAt: 200 }] },
          },
          signal: new AbortController().signal,
          log: { warn() {} },
        });
        expect(enqueue).toHaveBeenCalledOnce();
        const resumed = enqueue.mock.calls[0]![1].expectedTarget!;
        expect(readSessionEventTargetPermissionCeiling(resumed)).toBe(
          restricted ? "workspace" : undefined,
        );
        expect(resumed.toolsAllow).toBeUndefined();
      } finally {
        enqueue.mockRestore();
      }
    }),
);

it.each([
  { label: "delivered", states: ["delivered"] as const, suppresses: true },
  { label: "suppressed", states: ["suppressed"] as const, suppresses: false },
  { label: "unknown", states: ["unknown"] as const, suppresses: true },
  { label: "prepared (not yet queued)", states: ["prepared"] as const, suppresses: false },
  {
    label: "mixed delivered and prepared",
    states: ["delivered", "prepared"] as const,
    suppresses: false,
  },
  {
    label: "mismatched sourceRunId",
    states: ["delivered"] as const,
    sourceRunId: "other-run",
    suppresses: false,
  },
])(
  "suppresses restart resume only when every pending final delivery for the interrupted run left prepared ($label)",
  ({ states, sourceRunId, suppresses }) => {
    const runId = "run-final-dedupe";
    const marker = { sourceRunId: runId };
    const resolved = resolveStartupRestartMarker(
      {
        sessionId: "session-final-dedupe",
        updatedAt: 100,
        status: "killed",
        lastRunId: runId,
        resumeAfterRestart: marker,
        pendingFinalDelivery: {
          kind: "transport-only",
          intentId: "intent-final-dedupe",
          sourceRunId: sourceRunId ?? runId,
          createdAt: 100,
          deliveries: states.map((state, index) => ({ id: `delivery-${index}`, state })),
        },
      },
      true,
      { parked: undefined, skip: undefined, windows: undefined },
    );
    if (suppresses) {
      expect(resolved.marker).toBeUndefined();
      expect(resolved.reason).toBe("reply-completed");
    } else {
      expect(resolved.marker).toEqual(marker);
      expect(resolved.reason).toBeUndefined();
    }
  },
);

it("suppresses orphaned-run resume even when a superseded admitted marker from an earlier run is present", () => {
  const resolved = resolveStartupRestartMarker(
    {
      sessionId: "session-orphaned-dedupe",
      updatedAt: 100,
      lifecycleRunId: "run-orphan-b",
      resumeAfterRestart: {
        sourceRunId: "run-admitted-a",
        admittedSource: { kind: "unavailable", reason: "no-source" },
      },
      pendingFinalDelivery: {
        kind: "transport-only",
        intentId: "intent-orphan-b",
        sourceRunId: "run-orphan-b",
        createdAt: 100,
        deliveries: [{ id: "delivery-0", state: "queued" }],
      },
    },
    true,
    { parked: undefined, skip: undefined, windows: undefined },
  );
  expect(resolved.marker).toBeUndefined();
  expect(resolved.orphanedRun).toBe("run-orphan-b");
  expect(resolved.reason).toBe("reply-completed");
});

it("settles reply-completed runs as done with abortedLastRun=false in the session store", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const activeTarget = {
      agentId: "main",
      sessionKey: "agent:main:reply-completed-active",
      sessionId: "reply-completed-active",
    };
    const killedTarget = {
      agentId: "main",
      sessionKey: "agent:main:reply-completed-killed",
      sessionId: "reply-completed-killed",
    };
    replaceSessionEntrySync(activeTarget, {
      sessionId: activeTarget.sessionId,
      updatedAt: 100,
      startedAt: 100,
      lifecycleRunId: "run-active-done",
      lastRunId: "run-active-done",
      resumeAfterRestart: { sourceRunId: "run-active-done" },
      pendingFinalDelivery: {
        kind: "transport-only",
        intentId: "intent-active-done",
        sourceRunId: "run-active-done",
        createdAt: 100,
        deliveries: [{ id: "delivery-0", state: "delivered" }],
      },
    });
    replaceSessionEntrySync(killedTarget, {
      sessionId: killedTarget.sessionId,
      updatedAt: 100,
      status: "killed",
      abortedLastRun: true,
      lastRunId: "run-killed-done",
      pendingFinalDelivery: {
        kind: "transport-only",
        intentId: "intent-killed-done",
        sourceRunId: "run-killed-done",
        createdAt: 100,
        deliveries: [{ id: "delivery-0", state: "queued" }],
      },
    });
    replaceSessionEntrySync(killedTarget, {
      ...loadExactSessionEntry(killedTarget)!.entry,
      resumeAfterRestart: { sourceRunId: "run-killed-done" },
    });
    using enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    expect(enqueue).not.toHaveBeenCalled();
    const savedActive = loadExactSessionEntry(activeTarget)?.entry;
    expect(savedActive?.resumeAfterRestart).toBeUndefined();
    expect(savedActive?.status).toBe("done");
    expect(savedActive?.abortedLastRun).toBe(false);
    expect(savedActive?.lifecycleRunId).toBeUndefined();
    const savedKilled = loadExactSessionEntry(killedTarget)?.entry;
    expect(savedKilled?.resumeAfterRestart).toBeUndefined();
    expect(savedKilled).toMatchObject({ status: "done", abortedLastRun: false });
  }));
