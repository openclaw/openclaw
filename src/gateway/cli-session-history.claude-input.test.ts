import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { buildCliSessionDriftNote } from "../agents/cli-session-drift.js";
import {
  projectChatDisplayMessages,
  projectChatDisplayMessagesWithState,
} from "./chat-display-projection.js";
import { classifyClaudeCliHistoryLine } from "./cli-session-history.claude-activity.js";
import {
  parseClaudeCliHistoryEntry,
  readClaudeCliFallbackSeed,
} from "./cli-session-history.claude.js";
import {
  buildLegacyReseedPrompt,
  claudeUser,
  mergeImportedChatHistoryMessages,
  user,
  withClaudeProjectsDir,
} from "./cli-session-history.test-support.js";

const blocks = (text: string) => [{ type: "text", text }];
const assistantTurn = (text: string, model = "claude-sonnet-4-5") => ({
  type: "assistant",
  message: { role: "assistant", model, content: blocks(text) },
});
const boundary = (content = "Conversation compacted") => ({
  type: "system",
  subtype: "compact_boundary",
  content,
});
const summary = (text: string) => ({ type: "summary", summary: text });
const writeRows = (filePath: string, rows: readonly unknown[]) =>
  fs.writeFile(filePath, rows.map((row) => JSON.stringify(row)).join("\n"));

const reply = (uuid: string, id = uuid, stopReason: string | null = "end_turn") => ({
  type: "assistant",
  uuid,
  message: { role: "assistant", id, stop_reason: stopReason, content: blocks(uuid) },
});
const hookText = "Stop hook feedback:\nRewrite.";
const feedback = (uuid: string, parentUuid: string) =>
  claudeUser(hookText, {
    uuid,
    parentUuid,
    isSidechain: false,
    isMeta: true,
    rowSource: "hook",
    hookText: true,
  });
const hookSummary = (parentUuid: string, hookErrors: string[]) => ({
  type: "system",
  subtype: "stop_hook_summary",
  isSidechain: false,
  parentUuid,
  hookErrors,
  hasOutput: hookErrors.length > 0,
});
const nativeRows = (...ids: string[]) => ids.map((externalId) => ({ __openclaw: { externalId } }));

it("omits only the Stop-hook-rejected reply from native history and fallback context", () =>
  withClaudeProjectsDir(async ({ filePath, readMessages, sessionId, projectsDir }) => {
    await writeRows(filePath, [
      reply("before-steer"),
      claudeUser(hookText, { uuid: "steer", parentUuid: "before-steer" }),
      hookSummary("steer", ["Unrelated warning."]),
      reply("before-warning"),
      feedback("orphan", "before-warning"),
      hookSummary("before-warning", ["Nonblocking error."]),
      reply("before-sidechain"),
      { ...feedback("other", "before-sidechain"), isSidechain: true },
      { ...hookSummary("other", ["Rewrite."]), isSidechain: true },
      reply("narration", "tool-message", "tool_use"),
      reply("draft-1", "refused", null),
      { ...reply("child"), isSidechain: true },
      { ...reply("draft-2", "refused", "stop_sequence"), parentUuid: "draft-1" },
      {
        type: "attachment",
        attachment: { type: "prompt_snapshot" },
        uuid: "snapshot",
        parentUuid: "draft-2",
      },
      { type: "last-prompt" },
      feedback("feedback", "snapshot"),
      { ...hookSummary("feedback", ["Other thread."]), isSidechain: true },
      {
        type: "attachment",
        attachment: { type: "hook_blocking_error", hookEvent: "Stop" },
        uuid: "block",
        parentUuid: "feedback",
      },
      feedback("second-feedback", "block"),
      {
        type: "attachment",
        attachment: { type: "hook_additional_context", hookEvent: "Stop" },
        uuid: "context",
        parentUuid: "second-feedback",
      },
      hookSummary("context", ["Rewrite.", "Try again."]),
      reply("sibling", "refused-thinking", null),
      { ...reply("draft-before-thinking", "refused-thinking", null), parentUuid: "context" },
      {
        type: "assistant",
        uuid: "thinking-tail",
        parentUuid: "draft-before-thinking",
        message: {
          role: "assistant",
          id: "refused-thinking",
          stop_reason: "end_turn",
          content: [{ type: "thinking", thinking: "Fixture reasoning." }],
        },
      },
      feedback("thinking-feedback", "thinking-tail"),
      hookSummary("thinking-feedback", ["Rewrite."]),
      reply("accepted"),
      hookSummary("accepted", []),
    ]);
    const prefix = ["before-steer", "steer", "before-warning", "before-sidechain", "narration"];
    const expected = nativeRows(...prefix, "sibling", "accepted");
    expect(await readMessages()).toMatchObject(expected);
    const seed = await readClaudeCliFallbackSeed({ cliSessionId: sessionId, projectsDir });
    expect(seed?.recentTurns).toMatchObject(expected);
    expect(await readMessages({ throughCheckpointId: "feedback" })).toMatchObject(
      nativeRows(...prefix, "draft-1", "draft-2"),
    );
  }));

it.each(["end_turn", "pause_turn"])(
  "does not revive a rejected %s draft if Claude stops before writing the hook summary",
  (reason) =>
    withClaudeProjectsDir(async ({ filePath, readMessages, sessionId, projectsDir }) => {
      const rows = [
        reply("earlier"),
        reply("draft", "draft", reason),
        { type: "last-prompt" },
        { type: "atis-latch" },
        feedback("blocked", "draft"),
        { type: "last-prompt" },
        { type: "cost-state" },
      ];
      await writeRows(filePath, rows);
      expect(await readMessages()).toMatchObject(nativeRows("earlier"));
      const seed = await readClaudeCliFallbackSeed({ cliSessionId: sessionId, projectsDir });
      expect(seed?.recentTurns).toMatchObject(nativeRows("earlier"));
      expect(await readMessages({ throughCheckpointId: "draft" })).toMatchObject(
        nativeRows("earlier", "draft"),
      );
      await writeRows(filePath, [...rows, { ...reply("resumed"), parentUuid: "blocked" }]);
      expect(await readMessages()).toMatchObject(nativeRows("earlier", "resumed"));
    }),
);

it("omits rejected and preserves accepted native replies beyond the Stop-hook lookahead budget", () =>
  withClaudeProjectsDir(async ({ filePath, readMessages }) => {
    const diagnostic = "界".repeat(180 * 1024);
    await writeRows(filePath, [
      { ...reply("large-1", "large", null), diagnostic },
      { ...reply("large-2", "large", null), diagnostic },
      reply("large-tail", "large"),
      feedback("large-feedback", "large-tail"),
      hookSummary("large-feedback", ["Rewrite."]),
      { ...reply("accepted-1", "accepted", null), diagnostic },
      { ...reply("child"), isSidechain: true },
      { ...reply("accepted-2", "accepted"), diagnostic },
      hookSummary("accepted-2", []),
    ]);
    expect((await readMessages()).map((row) => row.content)).toEqual([
      blocks("accepted-1"),
      blocks("accepted-2"),
    ]);
    expect(await readMessages({ throughCheckpointId: "large-tail" })).toMatchObject(
      nativeRows("large-1", "large-2", "large-tail"),
    );
  }));

const merge = (localMessages: unknown[], importedMessages: unknown[]) =>
  mergeImportedChatHistoryMessages({ localMessages, importedMessages });

function classify(line: string) {
  return classifyClaudeCliHistoryLine({
    line,
    cliSessionId: "native-session",
    sourceLineNumber: 1,
  });
}

const internalInputs = [
  ["resume", buildCliSessionDriftNote(["system-prompt"])],
  [
    "compact-command",
    "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>",
  ],
  ["compact-output", "<local-command-stdout>Compacted </local-command-stdout>"],
] as const;
function parseImportedUser(content: string | unknown[]) {
  return parseClaudeCliHistoryEntry(claudeUser(content), "native-session", 1, new Map(), {
    reseedMode: "recover",
  });
}

it.each(internalInputs)("hides %s copies without hiding real user messages", (_kind, text) => {
  for (const content of [text, blocks(text)]) {
    const imported = parseImportedUser(content);
    expect(projectChatDisplayMessages([imported])).toEqual([]);
    expect(classify(JSON.stringify(claudeUser(content))).humanTurn).toBe(false);
    const quoted = parseImportedUser(`Please explain this:\n${text}`);
    expect(projectChatDisplayMessages([quoted])).toHaveLength(1);
    const human = user(content, 1);
    const merged = merge([human], imported ? [{ ...imported, timestamp: 2 }] : []);
    expect(projectChatDisplayMessages(merged)).toMatchObject([{ role: "user", content }]);
  }
});

it.each(["[Request interrupted by user]", "[Request interrupted by user for tool use]"])(
  "hides the native %s row without hiding human text or look-alikes",
  async (text) => {
    await withClaudeProjectsDir(async ({ filePath, readMessages }) => {
      const interrupt = claudeUser(blocks(text), { uuid: "interrupt" });
      const visible = [
        claudeUser(text, { uuid: "string" }),
        ...["promptSource", "turnOrigin", "turnPosition", "permissionMode"].map((field) =>
          claudeUser(blocks(text), { uuid: field, [field]: "user" }),
        ),
        claudeUser(`${text} Please explain.`, { uuid: "suffix" }),
        claudeUser(blocks(` ${text}`), { uuid: "whitespace" }),
        claudeUser([...blocks(text), ...blocks("Please explain.")], { uuid: "sibling" }),
      ].concat(assistantTurn(text));
      await writeRows(filePath, [interrupt, assistantTurn(text, "<synthetic>"), ...visible]);
      const projected = projectChatDisplayMessagesWithState(merge([], await readMessages()));
      expect(projected.messages.map((message) => message.content)).toEqual(
        visible.map((entry) => entry.message.content),
      );
      expect(projected.activity).toEqual([]);
      expect(classify(JSON.stringify(interrupt)).humanTurn).toBe(false);
      for (const entry of visible) {
        expect(classify(JSON.stringify(entry)).humanTurn).toBe(entry.type === "user");
      }
    });
  },
);

it.each(["null", "not json"])("ignores non-record or malformed activity row %s", (line) => {
  expect(classify(line)).toEqual({ humanTurn: false });
});

function readSeed(
  lines: readonly unknown[] | undefined,
  options: { fromHome?: boolean; cliSessionId?: string } = {},
) {
  return withClaudeProjectsDir(async ({ filePath, sessionId, projectsDir }) => {
    if (lines) {
      await fs.writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    } else {
      await fs.rm(filePath);
    }
    return readClaudeCliFallbackSeed({
      cliSessionId: options.cliSessionId ?? sessionId,
      ...(options.fromHome ? {} : { projectsDir }),
    });
  });
}

it.each([
  ["missing", undefined, undefined],
  ["empty", [claudeUser("sidechain user turn", { isSidechain: true })], undefined],
  ["path escape", undefined, "../escape"],
] as const)("returns no seed for %s", async (_kind, lines, cliSessionId) => {
  expect(await readSeed(lines, { cliSessionId })).toBeUndefined();
});

it("collects valid turns through the HOME-resolved session store despite null rows", async () => {
  const reseedPrompt = buildLegacyReseedPrompt();
  const seed = await readSeed(
    [
      claudeUser(reseedPrompt),
      claudeUser("first user prompt"),
      null,
      assistantTurn("No response requested.", "<synthetic>"),
      assistantTurn("first assistant reply"),
      claudeUser("second user prompt"),
    ],
    { fromHome: true },
  );
  expect(seed?.recentTurns).toMatchObject([
    user(reseedPrompt),
    user("first user prompt"),
    assistantTurn("first assistant reply").message,
    user("second user prompt"),
  ]);
  expect(seed?.summaryText).toBeUndefined();
});

it("seeds from the latest explicit summary", async () => {
  expect(
    await readSeed([
      claudeUser("PRE-COMPACT user turn"),
      assistantTurn("PRE-COMPACT assistant turn"),
      summary("EARLY"),
      boundary(),
      claudeUser("mid-window turn"),
      summary("LATER"),
      boundary(),
      claudeUser("tail turn"),
      assistantTurn("tail reply"),
    ]),
  ).toMatchObject({
    summaryText: "LATER",
    recentTurns: [user("tail turn"), assistantTurn("tail reply").message],
  });
});

it("seeds from the boundary after a compaction without a summary", async () => {
  expect(
    await readSeed([
      summary("FIRST"),
      boundary("Conversation compacted (1)"),
      claudeUser("post-first-compact turn"),
      boundary("Conversation compacted (2)"),
      claudeUser("post-second-compact turn"),
    ]),
  ).toMatchObject({
    summaryText: "Conversation compacted (2)",
    recentTurns: [user("post-second-compact turn")],
  });
});

it("seeds from a trailing summary without a boundary", async () => {
  expect(
    await readSeed([
      claudeUser("earlier turn"),
      summary("trailing summary without boundary"),
      claudeUser("later turn"),
    ]),
  ).toMatchObject({ summaryText: "trailing summary without boundary" });
});

it.each([
  ["tool_use", "toolUse"],
  ["end_turn", "end_turn"],
] as const)("imports Claude stop_reason %s as %s", (stopReason, expected) => {
  const message = parseClaudeCliHistoryEntry(
    {
      type: "assistant",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: blocks("Checking the config before I run the command."),
        stop_reason: stopReason,
      },
    },
    "native-session",
    1,
    new Map(),
    { reseedMode: "recover" },
  );
  expect(message).toMatchObject({ role: "assistant", stopReason: expected });
});

function signedAs(kind: string): string {
  const field = (number: number, bytes: number[]) => [(number << 3) | 2, bytes.length, ...bytes];
  const label = [...new TextEncoder().encode(kind)];
  const metadata = field(1, [0x08, 0x14, 0x18, 0x02, 0x38, 0x01, ...field(8, label)]);
  const bytes = [0x08, 0x04, ...field(2, [...metadata, ...field(2, [1, 2, 3, 4])])];
  return btoa(String.fromCharCode(...bytes));
}

it("shows a Claude Code progress update in the saved chat instead of hiding it as thinking", () => {
  const note = "Yes, the videos are included.";
  const message = parseClaudeCliHistoryEntry(
    {
      type: "assistant",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          { type: "thinking", thinking: note, signature: signedAs("narration") },
          { type: "thinking", thinking: "Hidden reasoning.", signature: signedAs("thinking") },
          { type: "text", text: "The photo backup is complete." },
        ],
      },
    },
    "native-session",
    1,
    new Map(),
    { reseedMode: "recover" },
  );
  expect(message?.content).toEqual([
    { type: "text", text: note },
    { type: "thinking", thinking: "Hidden reasoning.", signature: signedAs("thinking") },
    { type: "text", text: "The photo backup is complete." },
  ]);
});
