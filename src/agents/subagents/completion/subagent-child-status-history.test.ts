import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { bindReplyAdmissionRelease } from "../../../auto-reply/reply/reply-turn-admission-lifecycle.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import { loadSessionEntryForAdmission } from "../../../config/sessions/session-accessor.sqlite-entry-admission.js";
import * as sessionEntryRead from "../../../config/sessions/session-entry-read-runtime.js";
import {
  admittedSessionSnapshot,
  forceKillTestContext,
  forceKillWithSnapshot,
} from "../../../gateway/session-force-kill.test-support.js";
import type { Message } from "../../../llm/types.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import {
  runSessionMutation,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../../../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { captureSessionTarget } from "../../../sessions/session-controller.target.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { clearPromptCacheObservations } from "../../embedded-agent-runner/prompt-cache-observability.js";
import { beginOpenAIObservation } from "../../embedded-agent-runner/prompt-cache-observability.test-support.js";
import { sanitizeToolUseResultPairingForModel } from "../../session-transcript-repair.js";
import { convertToLlm } from "../../sessions/messages.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import {
  killAllControlledSubagentRuns,
  killSessionSubagentRuns,
} from "../registry/subagent-control-kill.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { createSubagentRegistryRestorer } from "../registry/subagent-registry-restore.js";
import { settledCompletions } from "../registry/subagent-requester-settle-identity.js";
import { findSubagentStopMarks, isSubagentStartStopped } from "../registry/subagent-stop-mark.js";
import {
  restoreSavedChildStatuses,
  settleSubagentCompletionInHistory,
  waitForSubagentHistorySaves,
} from "./subagent-completion-admission.store.js";
import {
  armRequesterWake,
  seedSubagentCompletionOwner,
  requesterWakeDriver,
  settleRequesterCompletionBatch,
  updateCompletionOwner,
} from "./subagent-completion-admission.test-helpers.js";
import { subagentTerminalTransition } from "./subagent-terminal-transition.js";

afterEach(() => {
  subagentRuns.clear();
  clearPromptCacheObservations();
  vi.unstubAllEnvs();
});

async function restartRegistry(scope: RequesterScope) {
  setRuntimeConfigSnapshot({});
  subagentRuns.clear();
  const registry = createSubagentRegistryRestorer({
    runs: subagentRuns,
    ensureListener() {},
    warn() {},
  });
  await registry.activate();
  expect(subagentRuns.get("child-run")?.delivery?.status).toBe("pending");
  await restoreSavedChildStatuses(scope, [...subagentRuns.values()], () => {});
}

type RequesterScope = { agentId: string; sessionId: string; sessionKey: string; storePath: string };

async function seedRequester(state: { statePath(name: string): string }): Promise<RequesterScope> {
  const scope = {
    agentId: "main",
    sessionId: "parent",
    sessionKey: "agent:main:parent",
    storePath: state.statePath("transcript.sqlite"),
  };
  await sessionAccessor.upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  return scope;
}

function failedChild(scope: RequesterScope) {
  return createSubagentRunRecord({
    runId: "child-run",
    label: "Fix the parser",
    childSessionKey: "agent:main:subagent:parser",
    requesterSessionKey: scope.sessionKey,
    requesterAgentId: scope.agentId,
    requesterStorePath: scope.storePath,
    expectsCompletionMessage: true,
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "error", error: "provider timeout" },
  });
}

const statusTexts = (messages: readonly Message[]) =>
  messages.flatMap((message) =>
    message.role === "user" &&
    typeof message.content !== "string" &&
    message.content.some((block) => block.type === "text" && block.text.includes("Fix the parser"))
      ? [message]
      : [],
  );

function completedChild(scope: RequesterScope) {
  return createSubagentRunRecord({
    runId: "child-run",
    label: "Fix the parser",
    childSessionKey: "agent:main:subagent:parser",
    requesterSessionKey: scope.sessionKey,
    requesterAgentId: scope.agentId,
    requesterStorePath: scope.storePath,
    expectsCompletionMessage: true,
    completion: { required: true, resultText: "PARSER FIXED" },
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "ok" },
  });
}

async function customRows(scope: RequesterScope, customType: string) {
  const events = await sessionAccessor.loadTranscriptEvents(scope);
  return events.flatMap((event) =>
    isRecord(event) && event.customType === customType ? [event] : [],
  );
}

async function appendPriorReport(scope: RequesterScope, content: string, display: boolean) {
  const runId = "announce:subagent-status:child-run:1";
  const customType = display ? "subagent-completion-notice" : "subagent-completion";
  expect(
    await sessionAccessor.appendSessionTranscriptReport(scope, {
      kind: "custom",
      customTypes: [customType],
      selectReport: () => ({
        customType,
        content,
        display,
        ...(display ? { excludeFromContext: true } : {}),
        details: display ? { runId } : { runId, childRunIds: ["child-run"] },
      }),
    }),
  ).toMatchObject({ ok: true });
}

const refusal =
  "This Daybreak program is not advertised for the current account, model, and runtime.";

async function expectIdleParentNotice(scope: RequesterScope, label?: string) {
  const [notice, ...extra] = await customRows(scope, "subagent-completion-notice");
  expect(extra).toEqual([]);
  expect(notice).toMatchObject({
    display: true,
    excludeFromContext: true,
    content: "Task update saved.",
  });
  expect(notice?.details).toEqual({
    runId: "announce:subagent-status:child-run:1",
    waiting: false,
    childSessionKey: "agent:main:subagent:parser",
    completions: [
      { runId: "child-run", sessionKey: "agent:main:subagent:parser", ...(label ? { label } : {}) },
    ],
  });
  const [status] = await customRows(scope, "subagent-completion");
  expect(status).toMatchObject({ display: false });
  expect(String(status?.content)).toContain("PARSER FIXED");
  const displayed = (await sessionAccessor.loadTranscriptEvents(scope)).filter(
    (event) => isRecord(event) && event.display !== false,
  );
  expect(JSON.stringify(displayed)).not.toContain("PARSER FIXED");
}

it("tells an idle parent's chat that a refused child result missed it, without the refusal text", () =>
  withOpenClawTestState({ label: "child-status-notice-settle" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "direct", error: refusal },
    });
    await expectIdleParentNotice(scope, "Fix the parser");
  }));

it.each([
  {
    name: "a stall",
    error: "the agent made no progress, so OpenClaw stopped it",
    status: "killed: the agent made no progress, so OpenClaw stopped it",
  },
  { name: "another stop", error: "subagent run terminated", status: "killed" },
])("saves why a child was stopped for the parent's next turn: $name", ({ error, status }) =>
  withOpenClawTestState({ label: "child-status-stopped" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = {
      ...completedChild(scope),
      endedReason: "subagent-killed" as const,
    };
    child.execution = { ...child.execution, outcome: { status: "error", error } };
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "direct", error: refusal },
    });
    const [saved] = await customRows(scope, "subagent-completion");
    expect(String(saved?.content).split("\n")).toContainEqual(
      expect.stringMatching(new RegExp(`run child-run\\): ${status}$`)),
    );
  }),
);

it.each([
  ["Gateway stopped", "killed"],
  ["Gateway stopped responding", "failed"],
])("saves a child that ended with %j as %s", (error, outcome) => {
  const child = completedChild({
    agentId: "main",
    sessionId: "parent",
    sessionKey: "agent:main:main",
    storePath: "",
  });
  child.endedReason = "subagent-error";
  child.execution = { ...child.execution, outcome: { status: "error", error } };
  expect(settledCompletions([child])).toMatchObject([{ outcome }]);
});

it("saves that OpenClaw lost track of a child", () => {
  const child = {
    ...completedChild({
      agentId: "main",
      sessionId: "parent",
      sessionKey: "agent:main:main",
      storePath: "",
    }),
    endedReason: "gateway-restart" as const,
  };
  expect(settledCompletions([child])).toMatchObject([{ outcome: "interrupted" }]);
});

it("saves an expired announce without exposing the task or implying an AI service sign-in failure", () =>
  withOpenClawTestState({ label: "child-status-notice-announce" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    delete child.label;
    child.task = "synthetic task prompt";
    child.delivery = {
      ...child.delivery,
      status: "pending",
      lastError: "subagent announce delivery expired",
    };
    seedSubagentCompletionOwner({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });
    await expectIdleParentNotice(scope);
    const [saved] = await customRows(scope, "subagent-completion");
    expect(saved?.content).toContain(child.task);
  }));

it.each(["delete", "private completion", "private input", "incognito"] as const)(
  "saves a %s result without a row that exposes or omits its helper",
  (kind) =>
    withOpenClawTestState({ label: "child-status-unlinked" }, async (state) => {
      const scope = await seedRequester(state);
      await SessionManager.openAsync(scope);
      const input = armRequesterWake({ subagent: completedChild(scope) });
      const { subagent: child } = input;
      if (kind === "delete") {
        child.cleanup = "delete";
      } else if (kind === "private completion") {
        child.completionTarget = "parent";
      } else if (kind === "private input") {
        child.requesterSettleWake!.privateInput = {
          runId: "private-wake",
          message: "private prompt",
        };
      } else {
        child.childSessionKey = "agent:main:subagent:incognito-parser";
      }
      seedSubagentCompletionOwner(input);
      await settleRequesterCompletionBatch({
        entries: [child],
        outcome: { delivered: false, path: "direct", error: refusal },
      });
      const notices = await customRows(scope, "subagent-completion-notice");
      expect(notices.map((notice) => notice.details)).toEqual(
        kind === "delete"
          ? [
              {
                runId: "announce:subagent-status:child-run:1",
                waiting: false,
                completions: [
                  {
                    runId: child.runId,
                    sessionKey: child.childSessionKey,
                    label: "Fix the parser",
                  },
                ],
              },
            ]
          : [],
      );
      const [saved] = await customRows(scope, "subagent-completion");
      expect(saved?.content).toContain("PARSER FIXED");
    }),
);

it("shows nothing for nine private failures and only the named helper of a mixed batch", () =>
  withOpenClawTestState({ label: "child-status-private-batch" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const settle = async (cohort: ReturnType<typeof failedChild>[]) => {
      for (const subagent of cohort) {
        seedSubagentCompletionOwner(
          armRequesterWake(
            { subagent },
            cohort.map((child) => child.runId),
          ),
        );
      }
      await settleRequesterCompletionBatch({
        entries: cohort,
        outcome: { delivered: false, path: "direct", error: refusal },
      });
    };
    const privateChild = (runId: string) => ({
      ...failedChild(scope),
      runId,
      label: "Private helper",
      completionTarget: "parent" as const,
    });
    for (let attempt = 1; attempt <= 9; attempt++) {
      await settle([privateChild(`attempt-${attempt}`)]);
    }
    expect(await customRows(scope, "subagent-completion")).toHaveLength(9);
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);

    await settle([privateChild("mixed-private"), failedChild(scope)]);
    const notices = await customRows(scope, "subagent-completion-notice");
    expect(notices.map((notice) => notice.details)).toMatchObject([
      { waiting: false, completions: [{ runId: "child-run", label: "Fix the parser" }] },
    ]);
    expect(JSON.stringify(notices)).not.toContain("Private helper");
  }));

it("force-kill lets a recovered chat start helpers while an old result is still saving", () =>
  withOpenClawTestState({ label: "child-status-force-kill" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    const saving = createDeferred();
    const release = createDeferred();
    const append = sessionAccessor.appendSessionTranscriptReport;
    using observer = vi.spyOn(sessionAccessor, "appendSessionTranscriptReport");
    observer.mockImplementationOnce(async (...args) => {
      saving.resolve();
      await release.promise;
      return append(...args);
    });
    const save = settleSubagentCompletionInHistory({ subagent: child });
    await saving.promise;
    const next = { ...child, runId: "new-run", childSessionKey: "agent:main:subagent:new" };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await forceKillWithSnapshot({
        context: forceKillTestContext(),
        sessionKey: scope.sessionKey,
        snapshot: admittedSessionSnapshot(scope),
      });
      expect(isSubagentStartStopped(next)).toBe(true);
      await vi.advanceTimersByTimeAsync(SESSION_CONTROLLER_DRAIN_TIMEOUT_MS);
      expect(isSubagentStartStopped(next)).toBe(false);
      expect(isSubagentStartStopped(child)).toBe(true);
      vi.useRealTimers();
      await vi.waitFor(
        () => expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("not_required"),
        { timeout: 30_000 },
      );
    } finally {
      vi.useRealTimers();
      release.resolve();
      await Promise.all(findSubagentStopMarks(child).map((mark) => mark.lifted));
    }
    await expect(save).resolves.toBe(false);
    expect(await customRows(scope, "subagent-completion")).toEqual([]);
  }));

it.each(["write", "lookup"] as const)(
  "makes Stop wait for a save held up in its %s, then leaves the result out",
  (stage) =>
    withOpenClawTestState({ label: "child-status-stop" }, async (state) => {
      const scope = await seedRequester(state);
      await SessionManager.openAsync(scope);
      const child = completedChild(scope);
      child.delivery = { status: "pending" };
      seedSubagentCompletionOwner({ subagent: child });
      const saving = createDeferred();
      const releaseSave = createDeferred();
      const append = sessionAccessor.appendSessionTranscriptReport;
      const lookup = sessionEntryRead.readSessionEntryReadOnlyInWorker;
      using observers = new DisposableStack();
      if (stage === "write") {
        observers.use(
          vi
            .spyOn(sessionAccessor, "appendSessionTranscriptReport")
            .mockImplementationOnce(async (...args) => {
              saving.resolve();
              await releaseSave.promise;
              return append(...args);
            }),
        );
      } else {
        observers.use(
          vi
            .spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker")
            .mockImplementationOnce(async (...args) => {
              saving.resolve();
              await releaseSave.promise;
              return lookup(...args);
            }),
        );
      }
      const save = settleSubagentCompletionInHistory({ subagent: child });
      await saving.promise;
      let stopped = false;
      const onSaveWait = vi.fn();
      const stopping = killSessionSubagentRuns({
        cfg: {},
        sessionKey: scope.sessionKey,
        agentId: scope.agentId,
        onSaveWait,
      }).finally(() => {
        stopped = true;
      });
      try {
        await vi.waitFor(
          () => expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("not_required"),
          { timeout: 30_000 },
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
        expect(stopped).toBe(false);
        expect(onSaveWait).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
      } finally {
        releaseSave.resolve();
        await Promise.allSettled([save, stopping]);
      }
      await expect(save).resolves.toBe(false);
      await expect(stopping).resolves.toMatchObject({ status: "ok", unaddedResults: 1 });
      expect(await customRows(scope, "subagent-completion")).toEqual([]);
    }),
);

it.each([
  { stage: "write" as const, nested: false },
  { stage: "lookup" as const, nested: false },
  { stage: "write" as const, nested: true },
])(
  "makes a retry wait for an in-flight save in its $stage (nested=$nested) without waiting on unrelated chats",
  ({ stage, nested }) =>
    withOpenClawTestState({ label: "child-status-stop-retry" }, async (state) => {
      const scope = await seedRequester(state);
      const otherScope: RequesterScope = {
        agentId: "main",
        sessionId: "other-parent",
        sessionKey: "agent:main:other",
        storePath: scope.storePath,
      };
      await sessionAccessor.upsertSessionEntryCore(otherScope, {
        sessionId: otherScope.sessionId,
        updatedAt: 1,
      });
      await SessionManager.openAsync(scope);
      await SessionManager.openAsync(otherScope);
      let rootChild: ReturnType<typeof completedChild> | undefined;
      let saveScope = scope;
      let child = completedChild(scope);
      child.delivery = { status: "pending" };
      if (nested) {
        rootChild = {
          ...completedChild(scope),
          runId: "root-child-run",
          childSessionKey: "agent:main:subagent:root-child",
          childSessionIdentity: { sessionId: "root-child-session", lifecycleRevision: "rev-1" },
          cleanupCompletedAt: 3,
          delivery: { status: "delivered" },
        };
        saveScope = {
          agentId: "main",
          sessionId: "root-child-session",
          sessionKey: rootChild.childSessionKey,
          storePath: scope.storePath,
        };
        await sessionAccessor.upsertSessionEntryCore(saveScope, {
          sessionId: saveScope.sessionId,
          lifecycleRevision: "rev-1",
          updatedAt: 1,
        });
        await SessionManager.openAsync(saveScope);
        child = {
          ...completedChild(saveScope),
          runId: "nested-child-run",
          childSessionKey: "agent:main:subagent:nested-child",
          requesterTurnRunId: rootChild.runId,
          completionRequesterSessionId: "root-child-session",
          completionRequesterLifecycleRevision: "rev-1",
          delivery: { status: "pending" },
        };
        seedSubagentCompletionOwner({ subagent: rootChild });
      }
      const otherChild = {
        ...completedChild(otherScope),
        runId: "other-child-run",
        childSessionKey: "agent:main:subagent:other",
        delivery: { status: "pending" as const },
      };
      seedSubagentCompletionOwner({ subagent: child });
      seedSubagentCompletionOwner({ subagent: otherChild });
      const saving = createDeferred();
      const releaseSave = createDeferred();
      const otherSaving = createDeferred();
      const releaseOtherSave = createDeferred();
      const append = sessionAccessor.appendSessionTranscriptReport;
      const lookup = sessionEntryRead.readSessionEntryReadOnlyInWorker;
      using observers = new DisposableStack();
      observers.use(
        vi
          .spyOn(sessionAccessor, "appendSessionTranscriptReport")
          .mockImplementation(async (...args) => {
            if (args[0].sessionKey === otherScope.sessionKey) {
              otherSaving.resolve();
              await releaseOtherSave.promise;
            } else if (stage === "write" && args[0].sessionKey === saveScope.sessionKey) {
              saving.resolve();
              await releaseSave.promise;
            }
            return append(...args);
          }),
      );
      if (stage === "lookup") {
        observers.use(
          vi
            .spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker")
            .mockImplementation(async (...args) => {
              if (args[0].sessionKey === saveScope.sessionKey) {
                saving.resolve();
                await releaseSave.promise;
              }
              return lookup(...args);
            }),
        );
      }
      const otherSave = settleSubagentCompletionInHistory({ subagent: otherChild });
      await otherSaving.promise;
      const save = settleSubagentCompletionInHistory({ subagent: child });
      await saving.promise;
      const firstAbort = new AbortController();
      let firstStop: Promise<unknown> | undefined;
      const firstAttempt = runSessionMutation({
        diagnosticLabel: "reset",
        target: captureSessionTarget({
          storeScope: scope.storePath,
          sessionKey: scope.sessionKey,
          agentId: scope.agentId,
          incarnation: scope.sessionId,
        }),
        kind: "reset",
        policy: "preempt",
        signal: firstAbort.signal,
        preempt: {
          activeRun: "abort",
          waitingInputs: "cancel",
          cause: "reset",
          stopChildren: async (applyParentStop, onSaveWait) => {
            firstStop = killSessionSubagentRuns({
              cfg: {},
              sessionKey: scope.sessionKey,
              agentId: scope.agentId,
              storePath: scope.storePath,
              beforeKill: applyParentStop,
              onSaveWait,
            });
            const result = (await firstStop) as Awaited<ReturnType<typeof killSessionSubagentRuns>>;
            return {
              stopped: result.killed,
              failed: result.status === "error" ? result.failed : 0,
            };
          },
        },
        run: async () => {},
      });
      let retryResetStopped = false;
      let retryStopStopped = false;
      let saveWaitSettled = false;
      const retryOnSaveWait = vi.fn((wait: Promise<unknown>) => {
        void wait.finally(() => {
          saveWaitSettled = true;
        });
      });
      let retryReset: ReturnType<typeof killSessionSubagentRuns> | undefined;
      let retryStop: ReturnType<typeof killAllControlledSubagentRuns> | undefined;
      try {
        await vi.waitFor(
          () => expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("not_required"),
          { timeout: 30_000 },
        );
        firstAbort.abort(new Error("first reset aborted"));
        await expect(firstAttempt).rejects.toThrow("first reset aborted");

        retryReset = killSessionSubagentRuns({
          cfg: {},
          sessionKey: scope.sessionKey,
          agentId: scope.agentId,
          storePath: scope.storePath,
          onSaveWait: retryOnSaveWait,
        }).finally(() => {
          retryResetStopped = true;
        });
        retryStop = killAllControlledSubagentRuns({
          cfg: {},
          controller: {
            controllerSessionKey: scope.sessionKey,
            controllerAgentId: scope.agentId,
            callerSessionKey: scope.sessionKey,
            callerIsSubagent: false,
            controlScope: "children",
          },
          runs: [subagentRuns.get((rootChild ?? child).runId)!],
          suppressTaskDelivery: true,
        }).finally(() => {
          retryStopStopped = true;
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
        expect(retryResetStopped).toBe(false);
        expect(retryStopStopped).toBe(false);
        expect(retryOnSaveWait).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
        expect(saveWaitSettled).toBe(false);

        releaseSave.resolve();
        await expect(retryReset).resolves.toMatchObject({ status: "ok" });
        await expect(retryStop).resolves.toMatchObject({ status: "ok" });
        if (stage === "write") {
          expect(saveWaitSettled).toBe(true);
        }
        await expect(save).resolves.toBe(false);
        expect(await customRows(saveScope, "subagent-completion")).toEqual([]);
      } finally {
        releaseSave.resolve();
        releaseOtherSave.resolve();
        await Promise.allSettled([firstAttempt, firstStop, retryReset, retryStop, save, otherSave]);
      }
    }),
);

it("waits for a result that a refused group delivery is still saving", () =>
  withOpenClawTestState({ label: "child-status-group-save" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    const saving = createDeferred();
    const releaseSave = createDeferred();
    const append = sessionAccessor.appendSessionTranscriptReport;
    using observer = vi.spyOn(sessionAccessor, "appendSessionTranscriptReport");
    observer.mockImplementationOnce(async (...args) => {
      saving.resolve();
      await releaseSave.promise;
      return append(...args);
    });
    const settling = settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "direct", error: refusal },
    });
    await saving.promise;
    let waited = false;
    const waiting = waitForSubagentHistorySaves([child.runId]).then(() => {
      waited = true;
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(waited).toBe(false);
    releaseSave.resolve();
    await Promise.all([settling, waiting]);
  }));

it("makes Stop wait for a paused subagent notice that is still being saved", () =>
  withOpenClawTestState({ label: "child-status-paused-stop" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const input = armRequesterWake({ subagent: completedChild(scope) });
    const child = input.subagent;
    child.pauseReason = "sessions_yield";
    child.execution.outcome = undefined;
    child.delivery = { status: "pending" };
    child.requesterSettleWake!.pauseNotice = { acknowledgment: "Which grammar should I use?" };
    seedSubagentCompletionOwner(input);
    const saving = createDeferred();
    const releaseSave = createDeferred();
    const append = sessionAccessor.appendSessionTranscriptReport;
    using observer = vi.spyOn(sessionAccessor, "appendSessionTranscriptReport");
    observer.mockImplementationOnce(async (...args) => {
      saving.resolve();
      await releaseSave.promise;
      return append(...args);
    });
    const settling = settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "direct", error: refusal },
    });
    await saving.promise;
    const reported = createDeferred();
    const onSaveWait = vi.fn(() => reported.resolve());
    let stopped = false;
    const stopping = killSessionSubagentRuns({
      cfg: {},
      sessionKey: scope.sessionKey,
      agentId: scope.agentId,
      storePath: scope.storePath,
      onSaveWait,
    }).finally(() => {
      stopped = true;
    });
    try {
      await Promise.race([reported.promise, stopping]);
      expect(onSaveWait).toHaveBeenCalledOnce();
      await Promise.race([
        stopping,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 1_000);
        }),
      ]);
      expect(stopped).toBe(false);
    } finally {
      releaseSave.resolve();
      await Promise.allSettled([settling, stopping]);
    }
    await expect(stopping).resolves.toMatchObject({ status: "ok" });
  }));

function setPendingGeneration(runId: string, generation: number) {
  return updateCompletionOwner(runId, (current) => ({
    ...current,
    delivery: { status: "pending", generation },
  }));
}

it.each([1, 2])(
  "checks a legacy child result against delivery generation %i before writing history",
  (generation) =>
    withOpenClawTestState({ label: "child-status-generation" }, async (state) => {
      const scope = await seedRequester(state);
      await SessionManager.openAsync(scope);
      const child = completedChild(scope);
      child.delivery = { status: "pending" };
      seedSubagentCompletionOwner({ subagent: child });
      await setPendingGeneration(child.runId, generation);
      const settle = settleSubagentCompletionInHistory({ subagent: child });
      if (generation === 1) {
        await expect(settle).resolves.toBe(true);
        await expectIdleParentNotice(scope, "Fix the parser");
        expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
      } else {
        await expect(settle).rejects.toThrow("Subagent completion delivery generation changed");
        expect(await customRows(scope, "subagent-completion")).toEqual([]);
        expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
        expect(subagentRuns.get(child.runId)?.delivery).toMatchObject({
          status: "pending",
          generation,
        });
      }
    }),
);

it("keeps a newer delivery pending when a saved child status is restored", () =>
  withOpenClawTestState({ label: "child-status-restore-generation" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.delivery = { status: "pending", generation: 1 };
    seedSubagentCompletionOwner({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });
    seedSubagentCompletionOwner({ subagent: child });
    const append = sessionAccessor.appendSessionTranscriptReport;
    using writer = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockImplementationOnce(async (...args) => {
        const result = await append(...args);
        await setPendingGeneration(child.runId, 2);
        return result;
      });
    await expect(restoreSavedChildStatuses(scope, [child], () => {})).rejects.toThrow(
      "Subagent completion delivery generation changed",
    );
    writer.mockRestore();
    expect(subagentRuns.get(child.runId)?.delivery).toMatchObject({
      status: "pending",
      generation: 2,
    });
    await expectIdleParentNotice(scope, "Fix the parser");
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
  }));

it.for(["missing", "current", "stable"])("recovers once with a %s notice", (notice) =>
  withOpenClawTestState({ label: "child-status-restart" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.delivery = { status: "pending", generation: 1 };
    seedSubagentCompletionOwner({ subagent: child });
    const append = sessionAccessor.appendSessionTranscriptReport;
    let written = 0;
    let rejectNotice = notice !== "current";
    using writer = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockImplementation(async (...args) => {
        if (
          rejectNotice &&
          args[1].kind === "custom" &&
          args[1].customTypes.includes("subagent-completion-notice")
        ) {
          rejectNotice = false;
          throw new Error("Gateway stopped");
        }
        const result = await append(...args);
        if (result.ok) {
          written += 1;
        }
        return result;
      });
    await expect(
      settleSubagentCompletionInHistory({
        subagent: child,
        assertCurrent() {
          if (written >= 2) {
            throw new Error("Gateway stopped");
          }
        },
      }),
    ).rejects.toThrow("Gateway stopped");
    writer.mockRestore();
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
    const stable =
      'Child "Fix the parser" finished, but its result couldn\'t reach this chat. Send a message to continue.';
    if (notice === "stable") {
      await appendPriorReport(scope, stable, true);
    }
    expect(await customRows(scope, "subagent-completion-notice")).toHaveLength(
      notice === "missing" ? 0 : 1,
    );
    seedSubagentCompletionOwner({ subagent: { ...child, runId: "unsaved" } });
    await restartRegistry(scope);
    expect(subagentRuns.get("unsaved")?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
    if (notice === "stable") {
      expect(await customRows(scope, "subagent-completion-notice")).toMatchObject([
        { content: stable },
      ]);
    } else {
      await expectIdleParentNotice(scope, "Fix the parser");
    }
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
  }),
);

it("keeps one result and notice per child when a sibling settles before a retry", () =>
  withOpenClawTestState({ label: "child-status-sibling-retry" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    const sibling = {
      ...completedChild(scope),
      runId: "sibling-run",
      childSessionKey: "agent:main:subagent:sibling",
      label: "Check the docs",
      completion: { required: true, resultText: "DOCS CHECKED" },
    };
    seedSubagentCompletionOwner({ subagent: child });
    seedSubagentCompletionOwner({ subagent: sibling });
    const append = sessionAccessor.appendSessionTranscriptReport;
    let written = 0;
    using writer = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockImplementation(async (...args) => {
        const result = await append(...args);
        if (result.ok) {
          written += 1;
        }
        return result;
      });
    await expect(
      settleSubagentCompletionInHistory({
        subagent: child,
        assertCurrent() {
          if (written >= 2) {
            throw new Error("Registry write interrupted");
          }
        },
      }),
    ).rejects.toThrow("Registry write interrupted");
    writer.mockRestore();
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
    expect(await customRows(scope, "subagent-completion-notice")).toHaveLength(1);
    await settleSubagentCompletionInHistory({ subagent: sibling });
    await settleSubagentCompletionInHistory({ subagent: child });
    expect(await customRows(scope, "subagent-completion")).toMatchObject([
      { content: expect.stringContaining("Fix the parser") },
      { content: expect.stringContaining("Check the docs") },
    ]);
    expect(await customRows(scope, "subagent-completion-notice")).toMatchObject([
      { content: "Task update saved.", details: { childSessionKey: child.childSessionKey } },
      { content: "Task update saved.", details: { childSessionKey: sibling.childSessionKey } },
    ]);
    for (const entry of [child, sibling]) {
      expect(subagentRuns.get(entry.runId)?.delivery?.status).toBe("delivered");
    }
  }));

it("keeps a successful child without a result in context without notifying an idle parent", () =>
  withOpenClawTestState({ label: "child-status-silent" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.completion = { required: true, terminalReply: { disposition: "silent" } };
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "none" },
    });
    const [status] = await customRows(scope, "subagent-completion");
    expect(status).toMatchObject({
      display: false,
      content: expect.stringContaining(": completed"),
    });
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
  }));

it("keeps a refused pause without losing the final status after a beta.1 upgrade", () =>
  withOpenClawTestState({ label: "child-status-paused" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const input = armRequesterWake({ subagent: failedChild(scope) });
    const child = input.subagent;
    child.pauseReason = "sessions_yield";
    child.execution.outcome = undefined;
    child.delivery = { ...child.delivery, status: "pending" };
    child.requesterSettleWake!.pauseNotice = { acknowledgment: "Which grammar should I use?" };
    seedSubagentCompletionOwner(input);
    using driver = requesterWakeDriver([input]);
    driver.wake.mockImplementation(async (params) => {
      await params.completeBatch([params.settledEntry], 1, {
        delivered: false,
        path: "direct",
        error: refusal,
      });
      return false;
    });
    await driver.run();
    await driver.sweep();
    await driver.sweep();

    const context = (await SessionManager.openModelContextAsync(scope)).buildSessionContext();
    const statuses = statusTexts(convertToLlm(context.messages));
    expect(statuses).toHaveLength(1);
    expect(JSON.stringify(statuses[0])).toContain("Which grammar should I use?");
    expect(JSON.stringify(statuses[0])).toContain("waiting for instructions");
    const notices = await customRows(scope, "subagent-completion-notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      content: "A task needs your input.",
      display: true,
      excludeFromContext: true,
    });
    expect(notices[0]?.details).toEqual({
      runId: "announce:subagent-status:child-run:1:pause",
      waiting: true,
      childSessionKey: child.childSessionKey,
    });
    const current = subagentRuns.get(child.runId)!;
    expect(current.pauseReason).toBe("sessions_yield");
    expect(current.execution.outcome).toBeUndefined();
    expect(current.delivery?.status).toBe("pending");
    expect(current.requesterSettleWake?.pauseNotice).toBeUndefined();

    await appendPriorReport(
      scope,
      'Child "Fix the parser" (session agent:main:subagent:parser, run child-run): waiting for instructions\n\nWhich grammar should I use?\n\nReply to the child with sessions_send to continue its task.',
      false,
    );
    await appendPriorReport(
      scope,
      'Task "Fix the parser" needs your input. Its message couldn\'t be delivered here. Send a message to continue.',
      true,
    );
    const stopped = subagentTerminalTransition.terminate(current, {
      now: Date.now(),
      reason: "Stopped",
      getRuntimeConfig: () => ({}),
    })!;
    seedSubagentCompletionOwner({ subagent: stopped.entry });
    await restartRegistry(scope);
    const subagent = subagentRuns.get(child.runId)!;
    expect(subagent.delivery?.status).toBe("pending");
    await settleSubagentCompletionInHistory({ subagent });
    expect((await customRows(scope, "subagent-completion")).at(-1)?.content).toContain(": killed");
    expect((await customRows(scope, "subagent-completion-notice")).at(-1)?.content).toBe(
      "Task update saved.",
    );
  }));

it("holds a child's status until the running parent's turn ends", () =>
  withOpenClawTestState({ label: "child-status-notice-running" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const input = armRequesterWake({ subagent: completedChild(scope) });
    input.subagent.completionRequesterSessionId = scope.sessionId;
    seedSubagentCompletionOwner(input);
    using driver = requesterWakeDriver([input]);
    driver.wake.mockImplementation(async (params) => {
      await params.completeBatch([params.settledEntry], 1, {
        delivered: false,
        path: "direct",
        error: refusal,
      });
      return false;
    });
    await withSessionTurn(scope, async () => {
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      await driver.run();
      expect(driver.wake).toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });
    expect(await customRows(scope, "subagent-completion")).toEqual([]);
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
    const owed = subagentRuns.get("child-run");
    expect(owed?.delivery?.status).toBe("pending");
    expect(owed?.requesterSettleWake).toBeDefined();

    await driver.sweep();
    await expectIdleParentNotice(scope, "Fix the parser");
  }));

it("delivers a status held for a running parent after a Gateway restart", () =>
  withOpenClawTestState({ label: "child-status-running-restart" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.completionRequesterSessionId = scope.sessionId;
    seedSubagentCompletionOwner({ subagent: child });
    const target = captureSessionTarget({
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
      storeScope: state.statePath("agents/main/sessions/sessions.json"),
      physicalStorePath: scope.storePath,
      incarnation: scope.sessionId,
    });
    await withSessionTurn({ ...scope, target }, async () => {
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      await expect(
        settleSubagentCompletionInHistory({
          subagent: child,
          assertCurrent() {
            throw new Error("Gateway stopped");
          },
        }),
      ).rejects.toThrow("Gateway stopped");
      expect(lookup).not.toHaveBeenCalled();
    });
    await restartRegistry(scope);
    expect(await customRows(scope, "subagent-completion")).toEqual([]);
    const restored = subagentRuns.get(child.runId)!;
    expect(await settleSubagentCompletionInHistory({ subagent: restored })).toBe(true);
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
    await expectIdleParentNotice(scope, "Fix the parser");
  }));

it("defers while the same active turn still owns the prior parent session", () =>
  withOpenClawTestState({ label: "child-status-active-owner" }, async (state) => {
    const scope = await seedRequester(state);
    const child = completedChild(scope);
    child.completionRequesterSessionId = scope.sessionId;
    seedSubagentCompletionOwner({ subagent: child });
    await withSessionTurn(scope, async (operation) => {
      if (!operation) {
        throw new Error("Expected an active parent turn");
      }
      operation.updateSessionId("continued-parent");
      expect(operation.hasOwnedSessionId(scope.sessionId)).toBe(true);
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      expect(lookup).not.toHaveBeenCalled();
    });
  }));

it.each([
  { owner: "current", reads: 0 },
  { owner: "previous", reads: 1 },
])("checks the $owner parent during a reset turn", ({ owner, reads }) =>
  withOpenClawTestState({ label: "child-status-reset-parent" }, async (state) => {
    const scope = await seedRequester(state);
    const previous = "before-reset";
    const operation = createReplyOperation({
      sessionKey: scope.sessionKey,
      sessionId: previous,
      agentId: scope.agentId,
      resetTriggered: true,
      target: captureSessionTarget({
        agentId: scope.agentId,
        sessionKey: scope.sessionKey,
        storeScope: scope.storePath,
        physicalStorePath: scope.storePath,
        incarnation: previous,
      }),
    });
    try {
      operation.updateSessionId(scope.sessionId);
      expect(operation.hasOwnedSessionId(previous)).toBe(true);
      const child = completedChild(scope);
      child.completionRequesterSessionId = owner === "current" ? scope.sessionId : previous;
      seedSubagentCompletionOwner({ subagent: child });
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      expect(lookup).toHaveBeenCalledTimes(reads);
    } finally {
      operation.complete();
      await operation.ownerSettlement;
    }
  }),
);

it("reads the parent again when the active turn belongs to a different session", () =>
  withOpenClawTestState({ label: "child-status-replaced-parent" }, async (state) => {
    const scope = await seedRequester(state);
    const child = completedChild(scope);
    child.completionRequesterSessionId = "previous-parent";
    seedSubagentCompletionOwner({ subagent: child });
    await withSessionTurn(scope, async () => {
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      expect(lookup).toHaveBeenCalled();
    });
  }));

it("uses the admitted reader when a channel turn only carries its logical store", () =>
  withOpenClawTestState({ label: "child-status-admitted-store" }, async (state) => {
    const scope = await seedRequester(state);
    const child = completedChild(scope);
    child.completionRequesterSessionId = scope.sessionId;
    seedSubagentCompletionOwner({ subagent: child });
    const storePath = state.statePath("agents/main/sessions/sessions.json");
    await withSessionTurn({ ...scope, storePath }, async (operation) => {
      if (!operation) {
        throw new Error("Expected an active parent turn");
      }
      const { databaseClaim } = await loadSessionEntryForAdmission(scope);
      bindReplyAdmissionRelease({
        operation,
        admission: undefined,
        databaseClaim,
        sessionId: scope.sessionId,
        sessionKey: scope.sessionKey,
      });
      expect(getReplyOperationSessionReader(operation)?.database.path).toBe(scope.storePath);
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      expect(lookup).not.toHaveBeenCalled();
    });
  }));

it("defers without a read when two stores run the same parent", () =>
  withOpenClawTestState({ label: "child-status-two-stores" }, async (state) => {
    const scope = await seedRequester(state);
    const child = completedChild(scope);
    child.completionRequesterSessionId = scope.sessionId;
    seedSubagentCompletionOwner({ subagent: child });
    const other = { ...scope, storePath: state.statePath("second.sqlite") };
    await withSessionTurn(other, () =>
      withSessionTurn(scope, async () => {
        using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
        expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
        expect(lookup).not.toHaveBeenCalled();
      }),
    );
  }));

it("reads the parent when only the logical store path matches", () =>
  withOpenClawTestState({ label: "child-status-replaced-store" }, async (state) => {
    const scope = await seedRequester(state);
    const child = completedChild(scope);
    child.completionRequesterSessionId = scope.sessionId;
    seedSubagentCompletionOwner({ subagent: child });
    const target = captureSessionTarget({
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
      storeScope: scope.storePath,
      physicalStorePath: state.statePath("other.sqlite"),
      incarnation: scope.sessionId,
    });
    await withSessionTurn({ ...scope, target }, async () => {
      using lookup = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      expect(lookup).toHaveBeenCalled();
    });
  }));

it("settles history when only another agent holds the recorded requester ID", () =>
  withOpenClawTestState({ label: "child-status-other-owner" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    const other = { ...scope, agentId: "worker", sessionId: "previous-parent" };
    child.completionRequesterSessionId = other.sessionId;
    seedSubagentCompletionOwner({ subagent: child });
    await withSessionTurn(other, async () => {
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe(true);
    });
    await expectIdleParentNotice(scope, "Fix the parser");
  }));

it("still tells an idle parent when another agent's session shares its raw key", () =>
  withOpenClawTestState({ label: "child-status-notice-shared-key" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    const other = { ...scope, agentId: "worker", sessionId: "worker-session" };
    await withSessionTurn(other, () =>
      settleRequesterCompletionBatch({
        entries: [child],
        outcome: { delivered: false, path: "direct", error: refusal },
      }),
    );
    await expectIdleParentNotice(scope, "Fix the parser");
  }));

it("adds no row when the completion turn took the result", () =>
  withOpenClawTestState({ label: "child-status-delivered" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: true, path: "direct" },
    });

    const events = await sessionAccessor.loadTranscriptEvents(scope);
    expect(JSON.stringify(events)).not.toContain("subagent-completion");
  }));

it("does not notify when the requester consumes the result during its history lookup", () =>
  withOpenClawTestState({ label: "child-status-late-consumption" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    const read = sessionEntryRead.readSessionEntryReadOnlyInWorker;
    using lookup = vi
      .spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker")
      .mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        await updateCompletionOwner(child.runId, (current) => ({
          ...current,
          delivery: {
            status: "pending",
            generation: current.delivery?.generation,
            requesterDelivery: { state: "consumed", runId: "requester-turn", at: 3 },
          },
        }));
        return result;
      });

    await expect(settleSubagentCompletionInHistory({ subagent: child })).resolves.toBe(true);

    expect(lookup).toHaveBeenCalled();
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
  }));

it.each([false, true])("only notifies for unresolved batch siblings (waiting=%s)", (waiting) =>
  withOpenClawTestState({ label: "child-status-unresolved-siblings" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const unresolved = waiting ? completedChild(scope) : failedChild(scope);
    const consumed = {
      ...completedChild(scope),
      runId: "consumed",
      childSessionKey: "agent:main:subagent:consumed",
    };
    const delivered = {
      ...completedChild(scope),
      runId: "delivered",
      childSessionKey: "agent:main:subagent:delivered",
    };
    const cohort = [unresolved, consumed, delivered];
    for (const subagent of cohort) {
      const input = armRequesterWake(
        { subagent },
        cohort.map((child) => child.runId),
      );
      if (subagent === (waiting ? unresolved : consumed) || (!waiting && subagent === delivered)) {
        subagent.pauseReason = "sessions_yield";
        subagent.execution.outcome = undefined;
        subagent.requesterSettleWake!.pauseNotice = { acknowledgment: "synthetic question" };
      }
      seedSubagentCompletionOwner(input);
    }
    const append = sessionAccessor.appendSessionTranscriptReport;
    using writer = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockImplementationOnce(async (...args) => {
        const result = await append(...args);
        await updateCompletionOwner(consumed.runId, (current) => ({
          ...current,
          delivery: {
            status: "pending",
            generation: current.delivery?.generation,
            requesterDelivery: { state: "consumed", runId: "requester-turn", at: 3 },
          },
        }));
        await updateCompletionOwner(delivered.runId, (current) => ({
          ...current,
          delivery: { status: "delivered", generation: current.delivery?.generation },
        }));
        return result;
      });

    await settleRequesterCompletionBatch({
      entries: cohort,
      outcome: { delivered: false, path: "direct", error: refusal },
    });

    expect(writer).toHaveBeenCalledTimes(2);
    const [saved] = await customRows(scope, "subagent-completion");
    expect(saved?.content).toContain("synthetic question");
    expect(saved?.content).toContain(waiting ? "PARSER FIXED" : "failed: provider timeout");
    expect(saved?.details).toMatchObject({ childRunIds: cohort.map((child) => child.runId) });
    const notices = await customRows(scope, "subagent-completion-notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toBe(waiting ? "A task needs your input." : "Task update saved.");
    expect(notices[0]?.details).toEqual({
      runId: isRecord(saved?.details) && saved.details.runId,
      waiting,
      ...(waiting
        ? {}
        : {
            completions: [
              {
                runId: unresolved.runId,
                sessionKey: unresolved.childSessionKey,
                label: "Fix the parser",
                outcome: "failed",
              },
            ],
          }),
    });
  }),
);

it("appends a failed child's status once to an idle parent and keeps it after compaction", () =>
  withOpenClawTestState({ label: "child-status-idle" }, async (state) => {
    const scope = await seedRequester(state);
    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync({ role: "user", content: "Start a child", timestamp: 1 });
    const answer = makeAgentAssistantMessage({ content: [{ type: "text", text: "Started." }] });
    const answerId = await manager.appendMessageAsync(answer);

    const child = failedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });

    const context = (await SessionManager.openModelContextAsync(scope)).buildSessionContext();
    const llm = convertToLlm(context.messages);
    const [status] = statusTexts(llm);
    expect(statusTexts(llm)).toHaveLength(1);
    expect(llm.at(-1)).toBe(status);
    const text = JSON.stringify(status?.content);
    expect(text).toContain("failed: provider timeout");
    expect(text).toContain("sessions_spawn");
    const [notice] = await customRows(scope, "subagent-completion-notice");
    expect(notice?.content).toBe("Task update saved.");
    expect(notice?.details).toEqual({
      runId: "announce:subagent-status:child-run:1",
      waiting: false,
      childSessionKey: child.childSessionKey,
      completions: [
        {
          runId: child.runId,
          sessionKey: child.childSessionKey,
          label: "Fix the parser",
          outcome: "failed",
        },
      ],
    });

    const next = { role: "user" as const, content: "Any news?", timestamp: 3 };
    const reopened = await SessionManager.openAsync(scope);
    await reopened.appendMessageAsync(next);
    await reopened.appendCompactionAsync("Earlier conversation", answerId!, 100);
    const compacted = convertToLlm(
      (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
    );
    expect(statusTexts(compacted)).toHaveLength(1);
  }));

it("bounds a large failed cohort to one shared history budget", () =>
  withOpenClawTestState({ label: "child-status-budget" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const cohort = Array.from({ length: 16 }, (_, index) =>
      createSubagentRunRecord({
        runId: `cohort-${index}`,
        label: `Fix the parser ${index}`,
        childSessionKey: `agent:main:subagent:cohort-${index}`,
        requesterSessionKey: scope.sessionKey,
        requesterAgentId: scope.agentId,
        requesterStorePath: scope.storePath,
        expectsCompletionMessage: true,
        completion: { required: true, resultText: "x".repeat(20_000) },
        startedAt: 1,
        endedAt: 2,
        outcome: { status: "error", error: "e".repeat(5_000) },
      }),
    );
    const runIds = cohort.map((child) => child.runId);
    for (const subagent of cohort) {
      seedSubagentCompletionOwner(armRequesterWake({ subagent }, runIds));
    }
    await settleRequesterCompletionBatch({
      entries: cohort,
      outcome: { delivered: false, path: "direct" },
    });

    const statuses = statusTexts(
      convertToLlm(
        (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
      ),
    );
    expect(statuses).toHaveLength(1);
    const content = statuses[0]?.content;
    const text =
      typeof content === "string"
        ? content
        : (content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
    expect(text.length).toBeLessThanOrEqual(32_000);
    expect(text).toContain("Result truncated");
  }));

it("keeps tool call and result adjacent at the provider boundary when a child ends mid-turn", () =>
  withOpenClawTestState({ label: "child-status-mid-turn" }, async (state) => {
    const scope = await seedRequester(state);
    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync({ role: "user", content: "Run it", timestamp: 1 });
    await manager.appendMessageAsync(
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id: "call-1", name: "exec", arguments: {} }],
        stopReason: "toolUse",
      }),
    );

    const child = failedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    await withSessionTurn(scope, async () => {
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe("requesterBusy");
      await manager.appendMessageAsync({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "exec",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 2,
      });
    });
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("pending");
    expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe(true);
    const llm = convertToLlm(
      sanitizeToolUseResultPairingForModel(
        (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
        false,
      ),
    );
    const callIndex = llm.findIndex(
      (message) =>
        message.role === "assistant" && message.content.some((block) => block.type === "toolCall"),
    );
    expect(llm[callIndex + 1]?.role).toBe("toolResult");
    expect(statusTexts(llm)).toHaveLength(1);
    expect(llm.at(-1)).toBe(statusTexts(llm)[0]);
  }));

it("keeps the parent's next request an append-only extension of the turn a child ended in", () =>
  withOpenClawTestState({ label: "child-status-prefix" }, async (state) => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
    const scope = await seedRequester(state);
    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync({ role: "user", content: "Run it", timestamp: 1 });
    const toolCall = (id: string) =>
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id, name: "exec", arguments: {} }],
        stopReason: "toolUse",
      });
    const toolResult = (id: string): Message => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "exec",
      content: [{ type: "text", text: `${id} done` }],
      isError: false,
      timestamp: 2,
    });
    const modelContext = async () =>
      convertToLlm(
        sanitizeToolUseResultPairingForModel(
          (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
          false,
        ),
      );
    const request = (messages: Message[]) =>
      beginOpenAIObservation({ sessionId: scope.sessionId, messages });
    const child = failedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    let prior: Message[] = [];

    await withSessionTurn(scope, async () => {
      // A running turn loads history once and then only appends in memory.
      const history = await modelContext();
      const append = async (message: Parameters<typeof manager.appendMessageAsync>[0]) => {
        await manager.appendMessageAsync(message);
        history.push(...convertToLlm([message]));
      };
      await append(toolCall("call-1"));
      await settleSubagentCompletionInHistory({ subagent: child });
      for (const message of [toolResult("call-1"), toolCall("call-2"), toolResult("call-2")]) {
        await append(message);
      }
      request(history);
      prior = history;
    });
    await settleSubagentCompletionInHistory({ subagent: child });

    const next = await modelContext();
    expect(statusTexts(next)).toHaveLength(1);
    expect(next.slice(0, prior.length)).toEqual(prior);
    expect(() =>
      request([...next, { role: "user", content: "Any news?", timestamp: 3 }]),
    ).not.toThrow();
  }));

it("does not append a failed batch after Stop during requester lookup", () =>
  withOpenClawTestState({ label: "child-status-batch-stop" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const input = armRequesterWake({ subagent: completedChild(scope) });
    seedSubagentCompletionOwner(input);
    using driver = requesterWakeDriver([input]);
    const read = sessionEntryRead.readSessionEntryReadOnlyInWorker;
    using lookup = vi
      .spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker")
      .mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        await driver.controller.retireSubagentObligations(
          subagentRuns.get(input.subagent.runId)!,
          () => {},
          { requesterNotified: true },
        );
        return result;
      });
    await expect(
      settleRequesterCompletionBatch({
        entries: [input.subagent],
        outcome: { delivered: false, path: "direct", error: "delivery unavailable" },
      }),
    ).rejects.toThrow("owner changed");
    lookup.mockRestore();
    expect(await customRows(scope, "subagent-completion")).toEqual([]);
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
  }));

it("does not restore a notice withdrawn after its hidden status was saved", () =>
  withOpenClawTestState({ label: "child-status-withdrawn-notice" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const input = armRequesterWake({ subagent: completedChild(scope) });
    seedSubagentCompletionOwner(input);
    using driver = requesterWakeDriver([input]);
    const append = sessionAccessor.appendSessionTranscriptReport;
    const writer = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockImplementationOnce(append)
      .mockRejectedValueOnce(new Error("Gateway stopped"));
    await expect(settleSubagentCompletionInHistory({ subagent: input.subagent })).rejects.toThrow(
      "Gateway stopped",
    );
    writer.mockRestore();
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
    await driver.controller.retireSubagentObligations(
      subagentRuns.get(input.subagent.runId)!,
      () => {},
      { requesterNotified: true },
    );
    await restartRegistry(scope);
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
    expect(subagentRuns.get(input.subagent.runId)?.delivery?.status).toBe("pending");
  }));
