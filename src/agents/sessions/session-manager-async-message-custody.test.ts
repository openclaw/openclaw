import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import v8 from "node:v8";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import {
  bindSessionPendingInputSources,
  prepareForeignLiveSessionPendingInputEntries,
  stageSessionPendingInput,
  withSessionPendingInputPersistence,
} from "../../config/sessions/session-accessor.pending-inputs.js";
import { readTranscriptStorageRows } from "../../config/sessions/session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-rewrite.js";
import { getWorkerMessageMetrics } from "../../infra/worker-message-metrics.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { appendSessionManagerActor } from "./session-manager-actor-append.js";
import { assistantText, withSessionState } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { SessionManager } from "./session-manager.js";

const user = (key: string) => ({
  role: "user" as const,
  content: `Synthetic input ${key}`.repeat(4096),
  timestamp: 1,
  idempotencyKey: `${key}:user`,
});

it("keeps one admitted copy of a shared frozen tool payload", () =>
  withSessionState("shared-tool-payload", async ({ scope, state }) => {
    const block = Object.freeze({ type: "text" as const, text: "Long tool output 🦞\ud800" });
    const unchanged = Object.freeze({ success: true });
    const message = {
      ...makeTextToolResult("call", "exec", block.text, false, 2),
      content: [block],
      details: { shared: block, unchanged },
    };
    const bytes =
      '{"role":"toolResult","toolCallId":"call","toolName":"exec","content":[{"type":"text","text":"Long tool output 🦞\\ud800"}],"isError":false,"timestamp":2,"details":{"shared":{"type":"text","text":"Long tool output 🦞\\ud800"},"unchanged":{"success":true}}}';
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const manager = await SessionManager.openAsync(scope, state.workspaceDir);
        const receipt = await manager.appendMessageWithTranscriptAnchorAsync(message);
        expect(receipt.message).toBe(message);
        expect(message.details.shared).toBe(message.content[0]);
        expect(message.details.unchanged).toBe(unchanged);
        expect(JSON.stringify(manager.buildSessionContext().messages)).toBe(`[${bytes}]`);
        const database = openOpenClawAgentDatabase({
          agentId: scope.agentId,
          path: scope.storePath,
        });
        const row = expectDefined(
          readTranscriptStorageRows(database, scope.sessionId).at(-1),
          "Expected a persisted tool result",
        );
        expect(row.eventJson).toBe(
          `{"type":"message","id":"${receipt.entryId}","parentId":null,"timestamp":"${new Date(row.createdAt).toISOString()}","message":${bytes}}`,
        );
      },
      true,
    );
  }));

it.each([false, true])(
  "preserves pending custody, slim actor appends, and closed replay (collected: %s)",
  (collected) =>
    withSessionState(`pending-messages-${collected}`, async ({ scope: target, state }) => {
      const manager = await SessionManager.openAsync(target, state.workspaceDir);
      const stage = async (key: string) =>
        expectDefined(
          await stageSessionPendingInput(target, {
            runId: key,
            message: user(key),
            assertCurrent: () => {},
          }),
          "Expected pending input custody",
        );
      const firstSource = await stage("first");
      const sources = collected ? [firstSource, await stage("second")] : [firstSource];
      const receipt = collected
        ? expectDefined(
            bindSessionPendingInputSources(sources, user("aggregate")),
            "Expected aggregate custody",
          )
        : firstSource;
      const beforeFreshMessageCommit = vi.fn(() => {
        throw new Error("Accepted input must retain its original admission");
      });
      try {
        await expect(manager.appendMessageAsync(firstSource.message)).rejects.toThrow(
          "admitted turn",
        );
        const committed = await receipt.run(() =>
          manager.appendMessageWithTranscriptAnchorAsync(receipt.message, {
            beforeFreshMessageCommit,
          }),
        );
        expect(committed).toMatchObject({
          entryId: receipt.inputId,
          message: receipt.message,
          appended: true,
        });
        expect([receipt.state, ...sources.map((source) => source.state)]).toEqual(
          Array(sources.length + 1).fill("consumed"),
        );
        expect(beforeFreshMessageCommit).not.toHaveBeenCalled();
        const readForeign = await prepareForeignLiveSessionPendingInputEntries(target);
        expect((await readForeign()).has(receipt.inputId)).toBe(true);
        expect(
          await receipt.run(async () =>
            (await (await prepareForeignLiveSessionPendingInputEntries(target))()).has(
              receipt.inputId,
            ),
          ),
        ).toBe(false);
        const events = await loadTranscriptEvents(target);
        expect(events).toEqual(manager.getPersistedEntries());
        if (collected) {
          firstSource.finish("interrupted", "failed");
          await firstSource.settled?.();
          expect((await readForeign()).has(receipt.inputId)).toBe(true);
        }
        receipt.finish("cancelled", "failed");
        expect((await readForeign()).has(receipt.inputId)).toBe(false);
        await expect(
          withSessionPendingInputPersistence(receipt, () =>
            manager.appendMessageWithTranscriptAnchorAsync(receipt.message, {
              beforeFreshMessageCommit,
            }),
          ),
        ).resolves.toMatchObject({ entryId: receipt.inputId, appended: false });
        expect(beforeFreshMessageCommit).not.toHaveBeenCalled();
        expect(await loadTranscriptEvents(target)).toEqual(events);
        if (collected) {
          const requestBytes: number[] = [];
          const serialize = v8.serialize;
          v8.serialize = (value: unknown) => {
            const bytes = serialize(value);
            if (
              isRecord(value) &&
              (value.type === "session.actor.appendTranscriptEvent" ||
                value.type === "session.actor.appendToolResult")
            ) {
              requestBytes.push(bytes.byteLength);
            }
            return bytes;
          };
          syncBuiltinESMExports();
          onTestFinished(() => {
            v8.serialize = serialize;
            syncBuiltinESMExports();
          });

          const fresh = vi.fn();
          const appendReplies = async () => {
            for (const message of [
              assistantText("Synthetic answer"),
              makeTextToolResult("synthetic-tool", "lookup", "Synthetic result", false, 2),
            ]) {
              await manager.appendMessageWithTranscriptAnchorAsync(message, {
                beforeFreshMessageCommit: fresh,
              });
            }
          };
          const appendOwned = () => withSessionPendingInputPersistence(receipt, appendReplies);
          await withSelectedTranscriptReader(target, appendOwned, true);
          expect(requestBytes).toHaveLength(2);
          expect(Math.max(...requestBytes)).toBeLessThan(8192);
          expect(fresh).toHaveBeenCalledTimes(2);
        }
        expect(await loadTranscriptEvents(target)).toEqual(manager.getPersistedEntries());
      } finally {
        receipt.finish("interrupted", "failed");
        for (const source of sources) {
          source.finish("interrupted", "failed");
        }
      }
    }),
);

it("avoids duplicate outer actor checks and refuses authority revoked by a fresh-message callback", () =>
  withSessionState("actor-assertion-work", async ({ scope: target, state }) => {
    const manager = await SessionManager.openAsync(target);
    await manager.appendMessageAsync(user("seed"));
    await withSelectedTranscriptReader(
      target,
      async (selected) => {
        const actor = expectDefined(selected, "Expected durable actor");
        const controller = new AbortController();
        let checks = 0;
        const assertCurrent = () => {
          checks++;
          controller.signal.throwIfAborted();
        };
        const grantChecks: number[] = [];
        const stages: string[] = [];
        const append = actor.appendToolResult.bind(actor);
        const observed = vi
          .spyOn(actor, "appendToolResult")
          .mockImplementation((command, authority, observer) =>
            append(
              command,
              {
                ...authority,
                authorize(...args) {
                  stages.push(args[0]);
                  const before = checks;
                  authority.authorize(...args);
                  grantChecks.push(checks - before);
                },
              },
              observer,
            ),
          );
        try {
          const message = makeTextToolResult(
            "synthetic-tool",
            "lookup",
            "Synthetic result",
            false,
            2,
          );
          const persist = (beforeFreshMessageCommit?: () => void) =>
            appendSessionManagerActor({
              actor,
              toolResult: true,
              message,
              assertCurrent,
              beforeFreshMessageCommit,
              append: {
                kind: "metadata",
                input: {
                  scope: target,
                  event: {
                    type: "message",
                    id: `result-${checks}`,
                    parentId: manager.getLeafId(),
                    timestamp: new Date(2).toISOString(),
                  },
                  message: {
                    messageJson: JSON.stringify(message),
                    cwd: state.workspaceDir,
                    validateTurn: true,
                  },
                  options: { appendIntent: "active-branch" },
                },
              },
            });
          await persist();
          expect(grantChecks).toEqual([1, 3]);
          const before = await loadTranscriptEvents(target);
          expect(before.at(-1)).toMatchObject({ message });
          stages.length = 0;
          await expect(
            persist(() => controller.abort(new Error("Writer revoked"))),
          ).rejects.toThrow("Writer revoked");
          expect(stages.at(-1)).toBe("commit");
          expect(await loadTranscriptEvents(target)).toEqual(before);
        } finally {
          observed.mockRestore();
        }
      },
      true,
    );
  }));

function confirmSteerTarget(
  target: Parameters<typeof resolveSqliteTranscriptScope>[0],
  text: string,
) {
  const resolved = resolveSqliteTranscriptScope(target);
  runOpenClawAgentWriteTransaction((database) => {
    const row = expectDefined(
      readTranscriptStorageRows(database, resolved.sessionId).find(({ eventJson }) =>
        eventJson.includes(text),
      ),
      "Expected a stored user message",
    );
    const event = JSON.parse(row.eventJson);
    event.message["__openclaw"] = { steerTargetRunId: "synthetic-run" };
    expect(
      rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
        { seq: row.seq, expectedEventJson: row.eventJson, event },
      ]),
    ).toBeUndefined();
  }, toDatabaseOptions(resolved));
}

it.each([
  ["reads nothing back when the chat is unchanged", "none"],
  ["reads the chat back when another writer moved it", "append"],
  ["reads the chat back when an earlier message was edited in place", "edit"],
] as const)("promotes a queued message in a bounded chat and %s", (_name, change) =>
  withSessionState(`pending-bounded-${change}`, async ({ scope: target, state }) => {
    const writer = await SessionManager.openAsync(target, state.workspaceDir);
    for (let index = 0; index < 6; index += 1) {
      await writer.appendMessageAsync(user(`seed-${index}`));
      await writer.appendMessageAsync(assistantText(`Synthetic answer ${index}`));
    }
    const limits = { maxBytes: 1024 * 1024, maxEvents: 5 };
    const manager = await SessionManager.openAsync(target, state.workspaceDir, limits);
    const receipt = expectDefined(
      await stageSessionPendingInput(target, {
        runId: "queued",
        message: user("queued"),
        assertCurrent: () => {},
      }),
      "Expected pending input custody",
    );
    if (change === "append") {
      await writer.appendMessageAsync(user("elsewhere"));
    } else if (change === "edit") {
      confirmSteerTarget(target, "Synthetic input seed-5");
    }
    const kept = expectDefined(manager.getLeafEntry(), "Expected a loaded reply");
    try {
      await withSelectedTranscriptReader(
        target,
        async (selected) => {
          const append = vi.spyOn(
            expectDefined(selected, "Expected durable actor"),
            "appendTranscriptEvent",
          );
          const committed = await receipt.run(() =>
            manager.appendMessageWithTranscriptAnchorAsync(receipt.message),
          );
          expect(committed).toMatchObject({ entryId: receipt.inputId, appended: true });
          const outcome = await append.mock.results.at(-1)?.value;
          assert(outcome?.kind === "committed", "Expected a committed append");
          const value = outcome.receipt.transcript.append?.value;
          assert(value && "snapshot" in value, "Expected a committed snapshot");
          // The chat is read back after the write transaction, never inside it.
          expect("reload" in value && value.reload !== undefined).toBe(false);
          expect(manager.getEntry(kept.id) === kept).toBe(change === "none");
          await manager.appendMessageAsync(assistantText("Synthetic reply"));
        },
        true,
      );
    } finally {
      receipt.finish("interrupted", "failed");
    }
    const reopened = await SessionManager.openAsync(target, state.workspaceDir);
    const stored = reopened.getBranch();
    const loaded = manager.getBranch();
    expect(loaded.at(-2)?.id).toBe(receipt.inputId);
    expect(loaded.length).toBeGreaterThan(2);
    expect(loaded.slice(1)).toEqual(stored.slice(1 - loaded.length));
    expect(manager.getLeafId()).toBe(reopened.getLeafId());
  }),
);

it("refuses pending-input custody revoked during the write at commit without a partial row", () =>
  withSessionState("pending-custody-commit", async ({ scope: target, state }) => {
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(user("seed"));
    const receipt = expectDefined(
      await stageSessionPendingInput(target, {
        runId: "revoked",
        message: user("revoked"),
        assertCurrent: () => {},
      }),
      "Expected pending input custody",
    );
    const before = await loadTranscriptEvents(target);
    const stages: string[] = [];
    let failure: unknown;
    try {
      await withSelectedTranscriptReader(
        target,
        async (selected) => {
          const actor = expectDefined(selected, "Expected durable actor");
          const append = actor.appendTranscriptEvent.bind(actor);
          const observed = vi
            .spyOn(actor, "appendTranscriptEvent")
            .mockImplementation((command, authority, observer) =>
              append(
                command,
                {
                  ...authority,
                  authorize(stage, ...rest) {
                    stages.push(stage);
                    if (stages.length === 1) {
                      receipt.finish("cancelled", "failed");
                    }
                    authority.authorize(stage, ...rest);
                  },
                },
                observer,
              ),
            );
          try {
            failure = await receipt
              .run(() => manager.appendMessageWithTranscriptAnchorAsync(receipt.message))
              .then(
                () => undefined,
                (error: unknown) => error,
              );
          } finally {
            observed.mockRestore();
          }
        },
        true,
      );
    } finally {
      receipt.finish("interrupted", "failed");
    }
    expect(failure).toBeInstanceOf(Error);
    expect(stages.at(-1)).toBe("commit");
    expect(await loadTranscriptEvents(target)).toEqual(before);
  }));

it("admits an actor append with one grant before the transaction and one at commit", () =>
  withSessionState("actor-append-grants", async ({ scope: target, state }) => {
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(user("seed"));
    const authorityMessages = () =>
      getWorkerMessageMetrics()
        .filter((metric) => metric.kind === "authority" && metric.direction === "from_worker")
        .reduce((total, metric) => total + metric.messages, 0);
    await withSelectedTranscriptReader(
      target,
      async () => {
        await manager.appendMessageWithTranscriptAnchorAsync(assistantText("Warm"));
        const deltas: number[] = [];
        for (const text of ["First", "Second", "Third"]) {
          const before = authorityMessages();
          await manager.appendMessageWithTranscriptAnchorAsync(assistantText(text));
          deltas.push(authorityMessages() - before);
        }
        expect(deltas).toEqual([4, 4, 4]);
      },
      true,
    );
  }));
