import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  formatCliImageTurnContext,
  hashCliImageTurnEntryId,
} from "../agents/cli-image-turn-correlation.js";
import {
  claudeMessageStart,
  claudeTextDelta,
  createClaudeParser,
  finishCliFrames,
} from "../agents/cli-output.test-helpers.js";
import { resolveCliRestartRows } from "../agents/cli-runner/assistant-rows.js";
import {
  collectCliNativeReplies,
  persistCliAssistantTranscript,
} from "../agents/cli-runner/cli-run-transcript.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  replaceSessionEntry,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { ChatHistoryPageParams } from "../config/sessions/session-history-types.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { confirmPersistedSteerTargetRunId } from "../sessions/user-turn-transcript-updates.js";
import { extractAssistantTranscriptSourceText } from "../shared/chat-message-content.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../state/openclaw-agent-db-readonly-scope.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readChatHistoryPageKernel } from "./chat-history-page-kernel.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import * as claudeSource from "./cli-session-history.claude-snapshot.js";
import { prepareCliSessionHistoryReader, type CliHistoryReaders } from "./cli-session-history.js";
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

it.each(["legacy", "recorded"] as const)(
  "keeps independent native replies beside a %s delivery mirror",
  async (mode) => {
    await withPagingHistory("cli-mirror-coverage", async (fixture) => {
      const recorded = mode === "recorded";
      const text = recorded ? "Ready.".repeat(500) : "Status.\n\n**Ready.**";
      const saved = local("mirror", null, text, 3000);
      await fixture.setEvents([
        {
          ...saved,
          message: {
            ...saved.message,
            provider: "openclaw",
            model: "delivery-mirror",
            __openclaw: {
              ...cliMeta("ready", fixture.nativeId),
              ...(recorded && { cliCoveredExternalIds: ["ready"] }),
            },
          },
        },
      ]);
      await fs.writeFile(
        fixture.filePath,
        [
          native("status", recorded ? text : "Status.", 1000),
          native("ready", recorded ? text : "Ready.", 2000),
          ...(recorded ? [native("short", "Independent.", 2500)] : []),
        ].join("\n"),
      );
      const page = await fixture.owner.run(fixture.target.database, () =>
        readNativePage(historyParams(fixture, fixture.homeDir), fixture.readers),
      );
      expect(page.messages.map(readChatHistoryMessageId)).toEqual(
        recorded ? ["status", "short", "mirror"] : ["status", "ready", "mirror"],
      );
      expect(extractAssistantTranscriptSourceText(page.messages.at(-1))).toBe(text);
      if (recorded) {
        const limited = await fixture.owner.run(fixture.target.database, () =>
          withCliReader(historyParams(fixture, fixture.homeDir), fixture.readers, (cli) =>
            cli.readers.readSessionMessagesPageWithStatsAsync(fixture.scope, {
              offset: 0,
              maxMessages: 3,
              maxBytes: 2000,
            }),
          ),
        );
        expect(limited.messages.map(readChatHistoryMessageId)).toEqual(["mirror"]);
      }
    });
  },
);

const restartContents = ["clipped", "mixed", "between"] as const;
it.each(restartContents)("reconciles native restart content: %s", async (kind) => {
  const mixed = kind !== "clipped";
  await withPagingHistory("cli-clipped", async (fixture) => {
    const frame = {
      type: "assistant",
      uuid: "draft",
      session_id: fixture.nativeId,
      timestamp: new Date(1000).toISOString(),
      message: {
        role: "assistant",
        id: "draft",
        stop_reason: null,
        content: mixed
          ? [
              { type: "text", text: "Reading the file." },
              { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "notes.txt" } },
              ...(kind === "between" ? [{ type: "text", text: "Ready." }] : []),
            ]
          : [{ type: "text", text: 'Safe.\n<invoke name="Read">' }],
      },
    };
    await fs.writeFile(fixture.filePath, JSON.stringify(frame) + "\n");
    const runParams = {
      ...fixture.scope,
      sessionFile: fixture.target.transcript.sessionFile,
      provider: "claude-cli",
      runId: "clipped",
      config: {},
      workspaceDir: fixture.homeDir,
      prompt: "hi",
      timeoutMs: 1000,
      persistAssistantTranscript: true,
    };
    const collector = collectCliNativeReplies(runParams, "fixture-model");
    const parser = createClaudeParser(collector.callbacks);
    finishCliFrames(parser, frame);
    const output = expectDefined(parser.getOutput(), "clipped restart snapshot");
    await persistCliAssistantTranscript({
      runParams,
      modelId: "fixture-model",
      stopReason: "aborted",
      ...resolveCliRestartRows(output, collector.replies),
    });
    await waitForSessionTranscriptProjection(fixture.scope);
    const page = await fixture.owner.run(fixture.target.database, () =>
      readNativePage(historyParams(fixture, fixture.homeDir), fixture.readers),
    );
    if (mixed) {
      expect(page.activity?.flatMap((entry) => entry.items)).toMatchObject([
        { toolCallId: "read-1", name: "Read" },
      ]);
      expect(page.messages.map((message) => extractAssistantTranscriptSourceText(message))).toEqual(
        kind === "between"
          ? ["Reading the file.", undefined, "Ready."]
          : ["Reading the file.", undefined],
      );
      expect(page.messages[1]).toMatchObject({
        content: [expect.objectContaining({ id: "read-1", name: "Read" })],
      });
    } else {
      expect(page.messages.map((message) => extractAssistantTranscriptSourceText(message))).toEqual(
        ["Safe."],
      );
    }
  });
});

const formattedRestarts = [
  1,
  2,
  "mirror",
  "mixed",
  "plain tail",
  "unheld",
  "unheld tail",
  "tool",
  "thought",
  "second thought",
  "same thought",
  "same tool",
] as const;
it.each(formattedRestarts)(
  "does not reimport native labels after a formatted restart: %s",
  async (count) => {
    await withPagingHistory("cli-format-restart", async (fixture) => {
      const unheld = count === "unheld" || count === "unheld tail";
      const thought = count === "thought" || count === "second thought" || count === "same thought";
      const mirrored = typeof count === "string" && !thought && count !== "same tool";
      const tail = "Build passed.\n\nTests passed.";
      const labels = unheld
        ? ["First.", " More."]
        : ["Details", count === "plain tail" ? tail : "Schedule"].slice(
            0,
            typeof count === "number" ? count : 2,
          );
      if (count === "mixed") {
        labels.push("Build passed.");
      }
      const result = unheld
        ? "First. More."
        : count === "mixed"
          ? "Earlier.\n\nChecks passed.\n\n**Details** and [Schedule](https://example.test/time)\n\n**Build** passed."
          : count === "plain tail"
            ? "[Details](https://example.test/info)\n\n" + tail
            : labels.map((label) => `[${label}](https://example.test/${label})`).join(" and ");
      const frames = labels.map((text, i) => ({
        type: "assistant",
        uuid: `label-${i}`,
        session_id: fixture.nativeId,
        timestamp: new Date(1000 + i).toISOString(),
        message: {
          role: "assistant",
          id: unheld ? "answer" : `response-${i}`,
          stop_reason: null,
          content: [
            ...(i === 0 && (count === "tool" || count === "same tool")
              ? [{ type: "tool_use", id: "read-first", name: "Read", input: {} }]
              : []),
            ...(thought && i === (count === "second thought" ? 1 : 0)
              ? [{ type: "thinking", thinking: "Check.", signature: "opaque" }]
              : []),
            { type: "text", text },
          ],
        },
      }));
      await fs.writeFile(
        fixture.filePath,
        [
          ...(mirrored ? [native("earlier", "Earlier.", 500)] : []),
          ...frames.map((frame) => JSON.stringify(frame)),
          native("later", "Details", Date.now() + 1000),
        ].join("\n"),
      );
      const runParams = {
        ...fixture.scope,
        sessionFile: fixture.target.transcript.sessionFile,
        provider: "claude-cli",
        runId: "linked",
        config: {},
        workspaceDir: fixture.homeDir,
        prompt: "hi",
        timeoutMs: 1000,
        persistAssistantTranscript: true,
      };
      const collector = collectCliNativeReplies(runParams, "fixture-model");
      const parser = createClaudeParser(collector.callbacks);
      if (unheld) {
        finishCliFrames(
          parser,
          claudeMessageStart("answer"),
          ...frames.flatMap((frame, i) => [claudeTextDelta(labels[i]!), frame]),
          ...(count === "unheld tail" ? [claudeTextDelta(" Tail.")] : []),
        );
      } else {
        finishCliFrames(parser, ...frames, {
          type: "result",
          result,
          openclaw_interim_result: true,
        });
      }
      const output = expectDefined(parser.getOutput(), "interrupted Claude output");
      if (mirrored) {
        const saved = await appendAssistantMessageToSessionTranscript({
          ...fixture.scope,
          expectedSessionId: fixture.scope.sessionId,
          runId: runParams.runId,
          idempotencyKey: "sent",
          text: result,
        });
        expect(saved.ok).toBe(true);
        output.messagingToolSourceReplyPayloads = [
          { text: result, sourceReplyFinal: true, transcriptOwner: true, idempotencyKey: "sent" },
        ];
      }
      const preparedBlock =
        count === "same tool"
          ? { type: "toolCall", id: "read-first", name: "Read", arguments: {} }
          : count === "thought" || count === "same thought"
            ? { type: "thinking", thinking: count === "thought" ? "Plan." : "Check." }
            : undefined;
      await persistCliAssistantTranscript({
        runParams: {
          ...runParams,
          prepareAssistantTranscriptMessage: preparedBlock
            ? (message) => ({
                ...message,
                content: [preparedBlock, ...message.content],
              })
            : undefined,
        },
        modelId: "fixture-model",
        stopReason: "aborted",
        ...resolveCliRestartRows(output, collector.replies),
      });
      await waitForSessionTranscriptProjection(fixture.scope);
      if (count === 2 || count === "mirror") {
        const stored = (await loadTranscriptEvents(fixture.scope)).flatMap((event) =>
          typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
        );
        expect(stored).toMatchObject([
          ...(mirrored ? [{ model: "delivery-mirror", content: [{ text: result }] }] : []),
          {
            content: mirrored ? [] : [{ text: result }],
            __openclaw: { externalId: "label-0" },
            ...(mirrored && { display: false, excludeFromContext: true, endTurn: false }),
          },
          {
            content: [],
            display: false,
            endTurn: false,
            excludeFromContext: true,
            __openclaw: { externalId: "label-1", cliSessionId: fixture.nativeId },
          },
        ]);
      }
      const page = await fixture.owner.run(fixture.target.database, () =>
        readNativePage(historyParams(fixture, fixture.homeDir), fixture.readers),
      );
      if (count === "tool" || count === "same tool") {
        expect(JSON.stringify(page.messages).match(/"id":"read-first"/g)).toHaveLength(1);
        expect(page.activity?.flatMap((entry) => entry.items)).toMatchObject([
          { toolCallId: "read-first", name: "Read" },
        ]);
        expect(page.messages).toContainEqual(
          expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ id: "read-first", name: "Read" }),
            ]),
          }),
        );
      }
      if (thought) {
        expect(page.messages).toContainEqual(
          expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ type: "thinking", thinking: "Check." }),
            ]),
          }),
        );
        const serialized = JSON.stringify(page.messages);
        expect(serialized.match(/Check\./g)).toHaveLength(1);
        if (count === "thought") {
          expect(serialized).toContain("Plan.");
        }
        expect(serialized).not.toContain("opaque");
      }
      if (mirrored) {
        expect(page.messages).toContainEqual(
          expect.objectContaining({
            model: "delivery-mirror",
            __openclaw: expect.objectContaining({
              externalId: `label-${labels.length - 1}`,
              cliCoveredExternalIds: labels.map((_, i) => `label-${i}`),
              cliSessionId: fixture.nativeId,
            }),
          }),
        );
      }
      expect(page.messages.map((message) => extractAssistantTranscriptSourceText(message))).toEqual(
        [
          ...(mirrored ? ["Earlier."] : []),
          result,
          ...(count === "unheld tail" ? [" Tail."] : []),
          "Details",
        ],
      );
      expect(page.messages.map(readChatHistoryMessageId).at(-1)).toBe("later");
    });
  },
);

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
        native("after", "Later reply", 3_000),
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
