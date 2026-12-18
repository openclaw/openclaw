import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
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
import { readSessionTranscriptCohort } from "./session-transcript-read-cohort.js";

describe("readSessionTranscriptCohort optimistic fast path", () => {
  it("bypasses exclusive write admission when no writer reservation is active", () =>
    withOpenClawTestState({ label: "cohort-uncontended-read" }, async (state) => {
      const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
      const database = { agentId: "main", path: dbPath, env: process.env };
      openOpenClawAgentDatabase(database);
      await closeOpenClawAgentDatabaseByPathAsync(dbPath, "main");

      const spy = vi.spyOn(writeAdmission, "runOpenClawAgentPreparedWriteAdmission");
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

      const admitSpy = vi.spyOn(writeAdmission, "runOpenClawAgentPreparedWriteAdmission");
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
});
