import path from "node:path";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { readSubagentRunAnnounceResult } from "../../agents/subagents/announce/subagent-announce-output.js";
import { subscribeSubagentRunChanges } from "../../agents/subagents/registry/subagent-registry-publication.js";
import {
  getSubagentRunByRunId,
  resumeSubagentRun,
  registerSubagentRun,
} from "../../agents/subagents/registry/subagent-registry.js";
import { settleSubagentRegistryPersistenceWork } from "../../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
  testing as registryTesting,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import {
  getRpcSourceExpiresAt,
  getRpcSourceIdentity,
} from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { resolveAgentRunExpiresAtMs } from "../chat-abort.js";
import { withPluginSubagentTestState } from "./agent.spawned-child.test-support.js";
import {
  backendGatewayClient,
  describe0AfterEach0,
  expectRecordFields,
  getAgentTestMocks,
  invokeAgent,
  makeContext,
  requireValue,
} from "./agent.test-harness.js";

const mocks = getAgentTestMocks();

describe("gateway agent follow-up activity", () => {
  afterEach(describe0AfterEach0);

  it.each([
    { label: "registered default child follow-up" },
    { label: "completed unlimited child follow-up", previousState: "completed", budget: 0 },
    { label: "yielded unlimited child follow-up", previousState: "yielded", budget: 0 },
    { label: "completed finite child follow-up", previousState: "completed", budget: 90 },
    { label: "yielded finite child follow-up", previousState: "yielded", budget: 90 },
    {
      label: "visible unlimited requester completion wake",
      budget: 0,
      sourceTool: "subagent_announce",
      visible: true,
    },
    {
      label: "nested finite requester completion wake",
      budget: 90,
      sourceTool: "subagent_announce",
    },
    {
      label: "visible unlimited requester settle wake",
      budget: 0,
      sourceTool: "subagent_settle",
      visible: true,
    },
    {
      label: "top-level requester default wake",
      sourceTool: "subagent_settle",
      unregistered: true,
    },
    {
      label: "top-level requester configured wake",
      sourceTool: "subagent_announce",
      unregistered: true,
      configuredTimeout: 1200,
    },
    { label: "explicit override on unlimited child", budget: 0, timeout: 25 },
    { label: "retired child uses the agent default", budget: 0, retired: true },
    {
      label: "recreated child uses the agent default",
      budget: 0,
      priorSessionId: "retired-session",
    },
    { label: "reset child uses the agent default", budget: 90, priorRevision: "retired-revision" },
    { label: "unbound unlimited registration", budget: 0, missingIdentity: true },
    { label: "initial unlimited registration", budget: 0, register: true },
    { label: "initial finite registration", budget: 90, register: true },
    { label: "recreated unlimited registration", budget: 0, register: true, recreate: true },
    { label: "recreated finite registration", budget: 90, register: true, recreate: true },
    { label: "successor finite registration", budget: 90, register: true, replace: true },
    { label: "redirected transcript", budget: 0, hiddenTranscript: true },
    { label: "unversioned initial registration", budget: 0, register: true, unversioned: true },
    {
      label: "unversioned reset registration",
      budget: 90,
      register: true,
      unversioned: true,
      revise: true,
    },
  ])(
    "preserves timeout policy and prior completion for $label",
    async ({
      previousState,
      budget,
      sourceTool = "sessions_send",
      visible,
      unregistered,
      configuredTimeout,
      timeout,
      retired,
      priorSessionId,
      priorRevision,
      missingIdentity,
      register,
      recreate,
      unversioned,
      revise,
      replace,
      hiddenTranscript,
    }) => {
      await withPluginSubagentTestState("openclaw-parent-followup-", async ({ stateDir: root }) => {
        await resetSubagentRegistryForTests({ persist: false });
        const requesterSessionKey = "agent:main:main";
        const childSessionKey = unregistered
          ? "agent:main:dashboard:parent"
          : visible
            ? "agent:main:dashboard:review"
            : "agent:main:subagent:review";
        const cfg =
          configuredTimeout === undefined
            ? {}
            : { agents: { defaults: { timeoutSeconds: configuredTimeout } } };
        mocks.loadConfigReturn = cfg;
        const previousRunId = "previous-review";
        const runId = "continued-review";
        if (!unregistered && !register) {
          await addSubagentRunForTests({
            runId: previousRunId,
            runTimeoutSeconds: budget,
            childSessionKey,
            requesterSessionKey,
            requesterDisplayKey: requesterSessionKey,
            task: "Review the candidate",
            childSessionIdentity: missingIdentity
              ? undefined
              : {
                  sessionId: priorSessionId ?? "spawned-child-session",
                  lifecycleRevision: priorRevision ?? "current-revision",
                },
            execution: {
              status: "terminal",
              startedAt: 1,
              endedAt: 2,
              ...(retired ? { suppressSessionEffects: true } : {}),
              transcriptTarget: hiddenTranscript ? { sessionId: "hidden-transcript" } : undefined,
            },
            ...(previousState === "yielded" ? { pauseReason: "sessions_yield" as const } : {}),
            expectsCompletionMessage: true,
          });
        }
        if (sourceTool !== "sessions_send") {
          await addSubagentRunForTests({
            runId: "settled-grandchild",
            childSessionKey: "agent:main:subagent:grandchild",
            requesterSessionKey: childSessionKey,
            requesterDisplayKey: childSessionKey,
            task: "Report findings",
            startedAt: 1,
            endedAt: 2,
            runTimeoutSeconds: 1,
          });
        }
        mocks.updateSessionStore.mockResolvedValue(undefined);
        const storePath = path.join(root, "agents", "main", "sessions", "sessions.json");
        mocks.userTurnStorePath = storePath;
        let currentEntry = {
          sessionId: "spawned-child-session",
          lifecycleRevision: unversioned ? undefined : "current-revision",
          updatedAt: Date.now(),
          spawnedBy: requesterSessionKey,
          label: "Candidate review",
        };
        mocks.loadSessionEntry.mockImplementation(() => ({
          cfg,
          storePath,
          entry: currentEntry,
          canonicalKey: childSessionKey,
        }));
        if (register) {
          await registerSubagentRun({
            runId: previousRunId,
            childSessionKey,
            childAgentId: "main",
            requesterSessionKey,
            requesterDisplayKey: requesterSessionKey,
            task: "Review the candidate",
            cleanup: "keep",
            runTimeoutSeconds: budget,
            sessionEntry: currentEntry,
          });
          if (replace) {
            const { replaceSubagentRunAfterSteerCore } = await vi.importActual<
              typeof import("../../agents/subagents/registry/subagent-registry.js")
            >("../../agents/subagents/registry/subagent-registry.js");
            expect(
              await replaceSubagentRunAfterSteerCore({
                previousRunId,
                nextRunId: "successor-review",
              }),
            ).toBe(true);
          }
          if (recreate) {
            currentEntry = {
              ...currentEntry,
              sessionId: "recreated-child-session",
              lifecycleRevision: "recreated-revision",
            };
          } else if (revise) {
            currentEntry = { ...currentEntry, lifecycleRevision: "new-revision" };
          }
        }
        const previousRun = structuredClone(await getSubagentRunByChildSessionKey(childSessionKey));
        const run = createDeferred<{ payloads: []; meta: { durationMs: number } }>();
        mocks.agentCommand.mockReturnValueOnce(run.promise);
        const context = makeContext();
        const request = {
          message: "Continue reviewing the new changes",
          sessionKey: childSessionKey,
          idempotencyKey: runId,
          ...(timeout === undefined ? {} : { timeout }),
          inputProvenance: {
            kind: "inter_session" as const,
            sourceSessionKey:
              sourceTool === "sessions_send"
                ? requesterSessionKey
                : "agent:main:subagent:grandchild",
            sourceTool,
          },
        };
        const terminal = createDeferred();
        const respond = vi.fn((ok, payload) => {
          if (!ok || payload?.status === "ok" || payload?.status === "error") {
            terminal.resolve();
          }
        });
        try {
          const pending = invokeAgent(request, {
            context,
            respond,
            reqId: runId,
            client: backendGatewayClient(),
          });
          await pending;
          const expectedSeconds =
            timeout ??
            (unregistered ||
            retired ||
            priorSessionId ||
            priorRevision ||
            missingIdentity ||
            recreate ||
            revise
              ? undefined
              : (budget ?? 0));
          expect(mocks.agentCommand.mock.calls.at(-1)?.[0].timeout).toBe(
            expectedSeconds?.toString(),
          );
          const source = rpcSourceTesting.get(runId);
          const identity = source && getRpcSourceIdentity(source);
          expect(identity?.sessionKey).toBe(childSessionKey);
          expect(identity?.sessionId).toBe(currentEntry.sessionId);
          expect(mocks.agentCommand.mock.calls.at(-1)?.[0].sessionId).toBe(currentEntry.sessionId);
          const admitted = requireValue(source, "admitted source missing");
          const expectedMs =
            expectedSeconds === 0
              ? MAX_TIMER_TIMEOUT_MS
              : (expectedSeconds ?? configuredTimeout ?? 172_800) * 1000;
          expect(getRpcSourceExpiresAt(admitted)).toBe(
            resolveAgentRunExpiresAtMs({
              now: requireValue(admitted.adapter.timing, "source timing missing").queuedAtMs,
              timeoutMs: expectedMs,
            }),
          );
          const callCount = mocks.agentCommand.mock.calls.length;
          await invokeAgent(request, { context, reqId: "replay", client: backendGatewayClient() });
          expect(mocks.agentCommand).toHaveBeenCalledTimes(callCount);
        } finally {
          run.resolve({ payloads: [], meta: { durationMs: 1 } });
          await terminal.promise;
          expectRecordFields(context.dedupe.get(`agent:${runId}`)?.payload, { status: "ok" });
        }
        expect(await getSubagentRunByChildSessionKey(childSessionKey)).toEqual(previousRun);
      });
    },
  );
});

describe("gateway agent completed-child delivery", () => {
  afterEach(describe0AfterEach0);

  for (const boundary of ["transcript read", "delivery admission"] as const) {
    it(`announces both executions when follow-up starts during the first ${boundary}`, async ({
      signal,
    }) => {
      await withPluginSubagentTestState("openclaw-followup-delivery-", async ({ stateDir }) => {
        const registry = await vi.importActual<
          typeof import("../../agents/subagents/registry/subagent-registry.js")
        >("../../agents/subagents/registry/subagent-registry.js");
        const reads = await vi.importActual<
          typeof import("../../agents/subagents/registry/subagent-registry-read.js")
        >("../../agents/subagents/registry/subagent-registry-read.js");
        mocks.getLatestSubagentRunByChildSessionKey.mockImplementation(
          reads.getLatestSubagentRunByChildSessionKey,
        );
        mocks.replaceSubagentRunAfterSteer.mockImplementation(
          registry.replaceSubagentRunAfterSteerCore,
        );
        const childSessionKey = "agent:main:dashboard:kept-child";
        const requesterSessionKey = "agent:main:main";
        const firstRunId = "first-execution";
        const secondRunId = "second-execution";
        const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
        const entry = {
          sessionId: "kept-child-session",
          lifecycleRevision: "kept-child-revision",
          spawnedBy: requesterSessionKey,
          updatedAt: Date.now(),
        };
        sessionAccessor.ensureSessionEntrySync(
          { agentId: "main", storePath, sessionKey: childSessionKey },
          entry,
        );
        sessionAccessor.ensureSessionEntrySync(
          { agentId: "main", storePath, sessionKey: requesterSessionKey },
          {
            sessionId: "parent-session",
            lifecycleRevision: "parent-revision",
            updatedAt: Date.now(),
          },
        );
        mocks.userTurnStorePath = storePath;
        mocks.loadSessionEntry.mockReturnValue({
          cfg: {},
          storePath,
          entry,
          canonicalKey: childSessionKey,
        });
        mocks.updateSessionStore.mockResolvedValue(undefined);
        await addSubagentRunForTests({
          runId: firstRunId,
          childSessionKey,
          childSessionIdentity: entry,
          requesterSessionKey,
          requesterDisplayKey: requesterSessionKey,
          task: "First task",
          cleanup: "keep",
          spawnMode: "session",
          expectsCompletionMessage: true,
          completionTarget: "parent",
          generation: 1,
          createdAt: Date.now() - 20,
          execution: {
            status: "terminal",
            startedAt: Date.now() - 20,
            endedAt: Date.now() - 10,
            outcome: { status: "ok" },
            transcriptTarget: {
              agentId: "main",
              storePath,
              sessionKey: childSessionKey,
              sessionId: entry.sessionId,
            },
          },
          completion: {
            required: true,
            terminalReply: { disposition: "visible", text: "FIRST_ONLY" },
          },
          delivery: { status: "pending" },
        });
        const paused = createDeferred();
        const release = createDeferred();
        const firstAnnounceFinished = createDeferred();
        const secondAnnounceFinished = createDeferred();
        const receipts = new Map([
          [firstRunId, createDeferred()],
          [secondRunId, createDeferred()],
        ]);
        const unsubscribe = subscribeSubagentRunChanges("persistence", () => {
          for (const [runId, receipt] of receipts) {
            if (getSubagentRunByRunId(runId)?.cleanupCompletedAt) {
              receipt.resolve();
            }
          }
        });
        const handoffs: { runId: string; task: string; text?: string }[] = [];
        mocks.deliverSubagentResult.mockImplementation(async (run) => {
          const { text } = await readSubagentRunAnnounceResult(run);
          if (run.runId === firstRunId && boundary === "delivery admission") {
            paused.resolve();
            await release.promise;
          }
          handoffs.push({ runId: run.runId, task: run.task, text });
          (run.runId === firstRunId ? firstAnnounceFinished : secondAnnounceFinished).resolve();
        });
        const transcript = vi
          .spyOn(sessionAccessor, "findTranscriptEvent")
          .mockImplementation(async (_target, match) => {
            expect(match.kind).toBe("visible-final");
            if (match.kind !== "visible-final") {
              throw new Error("Expected an exact-run visible transcript read");
            }
            if (match.runId === firstRunId && boundary !== "delivery admission") {
              paused.resolve();
              await release.promise;
            }
            return {
              event: {
                type: "message",
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: [
                    {
                      type: "text",
                      text: match.runId === firstRunId ? "FIRST_ONLY" : "SECOND_ONLY",
                    },
                  ],
                  __openclaw: { runId: match.runId },
                },
              },
            };
          });
        const provider = createDeferred<{
          payloads: { text: string }[];
          meta: { durationMs: number };
        }>();
        const secondWait = createDeferred<{
          status: "ok";
          startedAt: number;
          endedAt: number;
          terminalReply: { disposition: "visible"; text: string };
        }>();
        const commandStarted = createDeferred();
        mocks.agentCommand.mockImplementationOnce(() => {
          commandStarted.resolve();
          return provider.promise;
        });
        mocks.registryCallGateway.mockImplementation(async (request) => {
          if (request.method !== "agent.wait") {
            throw new Error(`Unexpected child-session effect: ${request.method}`);
          }
          expect(request.params).toMatchObject({ runId: secondRunId });
          return await secondWait.promise;
        });
        const context = makeContext();
        const client = backendGatewayClient();
        const terminal = createDeferred();
        const respond = vi.fn((ok, payload) => {
          if (!ok || payload?.status === "ok" || payload?.status === "error") {
            terminal.resolve();
          }
        });
        let admitted = false;
        try {
          resumeSubagentRun(firstRunId);
          await withinTest(paused.promise, signal);
          await invokeAgent(
            {
              sessionKey: childSessionKey,
              message: "Second task",
              idempotencyKey: secondRunId,
            },
            { context, respond, reqId: secondRunId, client, flushDispatch: false },
          );
          admitted = true;
          await withinTest(commandStarted.promise, signal);
          expect(getSubagentRunByRunId(secondRunId)).toMatchObject({
            generation: 2,
            task: "Second task",
            execution: { status: "running" },
          });
          release.resolve();
          await withinTest(firstAnnounceFinished.promise, signal);
          expect(handoffs).toEqual([{ runId: firstRunId, task: "First task", text: "FIRST_ONLY" }]);
          await withinTest(receipts.get(firstRunId)!.promise, signal);
          expect(getSubagentRunByRunId(firstRunId)?.delivery).toMatchObject({
            status: "delivered",
            deliveredAt: expect.any(Number),
          });
          expect(getSubagentRunByRunId(secondRunId)).toMatchObject({
            execution: { status: "running" },
            delivery: { status: "pending" },
            cleanupHandled: false,
          });
          expect(
            sessionAccessor.loadSessionEntryReadOnly({
              agentId: "main",
              storePath,
              sessionKey: childSessionKey,
            }),
          ).toMatchObject(entry);
          provider.resolve({ payloads: [{ text: "SECOND_ONLY" }], meta: { durationMs: 1 } });
          secondWait.resolve({
            status: "ok",
            startedAt: Date.now() - 1,
            endedAt: Date.now(),
            terminalReply: { disposition: "visible", text: "SECOND_ONLY" },
          });
          await withinTest(terminal.promise, signal);
          await withinTest(secondAnnounceFinished.promise, signal);
          await withinTest(receipts.get(secondRunId)!.promise, signal);
          expect(handoffs).toHaveLength(2);
          expect(handoffs[1]).toEqual({
            runId: secondRunId,
            task: "Second task",
            text: "SECOND_ONLY",
          });
          expect(getSubagentRunByRunId(secondRunId)?.delivery).toMatchObject({
            status: "delivered",
            deliveredAt: expect.any(Number),
          });
          resumeSubagentRun(firstRunId);
          resumeSubagentRun(secondRunId);
          await registryTesting.sweepOnceForTests();
          await settleSubagentRegistryPersistenceWork();
          expect(handoffs).toHaveLength(2);
        } finally {
          release.resolve();
          provider.resolve({ payloads: [{ text: "SECOND_ONLY" }], meta: { durationMs: 1 } });
          secondWait.resolve({
            status: "ok",
            startedAt: Date.now() - 1,
            endedAt: Date.now(),
            terminalReply: { disposition: "visible", text: "SECOND_ONLY" },
          });
          if (admitted) {
            await terminal.promise;
          }
          await resetSubagentRegistryForTests({ persist: false });
          unsubscribe();
          transcript.mockRestore();
          mocks.getLatestSubagentRunByChildSessionKey.mockReset();
          mocks.replaceSubagentRunAfterSteer.mockReset();
        }
      });
    });
  }
});
