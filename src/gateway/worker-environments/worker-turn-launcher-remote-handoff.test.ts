import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { submitEmbeddedAttemptPrompt } from "../../agents/embedded-agent-runner/run/attempt-prompt-submit.js";
import {
  createBaseInput,
  createSession,
} from "../../agents/embedded-agent-runner/run/attempt-prompt-submit.test-support.js";
import {
  installSessionPlacementAdmissionProvider,
  withSessionPlacementTurnAdmission,
} from "../../agents/session-placement-admission.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.native-runtime.js";
import { bindUserTurnInputRunId } from "../../sessions/user-turn-transcript-input-run.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  createLauncher,
  installLauncherTest,
  environmentForTunnel,
  localResult,
  remoteExecEnvironment,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import {
  createRemoteExecTunnel,
  reconcileUnchangedLocalWorkspace,
  MANIFEST_REF,
  SESSION_ID,
  browserEnvironment,
  openSessionManager,
  placements,
  root,
  seedActivePlacement,
  sessionTarget,
  setWorkerTurnSessionTarget,
  turn,
} from "./worker-turn-launcher.test-support.js";

function readCall(id: string, timestamp: number) {
  return makeAgentAssistantMessage({
    content: [{ type: "toolCall", id, name: "read", arguments: {} }],
    timestamp,
  });
}

describe("worker turn launcher remote handoff", () => {
  installLauncherTest();

  const settleConflict = async (replied: boolean) => {
    setWorkerTurnSessionTarget({
      ...sessionTarget,
      agentId: "worker-agent",
      sessionKey: "agent:worker-agent:worker-turn",
    });
    await upsertSessionEntryCore(sessionTarget, {
      sessionId: SESSION_ID,
      updatedAt: Date.now(),
    });
    const initialized = await runCommandWithTimeout(["git", "-C", root, "init", "--quiet"], {
      timeoutMs: 10_000,
    });
    expect(initialized.code).toBe(0);
    await seedActivePlacement();
    const manager = await openSessionManager();
    const earlierRequestId = await manager.appendMessageAsync(
      makeAgentUserMessage({ content: "Earlier request", timestamp: 10 }),
    );
    await manager.appendMessageAsync(readCall("call-1", 11));
    await manager.appendCustomMessageEntryAsync("context", "Custom durable context", true, {});
    await manager.appendCompactionAsync(
      "Compacted durable context",
      expectDefined(earlierRequestId, "persisted pre-compaction user entry"),
      100,
    );
    await manager.appendMessageAsync(makeTextToolResult("call-1", "read", "result", false, 12));
    const environment = browserEnvironment();
    const reconcileWorkspace = vi
      .fn<WorkerTunnelHandle["reconcileWorkspace"]>()
      .mockImplementationOnce(reconcileUnchangedLocalWorkspace)
      .mockImplementationOnce(
        async (request: Parameters<WorkerTunnelHandle["reconcileWorkspace"]>[0]) => {
          if (request.source.kind !== "local") {
            throw new Error("expected a local workspace source");
          }
          expect(request.source.stagedResult).toBeDefined();
          await request.source.stagedResult!.record(request.source.stagedResult!.ref);
          expect(await placements.listPendingWorkspaceResultsAsync()).toMatchObject([
            { stagedResultRef: request.source.stagedResult!.ref, workspaceAcceptedAtMs: null },
          ]);
          return {
            ...(await reconcileUnchangedLocalWorkspace(request)),
            getAppliedWorkspaceResult: () => ({
              manifestRef: MANIFEST_REF,
              manifest: { version: 1 as const, baseCommit: null, entries: [] },
              conflictPaths: ["src/local.ts"],
              verifyLocalStable: async () => {},
            }),
          };
        },
      );
    const resumed: string[] = [];
    const tunnel = createRemoteExecTunnel({
      quiesceWorkspace: vi.fn(async () => ({
        assertActive: vi.fn(async () => {}),
        resume: vi.fn(async () => {
          expect(placements.get(SESSION_ID)?.turnClaim).toMatchObject({
            owner: "local",
            runId: "run-worker-turn",
          });
          expect(await placements.listPendingWorkspaceResultsAsync()).toHaveLength(1);
          resumed.push("resume");
        }),
      })),
      reconcileWorkspace,
    });
    const startTunnel = vi.fn(async () => tunnel);
    const environments = environmentForTunnel({
      get: vi.fn(() => environment),
      startTunnel,
    });
    const preparingWorkspace = createDeferred();
    const resumePreparation = createDeferred();
    const resolveWorkspace = vi.fn(async () => {
      preparingWorkspace.resolve();
      await resumePreparation.promise;
      return { kind: "local" as const, path: root };
    });
    const provider = createLauncher({
      environments,
      resolveWorkspace,
      reconcileActivePlacement: async () => {},
    });
    const onAgentEvent = vi.fn(async () => {
      throw new Error("supplemental event failed");
    });

    onTestFinished(installSessionPlacementAdmissionProvider(provider));
    const input = turn("run-worker-turn", { executionIdentity: true, extraPlugins: ["browser"] });
    onTestFinished(() => input.preparedRunAdmission.close());
    const recorder = createUserTurnTranscriptRecorder({
      target: { ...sessionTarget, sessionEntry: undefined, config: input.config },
      input: { text: "Canonical transcript request" },
    });
    await recorder.persistApproved();
    const parentTarget = {
      ...sessionTarget,
      sessionId: "parent-session",
      sessionKey: "agent:worker-agent:parent",
    };
    await upsertSessionEntryCore(parentTarget, {
      sessionId: parentTarget.sessionId,
      activeWriterRunId: "parent-run",
      updatedAt: 1,
    });
    const parent = await SessionManager.openAsync(parentTarget);
    await parent.appendMessageAsync(makeAgentUserMessage({ content: "Delegate this task" }));
    const parentEntries = parent.getPersistedEntries();
    const reply = setReplyPayloadMetadata(
      { text: "Worker reply", mediaUrls: ["output/summary.pdf"] },
      { assistantMessageIndex: 0 },
    );
    const runLocal = vi.fn(async () => {
      expect(startTunnel).toHaveBeenCalledOnce();
      expect(placements.get(SESSION_ID)?.turnClaim).toMatchObject({
        owner: "local",
        runId: "run-worker-turn",
      });
      expect(await placements.listPendingWorkspaceResultsAsync()).toMatchObject([
        { runId: "run-worker-turn", workspaceAcceptedAtMs: null },
      ]);
      expect(reconcileWorkspace).toHaveBeenCalledOnce();
      await runWithoutOwnedSessionTranscriptWrites(async () => {
        await (
          await openSessionManager()
        ).appendMessageAsync(
          makeAgentAssistantMessage({
            content: [{ type: "text", text: "Worker reply" }],
            timestamp: 21,
          }),
        );
      });
      return { payloads: replied ? [reply] : [], meta: { durationMs: 1 } };
    });
    const preparationStartedAtMs = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(preparationStartedAtMs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const execution = withOwnedSessionTranscriptWrites(
      {
        sessionTarget: { ...parentTarget, expectedWriterRunId: "parent-run" },
        assertCommitAllowed: () => {},
        withTranscriptWrite: async (write) => await write(),
      },
      () =>
        withSessionPlacementTurnAdmission(
          runIdentity(input.runId),
          {
            ...input,
            userTurnTranscriptRecorder: recorder,
            gatewayUiCommandTarget: { connId: "requesting-ui", profileId: "requester" },
            toolsAllow: ["browser"],
            workspaceDir: path.join(root, "stale-caller-workspace"),
            transcriptPrompt: "Canonical transcript request",
            extraSystemPrompt: "Keep the worker guidance.",
            onAgentEvent,
          },
          runLocal,
        ),
    );
    let result: Awaited<typeof execution>;
    try {
      await awaitGateBeforeSettlement(
        preparingWorkspace.promise,
        execution,
        "Worker settled before workspace preparation",
      );
      clock.mockReturnValue(preparationStartedAtMs + 6_000);
      await vi.advanceTimersByTimeAsync(1_000);
      resumePreparation.resolve();
      vi.useRealTimers();
      result = await execution;
    } finally {
      resumePreparation.resolve();
      vi.useRealTimers();
      await execution.catch(() => {});
      clock.mockRestore();
    }
    const conflictSummary =
      "Cloud result applied with 1 conflict(s); kept local versions: src/local.ts. Cloud versions are kept for at least 30 days; view one with `git show refs/openclaw/worker-results/";
    const notice = expect.stringContaining(conflictSummary);
    expect(result.meta.workspaceConflictNotice).toEqual(notice);
    if (replied) {
      expect(result.payloads).toEqual([{ text: notice, isStatusNotice: true }, reply]);
      expect(getReplyPayloadMetadata(result.payloads![1]!)).toEqual({ assistantMessageIndex: 0 });
    } else {
      expect(result.payloads).toEqual([{ text: notice }]);
    }
    await waitForSessionRunEnd(SESSION_ID, null);
    expect((await SessionManager.openAsync(parentTarget)).getPersistedEntries()).toEqual(
      parentEntries,
    );
    expect(runLocal).toHaveBeenCalledOnce();
    expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
    expect(placements.get(SESSION_ID)?.workspaceResultConflict).toMatchObject({
      paths: ["src/local.ts"],
      stagedResultRef: expect.stringMatching(/^refs\/openclaw\/worker-results\//u),
    });
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(reconcileWorkspace).toHaveBeenCalledTimes(2);
    expect(resumed).toEqual(["resume", "resume"]);
    expect(onAgentEvent).toHaveBeenCalledExactlyOnceWith({
      stream: "assistant",
      data: {
        text: expect.stringContaining(`${replied ? "Worker reply\n\n" : ""}${conflictSummary}`),
        delta: expect.stringContaining(`${replied ? "\n\n" : ""}${conflictSummary}`),
      },
    });
    const entries = (await openSessionManager()).getBranch();
    const conflictIndex = entries.findIndex(
      (entry) => entry.type === "custom_message" && entry.customType === "cloud-workspace-conflict",
    );
    expect(entries[conflictIndex]).toMatchObject({
      type: "custom_message",
      content: expect.stringContaining(conflictSummary),
      display: true,
    });
    expect(conflictIndex).toBeGreaterThan(
      entries.findLastIndex(
        (entry) => entry.type === "message" && entry.message.role === "assistant",
      ),
    );
    expect(
      (await openSessionManager())
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
        ),
    ).toContain("Canonical transcript request");
  };

  it.each([true, false])(
    "settles a delegated remote-exec conflict (reply: %s)",
    settleConflict,
    180_000,
  );

  // openclaw#1504: remote exec hands off before its local run sends the input, so the handoff
  // never names a consumer, even when an earlier candidate's local run sent it and was refused.
  it("never stamps a woken input at a remote-exec handoff after a refused candidate", async () => {
    const remote = path.join(root, "remote-workspace");
    await mkdir(remote);
    await seedActivePlacement("remote-exec", remote);
    const input = turn("remote-consuming-run");
    const inputDeliveries = [{ deliveryId: "delivery-1", sourceRunId: "delegate-run" }];
    const recorder = createUserTurnTranscriptRecorder({
      target: () => ({ ...sessionTarget, sessionEntry: undefined }),
      input: { text: input.prompt, inputDeliveries },
    });
    bindUserTurnInputRunId(recorder, input.runId);
    await recorder.persistApproved();
    // A local run through the real attempt boundary whose provider stream refuses the request.
    const refusal = new Error("synthetic provider refusal before dispatch");
    const runRefused = async () => {
      const { activeSession } = createSession();
      activeSession.agent.streamFn = vi.fn<StreamFn>(async () => {
        throw refusal;
      });
      const base = createBaseInput();
      await submitEmbeddedAttemptPrompt({
        ...base,
        attempt: { ...base.attempt, userTurnTranscriptRecorder: recorder },
        activeSession,
        promptActiveSession: async (_prompt, options) => {
          options?.preflightResult?.(true);
          const model = makeProviderModelFixture({
            id: "test-model",
            api: "openai-responses",
            provider: "openai",
            baseUrl: "https://example.invalid",
          });
          await activeSession.agent.streamFn(model, { messages: [] });
        },
      });
      return await localResult();
    };
    await expect(runRefused()).rejects.toBe(refusal);
    const environments = remoteExecEnvironment(
      async (command) =>
        await runCommandWithTimeout([...command.argv], {
          cwd: remote,
          input: command.input,
          timeoutMs: 5000,
        }),
    );
    try {
      const fallback = await createLauncher({ environments })
        .executeTurn(
          runIdentity(input.runId),
          { ...input, userTurnTranscriptRecorder: recorder },
          runRefused,
        )
        .catch((error: unknown) => error);
      expect(environments.startTunnel).toHaveBeenCalledOnce();
      expect(fallback).toBe(refusal);
      await recorder.waitForRuntimePersistence();

      const [stored] = (await openSessionManager()).getEntries();
      assert(stored?.type === "message", "Expected the committed event input");
      const message: unknown = stored.message;
      const metadata = isRecord(message) ? message["__openclaw"] : undefined;
      expect(metadata).toMatchObject({ inputDeliveries });
      expect(metadata).not.toHaveProperty("inputRunId");
    } finally {
      input.preparedRunAdmission.close();
    }
  });
});
