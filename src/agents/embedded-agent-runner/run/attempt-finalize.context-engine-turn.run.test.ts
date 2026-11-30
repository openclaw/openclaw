// Host-side behavior for openclaw/openclaw#200471: ctx.contextEngineTurn is a
// correlation key. These drive the real runner path the way the #172031 regression
// does (durable admission, a real tool round, turn completion, durable
// finalization, before-run outbox drain) with a durable engine fixture:
//   ACCEPTED   - the candidate attempt's agent_end carries
//                contextEngineTurn.logicalTurnId, and the engine's commitTurn later
//                receives that same id as advancementKey.
//   DECLINED   - the outer run declines acceptance (yielded result through the real
//                canAdvanceContextEngineTurn gate) after agent_end already carried
//                the field; commitTurn is never called for that id and the lease
//                discards the admitted intent, so a plugin that kept fallback
//                capture is the only owner of that turn.
//   LATE COMMIT - an accepted turn whose outbox commit fails during finalize is
//                recovered by the next run's before-run drain, still under the same id.
// The only module boundary mocked is agent-end-side-effects.js (plugin hook
// dispatch), used to observe the agent_end context; the field stamping, the
// admission/outbox machinery, and the engine dispatch are real.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  readActiveTranscriptEntryAnchor,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { loadSessionEntryForAdmission } from "../../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { createSessionActorFactory } from "../../../config/sessions/session-actor-durable.js";
import { withOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { readDatabasePathIdentitySync } from "../../../infra/sqlite-worker-identity.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import {
  drainPendingContextEngineTurnsBeforeRun,
  finalizeAcceptedContextEngineTurn,
} from "../../harness/context-engine-turn-attempt.js";
import {
  createTurnEngine,
  createTurnFacts,
  createTurnLease,
} from "../../harness/context-engine-turn.test-support.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "../../sessions/agent-session-loop-resource-loader.test-support.js";
import {
  captureCompletedTurnMessageAnchor,
  completedTurnMessageAnchor,
} from "../../sessions/session-manager-message-anchor.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { canAdvanceContextEngineTurn } from "../run-entry-terminal.js";
import { completeEmbeddedAttemptAfterTurn } from "./attempt-finalize.js";
import { createAttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import {
  createBaseInput,
  sessionId as modelPromptSessionId,
} from "./attempt-prompt-submit.test-support.js";
import { createUserTranscriptContextRegistry } from "./attempt-user-transcript-context-registry.js";

registerAgentSessionLoopTestLifecycle();

const agentEnd = vi.hoisted(() => ({ runAgentEndSideEffects: vi.fn(async () => undefined) }));
vi.mock("../../harness/agent-end-side-effects.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runAgentEndSideEffects: agentEnd.runAgentEndSideEffects,
  runAgentEndSideEffectsAsync: agentEnd.runAgentEndSideEffects,
}));

const sessionId = modelPromptSessionId;
type Session = Awaited<ReturnType<typeof createTestSession>>["session"];
type Submission = Parameters<typeof submitEmbeddedAttemptPrompt>[0];

function submit(session: Session, input: Partial<Submission>) {
  return submitEmbeddedAttemptPrompt({
    ...createBaseInput(),
    activeSession: session,
    withTranscriptWrite: (write) => withSessionManagerWrite(session.sessionManager, write),
    promptActiveSession: (prompt, options) => session.prompt(prompt, options),
    ...input,
  });
}

function settled() {
  return {
    sessionIdUsed: sessionId,
    promptError: undefined,
    messagesSnapshot: [],
    lastCallUsage: undefined,
    promptCache: undefined,
    compactionOccurredThisAttempt: false,
  } as never;
}

function promptState(leafId: string) {
  return {
    yieldAborted: false,
    transcriptLeafId: leafId,
    promptStartedAt: Date.now(),
  } as never;
}

function agentEndContextEngineTurn() {
  const call = agentEnd.runAgentEndSideEffects.mock.calls.at(-1)?.[0] as
    | {
        ctx?: {
          contextEngineTurn?: { logicalTurnId: string; enginePluginId?: string };
          completedTurn?: { sessionId: string; entryId: string };
        };
      }
    | undefined;
  return call?.ctx;
}

function readOutboxRow(storePath: string, advancementKey: string) {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    return db
      .prepare("SELECT payload_json FROM context_engine_turn_outbox WHERE advancement_key = ?")
      .get(advancementKey) as { payload_json: string } | undefined;
  } finally {
    db.close();
  }
}

function walkBackTerminalEntryId(manager: SessionManager): string | null {
  let entryId = manager.getLeafId();
  while (entryId) {
    const entry = manager.getEntry(entryId);
    if (!entry || entry.type !== "custom" || entry.customType !== "openclaw.cache-ttl") {
      return entry ? entryId : null;
    }
    entryId = entry.parentId;
  }
  return null;
}

describe("agent_end contextEngineTurn correlation through a real run (#200471)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("ACCEPTED: agent_end carries the candidate's logicalTurnId and commitTurn receives it as the advancement key", async () => {
    await withOpenClawTestState({ label: "agent-end-turn-accepted" }, async (state) => {
      const target = {
        agentId: "main",
        sessionId,
        sessionKey: "agent:main:agent-end-turn-accepted",
        storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
      };
      setRuntimeConfigSnapshot({});
      await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
      const { databaseClaim } = await loadSessionEntryForAdmission(target);
      if (!("kind" in databaseClaim) || databaseClaim.kind !== "worker" || !databaseClaim.reader) {
        throw new Error("Expected an admitted durable reader");
      }
      const reader = databaseClaim.reader;
      const identity = readDatabasePathIdentitySync(reader.database.path);
      const assertCurrent = () => reader.assertCurrent();
      const actor = await createSessionActorFactory(reader.database).acquire(
        {
          sessionKey: target.sessionKey,
          database: {
            kind: "file",
            physicalIdentity: identity.key.slice(5),
            birthtime: identity.birthtime,
            nativeLocation: reader.database.path,
          },
        },
        { assertCurrent, assertReadable: assertCurrent },
      );
      if ("kind" in actor) {
        throw new Error("Expected a durable session actor");
      }
      try {
        await actor.read({ assertCurrent, authorize: assertCurrent });
        await withOwnedSessionTranscriptWrites(
          {
            sessionTarget: target,
            sessionReader: reader,
            sessionActor: { actor, database: reader.database },
            withTranscriptWrite: async (write) => write(),
          },
          async () => {
            const manager = await SessionManager.openAsync(target, state.workspaceDir);
            const contexts = createUserTranscriptContextRegistry();
            const recorder = createUserTurnTranscriptRecorder({
              input: { text: "run one", timestamp: 1, idempotencyKey: "accepted:user" },
              target: { ...target, sessionEntry: { sessionId, updatedAt: 1 } },
            });

            const committedKeys: string[] = [];
            const commitTurn = vi.fn<NonNullable<ContextEngine["commitTurn"]>>(async (turn) => {
              committedKeys.push(turn.advancementKey);
              return { status: "committed" as const };
            });
            const engine = createTurnEngine(commitTurn);
            const lease = createTurnLease(engine);
            const warn = vi.fn();
            const onContextEngineTurnCandidate = vi.fn();

            const toolExecutions: string[] = [];
            const { session } = await createTestSession({
              sessionManager: manager,
              customTools: toToolDefinitions([
                {
                  name: "correlation_probe",
                  description: "Executes once during the accepted-turn run.",
                  parameters: { type: "object", properties: {}, additionalProperties: false },
                  execute: async () => {
                    toolExecutions.push("correlation_probe");
                    return { title: "Probe", details: { status: "completed", value: "ok" } };
                  },
                },
              ]),
              resourceLoader: await createResourceLoader(),
            });
            const convert = session.agent.convertToLlm;
            session.agent.convertToLlm = async (messages) => convert(messages);
            guardSessionManager(manager, {
              preparedUserTurnMessage: recorder.message,
              preparedUserTurnTranscriptRecorder: recorder,
              onUserMessagePersisted: (message, runtimeMessage) => {
                if (runtimeMessage) {
                  contexts.record(runtimeMessage, message);
                }
              },
            });

            const modelRequests: unknown[] = [];
            streamMocks.streamSimple.mockImplementation((model) => {
              modelRequests.push(1);
              if (modelRequests.length === 1) {
                return createAssistantResultStream(
                  createAssistant(
                    model,
                    [
                      { type: "text", text: "Calling the probe." },
                      {
                        type: "toolCall",
                        id: "call_probe",
                        name: "correlation_probe",
                        arguments: {},
                      },
                    ],
                    "toolUse",
                  ),
                );
              }
              return createAssistantResultStream(createAssistant(model, "Done one."));
            });

            // Run begin: install the admission handler and enqueue the durable intent.
            await drainPendingContextEngineTurnsBeforeRun({
              recorder,
              sessionTarget: target,
              lease,
              warn,
            });

            // The real run: one tool round, then completion.
            await submit(session, {
              attempt: { sessionId, userTurnTranscriptRecorder: recorder },
              transcriptPrompt: "run one",
              getUserTranscriptContexts: () => contexts.list(),
            });
            expect(toolExecutions).toEqual(["correlation_probe"]);
            expect(session.getLastAssistantText()).toBe("Done one.");

            const finalReceipt = recorder.getAdmissionReceipt();
            expect(finalReceipt).toBeDefined();
            const logicalTurnId = finalReceipt!.logicalTurnId;
            const outboxRow = readOutboxRow(target.storePath, logicalTurnId);
            expect(outboxRow).toBeDefined();

            const terminalEntryId = walkBackTerminalEntryId(manager);
            expect(terminalEntryId).toBeTruthy();
            const committedAnchor = captureCompletedTurnMessageAnchor(manager, terminalEntryId);
            expect(committedAnchor).toBeDefined();

            // Attempt finalize: the candidate is recorded and agent_end is stamped.
            const input = {
              runAbortController: new AbortController(),
              attempt: {
                onContextEngineTurnCandidate,
                userTurnTranscriptRecorder: recorder,
                sessionKey: target.sessionKey,
                sessionTarget: target,
                runId: "run-1",
                sessionId,
                provider: "fixture-provider",
                modelId: "fixture-model",
                model: { contextWindow: 200000 },
                bootstrapContextRunKind: "chat",
                config: {},
                contextTokenBudget: 180000,
                [completedTurnMessageAnchor]: committedAnchor,
              },
              activeContextEngine: engine,
              agentDir: state.agentDir("main"),
              resolveActiveContextEnginePluginId: () => "fixture-engine-plugin",
              state: { terminal: { kind: "ok" } },
              sessionLock: {
                withOwnedTranscriptWrite: (write: () => unknown) =>
                  withSessionManagerWrite(manager, write),
              },
              setup: { effectiveWorkspace: state.workspaceDir, sessionAgentId: "main" },
              prepared: {
                promptToolPolicy: { current: { uncompactedEffectiveTools: [] } },
                sessionRuntime: {
                  agentSession: { hookRunner: {} },
                  contextGuards: { getAfterTurnCheckpoint: () => undefined },
                  sessionManager: manager,
                  state: { prePromptMessageCount: 0 },
                },
                bootstrap: { shouldRecordCompletedBootstrapTurn: false },
                bundleTools: { uncompactedEffectiveTools: [] },
                toolBase: { nestedToolActivityState: createAttemptNestedToolActivityState() },
              },
              diagnostics: { diagnosticTrace: {} },
            } as never;
            await completeEmbeddedAttemptAfterTurn(
              input,
              settled(),
              promptState(manager.getLeafId()),
            );

            // agent_end carried the correlation key for the recorded candidate.
            expect(onContextEngineTurnCandidate).toHaveBeenCalledOnce();
            const recordedFacts = onContextEngineTurnCandidate.mock.calls[0][0] as {
              boundary: { admission: { logicalTurnId: string } };
            };
            expect(recordedFacts.boundary.admission.logicalTurnId).toBe(logicalTurnId);
            expect(agentEndContextEngineTurn()?.contextEngineTurn).toEqual({
              logicalTurnId,
              enginePluginId: "fixture-engine-plugin",
            });

            // The outer runner accepts the turn through the real gate.
            expect(
              canAdvanceContextEngineTurn({
                result: { meta: {} } as never,
                fallbackOutcome: "completed",
                terminal: { outcome: { status: "ok" } } as never,
              }),
            ).toBe(true);

            const terminal = readActiveTranscriptEntryAnchor({
              ...target,
              entryId: terminalEntryId!,
            });
            expect(terminal).toBeDefined();
            const facts = createTurnFacts(
              { admission: finalReceipt!, terminal: terminal! },
              target,
            );
            await finalizeAcceptedContextEngineTurn({ facts, lease, warn });

            // commitTurn receives the same id the plugin saw on agent_end.
            expect(committedKeys).toEqual([logicalTurnId]);
            expect(readOutboxRow(target.storePath, logicalTurnId)).toBeUndefined();
          },
        );
      } finally {
        await actor.release();
        await databaseClaim.release();
      }
    });
  });

  it("DECLINED: a yielded outer run keeps the field on agent_end but never commits that id", async () => {
    await withOpenClawTestState({ label: "agent-end-turn-declined" }, async (state) => {
      const target = {
        agentId: "main",
        sessionId,
        sessionKey: "agent:main:agent-end-turn-declined",
        storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
      };
      setRuntimeConfigSnapshot({});
      await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
      const { databaseClaim } = await loadSessionEntryForAdmission(target);
      if (!("kind" in databaseClaim) || databaseClaim.kind !== "worker" || !databaseClaim.reader) {
        throw new Error("Expected an admitted durable reader");
      }
      const reader = databaseClaim.reader;
      const identity = readDatabasePathIdentitySync(reader.database.path);
      const assertCurrent = () => reader.assertCurrent();
      const actor = await createSessionActorFactory(reader.database).acquire(
        {
          sessionKey: target.sessionKey,
          database: {
            kind: "file",
            physicalIdentity: identity.key.slice(5),
            birthtime: identity.birthtime,
            nativeLocation: reader.database.path,
          },
        },
        { assertCurrent, assertReadable: assertCurrent },
      );
      if ("kind" in actor) {
        throw new Error("Expected a durable session actor");
      }
      try {
        await actor.read({ assertCurrent, authorize: assertCurrent });
        await withOwnedSessionTranscriptWrites(
          {
            sessionTarget: target,
            sessionReader: reader,
            sessionActor: { actor, database: reader.database },
            withTranscriptWrite: async (write) => write(),
          },
          async () => {
            const manager = await SessionManager.openAsync(target, state.workspaceDir);
            const contexts = createUserTranscriptContextRegistry();
            const recorder = createUserTurnTranscriptRecorder({
              input: { text: "run one", timestamp: 1, idempotencyKey: "declined:user" },
              target: { ...target, sessionEntry: { sessionId, updatedAt: 1 } },
            });

            const commitTurn = vi.fn<NonNullable<ContextEngine["commitTurn"]>>(async () => ({
              status: "committed" as const,
            }));
            const engine = createTurnEngine(commitTurn);
            const lease = createTurnLease(engine);
            const warn = vi.fn();
            const onContextEngineTurnCandidate = vi.fn();

            const { session } = await createTestSession({
              sessionManager: manager,
              customTools: toToolDefinitions([]),
              resourceLoader: await createResourceLoader(),
            });
            const convert = session.agent.convertToLlm;
            session.agent.convertToLlm = async (messages) => convert(messages);
            guardSessionManager(manager, {
              preparedUserTurnMessage: recorder.message,
              preparedUserTurnTranscriptRecorder: recorder,
              onUserMessagePersisted: (message, runtimeMessage) => {
                if (runtimeMessage) {
                  contexts.record(runtimeMessage, message);
                }
              },
            });

            streamMocks.streamSimple.mockImplementation((model) =>
              createAssistantResultStream(createAssistant(model, "Done one.")),
            );

            await drainPendingContextEngineTurnsBeforeRun({
              recorder,
              sessionTarget: target,
              lease,
              warn,
            });
            await submit(session, {
              attempt: { sessionId, userTurnTranscriptRecorder: recorder },
              transcriptPrompt: "run one",
              getUserTranscriptContexts: () => contexts.list(),
            });

            const finalReceipt = recorder.getAdmissionReceipt();
            expect(finalReceipt).toBeDefined();
            const logicalTurnId = finalReceipt!.logicalTurnId;
            expect(readOutboxRow(target.storePath, logicalTurnId)).toBeDefined();

            const terminalEntryId = walkBackTerminalEntryId(manager);
            expect(terminalEntryId).toBeTruthy();
            const committedAnchor = captureCompletedTurnMessageAnchor(manager, terminalEntryId);
            expect(committedAnchor).toBeDefined();

            const input = {
              runAbortController: new AbortController(),
              attempt: {
                onContextEngineTurnCandidate,
                userTurnTranscriptRecorder: recorder,
                sessionKey: target.sessionKey,
                sessionTarget: target,
                runId: "run-1",
                sessionId,
                provider: "fixture-provider",
                modelId: "fixture-model",
                model: { contextWindow: 200000 },
                bootstrapContextRunKind: "chat",
                config: {},
                contextTokenBudget: 180000,
                [completedTurnMessageAnchor]: committedAnchor,
              },
              activeContextEngine: engine,
              agentDir: state.agentDir("main"),
              resolveActiveContextEnginePluginId: () => "fixture-engine-plugin",
              state: { terminal: { kind: "ok" } },
              sessionLock: {
                withOwnedTranscriptWrite: (write: () => unknown) =>
                  withSessionManagerWrite(manager, write),
              },
              setup: { effectiveWorkspace: state.workspaceDir, sessionAgentId: "main" },
              prepared: {
                promptToolPolicy: { current: { uncompactedEffectiveTools: [] } },
                sessionRuntime: {
                  agentSession: { hookRunner: {} },
                  contextGuards: { getAfterTurnCheckpoint: () => undefined },
                  sessionManager: manager,
                  state: { prePromptMessageCount: 0 },
                },
                bootstrap: { shouldRecordCompletedBootstrapTurn: false },
                bundleTools: { uncompactedEffectiveTools: [] },
                toolBase: { nestedToolActivityState: createAttemptNestedToolActivityState() },
              },
              diagnostics: { diagnosticTrace: {} },
            } as never;
            await completeEmbeddedAttemptAfterTurn(
              input,
              settled(),
              promptState(manager.getLeafId()),
            );

            // agent_end already carried the field for the recorded candidate.
            expect(agentEndContextEngineTurn()?.contextEngineTurn).toEqual({
              logicalTurnId,
              enginePluginId: "fixture-engine-plugin",
            });
            expect(onContextEngineTurnCandidate).toHaveBeenCalledOnce();

            // The outer run declines acceptance through the real gate: a yielded
            // result. (Only the outer-run meta is synthetic here; the full
            // run-entry loop sits above this seam.)
            expect(
              canAdvanceContextEngineTurn({
                result: { meta: { yielded: true } } as never,
                fallbackOutcome: "completed",
                terminal: { outcome: { status: "ok" } } as never,
              }),
            ).toBe(false);

            // Run end without acceptance: the lease disposal path discards the
            // admitted intent, exactly as retainAdmission registered it.
            expect(lease.onDispose).toHaveBeenCalled();
            for (const call of lease.onDispose.mock.calls) {
              await call[1]();
            }
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining(`discarded unaccepted turn advancement: ${logicalTurnId}`),
            );

            // commitTurn is never called for that id: the plugin that recorded the
            // agent_end capture under logicalTurnId remains its only owner.
            expect(commitTurn).not.toHaveBeenCalled();
            expect(readOutboxRow(target.storePath, logicalTurnId)).toBeUndefined();
          },
        );
      } finally {
        await actor.release();
        await databaseClaim.release();
      }
    });
  });

  it("LATE COMMIT: an accepted turn's outbox commit is recovered by the next run under the same id", async () => {
    await withOpenClawTestState({ label: "agent-end-turn-late-commit" }, async (state) => {
      const target = {
        agentId: "main",
        sessionId,
        sessionKey: "agent:main:agent-end-turn-late-commit",
        storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
      };
      setRuntimeConfigSnapshot({});
      await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
      const { databaseClaim } = await loadSessionEntryForAdmission(target);
      if (!("kind" in databaseClaim) || databaseClaim.kind !== "worker" || !databaseClaim.reader) {
        throw new Error("Expected an admitted durable reader");
      }
      const reader = databaseClaim.reader;
      const identity = readDatabasePathIdentitySync(reader.database.path);
      const assertCurrent = () => reader.assertCurrent();
      const actor = await createSessionActorFactory(reader.database).acquire(
        {
          sessionKey: target.sessionKey,
          database: {
            kind: "file",
            physicalIdentity: identity.key.slice(5),
            birthtime: identity.birthtime,
            nativeLocation: reader.database.path,
          },
        },
        { assertCurrent, assertReadable: assertCurrent },
      );
      if ("kind" in actor) {
        throw new Error("Expected a durable session actor");
      }
      try {
        await actor.read({ assertCurrent, authorize: assertCurrent });
        await withOwnedSessionTranscriptWrites(
          {
            sessionTarget: target,
            sessionReader: reader,
            sessionActor: { actor, database: reader.database },
            withTranscriptWrite: async (write) => write(),
          },
          async () => {
            const manager = await SessionManager.openAsync(target, state.workspaceDir);
            const contexts = createUserTranscriptContextRegistry();
            const recorder = createUserTurnTranscriptRecorder({
              input: { text: "run one", timestamp: 1, idempotencyKey: "late:user" },
              target: { ...target, sessionEntry: { sessionId, updatedAt: 1 } },
            });

            const committedKeys: string[] = [];
            let engineAvailable = false;
            const commitTurn = vi.fn<NonNullable<ContextEngine["commitTurn"]>>(async (turn) => {
              committedKeys.push(turn.advancementKey);
              if (!engineAvailable) {
                throw new Error("engine unavailable during first finalize");
              }
              return { status: "committed" as const };
            });
            const engine = createTurnEngine(commitTurn);
            const lease = createTurnLease(engine);
            const warn = vi.fn();
            const onContextEngineTurnCandidate = vi.fn();

            const { session } = await createTestSession({
              sessionManager: manager,
              customTools: toToolDefinitions([]),
              resourceLoader: await createResourceLoader(),
            });
            const convert = session.agent.convertToLlm;
            session.agent.convertToLlm = async (messages) => convert(messages);
            guardSessionManager(manager, {
              preparedUserTurnMessage: recorder.message,
              preparedUserTurnTranscriptRecorder: recorder,
              onUserMessagePersisted: (message, runtimeMessage) => {
                if (runtimeMessage) {
                  contexts.record(runtimeMessage, message);
                }
              },
            });

            const modelRequests: unknown[] = [];
            streamMocks.streamSimple.mockImplementation((model) => {
              modelRequests.push(1);
              return createAssistantResultStream(
                createAssistant(model, modelRequests.length === 1 ? "Done one." : "Done two."),
              );
            });

            await drainPendingContextEngineTurnsBeforeRun({
              recorder,
              sessionTarget: target,
              lease,
              warn,
            });
            await submit(session, {
              attempt: { sessionId, userTurnTranscriptRecorder: recorder },
              transcriptPrompt: "run one",
              getUserTranscriptContexts: () => contexts.list(),
            });

            const finalReceipt = recorder.getAdmissionReceipt();
            expect(finalReceipt).toBeDefined();
            const logicalTurnId = finalReceipt!.logicalTurnId;

            const terminalEntryId = walkBackTerminalEntryId(manager);
            expect(terminalEntryId).toBeTruthy();
            const committedAnchor = captureCompletedTurnMessageAnchor(manager, terminalEntryId);
            expect(committedAnchor).toBeDefined();

            const input = {
              runAbortController: new AbortController(),
              attempt: {
                onContextEngineTurnCandidate,
                userTurnTranscriptRecorder: recorder,
                sessionKey: target.sessionKey,
                sessionTarget: target,
                runId: "run-1",
                sessionId,
                provider: "fixture-provider",
                modelId: "fixture-model",
                model: { contextWindow: 200000 },
                bootstrapContextRunKind: "chat",
                config: {},
                contextTokenBudget: 180000,
                [completedTurnMessageAnchor]: committedAnchor,
              },
              activeContextEngine: engine,
              agentDir: state.agentDir("main"),
              resolveActiveContextEnginePluginId: () => "fixture-engine-plugin",
              state: { terminal: { kind: "ok" } },
              sessionLock: {
                withOwnedTranscriptWrite: (write: () => unknown) =>
                  withSessionManagerWrite(manager, write),
              },
              setup: { effectiveWorkspace: state.workspaceDir, sessionAgentId: "main" },
              prepared: {
                promptToolPolicy: { current: { uncompactedEffectiveTools: [] } },
                sessionRuntime: {
                  agentSession: { hookRunner: {} },
                  contextGuards: { getAfterTurnCheckpoint: () => undefined },
                  sessionManager: manager,
                  state: { prePromptMessageCount: 0 },
                },
                bootstrap: { shouldRecordCompletedBootstrapTurn: false },
                bundleTools: { uncompactedEffectiveTools: [] },
                toolBase: { nestedToolActivityState: createAttemptNestedToolActivityState() },
              },
              diagnostics: { diagnosticTrace: {} },
            } as never;
            await completeEmbeddedAttemptAfterTurn(
              input,
              settled(),
              promptState(manager.getLeafId()),
            );
            expect(agentEndContextEngineTurn()?.contextEngineTurn).toEqual({
              logicalTurnId,
              enginePluginId: "fixture-engine-plugin",
            });

            // Acceptance through the real gate, then the engine fails the commit;
            // the accepted row stays pending for recovery.
            expect(
              canAdvanceContextEngineTurn({
                result: { meta: {} } as never,
                fallbackOutcome: "completed",
                terminal: { outcome: { status: "ok" } } as never,
              }),
            ).toBe(true);
            const terminal = readActiveTranscriptEntryAnchor({
              ...target,
              entryId: terminalEntryId!,
            });
            const facts = createTurnFacts(
              { admission: finalReceipt!, terminal: terminal! },
              target,
            );
            await finalizeAcceptedContextEngineTurn({ facts, lease, warn });
            expect(commitTurn).toHaveBeenCalledOnce();
            expect(committedKeys).toEqual([logicalTurnId]);
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining(`durable turn advancement remains queued: ${logicalTurnId}`),
            );
            expect(readOutboxRow(target.storePath, logicalTurnId)).toBeDefined();

            // The later run starts: its before-run drain recovers the pending
            // commit under the same id once the engine is available again.
            engineAvailable = true;
            const recorder2 = createUserTurnTranscriptRecorder({
              input: { text: "run two", timestamp: 2, idempotencyKey: "late2:user" },
              target: { ...target, sessionEntry: { sessionId, updatedAt: 1 } },
            });
            const lease2 = createTurnLease(engine);
            const warn2 = vi.fn();
            await drainPendingContextEngineTurnsBeforeRun({
              recorder: recorder2,
              sessionTarget: target,
              lease: lease2,
              warn: warn2,
            });
            await submit(session, {
              attempt: { sessionId, userTurnTranscriptRecorder: recorder2 },
              transcriptPrompt: "run two",
              getUserTranscriptContexts: () => contexts.list(),
            });
            expect(session.getLastAssistantText()).toBe("Done two.");

            expect(committedKeys).toEqual([logicalTurnId, logicalTurnId]);
            expect(readOutboxRow(target.storePath, logicalTurnId)).toBeUndefined();
            expect(warn2).not.toHaveBeenCalledWith(
              expect.stringContaining("pending durable turn advancement"),
            );
          },
        );
      } finally {
        await actor.release();
        await databaseClaim.release();
      }
    });
  });
});
