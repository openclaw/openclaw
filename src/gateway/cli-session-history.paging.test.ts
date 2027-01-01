import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import {
  formatCliImageTurnContext,
  hashCliImageTurnEntryId,
} from "../agents/cli-image-turn-correlation.js";
import { buildCliSessionDriftNote } from "../agents/cli-session-drift.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { ChatHistoryPageParams } from "../config/sessions/session-history-types.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { confirmPersistedSteerTargetRunId } from "../sessions/user-turn-transcript-updates.js";
import { readAssistantDisplayContent } from "../shared/assistant-display-content.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../state/openclaw-agent-db-readonly-scope.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readChatHistoryPageKernel } from "./chat-history-page-kernel.js";
import { selectCliAggregateCoverage } from "./cli-session-history-index.coverage.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import * as claudeSource from "./cli-session-history.claude-snapshot.js";
import {
  prepareCliSessionHistoryReader,
  readChatHistoryMessageFromReaders,
  type CliHistoryReaders,
} from "./cli-session-history.js";
import { claudeUser, cliMeta, withClaudeProjectsDir } from "./cli-session-history.test-support.js";
import { createReadonlySessionHistoryReader } from "./session-history-readonly-reader.js";
import { readChatHistoryMessageId, readChatHistoryMessageSeq } from "./session-history-tail.js";
import { archiveSessionTranscriptPaths } from "./session-transcript-files.fs.js";

async function historyFixture(state: OpenClawTestState, nativeId: string, sessionId: string) {
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(state.sessionsDir(), "sessions.json"),
  };
  const entry = {
    sessionId,
    updatedAt: 1,
    cliSessionBindings: { "claude-cli": { sessionId: nativeId } },
  };
  await replaceSessionEntry(scope, entry);
  const header = { type: "session", version: 3, id: sessionId };
  const setEvents = async (events: readonly Record<string, unknown>[]) => {
    await replaceTranscriptEvents(scope, [header, ...events]);
    await waitForSessionTranscriptProjection(scope);
  };
  const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
  const target = {
    transcript: { ...scope, sessionFile: scope.sessionKey },
    database: { agentId: database.agentId, path: database.path },
    entryValidationKey: scope.sessionKey,
  };
  const owner = new OpenClawAgentDatabaseReadOnlyScope();
  const readers = createReadonlySessionHistoryReader(target);
  return { scope, entry, header, setEvents, target, owner, readers };
}
type HistoryFixture = Awaited<ReturnType<typeof historyFixture>>;
type NativeFixture = Parameters<Parameters<typeof withClaudeProjectsDir>[0]>[0];

function withPagingHistory<T>(
  sessionId: string,
  run: (
    fixture: HistoryFixture & NativeFixture & { state: OpenClawTestState; nativeId: string },
  ) => Promise<T>,
) {
  return withOpenClawTestState({ scenario: "minimal" }, (state) =>
    withClaudeProjectsDir(async (nativeFixture) => {
      const nativeId = nativeFixture.sessionId;
      const fixture = await historyFixture(state, nativeId, sessionId);
      try {
        return await run({ ...fixture, ...nativeFixture, state, nativeId });
      } finally {
        fixture.owner.close();
      }
    }),
  );
}

function native(uuid: string, content = uuid, timestamp = 0, role = "assistant") {
  return JSON.stringify({
    type: role,
    uuid,
    timestamp: new Date(timestamp).toISOString(),
    message: { role, content },
  });
}

function local(
  id: string,
  parentId: string | null,
  content: string,
  timestamp?: number,
  role = "assistant",
) {
  return { type: "message", id, parentId, message: { role, content, timestamp } };
}

function historyParams(
  { scope, entry }: Pick<HistoryFixture, "scope" | "entry">,
  homeDir: string,
  max = 10,
): ChatHistoryPageParams {
  return {
    entry,
    provider: "claude-cli",
    sessionId: scope.sessionId,
    storePath: scope.storePath,
    sessionAgentId: scope.agentId,
    canonicalKey: scope.sessionKey,
    cliHistoryProjectsDir: path.join(homeDir, ".claude", "projects"),
    max,
    maxHistoryBytes: 64 * 1024,
    effectiveMaxChars: 4096,
    offset: undefined,
    messageId: undefined,
  };
}

async function withCliReader<T>(
  params: ReturnType<typeof historyParams>,
  readers: CliHistoryReaders,
  run: (cli: NonNullable<Awaited<ReturnType<typeof prepareCliSessionHistoryReader>>>) => Promise<T>,
) {
  const cli = await prepareCliSessionHistoryReader(params, readers);
  if (!cli) {
    throw new Error("Expected native history reader");
  }
  try {
    return await run(cli);
  } finally {
    cli.dispose();
  }
}

function readNativePage(params: ReturnType<typeof historyParams>, readers: CliHistoryReaders) {
  return withCliReader(params, readers, (cli) => readPreparedPage(params, cli));
}

function readPreparedPage(
  params: ReturnType<typeof historyParams>,
  cli: NonNullable<Awaited<ReturnType<typeof prepareCliSessionHistoryReader>>>,
) {
  return readChatHistoryPageKernel(params, {
    readers: cli.readers,
    readMessageSequence: cli.sequence,
    deferProfileDisplay: true,
  });
}

it.each([
  ["covered", ["saved"]],
  ["indented prefix", ["prefix", "saved"]],
  ["mixed prefix", ["prefix", "saved"]],
  ["multiple text blocks", ["saved"]],
  ["trailing thinking", ["saved"]],
  ["interleaved thinking", ["checkpoint", "saved"]],
  ["later repetition", ["earlier", "saved", "later"]],
  ["last block only", ["prefix", "saved"]],
  ["partial", ["prefix", "saved"]],
  ["another response", ["prefix", "saved"]],
  ["another session", ["prefix", "answer", "saved"]],
  ["another answer", ["prefix", "saved"]],
] as const)(
  "reconciles the native prefix of a completed Claude answer: %s",
  async (mode, expected) => {
    await withPagingHistory("cli-complete", async (fixture) => {
      const trailing =
        mode === "trailing thinking" || mode === "last block only" || mode === "mixed prefix";
      const saved = local(
        "saved",
        mode === "later repetition" ? "earlier" : null,
        mode === "another answer" || mode === "last block only" ? "Ready." : "Status:Ready.",
        3000,
      );
      await fixture.setEvents([
        ...(mode === "later repetition" ? [local("earlier", null, "Ready.", 500)] : []),
        {
          ...saved,
          message: {
            ...saved.message,
            idempotencyKey: "cli-assistant:finished",
            __openclaw: cliMeta(
              trailing ? "checkpoint" : "answer",
              mode === "another session" ? "another-cli" : fixture.nativeId,
            ),
          },
        },
      ]);
      const block = (uuid: string, id: string, text: string) =>
        JSON.stringify({
          type: "assistant",
          uuid,
          timestamp: new Date(1000).toISOString(),
          message: {
            role: "assistant",
            id,
            content:
              mode === "multiple text blocks" && uuid === "prefix"
                ? [
                    { type: "text", text: "Sta" },
                    { type: "text", text: "tus:" },
                  ]
                : [
                    ...(mode === "mixed prefix" && uuid === "prefix"
                      ? [{ type: "thinking", thinking: "Internal." }]
                      : []),
                    { type: "text", text },
                  ],
          },
        });
      const lines = [
        block(
          "prefix",
          mode === "another response" ? "previous" : "same",
          mode === "indented prefix" ? "    Status:" : "Status:",
        ),
      ];
      if (mode !== "partial") {
        lines.push(block("answer", "same", "Ready."));
      }
      if (mode === "later repetition") {
        lines.push(native("later", "Ready.", 4000));
      }
      if (trailing || mode === "interleaved thinking") {
        lines.splice(
          trailing ? lines.length : 1,
          0,
          JSON.stringify({
            type: "assistant",
            uuid: "checkpoint",
            timestamp: new Date(2000).toISOString(),
            message: {
              role: "assistant",
              id: "same",
              content: [{ type: "thinking", thinking: "Internal." }],
            },
          }),
        );
      }
      await fs.writeFile(fixture.filePath, lines.join("\n"));
      const page = await fixture.owner.run(fixture.target.database, () =>
        readNativePage(historyParams(fixture, fixture.homeDir), fixture.readers),
      );
      expect(page.messages.map(readChatHistoryMessageId)).toEqual(expected);
    });
  },
);

it("does not count empty Claude thinking steps towards a page or send their signatures", async () => {
  await withPagingHistory("cli-empty-thinking", async (fixture) => {
    const step = (uuid: string, ...content: Record<string, unknown>[]) =>
      JSON.stringify({
        type: "assistant",
        uuid,
        timestamp: new Date(1000).toISOString(),
        message: { role: "assistant", content },
      });
    const rows = [
      native("older"),
      step("thought", { type: "thinking", thinking: "Check.", signature: "opaque" }),
      step(
        "empty",
        { type: "thinking", thinking: "", signature: "opaque" },
        { type: "redacted_thinking", data: "opaque" },
      ),
      native("answer", undefined, 2000),
    ];
    await fs.writeFile(fixture.filePath, rows.join("\n"));
    const { messages } = await fixture.owner.run(fixture.target.database, () =>
      readNativePage(historyParams(fixture, fixture.homeDir, 2), fixture.readers),
    );
    expect(messages.map(readChatHistoryMessageId)).toEqual(["thought", "empty", "answer"]);
    expect(JSON.stringify(messages)).not.toContain("opaque");
  });
});

it("pages past native interrupts without consuming an identical canonical human turn", async () => {
  await withPagingHistory("cli-interrupts", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const text = "[Request interrupted by user]";
    await fixture.setEvents([local("human", null, text, 2_000, "user")]);
    const userRow = (uuid: string, content: unknown, timestamp: number, promptSource?: string) =>
      JSON.stringify(
        claudeUser(content, {
          uuid,
          timestamp: new Date(timestamp).toISOString(),
          ...(promptSource ? { promptSource } : {}),
        }),
      );
    await fs.writeFile(
      filePath,
      [
        native("before", "Earlier reply", 1_000),
        userRow("interrupt", [{ type: "text", text }], 1_500),
        userRow("native-human", text, 2_001, "sdk"),
        native("after", "L".repeat(16_000), 3_000),
        userRow(
          "tool-interrupt",
          [{ type: "text", text: "[Request interrupted by user for tool use]" }],
          3_500,
        ),
        userRow("latest", text, 4_000),
      ].join("\n"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = historyParams({ scope, entry }, homeDir, 2);
      await withCliReader(params, readers, async (cli) => {
        const latest = await readPreparedPage(params, cli);
        const older = await readPreparedPage({ ...params, offset: 2 }, cli);
        expect(latest.messages.map(readChatHistoryMessageId)).toEqual(["after", "latest"]);
        expect(older.messages).toMatchObject([
          { content: "Earlier reply", __openclaw: { id: "before" } },
          { content: text, __openclaw: { id: "human", externalId: "native-human" } },
        ]);
        expect([...older.messages, ...latest.messages].map(cli.sequence)).toEqual([1, 2, 3, 4]);
        expect(
          await cli.readers.readSessionMessagesByIdsAsync(scope, {
            messageIds: ["after", "human", "missing", "before"],
            options: { historyVisibility: {} },
            replyPreview: {},
          }),
        ).toMatchObject([
          { found: true, message: { content: `${"L".repeat(500)}\n...(truncated)...` } },
          { found: true, message: { content: text } },
          { found: false },
          { found: true, message: { content: "Earlier reply" } },
        ]);
        const raw = await cli.readers.readRecentSessionMessagesWithStatsAsync(scope, {
          maxMessages: 10,
        });
        expect(raw.totalMessages).toBe(4);
        expect(raw.messages.map(readChatHistoryMessageId)).toEqual([
          "before",
          "human",
          "after",
          "latest",
        ]);
      });
    });
  });
});

it("keeps unrelated local bodies out of the Claude index without losing shared turns", () => {
  using open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  const index = new CliSessionHistoryIndex();
  try {
    const database = expectDefined(open.mock.results[0]?.value, "temporary history database");
    const pages = () => Number(database.prepare("PRAGMA page_count").get()?.page_count);
    const initial = pages();
    const shared = { role: "assistant", content: "Shared answer", timestamp: 2 };
    index.appendImported(shared);
    index.appendImported({ role: "assistant", content: "Only in Claude", timestamp: 3 });
    index.appendLocal([
      { seq: 1, message: { role: "user", content: "x".repeat(512 * 1024), timestamp: 1 } },
      { seq: 2, message: shared },
    ]);
    index.finish();
    expect(index.rows(0, 3).map((row) => row.local_seq)).toEqual([1, 2, null]);
    expect(index.count).toBe(3);
    const pageSize = Number(database.prepare("PRAGMA page_size").get()?.page_size);
    expect((pages() - initial) * pageSize).toBeLessThan(128 * 1024);
  } finally {
    index.close();
  }
});

it("releases stopped-reply comparison text before the history index is cached", () => {
  using open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  const index = new CliSessionHistoryIndex();
  try {
    const database = expectDefined(open.mock.results[0]?.value, "temporary history database");
    index.appendLocal([
      { seq: 1, message: { role: "user", content: "Which customer ordered most?", timestamp: 1 } },
      {
        seq: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Checking orders.\n\n    echo rea" }],
          openclawDisplayContent: [{ type: "text", text: "Checking orders.\n\n    echo rea" }],
          openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
          idempotencyKey: "run-1:assistant",
          timestamp: 2,
        },
      },
    ]);
    index.appendImported({
      role: "user",
      content: "Which customer ordered most?",
      timestamp: 1,
      __openclaw: { importedFrom: "claude-cli" },
    });
    index.appendImported({
      role: "assistant",
      content: "Checking orders.",
      timestamp: 2,
      __openclaw: { importedFrom: "claude-cli" },
    });
    index.finish();
    expect(index.uncoveredText(1)).toBe("    echo rea");
    const retained = database
      .prepare("SELECT stopped_text FROM coverage_aggregates WHERE stopped_text IS NOT NULL")
      .all();
    expect(retained).toEqual([]);
    expect(database.prepare("SELECT text, drift_text FROM messages WHERE id = 1").get()).toEqual({
      text: null,
      drift_text: null,
    });
    expect(
      database
        .prepare("SELECT id FROM messages WHERE role = ? AND text = ?")
        .all("assistant", JSON.stringify("Checking orders.\n\n    echo rea")),
    ).toEqual([]);
  } finally {
    index.close();
  }
});

it("builds the CLI history index once per change to its own transcript, even for overlapping reads", async () => {
  await withPagingHistory("cli-rewrite-cost", async (fixture) => {
    const { scope, entry, readers } = fixture;
    await fs.writeFile(fixture.filePath, native("older", "Older reply", 1));
    const saved = await appendTranscriptMessage(scope, {
      eventId: "steer",
      message: { role: "user", content: "New input", timestamp: 1000 },
    });
    await waitForSessionTranscriptProjection(scope);
    const anchor = expectDefined(saved.anchor, "accepted user turn");
    const params = historyParams(fixture, fixture.homeDir);
    const readIds = (maxBytes?: number) =>
      withCliReader(params, readers, async (cli) => {
        const page = await cli.readers.readRecentSessionMessagesWithStatsAsync(scope, {
          maxMessages: 10,
          maxBytes,
        });
        return page.messages.map(readChatHistoryMessageId);
      });
    using builds = vi.spyOn(CliSessionHistoryIndex.prototype, "finish");
    await fixture.owner.run(fixture.target.database, async () => {
      const before = readers.readHistoryRevision();
      expect(await Promise.all([readIds(), readIds()])).toEqual([
        ["older", "steer"],
        ["older", "steer"],
      ]);
      expect(builds).toHaveBeenCalledTimes(1);

      const other = { ...scope, sessionId: "other", sessionKey: "agent:main:other" };
      await replaceSessionEntry(other, { sessionId: other.sessionId, updatedAt: entry.updatedAt });
      await appendTranscriptMessage(other, { message: { role: "assistant", content: "Other" } });
      await waitForSessionTranscriptProjection(other);
      expect(await readIds(1)).toEqual(["steer"]);
      expect(builds).toHaveBeenCalledTimes(1);

      await confirmPersistedSteerTargetRunId(
        { ...anchor, logicalTurnId: "steer", role: "user" },
        "active-run",
        {
          importedFrom: "claude-cli",
          cliSessionId: fixture.nativeId,
          externalId: "accepted-input",
        },
      );
      const after = readers.readHistoryRevision();
      expect(after.database).toBe(before.database);
      expect(after).toMatchObject({
        generation: before.generation,
        indexedSeq: before.indexedSeq,
        leafEventId: before.leafEventId,
      });
      expect(after.updatedAt).toBeGreaterThan(
        expectDefined(before.updatedAt, "initial transcript revision"),
      );
      builds.mockImplementationOnce(() => {
        throw new Error("interrupted build");
      });
      expect(await Promise.allSettled([readIds(), readIds()])).toEqual(
        expect.arrayContaining([
          { status: "rejected", reason: new Error("interrupted build") },
          { status: "fulfilled", value: ["older", "steer"] },
        ]),
      );
      expect(builds).toHaveBeenCalledTimes(3);
      expect(await readIds(1)).toEqual(["steer"]);
      expect(builds).toHaveBeenCalledTimes(3);

      builds.mockClear();
      for (let open = 0; open < 20; open++) {
        const chat = await historyFixture(fixture.state, fixture.nativeId, `chat-${open % 10}`);
        if (open < 10) {
          await chat.setEvents([local("reply", null, "Reply")]);
        }
        await withCliReader(historyParams(chat, fixture.homeDir), chat.readers, async () => {});
      }
      expect(builds).toHaveBeenCalledTimes(10);

      await fs.writeFile(fixture.filePath, native("updated", "Updated reply", 1));
      builds.mockImplementationOnce(() => {
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      });
      expect(await readIds()).toEqual(["updated", "steer"]);
      expect(builds).toHaveBeenCalledTimes(12);
    });
  });
});

it("serves a captured history prefix while both transcripts append and observes the next revision", async () => {
  await withPagingHistory("cli-prefix", async (fixture) => {
    const { scope, entry, readers: base, filePath } = fixture;
    await fixture.setEvents(
      Array.from({ length: 70 }, (_, index) =>
        local(`local-${index + 1}`, index ? `local-${index}` : null, "Local", index + 1),
      ),
    );
    await fs.writeFile(filePath, native("external-prefix"));
    const resolveSource = claudeSource.resolveClaudeCliHistorySource;
    using capture = vi.spyOn(claudeSource, "resolveClaudeCliHistorySource");
    capture.mockImplementationOnce(async (params) => {
      const source = await resolveSource(params);
      await fs.appendFile(filePath, `\n${native("external-appended", undefined, 1000)}`);
      return source;
    });
    let localAppended = false;
    const readers = {
      ...base,
      async readSessionMessagesPageWithStatsAsync(
        ...args: Parameters<typeof base.readSessionMessagesPageWithStatsAsync>
      ) {
        const page = await base.readSessionMessagesPageWithStatsAsync(...args);
        if (!localAppended && args[1].captureReadWindow) {
          localAppended = true;
          await appendTranscriptMessage(scope, {
            eventId: "local-appended",
            message: { role: "assistant", content: "Local appended", timestamp: 1001 },
          });
        }
        return page;
      },
    };
    const params = historyParams({ scope, entry }, fixture.homeDir, 4);
    const read = () =>
      fixture.owner.run(fixture.target.database, () => readNativePage(params, readers));
    const first = await read();
    expect(first.messages.map(readChatHistoryMessageId)).toEqual([
      "local-67",
      "local-68",
      "local-69",
      "local-70",
    ]);
    expect(first.activeLeafEntryId).toBe("local-70");
    const next = await read();
    expect(next.messages.map(readChatHistoryMessageId)).toEqual([
      "local-69",
      "local-70",
      "external-appended",
      "local-appended",
    ]);
    expect(next.activeLeafEntryId).toBe("local-appended");
  });
});

it("applies native history eligibility to actual empty, message, and marker-only source pages", async () => {
  await withPagingHistory("cli-eligibility", async (fixture) => {
    const { scope, entry, readers } = fixture;
    const message = local("local", null, "Local answer");
    const marker = {
      type: "compaction",
      id: "compact",
      parentId: null,
      summary: "Compacted",
      tokensBefore: 100,
      firstKeptEntryId: null,
    };
    const cronInput = {
      ...message,
      message: {
        role: "user",
        content: "[cron:job-cli native CLI override] Run the bounded task.",
        provenance: {
          kind: "internal_system",
          sourceSessionKey: "agent:main:cron:job-cli:run:cli-eligibility",
          sourceTool: "cron",
          sourcePromptPrefix: "[cron:job-cli native CLI override]",
          jobId: "job-cli",
          runId: "cli-eligibility",
        },
      },
    };
    for (const cell of [
      { provider: "claude-cli", events: [message], imported: true },
      { provider: "anthropic", events: [message], imported: true },
      { provider: "openai", events: [message], imported: false },
      { provider: "openai", events: [cronInput], imported: false },
      { provider: "openai", events: [marker], imported: false },
      { provider: "openai", events: [], imported: true },
    ]) {
      await fixture.setEvents(cell.events);
      await fixture.owner.run(fixture.target.database, async () => {
        const cli = await prepareCliSessionHistoryReader(
          {
            ...historyParams({ scope, entry }, fixture.homeDir),
            provider: cell.provider,
          },
          readers,
        );
        try {
          expect(
            Boolean(cli),
            `${cell.provider} with ${cell.events[0]?.type ?? "empty"} history`,
          ).toBe(cell.imported);
          if (cli) {
            const page = await cli.readers.readRecentSessionMessagesWithStatsAsync(scope, {
              maxMessages: 10,
            });
            expect(page.messages).toContainEqual(
              expect.objectContaining({
                __openclaw: expect.objectContaining({ cliSessionId: fixture.nativeId }),
              }),
            );
          }
        } finally {
          cli?.dispose();
        }
      });
    }
  });
});

it("observes newly available reset archives and refuses changed archive bodies under older identities", async () => {
  await withPagingHistory("cli-archive", async (fixture) => {
    const { scope, entry, readers } = fixture;
    await fixture.setEvents([]);
    await fs.writeFile(fixture.filePath, native("native-only", "Native body", 1));
    const params = historyParams({ scope, entry }, fixture.homeDir);
    const read = () => readNativePage(params, readers);
    const archive = (id: string, content: string) =>
      [fixture.header, local(id, null, content, 0)]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n";
    await fixture.owner.run(fixture.target.database, async () => {
      const revision = readers.readHistoryRevision();
      expect((await read()).messages.map(readChatHistoryMessageId)).toEqual(["native-only"]);
      const legacyPath = path.join(fixture.state.sessionsDir(), `${scope.sessionId}.jsonl`);
      await fs.mkdir(path.dirname(legacyPath), { recursive: true });
      await fs.writeFile(legacyPath, archive("retained", "Retained body"));
      const archived = archiveSessionTranscriptPaths({
        paths: [legacyPath],
        reason: "reset",
      })[0];
      if (!archived) {
        throw new Error("Expected reset archive fixture");
      }
      expect(readers.readHistoryRevision()).toMatchObject({
        generation: revision.generation,
        indexedSeq: revision.indexedSeq,
      });
      expect((await read()).messages.map(readChatHistoryMessageId)).toEqual([
        "retained",
        "native-only",
      ]);

      await withCliReader(params, readers, async (cli) => {
        const replacement = `${archived.archivedPath}.replacement`;
        await fs.writeFile(replacement, archive("replacement", "Replacement body"));
        await fs.rename(replacement, archived.archivedPath);
        await expect(readPreparedPage(params, cli)).rejects.toMatchObject({
          name: "SessionTranscriptProjectionUnavailableError",
          reason: "window-changed",
        });
      });
      const refreshed = await read();
      expect(refreshed.messages).toMatchObject([
        { content: "Replacement body", __openclaw: { id: "replacement" } },
        { __openclaw: { id: "native-only" } },
      ]);
    });
  });
});

it("pages merged incognito CLI history without allocating SQLite", async () => {
  await withClaudeProjectsDir(async ({ homeDir, sessionId: nativeId, filePath }) => {
    const scope = {
      agentId: "main",
      sessionId: "cli-memory",
      sessionKey: "agent:main:incognito:cli-memory",
      storePath: path.join(homeDir, "sessions.json"),
    };
    const media = [{ kind: "image", contentType: "image/png", path: "/media/inbound/test.png" }];
    const nativePhoto = `Photo\n\n${formatCliImageTurnContext(hashCliImageTurnEntryId("photo"))}\n\n@/tmp/openclaw/openclaw-cli-images/${"a".repeat(64)}.png`;
    const turns = [
      ["first", "native-first", "user", "repeat", "repeat"],
      ["edited", "known", "assistant", "locally edited", "original answer"],
      ["second", "native-second", "user", "repeat", "repeat"],
      ["photo", "native-photo", "user", "Photo", nativePhoto],
    ] as const;
    const memoryMessages = turns.map(([id, externalId, role, content], index) => ({
      role,
      content,
      timestamp: (index + 1) * 1000,
      __openclaw: {
        id,
        seq: index + 1,
        ...(id === "edited" ? cliMeta(externalId, nativeId) : {}),
        ...(id === "photo" ? { media } : {}),
      },
    }));
    await fs.writeFile(
      filePath,
      [
        ...turns.map(([, externalId, role, , content], index) =>
          native(externalId, content, (index + 1) * 1000 + 1, role),
        ),
        native("native-only", "Native only", 5000),
      ].join("\n"),
    );
    const unusedReader = async (): Promise<never> => {
      throw new Error("Unexpected canonical lookup");
    };
    const readers: CliHistoryReaders = {
      readSessionMessagesPageWithStatsAsync: async (_scope, options) => ({
        messages: memoryMessages
          .filter(
            (message) => readChatHistoryMessageSeq(message)! < (options.beforeSeq ?? Infinity),
          )
          .slice(-options.maxMessages),
        totalMessages: memoryMessages.length,
        transcriptSource: "active",
        displaySource: "memory",
        activeLeafEntryId: "photo",
      }),
      readRecentSessionMessagesWithStatsAsync: unusedReader,
      readSessionMessagesAroundIdWithStatsAsync: unusedReader,
      readSessionMessageByIdAsync: unusedReader,
      readSessionMessagesByIdsAsync: unusedReader,
    };
    const open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(() => {
      throw new Error("Incognito history must not allocate SQLite");
    });
    const entry = {
      sessionId: scope.sessionId,
      updatedAt: 1,
      incognito: true,
      cliSessionBindings: { "claude-cli": { sessionId: nativeId } },
    };
    try {
      await withCliReader(historyParams({ scope, entry }, homeDir, 3), readers, async (cli) => {
        const read = (offset: number) =>
          cli.readers.readSessionMessagesPageWithStatsAsync(scope, { offset, maxMessages: 3 });
        const latest = await read(0);
        expect(latest.totalMessages).toBe(5);
        expect(latest.messages).toMatchObject([
          { content: "repeat", __openclaw: { id: "second", externalId: "native-second" } },
          {
            content: "Photo",
            __openclaw: {
              id: "photo",
              externalId: "native-photo",
              media,
            },
          },
          { content: "Native only", __openclaw: { id: "native-only" } },
        ]);
        const older = await read(3);
        expect(older.messages).toMatchObject([
          { content: "repeat", __openclaw: { id: "first", externalId: "native-first" } },
          { content: "locally edited", __openclaw: { id: "edited", externalId: "known" } },
        ]);
        expect([...older.messages, ...latest.messages].map(cli.sequence)).toEqual([1, 2, 3, 4, 5]);
        expect(open).not.toHaveBeenCalled();
      });
    } finally {
      open.mockRestore();
    }
  });
});

describe.each([
  ["saved", {}],
  ["incognito", { incognito: true }],
] as const)("stopped Claude CLI replies in a %s chat", (_kind, incognito) => {
  it.each([
    [
      "every message",
      "Checking orders.\n\nChecking status.",
      ["Checking orders.", "Checking status."],
      [],
    ],
    [
      "all but the unfinished message",
      "Checking orders.\n\nChecking status.\n\nExample Noo",
      ["Checking orders.", "Checking status."],
      ["Example Noo"],
    ],
    [
      "all but the unfinished indented line",
      "Checking orders.\n\n    echo rea",
      ["Checking orders."],
      ["    echo rea"],
    ],
    [
      "only a partly matching word",
      "Checking orders now",
      ["Checking orders."],
      ["Checking orders now"],
    ],
    ["no message", "Checking orders.", [], ["Checking orders."]],
  ] as const)(
    "shows each message once when the Claude session file has %s",
    async (_name, partial, nativeTexts, stoppedTexts) => {
      await withPagingHistory("cli-stopped", async (fixture) => {
        const { scope, entry, readers, filePath, homeDir } = fixture;
        const stopped = local("stopped", "question", partial, 5_000);
        await fixture.setEvents([
          local("question", null, "Which customer ordered most?", 1_000, "user"),
          {
            ...stopped,
            message: {
              ...stopped.message,
              content: [
                { type: "text", text: partial },
                { type: "text", text: "[Response interrupted]" },
              ],
              openclawDisplayContent: [{ type: "text", text: partial }],
              openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
              idempotencyKey: "run-1:assistant",
              provider: "openclaw",
              model: "gateway-injected",
            },
          },
        ]);
        await fs.writeFile(
          filePath,
          [
            native("native-question", "Which customer ordered most?", 1_001, "user"),
            ...nativeTexts.map((text, index) => native(`native-${index}`, text, 2_000 + index)),
          ].join("\n"),
        );
        await fixture.owner.run(fixture.target.database, async () => {
          const params = {
            ...historyParams({ scope, entry }, homeDir),
            entry: { ...entry, ...incognito },
          };
          const page = await withCliReader(params, readers, async (cli) => {
            const expanded = await cli.readers.readSessionMessageByIdAsync(scope, "stopped");
            expect(expanded.found).toBe(true);
            expect(
              readAssistantDisplayContent(asOptionalRecord(expanded.message)).map(
                (block) => block.text,
              ),
            ).toEqual(stoppedTexts);
            const [quoted] = await cli.readers.readSessionMessagesByIdsAsync(scope, {
              messageIds: ["stopped"],
              options: { historyVisibility: {} },
              replyPreview: {},
            });
            const quotedText = JSON.stringify(quoted?.message ?? null);
            expect(quoted?.found).toBe(true);
            const covered = stoppedTexts.length === 0;
            for (const text of covered ? nativeTexts : stoppedTexts) {
              expect(quotedText).toContain(text.trim());
            }
            for (const text of covered ? [] : nativeTexts) {
              expect(quotedText).not.toContain(text);
            }
            return readPreparedPage(params, cli);
          });
          const direct = await readChatHistoryMessageFromReaders(
            { ...params, sessionId: scope.sessionId, messageId: "stopped" },
            readers,
          );
          expect(direct.found).toBe(true);
          expect(
            readAssistantDisplayContent(asOptionalRecord(direct.message)).map(
              (block) => block.text,
            ),
          ).toEqual(stoppedTexts);
          expect(JSON.stringify(direct.message).match(/\[Response interrupted\]/g)).toHaveLength(1);
          const replies = page.messages
            .map((message) => asOptionalRecord(message))
            .filter((message) => message?.role === "assistant");
          const texts = (aborted: boolean) =>
            replies
              .filter((message) => Boolean(message?.openclawAbort) === aborted)
              .flatMap((message) =>
                typeof message?.content === "string"
                  ? [message.content]
                  : readAssistantDisplayContent(message).map((block) => block.text),
              );
          expect(texts(false)).toEqual(nativeTexts);
          expect(texts(true)).toEqual(stoppedTexts);
          expect(replies.filter((message) => message?.openclawAbort)).toHaveLength(1);
        });
      });
    },
  );

  it("reconciles stopped text written before two steering inputs in the same run", async () => {
    await withPagingHistory("cli-stopped-steer", async (fixture) => {
      const { scope, entry, readers, filePath, homeDir } = fixture;
      const question = local("question", null, "Which customer ordered most?", 1_000, "user");
      const steer = local("steer", "question", "Also check refunds.", 3_000, "user");
      const steerAgain = local("steer-again", "steer", "And check status.", 4_000, "user");
      const stopped = local(
        "stopped",
        "steer-again",
        "Checking orders.\n\nChecking status.\n\nExample Noo",
        5_000,
      );
      await fixture.setEvents([
        {
          ...question,
          message: {
            ...question.message,
            __openclaw: { id: "question", idempotencyKey: "run-1:user" },
          },
        },
        {
          ...steer,
          message: {
            ...steer.message,
            __openclaw: {
              id: "steer",
              idempotencyKey: "run-2:user",
              steerTargetRunId: "run-1",
            },
          },
        },
        {
          ...steerAgain,
          message: {
            ...steerAgain.message,
            __openclaw: {
              id: "steer-again",
              idempotencyKey: "run-3:user",
              steerTargetRunId: "run-1",
            },
          },
        },
        {
          ...stopped,
          message: {
            ...stopped.message,
            content: [
              { type: "text", text: "Checking orders.\n\nChecking status.\n\nExample Noo" },
              { type: "text", text: "[Response interrupted]" },
            ],
            openclawDisplayContent: [
              { type: "text", text: "Checking orders.\n\nChecking status.\n\nExample Noo" },
            ],
            openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
            idempotencyKey: "run-1:assistant",
            provider: "openclaw",
            model: "gateway-injected",
          },
        },
      ]);
      await fs.writeFile(
        filePath,
        [
          native("native-question", "Which customer ordered most?", 1_001, "user"),
          native("native-0", "Checking orders.", 2_000),
          native("native-1", "Checking status.", 3_500),
        ].join("\n"),
      );
      await fixture.owner.run(fixture.target.database, async () => {
        const params = {
          ...historyParams({ scope, entry }, homeDir),
          entry: { ...entry, ...incognito },
        };
        const page = await withCliReader(params, readers, async (cli) =>
          readPreparedPage(params, cli),
        );
        const aborted = page.messages
          .map((message) => asOptionalRecord(message))
          .filter((message) => message?.openclawAbort);
        expect(aborted).toHaveLength(1);
        expect(readAssistantDisplayContent(aborted[0]).map((block) => block.text)).toEqual([
          "Example Noo",
        ]);
        let localPageReads = 0;
        const countingReaders = {
          ...readers,
          readSessionMessagesPageWithStatsAsync: async (
            ...args: Parameters<typeof readers.readSessionMessagesPageWithStatsAsync>
          ) => {
            localPageReads += 1;
            return readers.readSessionMessagesPageWithStatsAsync(...args);
          },
        };
        const direct = await readChatHistoryMessageFromReaders(
          { ...params, sessionId: scope.sessionId, messageId: "stopped" },
          countingReaders,
        );
        expect(
          readAssistantDisplayContent(asOptionalRecord(direct.message)).map((block) => block.text),
        ).toEqual(["Example Noo"]);
        if ("incognito" in incognito) {
          expect(localPageReads).toBeLessThanOrEqual(1);
        }
      });
    });
  });
});

it("expands an incognito stopped reply with no covering native text without a full build", async () => {
  await withPagingHistory("cli-stopped-uncovered", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const question = local("question", null, "Which customer ordered most?", 1_000, "user");
    const stopped = local("stopped", "question", "Checking orders.", 5_000);
    await fixture.setEvents([
      {
        ...question,
        message: {
          ...question.message,
          __openclaw: { id: "question", idempotencyKey: "run-1:user" },
        },
      },
      {
        ...stopped,
        message: {
          ...stopped.message,
          content: [
            { type: "text", text: "Checking orders." },
            { type: "text", text: "[Response interrupted]" },
          ],
          openclawDisplayContent: [{ type: "text", text: "Checking orders." }],
          openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
          idempotencyKey: "run-1:assistant",
          provider: "openclaw",
          model: "gateway-injected",
        },
      },
    ]);
    await fs.writeFile(
      filePath,
      native("native-question", "Which customer ordered most?", 1_001, "user"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = {
        ...historyParams({ scope, entry }, homeDir),
        entry: { ...entry, incognito: true as const },
      };
      let localPageReads = 0;
      const countingReaders = {
        ...readers,
        readSessionMessagesPageWithStatsAsync: async (
          ...args: Parameters<typeof readers.readSessionMessagesPageWithStatsAsync>
        ) => {
          localPageReads += 1;
          return readers.readSessionMessagesPageWithStatsAsync(...args);
        },
      };
      const direct = await readChatHistoryMessageFromReaders(
        { ...params, sessionId: scope.sessionId, messageId: "stopped" },
        countingReaders,
      );
      expect(direct.found).toBe(true);
      expect(
        readAssistantDisplayContent(asOptionalRecord(direct.message)).map((block) => block.text),
      ).toEqual(["Checking orders."]);
      expect(localPageReads).toBeLessThanOrEqual(1);
    });
  });
});

it("does not trim an incognito stopped reply against an earlier repeated prompt", async () => {
  await withPagingHistory("cli-stopped-repeat", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const first = local("first", null, "continue", 1_000, "user");
    const firstReply = local("first-reply", "first", "A one.", 2_000);
    const second = local("second", "first-reply", "continue", 3_000, "user");
    const stopped = local("stopped", "second", "A one. A still", 5_000);
    await fixture.setEvents([
      {
        ...first,
        message: { ...first.message, __openclaw: { id: "first", idempotencyKey: "run-0:user" } },
      },
      firstReply,
      {
        ...second,
        message: {
          ...second.message,
          __openclaw: { id: "second", idempotencyKey: "run-1:user" },
        },
      },
      {
        ...stopped,
        message: {
          ...stopped.message,
          content: [
            { type: "text", text: "A one. A still" },
            { type: "text", text: "[Response interrupted]" },
          ],
          openclawDisplayContent: [{ type: "text", text: "A one. A still" }],
          openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
          idempotencyKey: "run-1:assistant",
          provider: "openclaw",
          model: "gateway-injected",
        },
      },
    ]);
    await fs.writeFile(
      filePath,
      [
        native("native-first", "continue", 1_001, "user"),
        native("native-first-reply", "A one.", 2_000),
        native("native-second", "continue", 3_001, "user"),
      ].join("\n"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = {
        ...historyParams({ scope, entry }, homeDir),
        entry: { ...entry, incognito: true as const },
      };
      const direct = await readChatHistoryMessageFromReaders(
        { ...params, sessionId: scope.sessionId, messageId: "stopped" },
        readers,
      );
      expect(
        readAssistantDisplayContent(asOptionalRecord(direct.message)).map((block) => block.text),
      ).toEqual(["A one. A still"]);
    });
  });
});

it("falls back when a repeated prompt is the only proof inside the native tail", async () => {
  await withPagingHistory("cli-stopped-repeat-tail", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const question = local("question", null, "continue", 1_000, "user");
    const stopped = local("stopped", "question", "Old one. Old two. Old still", 5_000);
    const later = local("later", "stopped", "continue", 400_000, "user");
    await fixture.setEvents([
      {
        ...question,
        message: {
          ...question.message,
          __openclaw: { id: "question", idempotencyKey: "run-1:user" },
        },
      },
      {
        ...stopped,
        message: {
          ...stopped.message,
          content: [
            { type: "text", text: "Old one. Old two. Old still" },
            { type: "text", text: "[Response interrupted]" },
          ],
          openclawDisplayContent: [{ type: "text", text: "Old one. Old two. Old still" }],
          openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
          idempotencyKey: "run-1:assistant",
          provider: "openclaw",
          model: "gateway-injected",
        },
      },
      {
        ...later,
        message: { ...later.message, __openclaw: { id: "later", idempotencyKey: "run-2:user" } },
      },
    ]);
    await fs.writeFile(
      filePath,
      [
        native("native-question", "continue", 1_001, "user"),
        native("native-one", "Old one.", 2_000),
        native("native-two", "Old two.", 3_000),
        native("native-padding", "x".repeat(9 * 1024 * 1024), 300_000),
        native("native-later", "continue", 400_001, "user"),
      ].join("\n"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = {
        ...historyParams({ scope, entry }, homeDir),
        entry: { ...entry, incognito: true as const },
      };
      const direct = await readChatHistoryMessageFromReaders(
        { ...params, sessionId: scope.sessionId, messageId: "stopped" },
        readers,
      );
      expect(
        readAssistantDisplayContent(asOptionalRecord(direct.message)).map((block) => block.text),
      ).toEqual(["Old still"]);
    });
  });
});

function stoppedLocal(id: string, parentId: string, text: string, timestamp: number, run: string) {
  const row = local(id, parentId, text, timestamp);
  return {
    ...row,
    message: {
      ...row.message,
      content: [
        { type: "text", text },
        { type: "text", text: "[Response interrupted]" },
      ],
      openclawDisplayContent: [{ type: "text", text }],
      openclawAbort: { aborted: true, origin: "rpc", runId: run },
      idempotencyKey: `${run}:assistant`,
      provider: "openclaw",
      model: "gateway-injected",
    },
  };
}

function promptLocal(id: string, parentId: string | null, text: string, at: number, run: string) {
  const row = local(id, parentId, text, at, "user");
  return {
    ...row,
    message: { ...row.message, __openclaw: { id, idempotencyKey: `${run}:user` } },
  };
}

it.each([{}, { incognito: true as const }])(
  "quotes several stopped replies from one local read with %o",
  async (incognito) => {
    await withPagingHistory("cli-stopped-quotes", async (fixture) => {
      const { scope, entry, readers, filePath, homeDir } = fixture;
      const long = "word ".repeat(200).trim();
      const cases = [
        { native: "Checking orders.", tail: "Example Noo" },
        { native: long, tail: "After the long part" },
        { native: "Checking status.", tail: "" },
        { native: "Checking refunds.", tail: long },
      ];
      const events: Record<string, unknown>[] = [];
      const lines: string[] = [];
      let parent: string | null = null;
      for (const [turn, item] of cases.entries()) {
        const at = 1_000_000 * (turn + 1);
        const text = [item.native, item.tail].filter(Boolean).join("\n\n");
        events.push(promptLocal(`prompt-${turn}`, parent, `Question ${turn}`, at, `run-${turn}`));
        events.push(stoppedLocal(`stop-${turn}`, `prompt-${turn}`, text, at + 3, `run-${turn}`));
        lines.push(native(`native-prompt-${turn}`, `Question ${turn}`, at + 1, "user"));
        lines.push(native(`native-reply-${turn}`, item.native, at + 2));
        parent = `stop-${turn}`;
      }
      await fixture.setEvents(events);
      await fs.writeFile(filePath, lines.join("\n"));
      await fixture.owner.run(fixture.target.database, async () => {
        const params = {
          ...historyParams({ scope, entry }, homeDir),
          entry: { ...entry, ...incognito },
        };
        const readPage = vi.fn(readers.readSessionMessagesPageWithStatsAsync);
        const readBatch = vi.fn(readers.readSessionMessagesByIdsAsync);
        const counted = {
          ...readers,
          readSessionMessagesPageWithStatsAsync: readPage,
          readSessionMessagesByIdsAsync: readBatch,
        };
        await withCliReader(params, counted, async (cli) => {
          readPage.mockClear();
          const quotes = await cli.readers.readSessionMessagesByIdsAsync(scope, {
            messageIds: cases.map((_item, turn) => `stop-${turn}`),
            options: { historyVisibility: {} },
            replyPreview: {},
          });
          expect(readBatch).toHaveBeenCalledTimes(1);
          expect(readPage).not.toHaveBeenCalled();
          const previews = quotes.map((quote) => asOptionalRecord(quote.message));
          expect(previews.map((message) => message?.content)).toEqual([
            [{ type: "text", text: "Example Noo" }],
            [{ type: "text", text: "After the long part" }],
            [{ type: "text", text: "Checking status." }],
            [{ type: "text", text: `${long.slice(0, 500)}\n...(truncated)...` }],
          ]);
          expect(
            previews.map((message) => asOptionalRecord(message?.["__openclaw"])?.truncated),
          ).toEqual([undefined, undefined, undefined, true]);
          expect(previews.every((message) => message?.openclawAbort)).toBe(true);
        });
      });
    });
  },
);

it.each([
  {
    name: "a legacy note on the repeated prompt",
    nativeSecond: `${buildCliSessionDriftNote(["prompt-tools"])}\n\ncontinue`,
    nativeFirst: true,
    pages: 2,
  },
  { name: "an earlier local repeat missing from Claude", nativeSecond: "continue", pages: 1 },
  {
    name: "a later local repeat missing from Claude",
    nativeSecond: "continue",
    later: true,
    pages: 1,
  },
])("expands an incognito stop like the full reader with $name", async (item) => {
  await withPagingHistory("cli-stopped-canonical", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const partial = "A one. A still";
    await fixture.setEvents([
      ...(item.later
        ? [promptLocal("second", null, "continue", 3_000, "run-1")]
        : [
            promptLocal("first", null, "continue", 1_000, "run-0"),
            promptLocal("second", "first", "continue", 3_000, "run-1"),
          ]),
      stoppedLocal("stopped", "second", partial, 5_000, "run-1"),
      ...(item.later ? [promptLocal("later", "stopped", "continue", 7_000, "run-2")] : []),
    ]);
    await fs.writeFile(
      filePath,
      [
        ...(item.nativeFirst ? [native("native-first", "continue", 1_001, "user")] : []),
        ...(item.nativeFirst ? [native("native-first-reply", "A one.", 2_000)] : []),
        native("native-second", item.nativeSecond, 3_001, "user"),
        ...(item.nativeFirst ? [] : [native("native-second-reply", "A one.", 4_000)]),
      ].join("\n"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = {
        ...historyParams({ scope, entry }, homeDir),
        entry: { ...entry, incognito: true as const },
      };
      const full = await withCliReader(params, readers, (cli) =>
        cli.readers.readSessionMessageByIdAsync(scope, "stopped"),
      );
      const readPage = vi.fn(readers.readSessionMessagesPageWithStatsAsync);
      const direct = await readChatHistoryMessageFromReaders(
        { ...params, sessionId: scope.sessionId, messageId: "stopped" },
        {
          ...readers,
          readHistoryRevision: undefined,
          readSessionMessagesPageWithStatsAsync: readPage,
        },
      );
      const texts = (result: typeof direct) =>
        readAssistantDisplayContent(asOptionalRecord(result.message)).map((block) => block.text);
      expect(texts(full)).toEqual([partial]);
      expect(texts(direct)).toEqual(texts(full));
      expect(readPage).toHaveBeenCalledTimes(item.pages);
    });
  });
});

it("keeps a completed aggregate on its nearest turn instead of walking back through a steer", () => {
  const result = selectCliAggregateCoverage({
    userTurns: [{ id: 1 }, { id: 3, runId: "run-1" }],
    aggregateIds: [4],
    segments: [{ import_id: 10, turn: 1 }],
    readStoppedTexts: () => new Map(),
    readAggregateTexts: () => new Map([[4, "Checking status."]]),
    readSegmentTexts: () => new Map([[10, "Checking status."]]),
  });
  expect(result.dropped).toEqual(new Set());
});

it("groups a stopped reply by its recorded run and leaves its native rows alone", () => {
  const result = selectCliAggregateCoverage({
    userTurns: [
      { id: 1, runId: "run-1" },
      { id: 3, runId: "run-1" },
    ],
    aggregateIds: [4],
    aggregateRunIds: new Map([[4, "run-1"]]),
    segments: [
      { import_id: 10, turn: 1 },
      { import_id: 11, turn: 3 },
    ],
    readStoppedTexts: () => new Map([[4, "Checking orders.\n\nChecking status."]]),
    readAggregateTexts: () => new Map(),
    readSegmentTexts: () =>
      new Map([
        [10, "Checking orders."],
        [11, "Checking status."],
      ]),
  });
  expect(result.uncovered).toEqual(new Map([[4, ""]]));
});

it.each([
  { name: "sent time", firstAt: 1_000, secondAt: 641_000, recordedAt: undefined },
  { name: "recorded time", firstAt: 1_000_000, secondAt: 1_400_000, recordedAt: 1_800_000 },
])(
  "expands an incognito stop without a full read when an older repeat cannot match by $name",
  async (item) => {
    await withPagingHistory("cli-stopped-repeat-window", async (fixture) => {
      const { scope, entry, readers, filePath, homeDir } = fixture;
      const promptAt = item.recordedAt ?? item.secondAt;
      const second = promptLocal("second", "first-reply", "continue", item.secondAt, "run-1");
      await fixture.setEvents([
        promptLocal("first", null, "continue", item.firstAt, "run-0"),
        local("first-reply", "first", "A one.", item.firstAt + 1_000),
        item.recordedAt === undefined
          ? second
          : {
              ...second,
              message: {
                ...second.message,
                __openclaw: {
                  ...second.message["__openclaw"],
                  recordTimestampMs: item.recordedAt,
                },
              },
            },
        stoppedLocal("stopped", "second", "A one. A still", promptAt + 2_000, "run-1"),
      ]);
      await fs.writeFile(
        filePath,
        [
          native("native-first", "continue", item.firstAt + 1, "user"),
          native("native-first-reply", "A one.", item.firstAt + 1_000),
          native("native-second", "continue", promptAt + 1, "user"),
          native("native-second-reply", "A one.", promptAt + 1_000),
        ].join("\n"),
      );
      await fixture.owner.run(fixture.target.database, async () => {
        const params = {
          ...historyParams({ scope, entry }, homeDir),
          entry: { ...entry, incognito: true as const },
        };
        const readPage = vi.fn(readers.readSessionMessagesPageWithStatsAsync);
        const direct = await readChatHistoryMessageFromReaders(
          { ...params, sessionId: scope.sessionId, messageId: "stopped" },
          {
            ...readers,
            readHistoryRevision: undefined,
            readSessionMessagesPageWithStatsAsync: readPage,
          },
        );
        expect(
          readAssistantDisplayContent(asOptionalRecord(direct.message)).map((block) => block.text),
        ).toEqual(["A still"]);
        expect(readPage).toHaveBeenCalledTimes(1);
      });
    });
  },
);

type NativeBlock = Record<string, unknown>;
const toolUse = (id: string): NativeBlock => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: { command: id },
});
const textBlock = (text: string): NativeBlock => ({ type: "text", text });
const COVERED = "";
const CODE = "```sh\necho one\n  echo two\n```";

const stopShapes: Array<{
  name: string;
  stop: string;
  blocks: NativeBlock[];
  tail: string;
  late?: boolean;
}> = [
  {
    name: "during text",
    stop: "Checking orders.\n\nExample Noo",
    blocks: [textBlock("Checking orders."), toolUse("orders")],
    tail: "Example Noo",
  },
  {
    name: "during a command",
    stop: "Checking orders.\n\nChecking status.",
    blocks: [
      textBlock("Checking orders."),
      toolUse("orders"),
      textBlock("Checking status."),
      toolUse("status"),
    ],
    tail: COVERED,
  },
  {
    name: "between blocks",
    stop: "Checking orders.",
    blocks: [textBlock("Checking orders.")],
    tail: COVERED,
  },
  {
    name: "covered code block",
    stop: `Checking orders.\n\n${CODE}`,
    blocks: [textBlock("Checking orders."), textBlock(CODE)],
    tail: COVERED,
  },
  {
    name: "extended native block",
    stop: "Checking orders.",
    blocks: [textBlock("Checking orders. Checking status."), toolUse("status")],
    tail: COVERED,
  },
  {
    name: "extended last block",
    stop: "Checking orders.\n\nChecking",
    blocks: [textBlock("Checking orders."), toolUse("orders"), textBlock("Checking status.")],
    tail: COVERED,
  },
  {
    name: "block finished after the stop",
    stop: "Checking orders.",
    blocks: [textBlock("Checking orders. Checking status."), toolUse("status")],
    tail: COVERED,
    late: true,
  },
  {
    name: "partly matching word",
    stop: "Checking ord",
    blocks: [textBlock("Checking orders.")],
    tail: "Checking ord",
  },
  { name: "nothing native", stop: "Checking orders.", blocks: [], tail: "Checking orders." },
];
const stopContexts = ["plain", "two steers", "provider switch", "compaction"] as const;

const stopMatrix = stopShapes.flatMap((shape) =>
  [false, true].flatMap((joined) =>
    [false, true].flatMap((incognito) =>
      stopContexts.map((context) => ({
        shape,
        joined,
        incognito,
        context,
        label: `${shape.name}, ${joined ? "one record" : "one record per block"}, ${
          incognito ? "incognito" : "saved"
        }, ${context}`,
      })),
    ),
  ),
);

it.each(stopMatrix)("keeps native rows in place for a stop: $label", async (item) => {
  await withPagingHistory("cli-stop-matrix", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const { shape, joined, context } = item;
    const steered = context === "two steers";
    const switched = context === "provider switch";
    const steers = steered ? ["steer-1", "steer-2"] : [];
    const at = (step: number) => 100_000 + step * 1_000;
    await fixture.setEvents([
      promptLocal("question", null, "Check the orders.", at(0), "run-1"),
      ...steers.map((id, index) => {
        const row = promptLocal(id, steers[index - 1] ?? "question", id, at(10 + index), id);
        return {
          ...row,
          message: {
            ...row.message,
            __openclaw: { ...row.message["__openclaw"], steerTargetRunId: "run-1" },
          },
        };
      }),
      stoppedLocal("stopped", steers.at(-1) ?? "question", shape.stop, at(20), "run-1"),
      promptLocal("next", "stopped", "Thanks.", at(30), "run-2"),
    ]);
    const records =
      joined && shape.blocks.length ? [shape.blocks] : shape.blocks.map((block) => [block]);
    const assistants = records.map((content, index) =>
      JSON.stringify({
        type: "assistant",
        uuid: `native-${index}`,
        timestamp: new Date(at(index + (shape.late ? 31 : 1))).toISOString(),
        message: { role: "assistant", content },
      }),
    );
    await fs.writeFile(
      filePath,
      [
        ...(context === "compaction"
          ? [
              JSON.stringify({
                type: "user",
                uuid: "summary",
                isCompactSummary: true,
                timestamp: new Date(at(-5)).toISOString(),
                message: { role: "user", content: "Summary: Checking orders." },
              }),
            ]
          : []),
        native("native-question", "Check the orders.", at(0) + 1, "user"),
        ...assistants,
        ...steers.map((id, index) => native(`native-${id}`, id, at(10 + index) + 1, "user")),
        native("after-prompt", "Thanks.", at(35), "user"),
        native("after-reply", "Checking orders.", at(36)),
      ].join("\n"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = {
        ...historyParams({ scope, entry }, homeDir, 50),
        ...(switched ? { provider: "openai" } : {}),
        entry: { ...entry, ...(item.incognito ? { incognito: true as const } : {}) },
      };
      const expectedTail = switched ? shape.stop : shape.tail;
      const textOf = (message: unknown) =>
        readAssistantDisplayContent(asOptionalRecord(message)).map((block) => block.text);
      const direct = await readChatHistoryMessageFromReaders(
        { ...params, sessionId: scope.sessionId, messageId: "stopped" },
        item.incognito ? { ...readers, readHistoryRevision: undefined } : readers,
      );
      expect(textOf(direct.message)).toEqual(expectedTail ? [expectedTail] : []);
      const cli = await prepareCliSessionHistoryReader(params, readers);
      if (switched) {
        expect(cli).toBeUndefined();
        return;
      }
      try {
        const { messages } = await readPreparedPage(params, cli!);
        const rows = messages.map((message) => asOptionalRecord(message)!);
        const imported = rows.filter(
          (row) => row.role === "assistant" && readChatHistoryMessageId(row)?.startsWith("native-"),
        );
        expect(
          imported.map((row) =>
            (Array.isArray(row.content) ? row.content : []).map((block) => {
              const value = asOptionalRecord(block)!;
              return typeof value.text === "string" ? value.text : value.id;
            }),
          ),
        ).toEqual(records.map((record) => record.map((block) => block.text ?? block.id)));
        expect(imported.map(readChatHistoryMessageId)).toEqual(
          records.map((_record, index) => `native-${index}`),
        );
        const ids = rows.map(readChatHistoryMessageId);
        const nativeIds = records.map((_record, index) => `native-${index}`);
        const turnIds = new Set(["question", ...nativeIds, ...steers]);
        const stopAt = ids.indexOf("stopped");
        expect(new Set(ids.slice(0, stopAt).filter((id) => id && turnIds.has(id)))).toEqual(
          turnIds,
        );
        expect(ids.filter((id) => id && nativeIds.includes(id))).toEqual(nativeIds);
        expect(ids.filter((id) => id && steers.includes(id))).toEqual(steers);
        expect(ids.slice(stopAt)).toEqual(["stopped", "next", "after-reply"]);
        const paged: Array<string | undefined> = [];
        for (let offset = 0; offset < ids.length; offset += 2) {
          const page = await cli!.readers.readSessionMessagesPageWithStatsAsync(scope, {
            offset,
            maxMessages: 2,
          });
          paged.unshift(...page.messages.map(readChatHistoryMessageId));
        }
        expect(paged).toEqual(ids);
        const labels = rows.filter((row) => row.openclawAbort);
        expect(labels.map(textOf)).toEqual([shape.tail ? [shape.tail] : []]);
        for (const id of ["stopped", ...records.map((_record, index) => `native-${index}`)]) {
          const around = await cli!.readers.readSessionMessagesAroundIdWithStatsAsync(scope, {
            messageId: id,
            maxMessages: 4,
          });
          expect(around.messages.map(readChatHistoryMessageId)).toContain(id);
        }
        const [quote] = await cli!.readers.readSessionMessagesByIdsAsync(scope, {
          messageIds: ["stopped"],
          options: { historyVisibility: {} },
          replyPreview: {},
        });
        expect(textOf(quote?.message).map((text) => String(text).trim())).toEqual([
          shape.tail === COVERED ? shape.stop : shape.tail,
        ]);
      } finally {
        cli?.dispose();
      }
    });
  });
});
