import type { StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { assert, expect, it, vi } from "vitest";
import { readSessionActorTranscriptReplica } from "../../config/sessions/session-actor-replica.js";
import { readPreparedSessionTranscriptChange } from "../../config/sessions/session-transcript-authority.js";
import type { SessionTranscriptAuthority } from "../../config/sessions/session-transcript-authority.types.js";
import { getWorkerMessageMetrics } from "../../infra/worker-message-metrics.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { assistantText, withSessionState } from "./session-manager-fixtures.test-support.js";
import { sessionManagerAppendInitialMetadata } from "./session-manager-metadata.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { SessionManager } from "./session-manager.js";
import { toolResult } from "./session-message-fixtures.test-support.js";

it("reuses prepared message bodies across committed actor receipts and publication", async () => {
  await withSessionState("actor-append-authority", async ({ scope, state }) => {
    const target = { ...scope, env: state.env };
    const body = "Synthetic output with escape characters: \\ and π\n".repeat(1024);
    const messages = [assistantText(body), toolResult(body)];
    const bytes = (requestClass: string) =>
      getWorkerMessageMetrics().find(
        (metric) => metric.kind === "authority" && metric.direction === "from_worker",
      )?.payloadBytesByRequestClass?.[requestClass] ?? 0;
    const publications: SessionTranscriptAuthority[] = [];
    const unsubscribe = sessionChanges.subscribeFacts((change) => {
      const fact = readPreparedSessionTranscriptChange(change);
      if (fact?.kind === "postimage" && fact.value.sessionKey === target.sessionKey) {
        publications.push(fact.value);
      }
    });
    const committedIds: string[] = [];
    try {
      await withSelectedTranscriptReader(
        target,
        async (actor) => {
          assert(actor, "Expected the native actor");
          const manager = await SessionManager.openAsync(target, state.workspaceDir);
          let parentId = await manager.appendMessageAsync({
            role: "user",
            content: "Run the tool",
            timestamp: 1,
          });
          for (const message of messages) {
            const requestClass =
              message.role === "toolResult"
                ? "session.actor.appendToolResult"
                : "session.actor.appendTranscriptEvent";
            const before = bytes(requestClass);
            const id = await manager.appendMessageAsync(message);
            assert(id);
            committedIds.push(id);
            expect(publications.at(-1)).toMatchObject({ leafEventId: id });
            const hot = await actor.read({ assertCurrent() {}, authorize() {} });
            const row = readSessionActorTranscriptReplica(hot)?.tail.events.at(-1);
            expect(row?.event).toMatchObject({ id, parentId, message });
            expect.soft(bytes(requestClass) - before).toBeLessThan(8 * 1024);
            parentId = id;
          }
        },
        true,
      );
      const reloaded = await SessionManager.openAsync(target, state.workspaceDir);
      expect(reloaded.getEntries().slice(-2)).toMatchObject(
        messages.map((message, index) => ({ id: committedIds[index], message })),
      );
    } finally {
      unsubscribe();
    }
  });
});

it("publishes durable metadata without host SQLite and preserves it after its worker crashes", async () => {
  await withSessionState("metadata-worker-owner", async ({ scope, state }) => {
    const target = { ...scope, env: state.env };
    const options = { agentId: target.agentId, path: target.storePath, env: state.env };
    const native = openOpenClawAgentDatabase(options);
    const statement = Object.getPrototypeOf(native.db.prepare("SELECT 1")) as StatementSync;
    const databasePrototype = Object.getPrototypeOf(native.db);
    await closeOpenClawAgentDatabaseByPathAsync(target.storePath);

    const publications: SessionTranscriptAuthority[] = [];
    const unsubscribe = sessionChanges.subscribeFacts((change) => {
      const fact =
        "sessionKey" in change &&
        change.sessionKey === target.sessionKey &&
        readPreparedSessionTranscriptChange(change);
      if (fact && fact.kind === "postimage") {
        publications.push(fact.value);
      }
    });
    const requests = vi.spyOn(Worker.prototype, "postMessage");
    const hostSql = [
      ...(["all", "get", "run", "iterate"] as const).map((method) => vi.spyOn(statement, method)),
      ...(["exec", "prepare"] as const).map((method) => vi.spyOn(databasePrototype, method)),
    ];
    const restoreSql = () => hostSql.forEach((probe) => probe.mockRestore());
    const open = () => SessionManager.openAsync(target, state.workspaceDir);
    const modelChange = { type: "model_change", provider: "synthetic", modelId: "synthetic-model" };
    try {
      const manager = await open();
      const thinking = await manager[sessionManagerAppendInitialMetadata](
        modelChange.provider,
        modelChange.modelId,
        "off",
      );
      const model = manager.getEntries()[0]?.id;
      const initial = [
        { ...modelChange, id: model, parentId: null },
        { id: thinking, type: "thinking_level_change", parentId: model, thinkingLevel: "off" },
      ];
      expect(manager.getEntries()).toMatchObject(initial);
      expect(publications.at(-1)).toMatchObject({
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        leafEventId: thinking,
      });
      const metadata = { customType: "synthetic-metadata", data: { retained: true } };
      const custom = await manager.appendCustomEntryAsync(metadata.customType, {
        ...metadata.data,
      });
      expect(publications.at(-1)?.leafEventId).toBe(custom);
      expect(getOpenClawAgentDatabaseIfOpen(options)).toBeUndefined();
      expect(hostSql.flatMap((probe) => probe.mock.calls)).toEqual([]);
      restoreSql();

      const opening = requests.mock.calls.findIndex(
        ([request]) => request.type === "open" && request.databasePath === target.storePath,
      );
      const worker = requests.mock.contexts[opening];
      assert(worker instanceof Worker, "Metadata did not open its database in a worker");
      // Terminate the native owner without checkpoint/close, preserving the committed WAL.
      await worker.terminate();
      const reopened = await open();
      const expected = [...initial, { id: custom, type: "custom", ...metadata }];
      expect(reopened.getEntries()).toMatchObject(expected);
      const recovery = { customType: "synthetic-recovery", data: { afterCrash: true } };
      const recovered = await reopened.appendCustomEntryAsync(recovery.customType, {
        ...recovery.data,
      });
      expect(publications.at(-1)?.leafEventId).toBe(recovered);
      await closeOpenClawAgentDatabaseByPathAsync(target.storePath);
      expect((await open()).getEntries()).toMatchObject([
        ...expected,
        { id: recovered, type: "custom", ...recovery },
      ]);
    } finally {
      unsubscribe();
      requests.mockRestore();
      restoreSql();
    }
  });
});
