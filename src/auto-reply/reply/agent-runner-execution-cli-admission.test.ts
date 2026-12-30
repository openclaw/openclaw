import { DatabaseSync } from "node:sqlite";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import { buildCliRunResult } from "../../agents/cli-runner/cli-run-settlement.js";
import { executePreparedCliRun } from "../../agents/cli-runner/execute.js";
import { buildCliMcpGrantContext } from "../../agents/cli-runner/mcp-grant-context.js";
import { admitCliRunParams } from "../../agents/cli-runner/run-admission.js";
import { prepareCliRunTerminalReply } from "../../agents/cli-runner/terminal-reply.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import { LEGACY_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import {
  installSessionPlacementAdmissionProvider,
  type SessionPlacementAdmissionProvider,
} from "../../agents/session-placement-admission.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolveSqliteScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  getRawExecuteAgentTurnForTest,
  createFollowupRun,
  expectMockCallArgFields,
  runInitialFallbackAttempt,
  fallbackAttemptOptions,
  createMinimalRunAgentTurnParams,
  makeTestSessionStorePath,
} from "./agent-runner-execution.test-support.js";
import type { FallbackRunnerParams } from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();
const CLI = { provider: "claude-cli", model: "claude-sonnet-4-6" } as const;

function boundReply<T extends { sessionId: string }>(binding: T) {
  return {
    payloads: [{ text: "done" }],
    meta: { agentMeta: { sessionId: binding.sessionId, cliSessionBinding: binding } },
  };
}

function cliResult(text: string, sessionId: string, bindingFlushOk: boolean) {
  const context = buildPreparedCliRunContext();
  const output = { text };
  return buildCliRunResult({
    context,
    output,
    preparedReply: prepareCliRunTerminalReply(context, output),
    effectiveCliSessionId: sessionId,
    bindingFlushOk,
    usedHistoryPrompt: false,
    userTurnHandled: true,
    sessionBindingDisabled: false,
    preparedContextAgentMeta: {},
  });
}

function createCliFollowupRun() {
  const followupRun = createFollowupRun();
  followupRun.run.provider = "claude-cli";
  followupRun.run.model = "claude-sonnet-4-6";
  state.isCliProviderMock.mockImplementation((provider) => provider === "claude-cli");
  return followupRun;
}

async function sessionFixture(
  sessionKey: string,
  fields: Partial<SessionEntry>,
  storedBindings = fields.cliSessionBindings,
) {
  const storePath = makeTestSessionStorePath();
  const entry: SessionEntry = { sessionId: "session", updatedAt: 1, ...fields };
  const scope = { sessionKey, storePath };
  await replaceSessionEntry(scope, { ...entry, cliSessionBindings: storedBindings });
  const followupRun = createCliFollowupRun();
  return {
    scope,
    entry,
    followupRun,
    readBinding: () => loadSessionEntry(scope)?.cliSessionBindings?.["claude-cli"],
    turn: {
      ...createMinimalRunAgentTurnParams({ followupRun }),
      ...scope,
      activeSessionStore: { [sessionKey]: entry },
      getActiveSessionEntry: () => entry,
    },
  };
}

function useCliFallback() {
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => ({
    result: await runInitialFallbackAttempt(params, CLI.provider, CLI.model),
    ...CLI,
    attempts: [],
  }));
}

function placement(
  executeLocalTurn: SessionPlacementAdmissionProvider["executeLocalTurn"] = async (
    _claim,
    runLocal,
  ) => runLocal(),
): SessionPlacementAdmissionProvider {
  return {
    assertCompactionSuccessorAllowed: rejectUnexpectedCompactionSuccessor,
    executeLocalTurn,
    executeTurn: async (_claim, _params, runLocal) => runLocal(),
  };
}

function rejectUnexpectedCompactionSuccessor(): never {
  throw new Error("Unexpected compaction successor during CLI admission test");
}

it.each([true, false])(
  "retains native context only after provider execution (started=%s)",
  async (providerStarted) => {
    const { turn, followupRun } = await sessionFixture("agent:main:scheduled-context", {
      lifecycleRevision: "current",
    });
    followupRun.run.inputProvenance = { kind: "internal_system", sourceTool: "cron_execution" };
    useCliFallback();
    state.runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "NO_REPLY" }],
      meta: {
        providerStarted,
        agentMeta: {
          sessionId: "native-id-is-not-the-host-writer",
          ...(providerStarted
            ? {
                usage: { input: 9000, output: 500 },
                lastCallUsage: {
                  input: 100,
                  output: 23,
                  contextUsage: {
                    state: "available" as const,
                    promptTokens: 100,
                    totalTokens: 123,
                  },
                },
              }
            : {}),
        },
      },
    });
    const { outcome } = await (await getRawExecuteAgentTurnForTest())(turn);
    assert(outcome.kind === "settled");
    expect(outcome.sessionWriter?.sessionId).toBe("session");
    expect(outcome.autoCompactionCount).toBe(0);
    expect(outcome.compaction).toEqual(
      providerStarted
        ? {
            count: 0,
            durable: [
              {
                kind: "durable",
                count: 0,
                target: outcome.sessionWriter,
                currentContextSnapshot: { tokens: 123 },
              },
            ],
          }
        : undefined,
    );
  },
);

it("counts the native compactions a CLI turn completed toward the session", async () => {
  const { turn } = await sessionFixture("agent:main:native-compactions", {
    lifecycleRevision: "current",
  });
  useCliFallback();
  const context = buildPreparedCliRunContext();
  const output = {
    text: "done",
    nativeCompaction: {
      compactionCount: 2,
      compactionTokensBefore: 69_162,
      compactionTokensAfter: 7_617,
    },
  };
  state.runCliAgentMock.mockResolvedValueOnce(
    buildCliRunResult({
      context,
      output,
      preparedReply: prepareCliRunTerminalReply(context, output),
      effectiveCliSessionId: "native-session",
      bindingFlushOk: true,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    }),
  );
  const { outcome } = await (await getRawExecuteAgentTurnForTest())(turn);
  assert(outcome.kind === "settled");
  expect(outcome.autoCompactionCount).toBe(2);
  expect(outcome.compaction).toMatchObject({
    count: 2,
    durable: [{ kind: "durable", count: 2, target: outcome.sessionWriter }],
  });
});

it("reads cold CLI fallback metadata while another connection holds a shared-state write transaction", async () => {
  const sessionKey = "agent:main:cli-read-contention";
  const binding = { sessionId: "existing-native-session" };
  const { scope, turn } = await sessionFixture(sessionKey, {
    lifecycleRevision: "current",
    cliSessionBindings: { "claude-cli": binding },
  });
  useCliFallback();
  let holder: DatabaseSync | undefined;
  state.runCliAgentMock.mockImplementationOnce(async () => {
    expect(holder?.isTransaction).toBe(true);
    holder?.exec("ROLLBACK");
    return boundReply(binding);
  });
  const uninstall = installSessionPlacementAdmissionProvider(
    placement(async (_claim, runLocal) => {
      await closeOpenClawAgentDatabaseByPathAsync(
        resolveOpenClawAgentSqlitePath(resolveSqliteScope(scope)),
      );
      holder = new DatabaseSync(resolveOpenClawStateSqlitePath());
      holder.exec("BEGIN IMMEDIATE");
      try {
        {
          using probe = new DatabaseSync(resolveOpenClawStateSqlitePath());
          probe.exec("PRAGMA busy_timeout = 0");
          expect(() => probe.exec("BEGIN IMMEDIATE")).toThrow(/database is locked/iu);
        }
        return await runLocal();
      } finally {
        if (holder?.isTransaction) {
          holder.exec("ROLLBACK");
        }
        holder?.close();
      }
    }),
  );
  onTestFinished(uninstall);
  const result = await executeAgentTurn(turn);
  expect(result).toMatchObject({
    kind: "success",
    runResult: { payloads: [{ text: "done" }] },
  });
  expect(result).not.toHaveProperty("runResult.meta.error");
  expect(state.runCliAgentMock).toHaveBeenCalledOnce();
  expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
    cliSessionId: binding.sessionId,
    cliSessionBinding: binding,
  });
  expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
});

it.each([
  "ordinary",
  "preserved",
  "revised",
  "revision-established",
  "retired-placement",
  "rejected",
  "rejected-clear",
])("settles the %s reply's native binding before releasing placement", async (kind) => {
  const sessionKey = kind === "ordinary" ? "main" : "agent:main:cli-binding-settlement";
  const rejected = kind === "rejected" || kind === "rejected-clear";
  const revisionChanged = kind === "revised" || kind === "revision-established";
  const placementRetired = kind === "retired-placement";
  const binding = { sessionId: "admitted-native-session", authProfileId: "anthropic:cli" };
  const settledBinding = { ...binding, sessionId: "settled-native-session" };
  const { scope, entry, followupRun, turn, readBinding } = await sessionFixture(
    sessionKey,
    kind === "revised" ? { lifecycleRevision: "original" } : {},
    { "claude-cli": binding },
  );
  if (kind === "preserved") {
    followupRun.run.inputProvenance = {
      kind: "inter_session",
      sourceTool: "exec_approval_followup",
    };
  }
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    const first = await runInitialFallbackAttempt(params, CLI.provider, CLI.model);
    if (rejected) {
      expect(first).toMatchObject({ classification: { code: "generic_external_run_failure" } });
      return {
        result: await params.run("openai", "gpt-5.4", fallbackAttemptOptions(params, "format")),
        provider: "openai",
        model: "gpt-5.4",
        attempts: [{ provider: "claude-cli", model: "claude-sonnet-4-6", reason: "format" }],
      };
    }
    return { result: first, ...CLI, attempts: [] };
  });
  const candidateResult = boundReply(settledBinding);
  state.runCliAgentMock.mockResolvedValueOnce(
    rejected
      ? cliResult(
          LEGACY_EXTERNAL_RUN_FAILURE_TEXT,
          settledBinding.sessionId,
          kind !== "rejected-clear",
        )
      : candidateResult,
  );
  state.runEmbeddedAgentMock.mockResolvedValueOnce({
    payloads: [{ text: "fallback done" }],
    meta: {},
  });
  let observedBinding: unknown;
  const uninstall = installSessionPlacementAdmissionProvider(
    placement(async (_claim, runLocal) => {
      if (revisionChanged) {
        entry.lifecycleRevision = "replacement";
        await replaceSessionEntry(scope, {
          ...entry,
          cliSessionBindings: { "claude-cli": binding },
        });
      }
      const execution = runLocal();
      if (placementRetired) {
        uninstall();
      }
      const result = await execution;
      observedBinding = readBinding();
      return result;
    }),
  );
  onTestFinished(uninstall);
  const result = await executeAgentTurn({ ...turn });
  if (revisionChanged || placementRetired) {
    expect(result.kind).toBe("final");
    expect(state.runCliAgentMock).not.toHaveBeenCalled();
    expect(readBinding()).toEqual(binding);
    return;
  }
  expect(result.kind).toBe("success");
  expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
    cliSessionId: binding.sessionId,
    cliSessionBinding: binding,
  });
  expect(observedBinding).toEqual(
    kind === "rejected-clear"
      ? undefined
      : kind === "preserved" || rejected
        ? binding
        : settledBinding,
  );
});

it.each(["success", "claim-aborted", "successor-aborted"])(
  "honors a forked child's one-shot marker and current owner (%s)",
  async (operation) => {
    const sessionKey = "agent:main:cli-fork-child";
    const parentBinding = {
      sessionId: "parent-native-session",
      resumeCheckpointId: "parent-checkpoint",
      forkNextResume: true as const,
    };
    const controller = new AbortController();
    const abortError = new DOMException("fork cancelled", "AbortError");
    const successorBinding = { sessionId: "child-native-session" };
    const { turn, readBinding } = await sessionFixture(sessionKey, {
      cliSessionBindings: { "claude-cli": parentBinding },
    });
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [
        {
          id: "claude-cli",
          modelProvider: "anthropic",
          pluginId: "anthropic",
          config: { command: "claude", forkArg: "--fork-session" },
        },
      ],
    });
    useCliFallback();
    state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
      expect(params.forkCliSessionOnResume).toBe(true);
      const claim = params.claimCliSessionFork?.();
      if (operation === "claim-aborted") {
        controller.abort(abortError);
        await expect(claim).rejects.toThrow("fork cancelled");
        return { meta: { aborted: true, stopReason: "stop" } };
      }
      expect(await claim).toBe(true);
      expect(readBinding()).toEqual(parentBinding);
      const successor = params.persistCliSessionForkSuccessor?.(successorBinding.sessionId);
      if (operation === "successor-aborted") {
        controller.abort(abortError);
        await expect(successor).rejects.toThrow("fork cancelled");
        return { meta: { aborted: true, stopReason: "stop" } };
      }
      await successor;
      expect(readBinding()).toEqual({
        sessionId: successorBinding.sessionId,
        resumeCheckpointId: parentBinding.resumeCheckpointId,
      });
      return boundReply(successorBinding);
    });
    const uninstall = installSessionPlacementAdmissionProvider(placement());
    onTestFinished(uninstall);
    const result = await executeAgentTurn({
      ...turn,
      opts: { abortSignal: controller.signal },
    });
    expect(state.runCliAgentMock).toHaveBeenCalledTimes(1);
    if (operation !== "success") {
      expect(readBinding()).toEqual(parentBinding);
      return;
    }
    expect(result.kind).toBe("success");
    expect(readBinding()).toMatchObject({ sessionId: successorBinding.sessionId });
    expect(readBinding()?.forkNextResume).toBeUndefined();
  },
);

it.each(["ordinary", "rejected-clear", "room-event"] as const)(
  "retains the %s reply after its continuity write loses ownership",
  async (kind) => {
    const sessionKey = "agent:main:cli-owner-loss";
    const binding = { sessionId: "previous-native-session" };
    const { turn, readBinding } = await sessionFixture(sessionKey, {
      cliSessionBindings: { "claude-cli": binding },
    });
    if (kind === "room-event") {
      turn.followupRun.currentInboundEventKind = "room_event";
    }
    const candidate = cliResult(
      kind === "rejected-clear" ? LEGACY_EXTERNAL_RUN_FAILURE_TEXT : "Captured reply",
      "replacement-native-session",
      kind !== "rejected-clear",
    );
    const provider = placement();
    const uninstall = installSessionPlacementAdmissionProvider(provider);
    let uninstallReplacement: (() => void) | undefined;
    state.runCliAgentMock.mockImplementationOnce(async () => {
      uninstallReplacement = installSessionPlacementAdmissionProvider({ ...provider });
      return candidate;
    });
    state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
      const result = await runInitialFallbackAttempt(params, CLI.provider, CLI.model);
      expect(result).toMatchObject({
        classification: null,
        result: {
          payloads: expect.arrayContaining(candidate.payloads ?? []),
          meta: {
            replayInvalid: true,
            error: {
              message: expect.stringContaining("CLI session continuity could not be saved"),
              fallbackSafe: false,
            },
          },
        },
      });
      return { result, ...CLI, attempts: [] };
    });
    onTestFinished(() => {
      uninstallReplacement?.();
      uninstall();
    });
    await executeAgentTurn(turn);
    expect(state.runCliAgentMock).toHaveBeenCalledOnce();
    expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(readBinding()).toEqual(binding);
  },
);

it("keeps the selected memory sources when handing a turn to the CLI", async () => {
  const { turn, followupRun } = await sessionFixture("agent:main:memory-import", {});
  const selection = { kind: "memory", sources: ["memory-md"] };
  followupRun.run.toolBindings = { knowledge_scribe: selection };
  useCliFallback();
  state.runCliAgentMock.mockResolvedValueOnce({
    payloads: [{ text: "Scribe status: done" }],
    meta: {},
  });
  await executeAgentTurn(turn);
  expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
    toolBindings: { knowledge_scribe: selection },
  });
});

it.each([true, false])(
  "uses the admitted owner restriction (%s) rather than stale destination permissions for CLI and MCP",
  async (restricted) => {
    useCliFallback();
    const followupRun = createCliFollowupRun();
    followupRun.run.scheduledAutomation = {
      ...TEST_SCHEDULED_TURN,
      ...(restricted ? { ownerReadOnly: true as const } : {}),
      admissionSource: "requester-schedule",
      job: makeCronJob({ sessionTarget: "session:daily", wakeMode: "now" }),
    };
    followupRun.run.permissionMode = "read-only";
    const entry: SessionEntry = { sessionId: "session", updatedAt: 1, permissionMode: "workspace" };
    state.runCliAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
    const result = await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun }),
      getActiveSessionEntry: () => entry,
    });
    expect(result.kind).toBe("success");
    const run = state.runCliAgentMock.mock.calls[0]?.[0];
    assert(run);
    expect(run.sessionEntry?.permissionMode).toBe(restricted ? "read-only" : "workspace");
    expect(run.execOverrides?.mode).toBe(restricted ? "deny" : undefined);
    expect(
      buildCliMcpGrantContext({
        run,
        config: run.config ?? {},
        requireExplicitMessageTarget: true,
        agentId: "main",
        modelProvider: "anthropic",
        modelId: CLI.model,
      }).execSession?.permissionMode,
    ).toBe(restricted ? "read-only" : "workspace");
    expect(entry.permissionMode).toBe("workspace");
  },
);

it("carries the admitted session permission and placement into the CLI grant", async () => {
  useCliFallback();
  let sessionEntry: SessionEntry = {
    sessionId: "session",
    updatedAt: 1,
    permissionMode: "guarded",
    sessionRoot: "/workspace/old",
    execHost: "gateway",
    cliSessionBindings: {
      "claude-cli": { sessionId: "old-native-session", forceReuse: true },
    },
  };
  const admittedSessionEntry: SessionEntry = {
    sessionId: "session",
    updatedAt: 2,
    permissionMode: "read-only",
    sessionRoot: "/workspace/project",
    execHost: "node",
    execNode: "node-a",
    execCwd: "/workspace/project/task",
    cliSessionBindings: {
      "claude-cli": { sessionId: "new-native-session", forceReuse: true },
    },
  };
  Object.freeze(admittedSessionEntry);
  state.runCliAgentMock.mockImplementationOnce(async (run: RunCliAgentParams) => {
    const candidateEntry: InternalSessionEntry | undefined = run.sessionEntry;
    assert(candidateEntry, "Missing admitted CLI entry");
    candidateEntry.activeWriterRunId = "cli-writer";
    expect(run).toMatchObject({
      sessionEntry: { ...admittedSessionEntry, activeWriterRunId: "cli-writer" },
      cliSessionId: "new-native-session",
      cliSessionBinding: { sessionId: "new-native-session", forceReuse: true },
    });
    expect(admittedSessionEntry).not.toHaveProperty("activeWriterRunId");
    const observedCliSessionId = run.cliSessionBinding?.sessionId ?? run.cliSessionId;
    assert(observedCliSessionId === "new-native-session");
    expect(
      buildCliMcpGrantContext({
        run,
        config: run.config ?? {},
        requireExplicitMessageTarget: false,
        agentId: "main",
        modelProvider: "anthropic",
        modelId: "claude-sonnet-4-6",
      }).execSession,
    ).toMatchObject({ permissionMode: "read-only", execHost: "node", execNode: "node-a" });

    const nodeInvoke = vi.fn<typeof nodeRuntime.invokeNodeClaudeCliRun>(async (request) => {
      expect(request.nodeId).toBe("node-a");
      expect(request.argv).toContain("new-native-session");
      expect(request.argv).not.toContain("old-native-session");
      return {
        ok: true,
        payloadJSON: JSON.stringify({ exitCode: 0, stderrTail: "", truncated: false }),
      };
    });
    const backend = {
      command: "claude",
      args: ["-p"],
      resumeArgs: ["--resume", "{sessionId}"],
      output: "text" as const,
      input: "stdin" as const,
      serialize: true,
    };
    const prepared = buildPreparedCliRunContext({
      provider: "claude-cli",
      model: run.model,
      runId: run.runId,
      workspaceDir: run.workspaceDir,
      config: run.config,
      sessionEntry: run.sessionEntry,
      backend,
    });
    prepared.params = { ...(await admitCliRunParams(run, "main")), skillsSnapshot: undefined };
    prepared.cwd = run.cwd;
    prepared.reusableCliSession = { mode: "reuse", sessionId: observedCliSessionId };
    const nodeInvokeSpy = vi
      .spyOn(nodeRuntime, "invokeNodeClaudeCliRun")
      .mockImplementation(nodeInvoke);
    try {
      await executePreparedCliRun(prepared, observedCliSessionId);
    } finally {
      nodeInvokeSpy.mockRestore();
    }
    expect(nodeInvoke).toHaveBeenCalledOnce();
    return { payloads: [{ text: "done" }], meta: {} };
  });
  const followupRun = createCliFollowupRun();
  state.isCliProviderMock.mockReturnValue(true);
  const restoreAdmission = installSessionPlacementAdmissionProvider(
    placement(async (_claim, runLocal) => {
      sessionEntry = admittedSessionEntry;
      return await runLocal();
    }),
  );

  onTestFinished(restoreAdmission);
  const result = await executeAgentTurn({
    ...createMinimalRunAgentTurnParams({ followupRun }),
    getActiveSessionEntry: () => sessionEntry,
  });

  expect(state.runCliAgentMock).toHaveBeenCalledOnce();
  await state.runCliAgentMock.mock.results[0]?.value;
  expect(result.kind).toBe("success");
});

it("refuses a participating CLI fallback before launching its backend", async () => {
  const { turn, followupRun } = await sessionFixture("agent:main:participant-cli", {});
  followupRun.operatorAuthority = createTestOperatorAuthority({
    canonicalIdentity: null,
    profileId: "guest",
    scopes: [],
    participationCeiling: {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:participant-cli",
      tools: ["read"],
      permission: "workspace",
      source: {
        agentId: "main",
        sessionId: "test",
        lifecycleRevision: null,
        creatorProfileId: "creator",
        root: "/synthetic",
      },
    },
  });
  useCliFallback();
  expect(await executeAgentTurn(turn)).toMatchObject({
    kind: "final",
    payload: { text: expect.stringContaining("Participating inputs require the OpenClaw runtime") },
  });
  expect(state.runCliAgentMock).not.toHaveBeenCalled();
});

it("refuses a CLI fallback after an audio primary fails rather than submitting only the typed question", async () => {
  const followupRun = createFollowupRun({ provider: "openai", model: "audio-fixture" });
  followupRun.media = [
    { url: "media://inbound/recording.wav", contentType: "audio/wav", nativeAudio: true },
  ];
  const question = "What is making this sound?";
  const turn = createMinimalRunAgentTurnParams({ followupRun });
  turn.commandBody = question;
  state.isCliProviderMock.mockImplementation((provider) => provider === CLI.provider);
  state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("429 rate limit"));
  state.runCliAgentMock.mockResolvedValueOnce({ payloads: [{ text: "text only" }], meta: {} });
  let triedFallback = false;
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    await expect(runInitialFallbackAttempt(params, "openai", "audio-fixture")).rejects.toThrow(
      /429 rate limit/,
    );
    triedFallback = true;
    return {
      result: await params.run(
        CLI.provider,
        CLI.model,
        fallbackAttemptOptions(params, "rate_limit"),
      ),
      ...CLI,
      attempts: [{ provider: "openai", model: "audio-fixture", reason: "rate_limit" }],
    };
  });
  const result = await executeAgentTurn(turn);
  expect(triedFallback).toBe(true);
  expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  expect(state.runCliAgentMock).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    kind: "final",
    payload: { text: expect.stringContaining("audio input") },
  });
});
