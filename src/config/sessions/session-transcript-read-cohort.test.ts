import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import {
  beginSqliteDatabaseWrite,
  finishSqliteDatabaseWrite,
} from "../../infra/sqlite-database-admission.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import * as writeAdmission from "../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { readSessionTranscriptCohort } from "./session-transcript-read-cohort.js";

describe("readSessionTranscriptCohort optimistic fast path", () => {
  it("bypasses exclusive write admission when no writer reservation is active", () =>
    withOpenClawTestState({ label: "cohort-uncontended-read" }, async (state) => {
      const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
      const database = { agentId: "main", path: dbPath, env: process.env };
      openOpenClawAgentDatabase(database);
      await closeOpenClawAgentDatabaseByPathAsync(dbPath, "main");

      using spy = vi.spyOn(writeAdmission, "runOpenClawAgentPreparedWriteAdmission");
      const result = await readSessionTranscriptCohort(
        database,
        { sessionId: "sess-idle", sessionKey: "agent:main:dashboard:sess-idle" },
        async () => "snapshot-v1",
        (value) => value.toUpperCase(),
        () => {},
        undefined,
        "history.model-context",
      );
      expect(result).toBe("SNAPSHOT-V1");
      expect(spy).not.toHaveBeenCalled();
    }));

  it("orders behind an active writer reservation to preserve read-after-write visibility", () =>
    withOpenClawTestState({ label: "cohort-ordered-behind-writer" }, async (state) => {
      const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
      const database = { agentId: "main", path: dbPath, env: process.env };
      openOpenClawAgentDatabase(database);
      await closeOpenClawAgentDatabaseByPathAsync(dbPath, "main");

      const writerEntered = createDeferred();
      const releaseWriter = createDeferred();
      let writerFinished = false;
      let readStarted = false;
      const writer = writeAdmission.runOpenClawAgentWriteAdmission(database, async () => {
        writerEntered.resolve();
        await releaseWriter.promise;
        writerFinished = true;
      });
      await writerEntered.promise;

      using admitSpy = vi.spyOn(writeAdmission, "runOpenClawAgentPreparedWriteAdmission");
      const pending = readSessionTranscriptCohort(
        database,
        { sessionId: "sess-contended", sessionKey: "agent:main:dashboard:sess-contended" },
        async () => {
          readStarted = true;
          return writerFinished ? "post-write" : "pre-write";
        },
        (value) => value,
        () => {},
        undefined,
        "history.hydration",
      );
      await vi.waitFor(() => expect(admitSpy).toHaveBeenCalledTimes(1));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
      expect(readStarted).toBe(false);
      releaseWriter.resolve();
      await writer;
      expect(await pending).toBe("post-write");
    }));

  it.each(["ordered", "unchanged", "changed", "aborted"] as const)(
    "handles %s replay while a write reservation is active",
    (change) =>
      withOpenClawTestState({ label: "replay-cohort-contended" }, async (state) => {
        const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
        const database = { agentId: "main", path: dbPath, env: process.env };
        const opened = openOpenClawAgentDatabase(database);
        const writerEntered = createDeferred();
        const releaseWriter = createDeferred();
        let value = "before";
        const writer = writeAdmission.runOpenClawAgentWriteAdmission(database, async () => {
          writerEntered.resolve();
          await releaseWriter.promise;
          if (change === "changed") {
            const anchor = sqlPublicationAnchor(opened.db);
            beginSqliteDatabaseWrite(anchor, true);
            value = "after";
            finishSqliteDatabaseWrite(anchor);
          }
        });
        let pending: Promise<string> | undefined;
        try {
          await awaitGateBeforeSettlement(writerEntered.promise, writer, "Writer did not enter");
          using admit = vi.spyOn(writeAdmission, "runOpenClawAgentPreparedWriteAdmission");
          const read = vi.fn(async () => value);
          const consume = vi.fn((cohort: string) => cohort);
          const abort = new AbortController();
          const readBeforeWriteSettlement = change !== "ordered";
          pending = readSessionTranscriptCohort(
            database,
            { sessionId: "sess-replay", sessionKey: "agent:main:dashboard:sess-replay" },
            read,
            consume,
            () => {},
            abort.signal,
            "history.hydration",
            readBeforeWriteSettlement,
          );
          await awaitGateBeforeSettlement(
            vi.waitFor(() => expect(admit).toHaveBeenCalledOnce()),
            pending,
            "Replay settled before write admission",
          );
          expect(read).toHaveBeenCalledTimes(readBeforeWriteSettlement ? 1 : 0);
          expect(consume).not.toHaveBeenCalled();
          if (change === "aborted") {
            abort.abort();
            releaseWriter.resolve();
            await expect(pending).rejects.toBe(abort.signal.reason);
            expect(consume).not.toHaveBeenCalled();
            return;
          }
          releaseWriter.resolve();
          await writer;
          const expected = change === "changed" ? "after" : "before";
          expect(await pending).toBe(expected);
          expect(consume).toHaveBeenCalledExactlyOnceWith(expected);
          if (change === "unchanged" || change === "ordered") {
            expect(admit).toHaveBeenCalledTimes(readBeforeWriteSettlement ? 1 : 2);
            expect(read).toHaveBeenCalledOnce();
          }
        } finally {
          releaseWriter.resolve();
          await Promise.allSettled([writer, pending]);
          await closeOpenClawAgentDatabaseByPathAsync(dbPath, "main");
        }
      }),
  );

  it("retries when a database write occurs during the optimistic read", () =>
    withOpenClawTestState({ label: "cohort-retry-on-write" }, async (state) => {
      const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
      const database = { agentId: "main", path: dbPath, env: process.env };
      const opened = openOpenClawAgentDatabase(database);
      const anchor = sqlPublicationAnchor(opened.db);

      const readSpy = vi.fn(async () => {
        if (readSpy.mock.calls.length === 1) {
          beginSqliteDatabaseWrite(anchor, true);
          finishSqliteDatabaseWrite(anchor);
          return "stale-v1";
        }
        return "fresh-v2";
      });

      try {
        const result = await readSessionTranscriptCohort(
          database,
          { sessionId: "sess-retry", sessionKey: "agent:main:dashboard:sess-retry" },
          readSpy,
          (value) => value,
          () => {},
          undefined,
          "history.hydration",
        );
        expect(result).toBe("fresh-v2");
        expect(readSpy).toHaveBeenCalledTimes(2);
      } finally {
        await closeOpenClawAgentDatabaseByPathAsync(dbPath, "main");
      }
    }));

  it("keeps a transcript read when only another session is saved", () =>
    withOpenClawTestState({ label: "cohort-other-session" }, async (state) => {
      const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
      const database = { agentId: "main", path: dbPath, env: process.env };
      openOpenClawAgentDatabase(database);
      const sessionKey = "agent:main:reading";
      let updatedAt = 1;
      const save = (key: string, sessionId: string) =>
        replaceSessionEntrySync(
          { agentId: "main", env: process.env, storePath: dbPath, sessionKey: key },
          { sessionId, updatedAt: ++updatedAt },
        );
      save(sessionKey, "reading");
      save("agent:main:other", "other");
      const readWhileSaving = async (key: string, sessionId: string) => {
        const read = vi.fn(async () => {
          if (read.mock.calls.length === 1 || sessionId === "other") {
            save(key, sessionId);
          }
          return read.mock.calls.length;
        });
        return await readSessionTranscriptCohort(
          database,
          { sessionId: "reading", sessionKey },
          read,
          (value) => value,
          () => {},
          undefined,
          "history.hydration",
        );
      };
      try {
        expect(await readWhileSaving("agent:main:other", "other")).toBe(1);
        expect(await readWhileSaving(sessionKey, "reading")).toBe(2);
      } finally {
        await closeOpenClawAgentDatabaseByPathAsync(dbPath, "main");
      }
    }));
});
