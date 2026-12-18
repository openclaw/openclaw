import fs from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { testing as cliBackendsTesting } from "../agents/cli-backends.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import { importSqliteSessionRowsBatch } from "../config/sessions/session-accessor.sqlite-import.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import { maintenanceConfig } from "../config/sessions/session-cold-storage.test-support.js";
import { readSessionRowDatabaseFacts } from "../config/sessions/session-entry-read.worker.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import {
  isSessionTranscriptIndexReconcileRunning,
  waitForSessionTranscriptIndexReconcile,
} from "../config/sessions/session-transcript-reconcile.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { recordGatewaySessionRunFailure } from "../sessions/session-run-error.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { runOpenClawAgentWorkerWrite } from "../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { terminalAssistantMessage } from "./session-row-terminal-message.test-support.js";
import {
  backfillSessionRowTranscriptFields,
  readVisibleSessionActivityAt,
} from "./session-row-transcript-backfill.js";
import { backfillSessionRowTranscriptFieldsInDatabase } from "./session-row-transcript-backfill.worker.js";

const generateConversationLabelWithFallback = vi.hoisted(() => vi.fn());
vi.mock("../auto-reply/reply/conversation-label-generator.js", () => ({
  generateConversationLabelWithFallback,
}));
vi.mock("../agents/utility-model.js", () => ({
  resolveUtilityModelRefForAgent: () => undefined,
}));

beforeEach(() => {
  generateConversationLabelWithFallback.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

type BackfillParams = Parameters<typeof backfillSessionRowTranscriptFields>[0];

function sessionDatabaseOptions(params: BackfillParams) {
  return {
    agentId: params.agentId,
    path: resolveSqliteTargetFromSessionStorePath(params.storePath, {
      agentId: params.agentId,
    }).path,
  };
}

async function withColdStore(params: BackfillParams, read: () => Promise<void>) {
  const options = sessionDatabaseOptions(params);
  await waitForSessionTranscriptIndexReconcile(options);
  await closeOpenClawAgentDatabaseByPathAsync(options.path, options.agentId);
  expect(getOpenClawAgentDatabaseIfOpen(options) === undefined).toBe(true);
  try {
    await read();
    expect(getOpenClawAgentDatabaseIfOpen(options) === undefined).toBe(true);
  } finally {
    await waitForSessionTranscriptIndexReconcile(options);
    await closeOpenClawAgentDatabaseByPathAsync(options.path, options.agentId);
  }
}

function clearPreview(params: BackfillParams) {
  runOpenClawAgentWriteTransaction(({ db }) => {
    db.prepare(
      "UPDATE session_windows SET row_transcript_json = NULL, row_transcript_updated_at = NULL WHERE session_id = ?",
    ).run(params.sessionId);
  }, sessionDatabaseOptions(params));
}

function backfillInDatabase(params: BackfillParams) {
  return runOpenClawAgentWriteTransaction(
    (database) => backfillSessionRowTranscriptFieldsInDatabase(database, params),
    sessionDatabaseOptions(params),
  );
}

async function withSession(
  run: (params: BackfillParams) => Promise<void>,
  messages: Array<Record<string, unknown>> = [
    { role: "user", content: "Investigate why the gateway times out" },
    { role: "assistant", content: "**Found** the slow query" },
  ],
  entry: Partial<InternalSessionEntry> = {},
) {
  await withOpenClawTestState({ label: "session-row-backfill" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const params = {
      agentId: "main",
      storePath: state.statePath("sessions.json"),
      sessionKey: "agent:main:dashboard:legacy",
      sessionId: "legacy-session",
      lifecycleRevision: "legacy-lifecycle",
    };
    await sessionAccessor.persistSessionTranscriptTurn(params, {
      messages: messages.map((message) => ({ message })),
      touchSessionEntry: false,
    });
    await sessionAccessor.replaceSessionEntry(params, {
      sessionId: params.sessionId,
      lifecycleRevision: params.lifecycleRevision,
      status: "done",
      updatedAt: 12,
      lastActivityAt: 11,
      lastInteractionAt: 10,
      ...entry,
    });
    await run({
      ...params,
      sessionEntry: expectDefined(sessionAccessor.loadSessionEntry(params), "seeded session entry"),
    });
  });
}

describe("session row transcript backfill", () => {
  it.each([false, true])(
    "keeps turn-end activity ahead of later writes unless draining (drain=%s)",
    async (drain) => {
      await withSession(
        async (params) => {
          const options = sessionDatabaseOptions(params);
          clearPreview(params);
          const entered = createDeferred();
          const release = createDeferred();
          const held = runOpenClawAgentWorkerWrite(options, async () => {
            entered.resolve();
            await release.promise;
          });
          await entered.promise;
          const activity = readVisibleSessionActivityAt(params);
          const later = runOpenClawAgentWorkerWrite(options, async () =>
            withOpenClawAgentDatabaseReadOnly(
              ({ db }) =>
                db
                  .prepare(
                    "SELECT row_transcript_json IS NOT NULL AS saved FROM session_windows WHERE session_id = ?",
                  )
                  .get(params.sessionId),
              options,
            ),
          );
          try {
            if (drain) {
              markGatewayRestartDraining();
            }
            release.resolve();
            await held;
            await expect(later).resolves.toEqual({ found: true, value: { saved: drain ? 0 : 1 } });
            await expect(activity).resolves.toBe(drain ? undefined : 100);
          } finally {
            release.resolve();
            await Promise.allSettled([held, activity, later]);
            if (drain) {
              resetGatewayWorkAdmission();
            }
          }
        },
        [{ ...terminalAssistantMessage("Finished", "fixture"), timestamp: 100 }],
      );
    },
  );

  const activityCases = [100, 2_147_483_648, 1_795_914_508_633].flatMap((whole) =>
    [0, 0.25, 0.75].flatMap((fraction) =>
      ["single", "mixed"].map((layout) => ({ whole, fraction, layout })),
    ),
  );

  it.each(activityCases)(
    "keeps visible activity at $whole for fraction $fraction in a $layout transcript",
    async ({ whole, fraction, layout }) => {
      const timestamp = whole + fraction;
      const messages: Array<Record<string, unknown>> = [
        { ...terminalAssistantMessage("I am checking.", "realtime-voice"), timestamp },
      ];
      if (layout === "mixed") {
        messages.unshift({
          ...terminalAssistantMessage("Earlier reply.", "realtime-voice"),
          timestamp: whole + 60_000,
        });
        messages.push(
          { role: "user", content: "Follow-up.", timestamp: whole + 120_000 },
          {
            ...terminalAssistantMessage("Hidden reply.", "realtime-voice"),
            display: false,
            timestamp: whole + 180_000,
          },
        );
      }
      await withSession(async (params) => {
        const verify = async () => {
          await expect(backfillSessionRowTranscriptFields(params)).resolves.toMatchObject({
            lastAssistantMessage: { text: "I am checking.", timestamp },
          });
          await expect(readVisibleSessionActivityAt(params)).resolves.toBe(whole);
        };
        await verify();
        await withColdStore(params, verify);
      }, messages);
    },
  );

  it.each(["compaction", "reset"] as const)(
    "keeps %s markers out of saved-message facts",
    async (type) => {
      await withSession(async (params) => {
        await importSqliteSessionRowsBatch([
          {
            ...params,
            entry: params.sessionEntry,
            readTranscriptEvents: (append) => {
              if (type === "compaction") {
                append({
                  type: "message",
                  id: "reply",
                  message: { ...terminalAssistantMessage("Finished", "fallback"), timestamp: 100 },
                });
                append({
                  type,
                  id: "marker",
                  parentId: "reply",
                  firstKeptEntryId: "reply",
                  summary: "x".repeat(70 * 1024),
                  tokensBefore: 100,
                });
              } else {
                append({ type, id: "marker", reason: "reset" });
              }
            },
          },
        ]);
        expect(backfillInDatabase(params)).toMatchObject(
          type === "compaction"
            ? {
                hasMessages: true,
                lastMessagePreview: "Finished",
                lastAssistantMessage: { text: "Finished", timestamp: 100 },
                terminalModel: { runId: "terminal-run", model: "fallback" },
              }
            : { hasMessages: false, terminalModel: null },
        );
      });
    },
  );

  it("previews the visible failure after a text-only attempt, including after reload", async () => {
    const quoted = "Example: <tool_call>fixture</tool_call>";
    const notice = "No answer was returned.";
    await withSession(async (params) => {
      const readFacts = () =>
        readSessionRowDatabaseFacts({
          kind: "session-row-facts",
          database: sessionDatabaseOptions(params),
          env: process.env,
          sessionKeys: [params.sessionKey],
          transcript: true,
        }).rows[0];
      await sessionAccessor.persistSessionTranscriptTurn(params, {
        messages: [
          {
            message: {
              ...terminalAssistantMessage(quoted, "fixture"),
              __openclaw: { runId: "failed-run" },
            },
          },
        ],
        touchSessionEntry: false,
      });
      expect(readFacts()?.transcriptPreview).toBe(quoted);
      await recordGatewaySessionRunFailure({
        target: params,
        runId: "failed-run",
        error: "fixture",
        notice,
      });
      expect.soft(readFacts()).toMatchObject({
        transcriptHasMessages: true,
        transcriptTerminalModel: { runId: "failed-run", model: "fixture" },
        transcriptPreview: notice,
        transcriptAssistantMessage: { text: notice },
      });
      await withColdStore(params, async () => {
        await expect(backfillSessionRowTranscriptFields(params)).resolves.toMatchObject({
          lastMessagePreview: notice,
          lastAssistantMessage: { text: notice },
        });
      });
      await sessionAccessor.persistSessionTranscriptTurn(params, {
        messages: [{ message: terminalAssistantMessage(quoted, "fixture") }],
        touchSessionEntry: false,
      });
      expect(readFacts()).toMatchObject({
        transcriptPreview: quoted,
        transcriptAssistantMessage: { text: quoted },
      });
      expect(backfillInDatabase(params)).toMatchObject({
        lastMessagePreview: quoted,
        lastAssistantMessage: { text: quoted },
      });
    });
  });

  it("retains the failure across a run of hidden bookkeeping markers", async () => {
    await withSession(async (params) => {
      await importSqliteSessionRowsBatch([
        {
          ...params,
          entry: params.sessionEntry,
          readTranscriptEvents: (append) => {
            append({
              type: "message",
              id: "attempt",
              message: terminalAssistantMessage(
                "Example: <tool_call>fixture</tool_call>",
                "fixture",
              ),
            });
            append({
              type: "custom_message",
              id: "failure",
              parentId: "attempt",
              timestamp: 100,
              customType: "run-failed-before-reply",
              content: "No answer was returned.",
              display: true,
              details: { runId: "terminal-run" },
            });
            for (let i = 0; i < 24; i++) {
              append({
                type: "custom",
                customType: "fixture-metadata",
                id: `control-${i}`,
                parentId: i === 0 ? "failure" : `control-${i - 1}`,
                data: {},
              });
            }
          },
        },
      ]);
      expect(backfillInDatabase(params)).toMatchObject({
        lastMessagePreview: "No answer was returned.",
      });
    });
  });

  it("previews a failure notice without inventing a saved message", async () => {
    await withSession(async (params) => {
      const notice = "No answer was returned.";
      await recordGatewaySessionRunFailure({
        target: params,
        runId: "failed-run",
        error: "fixture",
        notice,
      });
      expect(
        readSessionRowDatabaseFacts({
          kind: "session-row-facts",
          database: sessionDatabaseOptions(params),
          env: process.env,
          sessionKeys: [params.sessionKey],
        }).rows[0],
      ).toMatchObject({
        transcriptPreview: notice,
        transcriptHasMessages: false,
        transcriptTerminalModel: null,
      });
      await withColdStore(params, async () => {
        await expect(backfillSessionRowTranscriptFields(params)).resolves.toMatchObject({
          lastMessagePreview: notice,
          hasMessages: false,
        });
      });
    }, []);
  });

  it("rebuilds cached heartbeat acknowledgements and retains the conversational assistant reply", async () => {
    await withSession(
      async (params) => {
        const options = sessionDatabaseOptions(params);
        const readFacts = () =>
          readSessionRowDatabaseFacts({
            kind: "session-row-facts",
            database: options,
            env: process.env,
            sessionKeys: [params.sessionKey],
            transcript: true,
          }).rows[0];
        const fields = expectDefined(backfillInDatabase(params), "seeded transcript fields");
        runOpenClawAgentWriteTransaction(({ db }) => {
          db.prepare("UPDATE session_windows SET row_transcript_json = ? WHERE session_id = ?").run(
            JSON.stringify({
              ...fields,
              lastMessagePreview: "HEARTBEAT_OK",
              lastAssistantMessage: { text: "HEARTBEAT_OK", timestamp: 200 },
            }),
            params.sessionId,
          );
        }, options);
        expect(readFacts()?.transcriptAssistantMessage).toEqual({
          text: "The rollout is verified.",
          timestamp: 100,
        });
        await expect(backfillSessionRowTranscriptFields(params)).resolves.toMatchObject({
          lastAssistantMessage: { text: "The rollout is verified.", timestamp: 100 },
        });
        await withColdStore(params, async () => {
          expect(readFacts()?.transcriptAssistantMessage).toEqual({
            text: "The rollout is verified.",
            timestamp: 100,
          });
        });
        await sessionAccessor.persistSessionTranscriptTurn(params, {
          messages: [
            {
              message: {
                role: "assistant",
                content: "HEARTBEAT_OK",
                timestamp: 300,
                provenance: { kind: "inter_session", sourceTool: "sessions_send" },
              },
            },
          ],
          touchSessionEntry: false,
        });
        await expect(backfillSessionRowTranscriptFields(params)).resolves.toMatchObject({
          lastAssistantMessage: { text: "HEARTBEAT_OK", timestamp: 300 },
        });
      },
      [
        { role: "user", content: "Verify the rollout." },
        { role: "assistant", content: "The rollout is verified.", timestamp: 100 },
        {
          role: "user",
          content: "[OpenClaw heartbeat poll]",
          provenance: { kind: "internal_system", sourceTool: "heartbeat" },
        },
        { role: "assistant", content: "HEARTBEAT_OK", timestamp: 200 },
      ],
    );
  });

  it("backfills a cold preview off the host thread without changing legacy metadata", async () => {
    await withSession(
      async (params) => {
        await withColdStore(params, async () => {
          await expect(backfillSessionRowTranscriptFields(params)).resolves.toEqual({
            hasMessages: true,
            lastMessagePreview: "Found the slow query",
            lastAssistantMessage: { text: "Found the slow query", timestamp: expect.any(Number) },
          });
          expect(sessionAccessor.loadSessionEntryReadOnly(params)).toEqual(params.sessionEntry);
          expect(generateConversationLabelWithFallback).not.toHaveBeenCalled();
        });
      },
      [
        { role: "user", content: "Internal relay", provenance: { kind: "inter_session" } },
        { role: "user", content: "Investigate why the gateway times out" },
        { role: "assistant", content: "**Found** the slow query" },
      ],
    );
  });

  it.each([
    "current",
    "unavailable",
    "absent",
    "runtime alias",
    "media-only rewrite",
    "hidden rewrite",
    "silent rewrite",
  ] as const)(
    "backfills optional terminal fallback fields off the host thread (%s)",
    async (storage) => {
      const alias = storage === "runtime alias";
      const mediaRewrite = storage === "media-only rewrite" || storage === "hidden rewrite";
      const silentRewrite = storage === "silent rewrite";
      const preview = alias
        ? "Finished on equivalent runtime"
        : mediaRewrite
          ? "MEDIA:./proof.png"
          : silentRewrite
            ? "NO_REPLY"
            : "Finished with fallback";
      await withSession(
        async (seeded) => {
          if (alias) {
            cliBackendsTesting.setDepsForTest({
              resolvePluginSetupCliBackend: () => undefined,
              resolveRuntimeCliBackends: () => [
                {
                  id: "synthetic-cli",
                  modelProvider: "unit-test",
                  pluginId: "synthetic-runtime",
                  config: { command: "synthetic-cli" },
                },
              ],
            });
          }
          const params = {
            ...seeded,
            ...(storage === "absent" ? { storePath: `${seeded.storePath}.missing.sqlite` } : {}),
            model: alias
              ? { selectedProvider: "synthetic-cli", selectedModel: "same", config: {} }
              : { selectedProvider: "unit-test", selectedModel: "selected" },
          };
          const options = sessionDatabaseOptions(params);
          if (storage === "unavailable") {
            await waitForSessionTranscriptIndexReconcile(options);
            openOpenClawAgentDatabase(options)
              .db.prepare(
                "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
              )
              .run(params.sessionId);
          }
          if (storage === "absent") {
            expect(fs.existsSync(options.path)).toBe(false);
          }
          try {
            await withColdStore(params, async () => {
              await expect(backfillSessionRowTranscriptFields(params)).resolves.toEqual(
                storage === "media-only rewrite"
                  ? {
                      hasMessages: true,
                      fallbackModel: { provider: "unit-test", model: "fallback" },
                    }
                  : storage === "current"
                    ? {
                        hasMessages: true,
                        lastMessagePreview: "Finished with fallback",
                        lastAssistantMessage: {
                          text: "Finished with fallback",
                          timestamp: expect.any(Number),
                        },
                        fallbackModel: { provider: "unit-test", model: "fallback" },
                      }
                    : alias
                      ? {
                          hasMessages: true,
                          lastMessagePreview: preview,
                          lastAssistantMessage: { text: preview, timestamp: expect.any(Number) },
                        }
                      : storage === "unavailable" || storage === "absent"
                        ? undefined
                        : { hasMessages: true },
              );
              if (storage === "unavailable") {
                expect(isSessionTranscriptIndexReconcileRunning(options)).toBe(false);
                expect(
                  withOpenClawAgentDatabaseReadOnly(
                    ({ db }) =>
                      db
                        .prepare(
                          "SELECT needs_rebuild FROM session_transcript_index_state WHERE session_id = ?",
                        )
                        .get(params.sessionId),
                    options,
                  ),
                ).toEqual({ found: true, value: { needs_rebuild: 1 } });
              }
              if (storage === "absent") {
                expect(fs.existsSync(options.path)).toBe(false);
              }
            });
          } finally {
            if (alias) {
              cliBackendsTesting.resetDepsForTest();
            }
          }
        },
        [
          {
            role: "assistant",
            content: preview,
            ...(mediaRewrite || silentRewrite
              ? {
                  openclawDisplayContent: [
                    {
                      type: "image",
                      url: "/api/chat/media/outgoing/proof.png",
                      mimeType: "image/png",
                    },
                  ],
                }
              : {}),
            ...(storage === "hidden rewrite" ? { display: false } : {}),
            provider: "unit-test",
            model: alias ? "same" : "fallback",
            stopReason: "stop",
            __openclaw: { runId: "terminal-run" },
          },
        ],
        {
          lastRunId: "terminal-run",
          fallbackNotice: {
            kind: "active",
            selectedModel: alias ? "synthetic-cli/same" : "unit-test/selected",
            activeModel: alias ? "unit-test/same" : "unit-test/fallback",
          },
        },
      );
    },
  );

  it("reuses a current terminal preview and repairs a stale position", async () => {
    await withSession(
      async (params) => {
        const options = sessionDatabaseOptions(params);
        const read = () =>
          runOpenClawAgentWriteTransaction((database) => {
            const changes = database.db.prepare("SELECT total_changes() AS count");
            const before = changes.get()?.count;
            const fields = backfillSessionRowTranscriptFieldsInDatabase(database, params);
            expect(fields?.lastAssistantMessage).toEqual({ text: "Finished", timestamp: 100 });
            return changes.get()?.count !== before;
          }, options);
        expect(read()).toBe(false);
        runOpenClawAgentWriteTransaction(({ db }) => {
          db.prepare(
            "UPDATE session_windows SET row_transcript_json = json_set(row_transcript_json, '$.indexedSeq', -1, '$.lastAssistantMessage.timestamp', 42) WHERE session_id = ?",
          ).run(params.sessionId);
        }, options);
        expect(read()).toBe(true);
        expect(read()).toBe(false);
      },
      [{ ...terminalAssistantMessage("Finished", "fixture"), timestamp: 100 }],
    );
  });

  it("reads preview and terminal facts once and sees the next committed transcript", async () => {
    await withSession(
      async (params) => {
        const read = () => backfillInDatabase(params);
        expect(read()).toMatchObject({
          lastMessagePreview: "First terminal reply",
          terminalModel: { runId: "terminal-run", modelProvider: "unit-test", model: "fallback" },
        });
        await sessionAccessor.persistSessionTranscriptTurn(params, {
          messages: [
            {
              message: terminalAssistantMessage("Next terminal reply", "next-fallback"),
            },
          ],
          touchSessionEntry: false,
        });
        expect(
          readSessionRowDatabaseFacts({
            kind: "session-row-facts",
            database: sessionDatabaseOptions(params),
            env: process.env,
            sessionKeys: [params.sessionKey],
          }).rows[0],
        ).toMatchObject({
          transcriptPreview: "Next terminal reply",
          transcriptTerminalModel: {
            runId: "terminal-run",
            modelProvider: "unit-test",
            model: "next-fallback",
          },
        });
        expect(read()).toMatchObject({
          lastMessagePreview: "Next terminal reply",
          terminalModel: {
            runId: "terminal-run",
            modelProvider: "unit-test",
            model: "next-fallback",
          },
        });
      },
      [terminalAssistantMessage("First terminal reply", "fallback")],
      {
        lastRunId: "terminal-run",
        fallbackNotice: {
          kind: "active",
          selectedModel: "unit-test/selected",
          activeModel: "unit-test/fallback",
        },
      },
    );
  });

  it("reuses a completed backfill after reopening and invalidates an equal-mtime legacy import", async () => {
    await withSession(async (params) => {
      const options = sessionDatabaseOptions(params);
      const readFacts = () =>
        readSessionRowDatabaseFacts({
          kind: "session-row-facts",
          database: options,
          env: process.env,
          sessionKeys: [params.sessionKey],
          transcript: true,
        }).rows[0];
      const transcriptMtimeMs = runOpenClawAgentWriteTransaction(({ db }) => {
        db.prepare(
          "UPDATE session_windows SET row_transcript_json = NULL, row_transcript_updated_at = NULL WHERE session_id = ?",
        ).run(params.sessionId);
        const row = db
          .prepare("SELECT transcript_updated_at FROM session_windows WHERE session_id = ?")
          .get(params.sessionId);
        if (typeof row?.transcript_updated_at !== "number") {
          throw new Error("Seeded transcript has no mutation timestamp");
        }
        return row.transcript_updated_at;
      }, options);
      expect(readFacts()?.transcriptPreview).toBe("Found the slow query");
      await expect(backfillSessionRowTranscriptFields(params)).resolves.toEqual({
        hasMessages: true,
        lastMessagePreview: "Found the slow query",
        lastAssistantMessage: { text: "Found the slow query", timestamp: expect.any(Number) },
      });

      await withColdStore(params, async () => {
        expect(readFacts()).toMatchObject({
          transcriptHasMessages: true,
          transcriptPreview: "Found the slow query",
          transcriptTerminalModel: null,
        });
      });

      await importSqliteSessionRowsBatch([
        {
          ...params,
          entry: params.sessionEntry,
          transcriptMtimeMs,
          readTranscriptEvents: (append) => {
            append({
              type: "message",
              message: { role: "assistant", content: "Imported next" },
            });
          },
        },
      ]);
      expect(
        openOpenClawAgentDatabase(options)
          .db.prepare("SELECT transcript_updated_at FROM session_windows WHERE session_id = ?")
          .get(params.sessionId),
      ).toEqual({ transcript_updated_at: transcriptMtimeMs + 1 });
      expect(readFacts()?.transcriptPreview).toBe("Imported next");
      await expect(backfillSessionRowTranscriptFields(params)).resolves.toEqual({
        hasMessages: true,
        lastMessagePreview: "Imported next",
      });
      expect(readFacts()?.transcriptPreview).toBe("Imported next");
      expect(readFacts()?.transcriptAssistantMessage).toBeNull();
    });
  });

  it("retains legacy row facts after transcript archival and database reopen", async () => {
    await withSession(
      async (params) => {
        const options = sessionDatabaseOptions(params);
        clearPreview(params);
        await expect(readVisibleSessionActivityAt(params)).resolves.toBe(100);
        runOpenClawAgentWriteTransaction(({ db }) => {
          db.prepare(
            "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1, row_transcript_updated_at = 1, row_transcript_json = json_remove(row_transcript_json, '$.previewRevision') WHERE session_id = ?",
          ).run(params.sessionId);
        }, options);
        await expect(
          runSessionColdStorageMaintenance({ config: maintenanceConfig(params.storePath) }),
        ).resolves.toMatchObject({ archivedTranscripts: 1 });
        await withColdStore(params, async () => {
          expect(
            readSessionRowDatabaseFacts({
              kind: "session-row-facts",
              database: options,
              env: process.env,
              sessionKeys: [params.sessionKey],
            }).rows[0],
          ).toMatchObject({
            transcriptPreview: "Preserved response",
            transcriptAssistantMessage: { text: "Preserved response", timestamp: 100 },
            transcriptTerminalModel: {
              runId: "terminal-run",
              modelProvider: "unit-test",
              model: "fallback",
            },
          });
          expect(
            withOpenClawAgentDatabaseReadOnly(
              ({ db }) =>
                db.prepare("SELECT session_id FROM session_transcript_cold_archives").all(),
              options,
            ),
          ).toEqual({ found: true, value: [{ session_id: params.sessionId }] });
        });
      },
      [{ ...terminalAssistantMessage("Preserved response", "fallback"), timestamp: 100 }],
      { lastRunId: "terminal-run" },
    );
  });

  it("reads terminal facts beyond the preview budget without showing an older preview", async () => {
    await withSession(
      async (params) => {
        expect(backfillInDatabase(params)).toMatchObject({
          lastMessagePreview: null,
          lastAssistantMessage: null,
          terminalModel: { runId: "terminal-run", modelProvider: "unit-test", model: "fallback" },
        });
      },
      [
        { role: "assistant", content: "Older preview" },
        terminalAssistantMessage("x".repeat(70 * 1024), "fallback"),
      ],
      {
        lastRunId: "terminal-run",
        fallbackNotice: {
          kind: "active",
          selectedModel: "unit-test/selected",
          activeModel: "unit-test/fallback",
        },
      },
    );
  });

  it("omits assistant previews outside the bounded message tail", async () => {
    await withSession(
      async (params) => {
        expect(backfillInDatabase(params)).toMatchObject({
          lastMessagePreview: "Followup 20",
          lastAssistantMessage: null,
        });
      },
      [
        { role: "assistant", content: "Older answer", timestamp: 100 },
        ...Array.from({ length: 21 }, (_, index) => ({
          role: "user",
          content: `Followup ${index}`,
        })),
      ],
    );
  });

  it("does not parse oversized bodies or name a session from an incomplete prefix", async () => {
    const oversized = `oversized-title-payload ${"x".repeat(70 * 1024)}`;
    await withSession(
      async (params) => {
        expect(backfillInDatabase(params)).toMatchObject({
          lastMessagePreview: "Latest reply",
        });
        expect(sessionAccessor.loadSessionEntry(params)?.displayName).toBeUndefined();
      },
      [
        { role: "user", content: oversized },
        { role: "user", content: "A later task must not become the title" },
        { role: "assistant", content: "Latest reply" },
      ],
    );
  });

  it("keeps an explicit title and omits a preview when its newest message is oversized", async () => {
    await withSession(
      async (params) => {
        await sessionAccessor.patchSessionEntryCore(params, () => ({ displayName: "My title" }));
        await expect(backfillSessionRowTranscriptFields(params)).resolves.toEqual({
          hasMessages: true,
        });
        expect(sessionAccessor.loadSessionEntry(params)?.displayName).toBe("My title");
        expect(generateConversationLabelWithFallback).not.toHaveBeenCalled();
      },
      [
        { role: "user", content: "Old user prompt" },
        { role: "assistant", content: "Old reply" },
        { role: "assistant", content: "x".repeat(70 * 1024) },
      ],
    );
  });
});
