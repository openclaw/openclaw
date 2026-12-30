import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import {
  appendSessionTranscriptReport,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import {
  loadTranscriptEventsSync,
  readTranscriptEventRows,
} from "../../../config/sessions/session-accessor.sqlite-read.js";
import * as transcriptReaders from "../../../config/sessions/session-transcript-execution-read.js";
import * as transcriptPresence from "../../../config/sessions/session-transcript-message-presence.js";
import { SessionTranscriptProjectionUnavailableError } from "../../../config/sessions/session-transcript-projection-error.js";
import * as transcriptCohort from "../../../config/sessions/session-transcript-read-cohort.js";
import { waitForSessionTranscriptProjection } from "../../../config/sessions/session-transcript-reconcile.js";
import * as historyReaders from "../../../config/sessions/session-transcript-worker-readers.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import {
  SessionReplayAdmissionConflictError,
  SessionWorkStartChangedError,
} from "../../../config/sessions/work-start-error.js";
import { LegacyContextEngine } from "../../../context-engine/legacy.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { Context } from "../../../llm/types.js";
import { recordGatewaySessionRunFailure } from "../../../sessions/session-run-error.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../../state/openclaw-agent-db-readonly.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
} from "../../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import {
  createTestAdmittedRunContext,
  withTestRunAdmission,
} from "../../admitted-run-context.test-support.js";
import { waitForGate } from "../../entered-gate.test-support.js";
import {
  createAssistant,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { AuthStorage } from "../../sessions/auth-storage.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import { sessionManagerReloadTranscriptCohort } from "../../sessions/session-manager-core.js";
import {
  sessionManagerPrepareCurrentTurnReplay,
  sessionManagerReadInitialContext,
} from "../../sessions/session-manager-current-turn.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import type { EmbeddedAttemptSessionPreparationInput } from "./attempt-session-prepare-input.js";
import { prepareEmbeddedAttemptSessionManager } from "./attempt-session-prepare.js";
import { withInterruptedTurn, withReplaySession } from "./attempt-session-replay.test-support.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { cleanupEmbeddedAttemptResources } from "./attempt-subscription-cleanup.js";
import { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import { createEmptyPromptBootstrap } from "./attempt-system-prompt.test-support.js";
import { resolveAttemptTranscriptPolicy } from "./attempt-transcript-policy.js";

registerAgentSessionLoopTestLifecycle();

describe("transcript replay cohorts", () => {
  it.for(["fresh", "resumed", "compacted", "long", "tool-result-heavy", "aborted"] as const)(
    "preserves the model history and stored transcript bytes for %s runs",
    async (shape, ctx) => {
      await withInterruptedTurn(
        false,
        async (fixture) => {
          const readStoredBytes = () => {
            const rows = withOpenClawAgentDatabaseReadOnly(
              (database) =>
                readTranscriptEventRows(database, fixture.target.sessionId).map(
                  (row) => row.eventJson,
                ),
              { agentId: fixture.target.agentId, path: fixture.target.storePath },
            );
            if (!rows.found) {
              throw new Error("Expected a persisted transcript");
            }
            return rows.value;
          };
          const bytesBefore = readStoredBytes();
          const readCohort = transcriptCohort.readSessionTranscriptCohort;
          const replay = async (readWhileReserved: boolean) => {
            const createReaders = historyReaders.createSessionHistoryWorkerReaders;
            let replayBytes = 0;
            using workerReads = vi
              .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
              .mockImplementation((runRequest) => {
                const readers = createReaders(runRequest);
                return {
                  ...readers,
                  async readTranscript(input, signal) {
                    const result = await readers.readTranscript(input, signal);
                    if (input.caller === "model-reload" && result.kind === "bounded") {
                      replayBytes += result.snapshot.serializedBytes ?? 0;
                    }
                    return result;
                  },
                };
              });
            using observed = vi
              .spyOn(transcriptCohort, "readSessionTranscriptCohort")
              .mockImplementation(async (...args) => {
                const [database, scope, read, consume, assertCurrent, signal, caller, selected] =
                  args;
                if (!selected) {
                  return readCohort(...args);
                }
                openOpenClawAgentDatabase(database);
                const entered = createDeferredCore();
                const release = createDeferredCore();
                const hydrated = createDeferredCore();
                let writerSettled = false;
                const writer = runOpenClawAgentWriteAdmission(database, async () => {
                  entered.resolve();
                  await release.promise;
                  writerSettled = true;
                });
                await awaitGateBeforeSettlement(entered.promise, writer, "Writer did not enter");
                const pending = readCohort(
                  database,
                  scope,
                  async () => {
                    const result = await read();
                    expect(writerSettled).toBe(!readWhileReserved);
                    hydrated.resolve();
                    return result;
                  },
                  (result) => {
                    expect(writerSettled).toBe(true);
                    return consume(result);
                  },
                  assertCurrent,
                  signal,
                  caller,
                  readWhileReserved,
                );
                try {
                  if (readWhileReserved) {
                    await waitForGate(
                      hydrated.promise,
                      pending,
                      "Replay published early",
                      ctx.signal,
                    );
                  }
                  release.resolve();
                  return await pending;
                } finally {
                  release.resolve();
                  await Promise.allSettled([writer, pending]);
                }
              });
            const prepared = await fixture.prepare();
            const reloadCohort = prepared.sessionManager[sessionManagerReloadTranscriptCohort];
            using reload = readWhileReserved
              ? undefined
              : vi
                  .spyOn(prepared.sessionManager, sessionManagerReloadTranscriptCohort)
                  .mockImplementation((selection, consume, signal, speculative) =>
                    reloadCohort.call(
                      prepared.sessionManager,
                      selection,
                      consume,
                      signal,
                      speculative,
                    ),
                  );
            try {
              const admit = expectDefined(
                await prepared.prepareInitialUserTurnReplay?.(),
                "prepared replay admission",
              );
              const onAdmitted = vi.fn();
              await admit(onAdmitted);
              expect(onAdmitted).toHaveBeenCalledOnce();
              expect(workerReads).toHaveBeenCalled();
              if (reload) {
                expect(reload).toHaveBeenCalled();
              }
              expect(observed.mock.calls.filter((call) => call[7])).toHaveLength(1);
              const { messages } =
                await prepared.sessionManager[sessionManagerReadInitialContext]();
              expect(readStoredBytes()).toEqual(bytesBefore);
              return {
                messages: JSON.stringify(normalizeMessagesForLlmBoundary(messages)),
                replayBytes,
              };
            } finally {
              await cleanupEmbeddedAttemptResources({
                sessionManager: prepared.sessionManager,
                flushPendingToolResultsAfterIdle: async () => {},
              });
            }
          };
          const baseline = await replay(false);
          const candidate = await replay(true);
          expect(candidate.messages).toBe(baseline.messages);
          expect(baseline.replayBytes).toBeGreaterThan(0);
          if (shape === "tool-result-heavy") {
            expect(candidate.replayBytes).toBe(baseline.replayBytes);
          } else {
            expect(candidate.replayBytes).toBe(0);
          }
        },
        {
          selectedOwner: true,
          admittedReceipt: true,
          interruptedTurn: shape === "aborted",
          settledPrefix: shape !== "fresh",
          longPrefix: shape === "long",
          compactedInput: shape === "compacted",
          toolProgress: shape === "tool-result-heavy",
          oversizedMetadata: shape === "tool-result-heavy",
        },
      );
    },
  );

  const helperReports = [
    "subagent-completion",
    "subagent-completion-notice",
    "sessions-send-child-message",
  ] as const;
  const admissionInterruptions = [
    ...(
      [
        "foreign",
        "same-run",
        "newer-user",
        "prior-work",
        "branch",
        "two-receipts",
        "same-run-trailing-space",
        "foreign-trailing-space",
      ] as const
    ).map((change) => ({ change, landed: `a ${change} failure receipt` })),
    ...helperReports.map((change) => ({ change, landed: `a ${change} report` })),
  ];
  it.each(admissionInterruptions)(
    "protects the original input when $landed lands before admission",
    async ({ change }) => {
      await withInterruptedTurn(
        false,
        async (fixture) => {
          const report = helperReports.find((customType) => customType === change);
          const sameRun = change === "same-run" || change === "same-run-trailing-space";
          const failedRunId = sameRun
            ? fixture.attempt.runId
            : change === "foreign-trailing-space"
              ? "run-1 "
              : "foreign-run";
          const replays =
            report !== undefined || change === "foreign" || change === "foreign-trailing-space";
          const image = {
            type: "image" as const,
            mimeType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X6sAAAAASUVORK5CYII=",
          };
          const appendHelperReport = async (customType: (typeof helperReports)[number]) => {
            const notice = customType === "subagent-completion-notice";
            const appended = await runWithoutOwnedSessionTranscriptWrites(() =>
              appendSessionTranscriptReport(fixture.target, {
                kind: "custom",
                customTypes: [customType],
                selectReport: () => ({
                  customType,
                  content: notice ? "Task update saved." : "Helper report",
                  display: notice,
                  ...(notice ? { excludeFromContext: true } : {}),
                }),
              }),
            );
            expect(appended.ok).toBe(true);
          };
          if (report === "subagent-completion-notice") {
            await appendHelperReport(report);
          }
          const requests: Context["messages"][] = [];
          streamMocks.streamSimple.mockImplementation((_model, context) => {
            requests.push(structuredClone(context.messages));
            const answer = holdAssistantResponse("Original request answered.");
            answer.release();
            return answer.response;
          });
          await withReplaySession(
            fixture,
            async (session, submit) => {
              const result = await submit().catch((error: unknown) => error);
              expect(requests).toHaveLength(replays ? 1 : 0);
              if (!replays) {
                expect(result).toBeInstanceOf(SessionReplayAdmissionConflictError);
                if (change === "same-run-trailing-space") {
                  expect(loadTranscriptEventsSync(fixture.target)).toContainEqual(
                    expect.objectContaining({
                      customType: "run-failed-before-reply",
                      details: expect.objectContaining({ runId: "run-1 " }),
                    }),
                  );
                }
                return;
              }
              expect(result).toBeUndefined();
              expect(session.getLastAssistantText()).toBe("Original request answered.");
              expect(
                requests[0]?.filter(
                  (message) =>
                    message.role === "user" &&
                    "idempotencyKey" in message &&
                    message.idempotencyKey === fixture.attempt.runId + ":user",
                ),
              ).toEqual([
                expect.objectContaining({
                  content: expect.arrayContaining([
                    expect.objectContaining({
                      type: "text",
                      text: expect.stringContaining(fixture.attempt.prompt),
                    }),
                    image,
                  ]),
                }),
              ]);
              expect(JSON.stringify(requests[0])).toContain("Current runtime context");
              expect(JSON.stringify(requests[0])).not.toContain("Synthetic competing run refusal");
              const branch = (await SessionManager.openAsync(fixture.target)).getBranch();
              expect(
                branch.filter((entry) => entry.type === "message" && entry.message.role === "user"),
              ).toHaveLength(1);
              if (report) {
                expect(
                  loadTranscriptEventsSync(fixture.target).filter(
                    (event) =>
                      typeof event === "object" &&
                      event !== null &&
                      "customType" in event &&
                      event.customType === report,
                  ),
                ).toHaveLength(1);
                return;
              }
              expect(
                branch.filter(
                  (entry) =>
                    entry.type === "custom_message" &&
                    entry.customType === "run-failed-before-reply",
                ),
              ).toEqual([
                expect.objectContaining({
                  display: true,
                  excludeFromContext: true,
                  details: expect.objectContaining({ runId: failedRunId }),
                }),
              ]);
            },
            {
              images: [image],
              afterReplayPreparation: async () => {
                if (report) {
                  if (report !== "subagent-completion-notice") {
                    await appendHelperReport(report);
                  }
                  return;
                }
                if (change === "newer-user" || change === "prior-work" || change === "branch") {
                  const writer = await SessionManager.openAsync(fixture.target);
                  if (change === "newer-user") {
                    await writer.appendMessageAsync({
                      role: "user",
                      content: "A newer request",
                      timestamp: 2,
                    });
                  } else if (change === "prior-work") {
                    await writer.appendMessageAsync(
                      Object.assign(
                        createAssistant(
                          testModel,
                          [
                            {
                              type: "toolCall",
                              id: "previous-effect",
                              name: "read",
                              arguments: {},
                            },
                          ],
                          "toolUse",
                        ),
                        { __openclaw: { runId: fixture.attempt.runId } },
                      ),
                    );
                  } else {
                    await writer.appendLeafControlAsync({ targetId: null, appendParentId: null });
                  }
                }
                await recordGatewaySessionRunFailure({
                  target: fixture.target,
                  runId: failedRunId,
                  error: "Synthetic competing run refusal",
                  notice: "Synthetic competing run refusal",
                });
                if (change === "two-receipts") {
                  await recordGatewaySessionRunFailure({
                    target: fixture.target,
                    runId: "another-foreign-run",
                    error: "Synthetic second competing run refusal",
                  });
                }
              },
            },
          );
        },
        {
          interruptedTurn: false,
          selectedOwner: true,
          admittedReceipt: true,
          ...(change === "same-run-trailing-space" ? { runId: "run-1 " } : {}),
          ...(change === "foreign-trailing-space" ? { runId: "run-1" } : {}),
        },
      );
    },
  );

  it.each(["metadata", "new-user"] as const)(
    "revalidates the current input when %s lands during replay hydration without a selected reader",
    async (change) => {
      await withInterruptedTurn(false, async (fixture) => {
        const prepared = await fixture.prepare();
        const admit = await prepared.prepareInitialUserTurnReplay?.();
        const writer = await SessionManager.openAsync(fixture.target);
        const createReaders = historyReaders.createSessionHistoryWorkerReaders;
        let appends = 0;
        const spy = vi
          .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
          .mockImplementation((runRequest) => {
            const readers = createReaders(runRequest);
            return {
              ...readers,
              async readTranscript(input, signal) {
                const snapshot = await readers.readTranscript(input, signal);
                if (input.caller === "model-reload" && appends < (change === "metadata" ? 2 : 1)) {
                  appends++;
                  if (change === "metadata") {
                    await writer.appendThinkingLevelChange(appends === 1 ? "high" : "low");
                  } else {
                    await writer.appendMessageAsync({
                      role: "user",
                      content: "A newer request",
                      timestamp: 2,
                    });
                  }
                }
                return snapshot;
              },
            };
          });
        try {
          const admitted = vi.fn();
          if (change === "new-user") {
            await expect(admit!(admitted)).rejects.toBeInstanceOf(SessionWorkStartChangedError);
            expect(admitted).not.toHaveBeenCalled();
            expect(appends).toBe(1);
          } else {
            await admit!(admitted);
            expect(admitted).toHaveBeenCalledOnce();
            expect(appends).toBe(2);
            expect(prepared.sessionManager.getLeafEntry()?.type).toBe("thinking_level_change");
          }
        } finally {
          spy.mockRestore();
        }
      });
    },
  );

  it.each(["metadata", "new-user"] as const)(
    "re-prepares initial admission once after concurrent %s",
    async (change) => {
      await withInterruptedTurn(false, async (fixture) => {
        const select = SessionManager.prototype[sessionManagerPrepareCurrentTurnReplay];
        let selections = 0;
        const spy = vi
          .spyOn(SessionManager.prototype, sessionManagerPrepareCurrentTurnReplay)
          .mockImplementation(async function (this: SessionManager, ...args) {
            const prepared = await select.apply(this, args);
            selections++;
            if (selections === 1) {
              const writer = await SessionManager.openAsync(fixture.target);
              if (change === "new-user") {
                await writer.appendMessageAsync({
                  role: "user",
                  content: "A newer request",
                  timestamp: 2,
                });
              } else {
                await writer.appendThinkingLevelChange("high");
              }
            }
            return prepared;
          });
        try {
          if (change === "new-user") {
            await expect(fixture.prepare()).rejects.toBeInstanceOf(SessionWorkStartChangedError);
            expect(selections).toBe(1);
            return;
          }
          const prepared = await fixture.prepare();
          expect(selections).toBe(1);
          expect(prepared.sessionManager.getLeafEntry()?.type).toBe("thinking_level_change");
          const admit = await prepared.prepareInitialUserTurnReplay?.();
          const admitted = vi.fn();
          await admit!(admitted);
          expect(admitted).toHaveBeenCalledOnce();
          expect(await prepared.prepareInitialUserTurnReplay?.()).toBeUndefined();
          expect(
            prepared.sessionManager
              .getBranch()
              .filter((entry) => entry.type === "message" && entry.message.role === "user"),
          ).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      });
    },
  );

  it("retains bootstrap presence when the bounded active path has no messages", async () => {
    await withInterruptedTurn(
      false,
      async (fixture) => {
        await SessionManager.open(fixture.target).appendLeafControlAsync({
          targetId: null,
          appendParentId: null,
        });
        await waitForSessionTranscriptProjection(fixture.target);
        const bootstrap = vi.fn(async () => {});
        let owner: SessionManager | undefined;
        try {
          const prepared = await fixture.prepare(
            (manager) => {
              owner = manager;
            },
            {
              activeContextEngine: {
                info: { id: "raw-message-presence" },
                bootstrap,
              } as unknown as ContextEngine,
            },
          );
          expect(
            prepared.sessionManager.getBranch().some((entry) => entry.type === "message"),
          ).toBe(false);
          expect(bootstrap).toHaveBeenCalledOnce();
        } finally {
          await cleanupEmbeddedAttemptResources({
            sessionManager: owner,
            flushPendingToolResultsAfterIdle: async () => {},
          });
        }
      },
      { selectedOwner: true, admittedReceipt: true, interruptedTurn: false },
    );
  });

  it("decides initial replay before publishing the mutable manager", async () => {
    await withInterruptedTurn(
      false,
      async (fixture) => {
        const writer = SessionManager.open(fixture.target);
        await writer.appendMessageAsync(
          createAssistant(testModel, [{ type: "text", text: "Already completed" }]),
        );
        const before = loadTranscriptEventsSync(fixture.target);
        const prepared = await fixture.prepare((manager) => {
          const leaf = manager.getLeafEntry();
          if (leaf?.type !== "message") {
            throw new Error("Expected the completed message at publication");
          }
          Object.assign(leaf, { type: "custom", customType: "unpersisted-navigation" });
        });
        expect(prepared.prepareInitialUserTurnReplay).toBeUndefined();
        expect(loadTranscriptEventsSync(fixture.target)).toEqual(before);
      },
      { selectedOwner: true, admittedReceipt: true, interruptedTurn: false },
    );
  });

  it.each([
    "unchanged",
    "metadata-append",
    "local-navigation",
    "shared-store",
    "mutable-message",
    "wrong-hint",
    "admitted-receipt",
    "completed-after-preparation",
  ] as const)("consumes a fresh selected transcript after %s", async (change) => {
    await withInterruptedTurn(
      false,
      async (fixture) => {
        const reload = vi.spyOn(SessionManager.prototype, "reloadPersistedTranscriptAsync");
        let hydrationReads = 0;
        let messagePresenceReads = 0;
        const createReaders = historyReaders.createSessionHistoryWorkerReaders;
        const observeReads = vi
          .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
          .mockImplementation((runRequest) => {
            const readers = createReaders(runRequest);
            return {
              ...readers,
              readTranscript: async (input, signal) => {
                const transcript = await readers.readTranscript(input, signal);
                if (transcript.kind === "bounded") {
                  hydrationReads++;
                }
                return transcript;
              },
              readMessagePresence: async (input, signal) => {
                const present = await readers.readMessagePresence(input, signal);
                messagePresenceReads++;
                return present;
              },
            };
          });
        try {
          const prepared = await fixture.prepare();
          expect(hydrationReads).toBe(change === "admitted-receipt" ? 1 : 2);
          expect(messagePresenceReads).toBe(0);
          expect(reload).not.toHaveBeenCalled();
          expect(fixture.attempt.userTurnTranscriptRecorder?.getAdmissionReceipt()).toMatchObject({
            agentId: fixture.target.agentId,
            storePath: fixture.target.storePath,
          });
          if (change === "metadata-append") {
            await SessionManager.open(fixture.target).appendThinkingLevelChange("high");
          } else if (change === "local-navigation") {
            await prepared.sessionManager.resetLeafAsync();
          } else if (change === "mutable-message" || change === "wrong-hint") {
            const leaf = prepared.sessionManager.getLeafEntry()!;
            if (
              change === "mutable-message" &&
              leaf.type === "message" &&
              leaf.message.role === "user"
            ) {
              leaf.message = { ...leaf.message, content: "Unpersisted replacement" };
            } else {
              Object.assign(leaf, { type: "custom", customType: "untrusted-hint" });
            }
          }
          const before = loadTranscriptEventsSync(fixture.target);
          const consume = await prepared.prepareInitialUserTurnReplay?.();
          expect(consume).toBeTypeOf("function");
          const admitted = vi.fn();
          if (change === "completed-after-preparation") {
            await SessionManager.open(fixture.target).appendMessageAsync(
              createAssistant(testModel, [{ type: "text", text: "Completed while preparing" }]),
            );
            await expect(consume!(admitted)).rejects.toThrow(/replay admission/);
            expect(admitted).not.toHaveBeenCalled();
            return;
          }
          await consume!(admitted);
          expect(admitted).toHaveBeenCalledOnce();
          if (change === "admitted-receipt") {
            await expect(consume!(admitted)).rejects.toThrow("already consumed");
            expect(admitted).toHaveBeenCalledOnce();
          }
          expect(reload).toHaveBeenCalledTimes(
            change === "wrong-hint" || change === "local-navigation" ? 1 : 0,
          );
          expect(
            prepared.sessionManager
              .getBranch()
              .some(
                (entry) =>
                  entry.type === "message" &&
                  entry.message.role === "user" &&
                  entry.message.content === fixture.attempt.prompt,
              ),
          ).toBe(true);
          expect(loadTranscriptEventsSync(fixture.target)).toEqual(before);
        } finally {
          observeReads.mockRestore();
          reload.mockRestore();
        }
      },
      {
        selectedOwner: true,
        interruptedTurn: false,
        sharedStore: change === "shared-store",
        admittedReceipt: change === "admitted-receipt",
      },
    );
  });

  it.each([
    { phase: "legacy-final", change: "rewrite" },
    { phase: "legacy-final", change: "close" },
    { phase: "legacy-final", change: "revoke" },
    { phase: "selected-initial", change: "rewrite" },
    { phase: "selected-initial", change: "close" },
    { phase: "selected-initial", change: "revoke" },
    { phase: "selected-final", change: "rewrite" },
    { phase: "selected-final", change: "close" },
    { phase: "selected-final", change: "revoke" },
  ] as const)(
    "refuses $phase replay after $change between worker validation and consumption",
    async ({ phase, change }) => {
      await withInterruptedTurn(
        false,
        async (fixture) => {
          const prepared = phase !== "selected-initial" ? await fixture.prepare() : undefined;
          const admit = await prepared?.prepareInitialUserTurnReplay?.();
          if (prepared) {
            expect(admit).toBeTypeOf("function");
          }
          const original = SessionManager.open(fixture.target);
          const validated = createDeferredCore();
          const release = createDeferredCore();
          const createPreparedReads = transcriptReaders.createPreparedSessionTranscriptReads;
          const createHistoryReads = historyReaders.createSessionHistoryWorkerReaders;
          const spy =
            phase === "legacy-final"
              ? vi
                  .spyOn(transcriptReaders, "createPreparedSessionTranscriptReads")
                  .mockImplementation((params) => {
                    const readers = createPreparedReads(params);
                    return {
                      ...readers,
                      readAnchors: async (input, signal) => {
                        const facts = await readers.readAnchors(input, signal);
                        if (facts.replayValidated === "current") {
                          validated.resolve();
                          await release.promise;
                        }
                        return facts;
                      },
                    };
                  })
              : vi
                  .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
                  .mockImplementation((runRequest) => {
                    const readers = createHistoryReads(runRequest);
                    return {
                      ...readers,
                      readTranscript: async (input, signal) => {
                        const transcript = await readers.readTranscript(input, signal);
                        if (
                          transcript.kind === "bounded" &&
                          transcript.transcript?.replayValidated === "current"
                        ) {
                          validated.resolve();
                          await release.promise;
                        }
                        return transcript;
                      },
                    };
                  });
          const consume = vi.fn();
          const preparation = phase === "selected-initial" ? fixture.prepare() : undefined;
          const pending = preparation ?? admit!(consume);
          let closing: ReturnType<typeof closeOpenClawAgentDatabaseByPathAsync> | undefined;
          try {
            await awaitGateBeforeSettlement(
              validated.promise,
              pending,
              "Replay validation was not reached",
            );
            if (change === "rewrite") {
              expect(original.removeTrailingEntries(() => true)).toBeGreaterThan(0);
            } else if (change === "close") {
              closing = closeOpenClawAgentDatabaseByPathAsync(fixture.target.storePath!);
            } else {
              fixture.revoke();
            }
            release.resolve();
            if (change === "rewrite" && phase === "selected-initial") {
              const refreshed = await preparation!;
              expect(refreshed.prepareInitialUserTurnReplay).toBeUndefined();
              expect(refreshed.sessionManager.getBranch()).toEqual([]);
            } else if (change === "rewrite" && phase === "selected-final") {
              await expect(pending).rejects.toBeInstanceOf(
                SessionTranscriptProjectionUnavailableError,
              );
            } else {
              await expect(pending).rejects.toThrow(/replay|revoked|closed|current|admission/i);
            }
            expect(consume).not.toHaveBeenCalled();
          } finally {
            release.resolve();
            await Promise.allSettled([pending, closing]);
            spy.mockRestore();
          }
        },
        {
          selectedOwner: phase !== "legacy-final",
          admittedReceipt: phase === "selected-initial",
        },
      );
    },
  );
});

it("preserves prompt and transcript bytes when the context engine needs no presence read", async () => {
  await withOpenClawTestState({ label: "attempt-message-presence" }, async (state) => {
    for (const shape of ["fresh", "resumed", "compacted", "long"]) {
      const scope = {
        agentId: "main",
        sessionId: shape,
        sessionKey: `agent:main:${shape}`,
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const seed = await SessionManager.openAsync(scope, state.workspaceDir);
      const turns = shape === "fresh" ? 0 : shape === "long" ? 64 : 2;
      for (let index = 0; index < turns; index++) {
        const kept = await seed.appendMessageAsync(
          makeUserMessage(
            `Question ${index} ${"x".repeat(shape === "long" ? 2048 : 0)}`,
            index + 1,
          ),
        );
        await seed.appendMessageAsync(
          makeAssistantMessageFixture({
            timestamp: index + 1,
            stopReason: "stop",
            errorMessage: undefined,
            content: [{ type: "text", text: "Answer." }],
          }),
        );
        if (shape === "compacted" && index === 1) {
          await seed.appendCompactionAsync("Summary.", expectDefined(kept, "kept entry"), 100);
        }
      }
      const model = makeProviderModelFixture({
        provider: "openai",
        api: "openai-responses",
        id: "test-model",
        baseUrl: "http://localhost",
      });
      const authStorage = AuthStorage.inMemory();
      const setup = createAttemptSetupFixture({
        effectiveCwd: state.workspaceDir,
        effectiveWorkspace: state.workspaceDir,
      });
      const input: EmbeddedAttemptSessionPreparationInput = {
        attempt: {
          admittedRunContext: createTestAdmittedRunContext(`run-${shape}`),
          runId: `run-${shape}`,
          sessionId: scope.sessionId,
          sessionKey: scope.sessionKey,
          sessionFile: "",
          sessionTarget: scope,
          workspaceDir: state.workspaceDir,
          prompt: "Next message.",
          timeoutMs: 60_000,
          thinkLevel: "off",
          model,
          provider: model.provider,
          modelId: model.id,
          authStorage,
          authProfileStore: { version: 1, profiles: {} },
          modelRegistry: ModelRegistry.inMemory(authStorage),
        },
        transcriptPolicy: resolveAttemptTranscriptPolicy({
          provider: model.provider,
          modelId: model.id,
          runtimePlanModelContext: {
            workspaceDir: state.workspaceDir,
            modelApi: model.api,
            model,
          },
        }),
        agentDir: state.workspaceDir,
        effectiveCwd: state.workspaceDir,
        effectiveWorkspace: state.workspaceDir,
        sessionAgentId: scope.agentId,
        sessionTarget: scope,
        runAbortSignal: new AbortController().signal,
        assertCurrent: () => {},
        onSessionManagerCreated: () => {},
        resolveActiveContextEnginePluginId: () => undefined,
        withOwnedTranscriptWrite: async (operation) => await operation(),
      };
      const prepare = (engine: ContextEngine) =>
        withTestRunAdmission(input.attempt, async (admittedRunContext) => {
          const attempt = { ...input.attempt, admittedRunContext };
          const { sessionManager } = await prepareEmbeddedAttemptSessionManager({
            ...input,
            attempt,
            activeContextEngine: engine,
          });
          const prompt = await prepareEmbeddedAttemptSystemPrompt({
            attempt,
            activeContextEngine: engine,
            setup,
            bootstrap: createEmptyPromptBootstrap(),
            referencePaths: { docsPath: "/repo/docs", sourcePath: "/repo" },
            effectiveTools: [],
            capabilityToolNames: new Set(),
            isRawModelRun: false,
            modelToolsEnabled: true,
            skillsPrompt: "",
            toolSearchDirectoryEnabled: false,
            toolSearchRuntimeConfig: attempt.config,
            supportsTurnInstructionReferences:
              input.transcriptPolicy.supportsTurnInstructionReferences,
          });
          const context = await sessionManager[sessionManagerReadInitialContext]();
          return [
            prompt.systemPromptText,
            JSON.stringify(normalizeMessagesForLlmBoundary(context.messages)),
          ];
        });
      using readPresence = vi.spyOn(transcriptPresence, "hasSessionTranscriptMessage");
      const needsPresence = Object.assign(new LegacyContextEngine(), {
        bootstrap: vi.fn(async () => ({ bootstrapped: false })),
      });
      const control = await prepare(needsPresence);
      expect(readPresence).toHaveBeenCalledTimes(1);
      expect(needsPresence.bootstrap).toHaveBeenCalledTimes(shape === "fresh" ? 0 : 1);
      expect(await prepare(new LegacyContextEngine()), shape).toEqual(control);
      expect(readPresence).toHaveBeenCalledTimes(1);
    }
  });
});

it("retains only the admitted user input on a persisted retry", async () => {
  await withInterruptedTurn(
    false,
    async (fixture) => {
      const prepared = await fixture.prepare();
      try {
        const admit = expectDefined(
          await prepared.prepareInitialUserTurnReplay?.(),
          "prepared replay admission",
        );
        await admit(() => {});
        const inputs = prepared.userMessageBoundary.getUserTranscriptContexts();
        expect(inputs).toHaveLength(1);
        expect(inputs?.[0]?.transcriptMessage).toBe(
          fixture.attempt.userTurnTranscriptRecorder?.getPersistedMessage?.(),
        );
      } finally {
        await cleanupEmbeddedAttemptResources({
          sessionManager: prepared.sessionManager,
          flushPendingToolResultsAfterIdle: async () => {},
        });
      }
    },
    { selectedOwner: true, admittedReceipt: true, settledPrefix: true },
  );
});

it("binds only the persisted input key on current transcript recovery", async () => {
  await withInterruptedTurn(
    false,
    async (fixture) => {
      fixture.attempt.replayCurrentTranscript = true;
      const prepared = await fixture.prepare();
      try {
        expect(prepared.prepareInitialUserTurnReplay).toBeUndefined();
        const inputs = prepared.userMessageBoundary.getUserTranscriptContexts();
        expect(inputs).toHaveLength(1);
        const { messages } = await prepared.sessionManager[sessionManagerReadInitialContext]();
        const current = messages.findLast((m) => m.role === "user");
        if (!current || current.role !== "user") {
          throw new Error("Missing recovered input");
        }
        const earlier = { ...current, idempotencyKey: "earlier" };
        const { resolveUserTranscriptContexts } = await import("./attempt-history.js");
        const resolved = resolveUserTranscriptContexts(
          [earlier, { ...current }],
          inputs,
          undefined,
        );
        expect([...expectDefined(resolved, "resolved input bindings").keys()]).toEqual([1]);
        const fs = await import("node:fs/promises");
        const { getMediaDir } = await import("../../../media/store.js");
        const { materializeProviderContext } = await import("./images.js");
        const { convertToLlm } = await import("../../sessions/messages.js");
        const dir = path.join(getMediaDir(), "inbound");
        await fs.mkdir(dir, { recursive: true });
        const header = Buffer.alloc(27);
        header.write("OggS");
        header[5] = 2;
        header[26] = 1;
        const bytes = Buffer.concat([
          header,
          Buffer.from([19]),
          Buffer.from("OpusHead"),
          Buffer.from([1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]),
          Buffer.from("synthetic note ".repeat(200)),
        ]);
        await fs.writeFile(path.join(dir, "replay.ogg"), bytes);
        const projected = normalizeMessagesForLlmBoundary([earlier, { ...current }], {
          userTranscriptContexts: inputs,
        });
        const readAgain = prepared.userMessageBoundary.getUserTranscriptContexts();
        expect(readAgain?.[0]).toBe(inputs?.[0]);
        const request = await materializeProviderContext({
          context: { messages: convertToLlm(projected) },
          workspaceDir: fixture.attempt.workspaceDir,
          supportsNativeAudio: true,
          sendOggVoiceNotes: true,
          admittedInputs: readAgain,
        });
        expect(
          request.messages.map((m) => JSON.stringify(m).includes(bytes.toString("base64"))),
        ).toEqual([false, true]);
        const legacy = structuredClone(readAgain![0]!.transcriptMessage);
        const metadata = Reflect.get(legacy, "__openclaw");
        expect(metadata.mediaSourceRecorded).toBe(true);
        Reflect.deleteProperty(metadata, "mediaSourceRecorded");
        const recovered = await materializeProviderContext({
          context: { messages: convertToLlm(projected) },
          workspaceDir: fixture.attempt.workspaceDir,
          supportsNativeAudio: true,
          sendOggVoiceNotes: true,
          admittedInputs: [{ ...readAgain![0]!, transcriptMessage: legacy }],
        });
        expect(JSON.stringify(recovered.messages)).toContain("Finish this exact turn");
        expect(JSON.stringify(recovered.messages)).not.toContain(bytes.toString("base64"));
        expect(readAgain?.[0]?.recorder?.hasPersisted()).toBe(true);
        Reflect.deleteProperty(legacy, "idempotencyKey");
        const keyless = await materializeProviderContext({
          context: { messages: convertToLlm(projected) },
          workspaceDir: fixture.attempt.workspaceDir,
          supportsNativeAudio: true,
          sendOggVoiceNotes: true,
          admittedInputs: [{ ...readAgain![0]!, transcriptMessage: legacy }],
        });
        expect(JSON.stringify(keyless.messages)).toContain("Finish this exact turn");
        expect(JSON.stringify(keyless.messages)).not.toContain(bytes.toString("base64"));
        expect(resolveUserTranscriptContexts([earlier], inputs, undefined)?.size ?? 0).toBe(0);
      } finally {
        await cleanupEmbeddedAttemptResources({
          sessionManager: prepared.sessionManager,
          flushPendingToolResultsAfterIdle: async () => {},
        });
      }
    },
    { selectedOwner: true, admittedReceipt: true, settledPrefix: true, voiceNote: true },
  );
});
