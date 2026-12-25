import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { assert, expect, it } from "vitest";
import type { SessionEntryResume } from "../../../packages/memory-host-sdk/src/host/session-files.js";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import { replaceTranscriptEventsSync } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { collectSessionMemoryEntries } from "./session-memory-entry.worker.test-support.js";

type Scope = Parameters<typeof replaceTranscriptEventsSync>[0];
function userEvent(id: string, content: string) {
  return { type: "message", id, message: { role: "user", content } };
}
function replace(scope: Scope, events: ReturnType<typeof userEvent>[]) {
  expect(replaceTranscriptEventsSync(scope, events)).toBe(true);
}
function scopeFor(storePath: string, sessionId: string) {
  return { agentId: "main", sessionId, sessionKey: `agent:main:chat:${sessionId}`, storePath };
}
const contentEntry = (content: string) => ({ entry: { content } });
const bodyReads = (queries: readonly string[]) =>
  queries.filter((sql) => sql.includes(' as "event_json"'));
function observeReads() {
  const observer = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
  return Object.assign(observer, { [Symbol.dispose]: () => observer.restore() });
}

it("batches export metadata while observing committed appends, rewrites and cold transitions", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-batch" }, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const scopes = Array.from({ length: 12 }, (_, index) =>
      scopeFor(storePath, `session-${index}`),
    );
    for (const [index, scope] of scopes.entries()) {
      replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      replace(scope, [userEvent(`question-${index}`, `Preference ${index}.`)]);
    }
    const requests = scopes.map((scope) => ({ absPath: scope.sessionKey, options: scope }));
    const readBatch = async (expectedPayloadReads = 1) => {
      using observer = observeReads();
      const entries = await collectSessionMemoryEntries(requests);
      const count = (pattern: RegExp) => observer.queries.filter((sql) => pattern.test(sql)).length;
      expect({
        counts: observer.queries.filter(
          (sql) => /\bcount\(/i.test(sql) && /transcript_events/i.test(sql),
        ).length,
        cold: count(/\bfrom\s+"session_transcript_cold_archives"/i),
        bodies: bodyReads(observer.queries).length,
      }).toEqual({ counts: 2, cold: 0, bodies: expectedPayloadReads });
      return entries;
    };

    const initial = await readBatch();
    expect(initial).toMatchObject(
      scopes.map((_, index) => contentEntry(`User: Preference ${index}.`)),
    );
    expect(await readBatch(0)).toEqual(initial);
    channel("openclaw.memory.critical").publish(undefined);
    expect(await readBatch()).toEqual(initial);
    expect(await readBatch(0)).toEqual(initial);

    expect(
      appendTranscriptMessageSync(scopes[0]!, {
        eventId: "answer",
        message: { role: "assistant", content: "The committed answer." },
      }),
    ).toMatchObject({ ok: true });
    replace(scopes[1]!, [userEvent("replacement", "The rewritten preference.")]);
    runOpenClawAgentWriteTransaction(
      (database) => {
        const db = database.db;
        db.prepare(
          `INSERT INTO session_transcript_cold_archives
            (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes,
             archive_bytes, last_seq, archived_at, storage)
           VALUES (?, 'cold-generation', 'fixture.jsonl.zst', ?, 1, 1, 1, 0, 1, 'file')`,
        ).run(scopes[2]!.sessionId, "0".repeat(64));
        db.prepare("DELETE FROM transcript_events WHERE session_id = ?").run(scopes[2]!.sessionId);
      },
      { agentId: "main", env: state.env },
    );

    expect(await readBatch()).toMatchObject([
      contentEntry("User: Preference 0.\nAssistant: The committed answer."),
      contentEntry("User: The rewritten preference."),
      { cold: true },
      ...scopes.slice(3).map((_, index) => contentEntry(`User: Preference ${index + 3}.`)),
    ]);
  });
});

it("keeps repeated sessions isolated by their admitted input bounds", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-fences" }, async (state) => {
    const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "shared");
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    replace(scope, [
      userEvent("first", "First."),
      userEvent("second", "Second."),
      userEvent("third", "Third."),
    ]);
    const request = { absPath: scope.sessionKey, options: scope };
    const requests = ["second", "third"].map((entryId) => {
      const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId });
      assert(anchor, `Expected persisted input anchor for ${entryId}`);
      return {
        absPath: request.absPath,
        options: request.options,
        admission: { ...anchor, logicalTurnId: entryId, role: "user" as const },
      };
    });
    let payloadBindings = 0;
    const observer = observeSqliteReadSql(
      requireNodeSqlite().StatementSync.prototype,
      (sql, bindings) => {
        if (sql.includes(' as "event_json"')) {
          payloadBindings += bindings.length;
        }
      },
    );
    try {
      expect(await collectSessionMemoryEntries(requests)).toMatchObject([
        contentEntry("User: First."),
        contentEntry("User: First.\nUser: Second."),
      ]);
      expect(bodyReads(observer.queries)).toHaveLength(1);
      expect(payloadBindings).toBeLessThanOrEqual(4);
    } finally {
      observer.restore();
    }
  });
});

it("waits for delivery before reading later export batches and retries a failed delivery", async () => {
  await withOpenClawTestState({ label: "session-memory-entry-delivery" }, async (state) => {
    const requests = Array.from({ length: 3 }, (_, index) => {
      const options = scopeFor(path.join(state.sessionsDir(), "sessions.json"), `d-${index}`);
      return { absPath: options.sessionKey, options };
    });
    const body = "bounded fixture ".repeat(150_000);
    for (const { options } of requests) {
      replaceSessionEntrySync(options, { sessionId: options.sessionId, updatedAt: 1 });
      replace(options, [userEvent("initial", body)]);
    }
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const observer = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
    const pending = collectSessionMemoryEntries(requests, async (index, value) => {
      expect(index).toBe(0);
      assert("entry" in value && value.entry, "Expected a hot export");
      expect(value.entry.content).toMatch(/^User: bounded fixture .*fixture$/s);
      entered.resolve();
      await resume.promise;
      throw new Error("delivery unavailable");
    });
    const observed = pending.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        "Export finished before delivery was acknowledged",
      );
      expect(bodyReads(observer.queries)).toHaveLength(1);
      resume.resolve();
      await expect(pending).rejects.toThrow("delivery unavailable");
    } finally {
      resume.resolve();
      await observed;
      observer.restore();
    }
    replace(requests[2]!.options, [userEvent("newer", "Later. ".repeat(684_000))]);
    const delivered: number[] = [];
    expect(
      await collectSessionMemoryEntries([...requests, requests[2]!], async (index, value) => {
        delivered.push(index);
        if (index >= 2) {
          expect(value).toMatchObject(
            contentEntry(expect.stringMatching(/^(User: Later\.( Later\.)*\n?){6000}$/)),
          );
        }
      }),
    ).toHaveLength(4);
    expect(delivered).toEqual([0, 1, 2, 3]);
  });
});

it.each([true, false])("resets a changed sliced export (rendered pages: %s)", async (pages) => {
  await withOpenClawTestState({ label: "session-memory-entry-restart" }, async (state) => {
    const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "restart");
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const rows = Array.from({ length: 6 }, (_, index) =>
      userEvent(`row-${index}`, `row${index} `.repeat(200_000)),
    );
    replace(scope, rows);
    const updates: string[] = [];
    const observedMessages: string[] = [];
    let appended = false;
    const [exported] = await collectSessionMemoryEntries(
      [{ absPath: scope.sessionKey, options: scope, pages, messages: !pages }],
      undefined,
      (_index, update) => {
        updates.push("reset" in update ? "reset" : "page");
        if ("reset" in update) {
          observedMessages.length = 0;
        } else if (!pages) {
          expect(update.page.lines).toEqual([]);
          for (const { message } of update.page.messages ?? []) {
            assert(message && typeof message === "object" && "content" in message);
            assert(typeof message.content === "string");
            observedMessages.push(message.content.split(" ")[0]!);
          }
        }
        if (!appended) {
          appended = true;
          expect(
            appendTranscriptMessageSync(scope, {
              eventId: "concurrent",
              message: { role: "assistant", content: "Concurrent answer." },
            }),
          ).toMatchObject({ ok: true });
        }
      },
    );
    assert(exported && "entry" in exported && exported.entry, "Expected a hot export");
    expect(updates).toContain("reset");
    expect(updates.indexOf("reset")).toBeGreaterThan(0);
    if (pages) {
      expect(exported.entry.content.endsWith("\nAssistant: Concurrent answer.")).toBe(true);
      expect(exported.entry.content.startsWith("User: row0 row0")).toBe(true);
      expect(exported.entry.lineCount).toBe(exported.entry.content.split("\n").length);
    } else {
      expect(observedMessages).toEqual([
        "row0",
        "row1",
        "row2",
        "row3",
        "row4",
        "row5",
        "Concurrent",
      ]);
    }
  });
});

it.each([10, 60_000])(
  "continues an export of %i-word messages after its last event",
  async (words) => {
    await withOpenClawTestState({ label: "session-memory-entry-resume" }, async (state) => {
      const scope = scopeFor(path.join(state.sessionsDir(), "sessions.json"), "resume");
      replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const early = Array.from({ length: 12 }, (_, index) =>
        userEvent(`early-${index}`, `early${index} `.repeat(words)),
      );
      replace(scope, early);
      const read = async (resume?: SessionEntryResume) => {
        const [exported] = await collectSessionMemoryEntries([
          { absPath: scope.sessionKey, options: scope, ...(resume ? { resume } : {}) },
        ]);
        assert(exported && "entry" in exported && exported.entry, "Expected a hot export");
        return exported.entry;
      };
      const first = await read();
      assert(first.resume, "Expected a position to continue from");
      expect(await read(first.resume)).toMatchObject({ content: "", hash: first.hash });

      expect(
        appendTranscriptMessageSync(scope, {
          eventId: "later",
          message: { role: "assistant", content: "Later answer." },
        }),
      ).toMatchObject({ ok: true });
      const whole = await read();
      const continued = await read(first.resume);
      expect(continued.content).toBe("Assistant: Later answer.");
      expect(continued.hash).not.toBe(first.hash);
      expect(continued.resume).toEqual({ ...whole.resume, hash: continued.hash });

      replace(scope, [userEvent("rewritten", "Rewritten history.")]);
      const rewritten = await read(continued.resume);
      expect(rewritten).toMatchObject({ content: "User: Rewritten history." });

      expect(
        appendTranscriptMessageSync(scope, {
          eventId: "dream",
          message: {
            role: "assistant",
            content: "Dream.",
            __openclaw: { runId: "dreaming-narrative-test" },
          },
        }),
      ).toMatchObject({ ok: true });
      const generated = await read(rewritten.resume);
      expect(generated).toMatchObject({ content: "", generatedByDreamingNarrative: true });
      expect(generated.resume).toBeUndefined();
    });
  },
);
