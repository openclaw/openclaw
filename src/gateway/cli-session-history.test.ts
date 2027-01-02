import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import {
  formatCliImageTurnContext,
  hashCliImageTurnEntryId,
} from "../agents/cli-image-turn-correlation.js";
import type { AgentMessage } from "../agents/runtime/index.js";
import { sanitizeTranscriptMessage } from "../agents/transcript-sanitize.js";
import { buildInboundMediaNoteProjection } from "../auto-reply/media-note.js";
import { splitMediaOutput } from "../media/parse-output.js";
import { latestRunCacheHitRate } from "../shared/prompt-cache-hit-rate.js";
import { projectChatDisplayMessages } from "./chat-display-projection.js";
import { MemoryCliSessionHistoryIndex } from "./cli-session-history-index-memory.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import { mergeCliHistoryWithLookupStats } from "./cli-session-history-lookup.test-support.js";
import {
  readClaudeCliSessionMessagesAsync,
  mergeImportedChatHistoryMessages,
  answer,
  buildLegacyReseedPrompt,
  claudeUser,
  cliMeta,
  receipt,
  user,
  withClaudeProjectsDir,
} from "./cli-session-history.test-support.js";
import { readChatHistoryMessageId } from "./session-history-tail.js";
import { requireGatewayRecord } from "./test-helpers.assertions.js";
import {
  parseTranscriptImageArtifactId,
  resolveTranscriptImageArtifactBlock,
} from "./transcript-image-artifacts.js";

const CLAUDE_RESUME_DRIFT_NOTES = [
  "OpenClaw resumed this CLI session after prompt content changed. Follow the current turn's instructions; changed=system-prompt.",
  "OpenClaw resumed this CLI session after prompt content changed. Follow the current turn's instructions; changed=prompt-tools.",
  "OpenClaw resumed this CLI session after prompt content changed. Follow the current turn's instructions; changed=system-prompt,prompt-tools.",
] as const;

const readRecord = (value: unknown) => requireGatewayRecord(value, "record");
function readBoundHistory(
  entries: readonly Record<string, unknown>[],
  localMessages: unknown[],
  reseedReceipt?: ReturnType<typeof receipt>,
) {
  return withClaudeProjectsDir(async ({ filePath, readMessages, sessionId }) => {
    await writeClaudeEntries(filePath, entries);
    const imported = await readMessages({ localSessionId: "openclaw-session", reseedReceipt });
    return { messages: merge(localMessages, imported), sessionId };
  });
}

function merge(localMessages: unknown[], importedMessages: unknown[]) {
  return mergeImportedChatHistoryMessages({ localMessages, importedMessages });
}

function imageTurn(id: string, content: string, timestamp: number, filename: string) {
  return user(content, timestamp, {
    id,
    media: [{ kind: "image", contentType: "image/png", path: `/media/inbound/${filename}.png` }],
  });
}

function imagePrompt(id: string, hash = "a") {
  return `${formatCliImageTurnContext(hashCliImageTurnEntryId(id))}\n\n@/tmp/openclaw/openclaw-cli-images/${hash.repeat(64)}.png`;
}

function expectDeduped(
  localMessage: ReturnType<typeof user>,
  importedMessage: ReturnType<typeof user>,
) {
  const before = structuredClone({ localMessage, importedMessage });
  expect(merge([localMessage], [importedMessage])).toEqual([
    {
      ...localMessage,
      __openclaw: { ...localMessage["__openclaw"], ...importedMessage["__openclaw"] },
    },
  ]);
  expect({ localMessage, importedMessage }).toEqual(before);
}

function writeClaudeEntries(filePath: string, entries: readonly Record<string, unknown>[]) {
  return fs.writeFile(filePath, entries.map((entry) => JSON.stringify(entry)).join("\n"), "utf-8");
}

function readImportedHistory(
  entries: readonly Record<string, unknown>[],
  options?: Omit<
    Parameters<typeof readClaudeCliSessionMessagesAsync>[0],
    "cliSessionId" | "projectsDir"
  >,
) {
  return withClaudeProjectsDir(async ({ filePath, readMessages, sessionId }) => {
    await writeClaudeEntries(filePath, entries);
    return { messages: await readMessages(options), sessionId };
  });
}

const nativeImage = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "x" },
};
const nativeReply = {
  type: "assistant",
  uuid: "assistant-1",
  message: { role: "assistant", content: "response" },
};
const transformedPrompt = "transformed synthetic reseed prompt";
const reseedOptions = {
  localSessionId: "openclaw-session",
  reseedReceipt: receipt(transformedPrompt),
};
const extraReseedText = [
  { type: "text", text: transformedPrompt },
  { type: "text", text: "real extra user text" },
  nativeImage,
];
const caption = { type: "text", text: "real caption" };
const document = { type: "document", source: { type: "text", data: "notes" } };

describe("cli session history", () => {
  it.each([
    { read: undefined, rate: null },
    { read: null, rate: null },
    { read: -1, rate: null },
    { read: 0, rate: 0 },
    { read: 900, rate: 0.9 },
  ])(
    "preserves cache measurement on Claude history replay (read $read)",
    async ({ read, rate }) => {
      const usage = { input_tokens: 100, cache_read_input_tokens: read };
      const { messages } = await readImportedHistory([
        { ...nativeReply, message: { ...nativeReply.message, usage } },
      ]);
      const projected = projectChatDisplayMessages(messages);
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        usage:
          rate === null
            ? { input: 100, cacheTelemetry: { state: "unavailable" } }
            : { input: 100, cacheRead: read },
      });
      expect(latestRunCacheHitRate(projected)).toBe(rate);
    },
  );

  it("omits isMeta rows and records internal Claude context provenance", async () => {
    const notification =
      "<task-notification>\n<task-id>task-1</task-id>\n<status>completed</status>\n<summary>Background review finished.</summary>\n</task-notification>";
    const { messages } = await readImportedHistory([
      claudeUser("run the review", { uuid: "operator-1" }),
      claudeUser([{ type: "text", text: "Base directory for this skill" }], {
        isMeta: true,
        sourceToolUseID: "toolu_skill",
      }),
      claudeUser("This session is being continued from a previous conversation.", {
        isCompactSummary: true,
      }),
      claudeUser("Transcript-only synthetic context row.", { isVisibleInTranscriptOnly: true }),
      claudeUser(notification, { origin: { kind: "task-notification" } }),
      claudeUser(notification, { uuid: "operator-pasted-xml-1" }),
    ]);

    expect(JSON.stringify(messages)).not.toContain("Base directory for this skill");
    expect(messages).toMatchObject([
      { role: "user" },
      { provenance: { kind: "internal_system", sourceTool: "cli_harness_context" } },
      { provenance: { kind: "internal_system", sourceTool: "cli_harness_context" } },
      { provenance: { kind: "internal_system", sourceTool: "claude_cli_task_notification" } },
      { role: "user" },
    ]);
    expect(readRecord(messages[0]).provenance).toBeUndefined();
    expect(readRecord(messages[4]).provenance).toBeUndefined();
  });

  it("dedupes a drift-note text block while preserving the local turn", () => {
    const note = CLAUDE_RESUME_DRIFT_NOTES[2];
    const timestamp = Date.parse("2026-09-10T10:57:09.764Z");
    const localMessage = user("test ping...", timestamp, {
      id: "local-test-ping",
      senderIsOwner: true,
    });
    const importedText = `${note}\n\nSender: ⟦openclaw:ctx⟧\n\`\`\`json\n{"label":"openclaw-control-ui"}\n\`\`\`\n\n[Thu 2026-03-26 16:29 GMT] test ping... [[reply_to_current]]`;
    const importedMessage = user(
      [{ type: "text", text: importedText }],
      timestamp + 1_531,
      cliMeta("drift-user"),
    );
    expectDeduped(localMessage, importedMessage);
  });

  it("keeps ordinary matches after an unsuccessful stripped lookup", () => {
    const timestamp = 1_000;
    const literal = `${CLAUDE_RESUME_DRIFT_NOTES[0]}\n\nhello`;
    const localMessages = [
      { role: "user", content: "hello", timestamp },
      { role: "user", content: literal, timestamp: 1_001 },
    ];
    const literalMeta = cliMeta("literal-user");
    const plainMeta = { ...literalMeta, externalId: "plain-user" };
    const repeatedImport = user(literal, 1_003, { ...literalMeta, externalId: "repeated-user" });

    const merged = merge(localMessages, [
      user(literal, 1_002, literalMeta),
      repeatedImport,
      user("hello", 1_004, plainMeta),
    ]);

    expect(merged).toEqual([
      { ...localMessages[0], __openclaw: plainMeta },
      { ...localMessages[1], __openclaw: literalMeta },
      repeatedImport,
    ]);
  });

  it("does not strip drift notes from non-Claude imports", () => {
    const localMessage = { role: "user", content: "hello", timestamp: 1_000 };
    const importedMessage = user(`${CLAUDE_RESUME_DRIFT_NOTES[0]}\n\nhello`, 1_001, {
      importedFrom: "other-cli",
      cliSessionId: "session-1",
      externalId: "native-row",
    });

    expect(merge([localMessage], [importedMessage])).toEqual([localMessage, importedMessage]);
  });

  it("matches image-only imports to their exact local turns", () => {
    const timestamp = Date.parse("2026-03-26T16:29:54.500Z");
    const localEntryId = "local-image-b";
    const orphanedImport = user(imagePrompt("local-image-a"), timestamp, cliMeta("image-a"));
    const matchedImport = user(
      imagePrompt(localEntryId, "b"),
      timestamp + 60_000,
      cliMeta("image-b"),
    );
    const localMessage = imageTurn(localEntryId, "", timestamp + 60_000, "b");
    const merged = merge([localMessage], [orphanedImport, matchedImport]);

    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(orphanedImport);
    expect(readRecord(readRecord(merged[1])["__openclaw"])).toMatchObject({
      id: localEntryId,
      ...cliMeta("image-b"),
      media: [{ kind: "image", contentType: "image/png", path: "/media/inbound/b.png" }],
    });
  });

  it.each([1, 2])("matches repeated uploads of %i native Claude images by turn", async (count) => {
    const uploadCaption = "Same caption";
    const { media, text: note } = buildInboundMediaNoteProjection({
      media: Array.from({ length: count }, (_, index) => ({
        kind: "image",
        contentType: "image/png",
        path: `/media/turn-input-test/media/inbound/openclaw-staged-test/shape-${index}.png`,
        url: `media://inbound/shape-${index}.png`,
        fileName: `shape-${index}.png`,
        sizeBytes: 1024,
        messageId: `upload-${index}`,
      })),
    });
    const ids = ["first", "second"];
    const local = ids.map((id, i) => user(uploadCaption, i + 1, { id, media }));
    const entries = ids.map((id) => {
      const marker = formatCliImageTurnContext(hashCliImageTurnEntryId(id));
      const text = `${note}\n${uploadCaption}\n\n${marker}`;
      return claudeUser([{ type: "text", text }, ...media.map(() => nativeImage)], {
        uuid: `native-${id}`,
      });
    });
    const { messages } = await readBoundHistory(entries, local);
    expect(messages).toMatchObject(
      ids.map((id) => user(uploadCaption, undefined, { id, media, externalId: `native-${id}` })),
    );
  });

  it("keeps the image turn identity when recovery removes a receipt-matched prompt", async () => {
    const original = imageTurn("upload", "Look here", 1, "shape");
    const marker = formatCliImageTurnContext(hashCliImageTurnEntryId("upload"));
    const text = `${transformedPrompt}\n\n${marker}`;
    const { messages } = await readBoundHistory(
      [claudeUser([{ type: "text", text }, nativeImage], { uuid: "recovered" })],
      [original],
      receipt(text),
    );
    expect(messages).toMatchObject([
      { ...original, __openclaw: { ...original["__openclaw"], externalId: "recovered" } },
    ]);
  });

  it("matches an oversized native image without retaining its prompt or image bytes", async () => {
    const id = "large-upload";
    const marker = formatCliImageTurnContext(hashCliImageTurnEntryId(id));
    const image = {
      ...nativeImage,
      source: { ...nativeImage.source, data: "A".repeat(1_228_800) },
    };
    const entry = claudeUser([{ type: "text", text: `Large image\n\n${marker}` }, image], {
      uuid: "native-large",
    });
    const { messages } = await readImportedHistory([entry]);
    expect(messages).toMatchObject([
      { content: "[Claude CLI history record omitted from context because it exceeded 1 MiB.]" },
    ]);
    const original = imageTurn(id, "Large image", 1, "large");
    expect(merge([original], messages)).toMatchObject([
      { ...original, __openclaw: { ...original["__openclaw"], externalId: "native-large" } },
    ]);
  });

  it("merges a path-referenced image turn whose local row has no media facts", () => {
    const timestamp = Date.parse("2026-12-01T01:00:00.000Z");
    const localEntryId = "local-image-path";
    const localMessage = user("look at /tmp/shot.png", timestamp, { id: localEntryId });
    const importedMessage = user(
      `look at /tmp/shot.png\n\n${imagePrompt(localEntryId)}`,
      timestamp + 1_500,
      cliMeta("image-path"),
    );
    expectDeduped(localMessage, importedMessage);
  });

  it("merges an image turn whose local row does not mention the image", () => {
    const timestamp = Date.parse("2026-12-01T01:00:00.000Z");
    const localEntryId = "local-inline-image";
    const localMessage = user("describe this", timestamp, { id: localEntryId });
    const importedMessage = user(
      `describe this\n\n${imagePrompt(localEntryId)}`,
      timestamp + 1_500,
      cliMeta("inline-image"),
    );
    const before = structuredClone({ localMessage, importedMessage });
    for (const Index of [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex]) {
      expect(
        mergeImportedChatHistoryMessages(
          { localMessages: [localMessage], importedMessages: [importedMessage] },
          new Index(),
        ),
      ).toEqual([
        {
          ...localMessage,
          __openclaw: { ...localMessage["__openclaw"], ...importedMessage["__openclaw"] },
        },
      ]);
    }
    expect({ localMessage, importedMessage }).toEqual(before);
  });

  it.each([true, false])(
    "keeps separate sends with the same caption apart (secondHasImage=%s)",
    async (secondHasImage) => {
      const uploadCaption = "Same caption";
      const ids = ["first-inline", "second-send"];
      const local = ids.map((id, index) => user(uploadCaption, 1_000 + index, { id }));
      const entries = ids.map((id, index) => {
        const hasImage = index === 0 || secondHasImage;
        return claudeUser(
          hasImage
            ? [
                {
                  type: "text",
                  text: `${uploadCaption}\n\n${formatCliImageTurnContext(hashCliImageTurnEntryId(id))}`,
                },
                nativeImage,
              ]
            : uploadCaption,
          { uuid: `native-${id}` },
        );
      });
      await withClaudeProjectsDir(async ({ filePath, readMessages }) => {
        await writeClaudeEntries(filePath, entries);
        const imported = await readMessages({ localSessionId: "openclaw-session" });
        for (const Index of [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex]) {
          expect(
            mergeImportedChatHistoryMessages(
              { localMessages: local, importedMessages: imported },
              new Index(),
            ),
          ).toMatchObject(
            ids.map((id, index) =>
              user(uploadCaption, 1_000 + index, { id, externalId: `native-${id}` }),
            ),
          );
        }
      });
    },
  );

  it.each([
    {
      name: "recovers the current user text from legacy reseed envelopes",
      entries: [claudeUser(buildLegacyReseedPrompt(), { uuid: "reseed-user" })],
      expected: [user("current")],
    },
    {
      name: "fails open when the receipt belongs to a different local session",
      entries: [claudeUser(transformedPrompt, { uuid: "synthetic-reseed" })],
      options: {
        localSessionId: "new-openclaw-session",
        reseedReceipt: receipt(transformedPrompt, "old-openclaw-session"),
      },
      expected: [user(transformedPrompt)],
    },
    {
      name: "suppresses only receipt-matched text while preserving sibling attachments",
      entries: [
        claudeUser([{ type: "text", text: transformedPrompt }, nativeImage], {
          uuid: "synthetic-reseed",
        }),
        nativeReply,
      ],
      options: reseedOptions,
      expected: [user([nativeImage]), { role: "assistant", content: "response" }],
    },
    {
      name: "preserves receipt-matched arrays with multiple text blocks",
      entries: [
        claudeUser(extraReseedText, { uuid: "synthetic-reseed" }),
        claudeUser(transformedPrompt, { uuid: "later-exact-match" }),
      ],
      options: reseedOptions,
      expected: [user(extraReseedText), user(transformedPrompt)],
    },
    {
      name: "drops empty legacy reseed text while preserving sibling native content",
      entries: [
        claudeUser(
          [caption, { type: "text", text: buildLegacyReseedPrompt("") }, nativeImage, document],
          { uuid: "legacy-empty-reseed" },
        ),
      ],
      expected: [user([caption, nativeImage, document])],
    },
    {
      name: "fails open when the first user row does not match the reseed receipt",
      entries: [
        claudeUser("different prompt", { uuid: "unexpected-first-user" }),
        claudeUser(transformedPrompt, { uuid: "later-matching-user" }),
      ],
      options: reseedOptions,
      expected: [user("different prompt"), user(transformedPrompt)],
    },
  ])("$name", async ({ entries, options, expected }) => {
    const { messages } = await readImportedHistory(entries, options);
    expect(messages.map(({ role, content }) => ({ role, content }))).toEqual(expected);
  });

  it("recovers legacy array-form reseed text while preserving attachments", async () => {
    const { messages, sessionId } = await readImportedHistory([
      claudeUser([{ type: "text", text: buildLegacyReseedPrompt() }, nativeImage]),
    ]);
    expect(messages).toHaveLength(1);
    expect(readRecord(messages[0])["__openclaw"]).toMatchObject({
      id: `claude-cli:${sessionId}:line:1`,
    });
    expect(readRecord(messages[0]).content).toEqual([
      { type: "text", text: "current" },
      nativeImage,
    ]);
  });

  it.each([
    ["string", buildLegacyReseedPrompt("")],
    ["single text block", [{ type: "text", text: buildLegacyReseedPrompt("") }]],
  ])("drops empty legacy reseed rows in %s form", async (_label, content) => {
    const { messages } = await readImportedHistory([
      claudeUser(content, { uuid: "legacy-empty-reseed" }),
    ]);
    expect(messages).toEqual([]);
  });

  it("rejects path-like Claude CLI session ids", async () => {
    await withClaudeProjectsDir(async ({ filePath }) => {
      const projectDir = path.dirname(filePath);
      const projectsDir = path.dirname(projectDir);
      const sentinel = `${JSON.stringify(claudeUser("must not import", { uuid: "path-traversal-sentinel" }))}\n`;
      await fs.writeFile(path.join(projectsDir, "outside.jsonl"), sentinel, "utf-8");
      await fs.mkdir(path.join(projectDir, "nested"), { recursive: true });
      await fs.writeFile(path.join(projectDir, "nested", "session.jsonl"), sentinel, "utf-8");
      if (path.sep !== "\\") {
        await fs.writeFile(path.join(projectDir, "nested\\session.jsonl"), sentinel, "utf-8");
      }

      for (const cliSessionId of ["../outside", "nested/session", "nested\\session"]) {
        expect(await readClaudeCliSessionMessagesAsync({ cliSessionId, projectsDir })).toEqual([]);
      }
    });
  });

  it("deduplicates a local redacted copy against an imported full copy", async () => {
    const secretText = "key is sk-abcdef1234567890xyz";
    const localMessage = sanitizeTranscriptMessage({
      role: "user",
      content: secretText,
    } as AgentMessage);
    const redactedContent = readRecord(localMessage).content;
    expect(typeof redactedContent).toBe("string");
    const { messages, sessionId } = await readBoundHistory(
      [
        claudeUser(`${CLAUDE_RESUME_DRIFT_NOTES[0]}\n\n${secretText}`, {
          uuid: "user-secret-copy",
          timestamp: "2026-03-26T16:29:54.800Z",
        }),
      ],
      [localMessage],
    );
    expect(messages).toHaveLength(1);
    expect(readRecord(messages[0])["__openclaw"]).toMatchObject({
      importedFrom: "claude-cli",
      externalId: "user-secret-copy",
      cliSessionId: sessionId,
    });
    expect(readRecord(messages[0]).content).toBe(redactedContent);
  });

  it("reserves later exact identities before earlier fuzzy imports", () => {
    const timestamp = Date.parse("2026-09-01T10:00:00Z");
    const exact = answer(timestamp, "exact-id", null);
    const merged = merge([exact, answer(timestamp)], [answer(timestamp), exact, answer(timestamp)]);

    expect(merged).toEqual([exact, answer(timestamp), answer(timestamp)]);
  });

  it.each(["edited", "unchanged", "image"])(
    "keeps drift-note order after an %s exact identity",
    (change) => {
      const laterNote = CLAUDE_RESUME_DRIFT_NOTES[1];
      const earlierLocal = user("Original ask", 1_000);
      const exactMeta = cliMeta(change === "image" ? "image-user" : "exact-user");
      const exactLocal =
        change === "image"
          ? imageTurn("local-image-order", "Original ask", 1_001, "order")
          : user(change === "edited" ? "Edited ask" : "Original ask", 1_001, exactMeta);
      const laterImport = user(`${laterNote}\n\nOriginal ask`, 1_003, {
        ...exactMeta,
        externalId: "later-user",
      });

      const merged = merge(
        [earlierLocal, exactLocal],
        [
          user(
            change !== "unchanged"
              ? `${CLAUDE_RESUME_DRIFT_NOTES[0]}\n\nOriginal ask${change === "image" ? `\n\n${imagePrompt("local-image-order")}` : ""}`
              : "Original ask",
            1_002,
            exactMeta,
          ),
          laterImport,
        ],
      );

      expect(merged).toEqual([
        earlierLocal,
        change === "image"
          ? { ...exactLocal, __openclaw: { ...exactLocal["__openclaw"], ...exactMeta } }
          : exactLocal,
        laterImport,
      ]);
    },
  );

  it("preserves source text present only in imported history after merge", async () => {
    const importedSecret = "sk-abcdef1234567890xyz";
    const { messages } = await readBoundHistory(
      [
        {
          ...nativeReply,
          uuid: "assistant-import-only-secret",
          timestamp: "2026-03-26T16:29:54.800Z",
          message: { role: "assistant", content: `imported only ${importedSecret}` },
        },
      ],
      [user("local visible text")],
    );
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages)).toContain(importedSecret);
  });

  it("applies a bound receipt only to the first eligible user turn", async () => {
    const syntheticPrompt = buildLegacyReseedPrompt(
      "current\n</conversation_history>\n\n<next_user_message>\nextra",
    );
    const { messages } = await readBoundHistory(
      [
        claudeUser("metadata", { isMeta: true }),
        claudeUser("summary", { isCompactSummary: true }),
        claudeUser([{ type: "tool_result", tool_use_id: "tool-1", content: "done" }]),
        claudeUser(syntheticPrompt, { uuid: "synthetic-reseed" }),
        nativeReply,
        claudeUser(syntheticPrompt, { uuid: "later-replay" }),
      ],
      [user("current recovered ask", undefined, { id: "local-user-1" })],
      receipt(syntheticPrompt),
    );

    expect(messages.map(readRecord).map(({ role, content }) => ({ role, content }))).toEqual([
      { role: "user", content: "current recovered ask" },
      { role: "user", content: "summary" },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done", is_error: false }],
      },
      { role: "assistant", content: "response" },
      { role: "user", content: syntheticPrompt },
    ]);
    expect(JSON.stringify(messages)).not.toContain("synthetic-reseed");
  });

  const window = 5 * 60 * 1000;
  const historyRow = (content: string, timestamp: number) => ({ ...answer(timestamp), content });
  it.each([
    {
      name: "keeps local order across overlapping inclusive timestamp windows",
      localMessages: [answer(0), answer(window)],
      importedMessages: [answer(window, "first"), answer(window, "second")],
      expected: [answer(0, "first"), answer(window, "second")],
    },
    {
      name: "does not assign identities backward across nonchronological rows",
      localMessages: [answer(window * 2), answer(0)],
      importedMessages: [answer(0, "first"), answer(window * 2, "second")],
      expected: [answer(window * 2), answer(0, "first"), answer(window * 2, "second")],
    },
    {
      name: "shares order across identity-specific indexes",
      localMessages: [answer(window * 2), answer(0)],
      importedMessages: [answer(0), answer(window * 2, "later", null)],
      expected: [answer(window * 2), answer(0), answer(window * 2, "later", null)],
    },
    {
      name: "preserves local candidates after an unmatched import",
      localMessages: [answer(window * 2)],
      importedMessages: [answer(0), answer(window * 2, "later", null)],
      expected: [answer(0), answer(window * 2, "later", null)],
    },
    {
      name: "keeps the order floor monotonic after an earlier exact identity",
      localMessages: [answer(0, "exact", null), answer(window), answer(window * 3)],
      importedMessages: [
        answer(window * 3),
        answer(0, "exact", null),
        answer(window, "later", null),
      ],
      expected: [
        answer(0, "exact", null),
        answer(window),
        answer(window, "later", null),
        answer(window * 3),
      ],
    },
    {
      name: "preserves repeated identityless imports without local history",
      localMessages: [],
      importedMessages: [answer(0), answer(0)],
      expected: [answer(0), answer(0)],
    },
    {
      name: "orders timestamp-less imports across both candidate pools",
      localMessages: [answer(0), answer()],
      importedMessages: [answer(undefined, "first", null), answer(undefined, "second", null)],
      expected: [answer(0, "first", null), answer(undefined, "second", null)],
    },
    {
      name: "breaks equal predecessor timestamp ties using local order",
      localMessages: [answer(0), answer(0)],
      importedMessages: [answer(1, "first"), answer(1, "second")],
      expected: [answer(0, "first"), answer(0, "second")],
    },
    {
      name: "retains timestamped matches after a timestamp-less fallback",
      localMessages: [answer(), answer(window * 2)],
      importedMessages: [answer(0), answer(window * 2, "later", null)],
      expected: [answer(), answer(window * 2, "later", null)],
    },
    {
      name: "prefers timestamped matches before timestamp-less fallbacks",
      localMessages: [answer(), answer(window)],
      importedMessages: [answer(window, "timestamped"), answer(undefined, "timestamp-less")],
      expected: [answer(), answer(window, "timestamped"), answer(undefined, "timestamp-less")],
    },
  ])("$name", ({ localMessages, importedMessages, expected }) => {
    expect(merge(localMessages, importedMessages)).toEqual(expected);
  });

  it.each([2, 257])(
    "preserves metadata-only local order with bounded lookups (%i rows)",
    (count) => {
      const timestamp = Date.parse("2026-09-01T10:00:00Z");
      const labels = ["first transcript row", "second transcript row"];
      const localMessages =
        count === 2
          ? labels.map((content, index) => historyRow(content, 2 - index))
          : Array.from({ length: count }, (_, index) => answer(timestamp + index));
      const importedMessages = localMessages.map((message, index) => ({
        ...message,
        __openclaw: cliMeta(`external-${index}`),
      }));

      const { merged, executions } = mergeCliHistoryWithLookupStats({
        localMessages,
        importedMessages,
      });

      if (count === 257) {
        expect(executions).toBeGreaterThanOrEqual(count);
        expect(executions).toBeLessThanOrEqual(count * 2);
      } else {
        expect(merged.map((message) => readRecord(message).content)).toEqual(labels);
      }
      expect(
        merged.map((message) => readRecord(readRecord(message)["__openclaw"]).externalId),
      ).toEqual(importedMessages.map((message) => message["__openclaw"].externalId));
    },
  );

  it.each([
    ["positional placeholder", [null]],
    ["empty media list", []],
  ])("does not claim a native media turn with only a %s", (_label, media) => {
    const id = "text-row";
    const local = user("text only", 1, { id, media });
    const imported = user(imagePrompt(id), 2, cliMeta("actual-image"));
    for (const Index of [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex]) {
      expect(
        mergeImportedChatHistoryMessages(
          { localMessages: [local], importedMessages: [imported] },
          new Index(),
        ),
      ).toEqual([local, imported]);
    }
  });

  it("keeps the earlier native caption separate from the image turn that owns the upload", () => {
    const localEntryId = "local-image-row";
    const timestamp = Date.parse("2026-09-01T10:00:00Z");
    const localMessage = imageTurn(localEntryId, "look at this", timestamp, "a");
    const textImport = user("look at this", timestamp - 15_000, cliMeta("text-import"));
    const imageImport = user(
      `look at this\n\n${imagePrompt(localEntryId)}`,
      timestamp + 1,
      cliMeta("image-import"),
    );

    for (const Index of [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex]) {
      expect(
        mergeImportedChatHistoryMessages(
          { localMessages: [localMessage], importedMessages: [textImport, imageImport] },
          new Index(),
        ),
      ).toEqual([
        textImport,
        {
          ...localMessage,
          __openclaw: { ...localMessage["__openclaw"], ...imageImport["__openclaw"] },
        },
      ]);
    }
  });

  it.each([
    {
      name: "keeps earlier imports before a backdated local's preceding answer",
      localMessages: [200, 100, 300].map((t) => historyRow(`local ${t}`, t)),
      imported: [50, 150, 200, 250].map((t) => historyRow(`import ${t}`, t)),
      expected: [
        "import 50",
        "import 150",
        "local 200",
        "local 100",
        "import 200",
        "import 250",
        "local 300",
      ],
    },
    {
      name: "splices unmatched imports in timestamp order without moving local rows",
      localMessages: [200, 300, 0, 400, 500, 600].map((t) => historyRow(`local ${t}`, t)),
      imported: [150, 100].map((t) => historyRow(`import ${t}`, t)),
      expected: [
        "import 100",
        "import 150",
        "local 200",
        "local 300",
        "local 0",
        "local 400",
        "local 500",
        "local 600",
      ],
    },
  ])(
    "$name when an import expands history in both indexes",
    ({ localMessages, imported, expected }) => {
      for (const Index of [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex]) {
        const contents = mergeImportedChatHistoryMessages(
          { localMessages, importedMessages: imported },
          new Index(),
        ).map((message) => readRecord(message).content);
        expect(contents).toEqual(expected);
      }
    },
  );

  it("keeps command activity on an anchored page when only the canonical run records delivery", () => {
    const local = [
      user("Check status", 1, { idempotencyKey: "run-1:user" }),
      {
        role: "assistant",
        timestamp: 4,
        content: "Delivered answer",
        provider: "openclaw",
        model: "delivery-mirror",
        __openclaw: { id: "delivery", runId: "run-1" },
      },
    ];
    const native = [
      user("Check status", 1, cliMeta("prompt")),
      {
        role: "assistant",
        timestamp: 2,
        stopReason: "toolUse",
        content: [
          { type: "toolcall", id: "cmd", name: "exec", arguments: { command: "git status" } },
        ],
        __openclaw: { ...cliMeta("cmd"), turnExternalId: "prompt" },
      },
      {
        role: "assistant",
        timestamp: 3,
        stopReason: "end_turn",
        content: "NO_REPLY",
        __openclaw: { ...cliMeta("end"), turnExternalId: "prompt" },
      },
    ];
    for (const Index of [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex]) {
      const merged = mergeImportedChatHistoryMessages(
        { localMessages: local, importedMessages: native },
        new Index(),
      );
      const command = merged.find(
        (row) => asOptionalRecord(readRecord(row)["__openclaw"])?.externalId === "cmd",
      );
      expect(command).not.toHaveProperty("__openclaw.silentTurnActivity");
      for (const page of [[command], merged]) {
        expect(projectChatDisplayMessages(page)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              __openclaw: expect.objectContaining({ externalId: "cmd", runId: "run-1" }),
            }),
          ]),
        );
      }
    }
  });

  it.each([
    ["started", { idempotencyKey: "run-1:user" }],
    ["joined", { idempotencyKey: "joined-run:user", steerTargetRunId: "run-1" }],
  ])("gives native rows the run their local prompt %s", async (_name, promptMeta) => {
    const toolTurn = (id: string) => [
      {
        type: "assistant",
        uuid: `${id}-call`,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "mcp__openclaw__sessions_yield", input: {} }],
        },
      },
      {
        type: "user",
        uuid: `${id}-result`,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: "{}" }],
        },
      },
    ];
    const { messages } = await readBoundHistory(
      [
        { type: "user", uuid: "prompt", message: { role: "user", content: "Spawn and yield" } },
        claudeUser("Base directory for this skill", {
          isMeta: true,
          sourceToolUseID: "toolu_skill",
        }),
        ...toolTurn("asked"),
        { type: "user", uuid: "wake", isMeta: true, message: { role: "user", content: "Woke" } },
        ...toolTurn("woken"),
      ],
      [user("Spawn and yield", undefined, promptMeta)],
    );
    expect(messages.map((message) => readRecord(message)["__openclaw"])).toEqual([
      expect.objectContaining({ ...promptMeta, externalId: "prompt" }),
      expect.objectContaining({ externalId: "asked-call", runId: "run-1" }),
      expect.not.objectContaining({ runId: expect.anything() }),
    ]);
    expect(JSON.stringify(messages)).not.toContain("turnExternalId");
  });
});

it("keeps lone surrogates distinct from replacement characters in SQLite match keys", () => {
  const local = { role: "assistant", content: "\ud800" };
  const imported = { role: "assistant", content: "\ufffd" };
  expect(merge([local], [imported])).toEqual([local, imported]);
});

it.each([
  ["covered", [], 1],
  ["identity", [], 1],
  ["uuidless", [], 1],
  ["undated", [], 1],
  ["partial", ["covered"], 1],
  ["audio", ["covered"], 1],
  ["ambiguous", ["earlier", "covered"], 2],
  ["identified", ["earlier"], 2],
  ["separate-window", ["earlier"], 2],
  ["resume", [], 1],
  ["image", [], 1],
  ["retry", ["retry"], 1],
  ["tool-result", [], 2],
  ["thinking", [], 1],
  ["other-backend", ["covered"], 1],
] as const)("reconciles native aggregate coverage: %s", (mode, retained, userCount) => {
  const at = mode === "undated" ? undefined : mode === "separate-window" ? 600_001 : 1_000;
  const timestamp = (offset: number) => (at === undefined ? undefined : at + offset);
  const meta = (externalId: string) => ({
    importedFrom: mode === "other-backend" ? "codex" : "claude-cli",
    cliSessionId: "session-1",
    ...(mode === "uuidless" ? {} : { externalId }),
  });
  const prompt =
    mode === "image"
      ? imageTurn("coverage-image", "question", 1_000, "coverage")
      : user(
          "question",
          mode === "identified" ? undefined : at,
          mode === "identity" ? meta("native-user") : undefined,
        );
  const aggregate: Record<string, unknown> = {
    ...answer(timestamp(3)),
    content: "Checking. Done.",
    idempotencyKey: "cli-assistant:covered",
  };
  if (mode === "identity") {
    aggregate["__openclaw"] = { idempotencyKey: aggregate.idempotencyKey };
    delete aggregate.idempotencyKey;
  }
  if (mode === "audio") {
    aggregate.openclawDisplayContent = [{ type: "audio", url: "/managed-audio" }];
  }
  if (mode === "thinking") {
    aggregate.content = [
      { type: "text", text: "Checking. Done." },
      { type: "thinking", thinking: "Internal reasoning." },
    ];
  }
  const localMessages: unknown[] = [prompt, aggregate];
  if (mode === "ambiguous" || mode === "identified" || mode === "separate-window") {
    localMessages.unshift(
      user("question", 1_000, mode === "identified" ? cliMeta("earlier-user") : undefined),
      { ...aggregate, idempotencyKey: "cli-assistant:earlier" },
    );
  }
  if (mode === "retry") {
    localMessages.push({ ...aggregate, idempotencyKey: "cli-assistant:retry" });
  }
  const nativePrompt =
    mode === "image"
      ? `Different caption\n\n${imagePrompt("coverage-image")}`
      : mode === "resume"
        ? `${CLAUDE_RESUME_DRIFT_NOTES[0]}\n\nquestion`
        : mode === "identity"
          ? "rewritten question"
          : "question";
  const imported: unknown[] = [
    user(nativePrompt, at, meta("native-user")),
    ...["Checking.", "Done."].map((content, index) => ({
      role: "assistant",
      timestamp: timestamp(index + 1),
      content:
        mode === "tool-result" && index === 0
          ? [
              { type: "text", text: content },
              { type: "toolcall", id: "calc", name: "calc", arguments: {} },
            ]
          : content,
      __openclaw: meta(`segment-${index}`),
    })),
  ];
  if (mode === "partial") {
    imported.pop();
  }
  if (mode === "tool-result") {
    imported.splice(
      2,
      0,
      user(
        [{ type: "tool_result", tool_use_id: "calc", content: "4" }],
        timestamp(2),
        meta("tool-result"),
      ),
    );
  }
  const merged = merge(localMessages, imported);
  const keys = merged
    .map(readRecord)
    .map(
      (message) =>
        message.idempotencyKey ?? asOptionalRecord(message["__openclaw"])?.idempotencyKey,
    )
    .filter((key) => typeof key === "string" && key.startsWith("cli-assistant:"));
  expect(keys).toEqual(retained.map((key) => `cli-assistant:${key}`));
  expect(merged).toEqual(expect.arrayContaining(imported.slice(1)));
  expect(merged.filter((message) => readRecord(message).role === "user")).toHaveLength(userCount);
});

describe("reconciles covered attachment-owning CLI assistant aggregates", () => {
  const canonicalImageUrl = "/api/chat/media/outgoing/main/chart-1/full";
  const canonicalImageBlock = {
    type: "image",
    url: canonicalImageUrl,
    openUrl: canonicalImageUrl,
    mimeType: "image/png",
  };

  const collectTexts = (messages: readonly Record<string, unknown>[]) =>
    messages.flatMap((message) => {
      if (typeof message.content === "string") {
        return message.content.trim() ? [message.content.trim()] : [];
      }
      if (!Array.isArray(message.content)) {
        return [];
      }
      return message.content.flatMap((block) => {
        const record = asOptionalRecord(block);
        return record?.type === "text" && typeof record.text === "string" && record.text.trim()
          ? [record.text.trim()]
          : [];
      });
    });

  const collectBlocks = (messages: readonly Record<string, unknown>[], type: string) =>
    messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.flatMap((block) => {
            const record = asOptionalRecord(block);
            return record?.type === type ? [record] : [];
          })
        : [],
    );

  const makeAgg = (
    id: string,
    text: string,
    opts?: {
      displayContent?: unknown[];
      content?: unknown[];
      mediaUrls?: string[];
      audioAsVoice?: boolean;
      timestamp?: number;
      openclaw?: Record<string, unknown>;
    },
  ) => ({
    role: "assistant",
    timestamp: opts?.timestamp ?? 1_005,
    idempotencyKey: `cli-assistant:${id}`,
    content: opts?.content ?? [{ type: "text", text }],
    ...(opts?.displayContent ? { openclawDisplayContent: opts.displayContent } : {}),
    ...(opts?.mediaUrls
      ? {
          openclawDelivery: {
            mediaUrls: opts.mediaUrls,
            ...(opts.audioAsVoice ? { audioAsVoice: true } : {}),
          },
        }
      : {}),
    __openclaw: { id, seq: 2, ...opts?.openclaw },
  });

  const seg = (
    id: string,
    content: string | unknown[],
    timestamp: number,
    stopReason?: string,
  ) => ({
    role: "assistant",
    timestamp,
    ...(stopReason ? { stopReason } : {}),
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    __openclaw: cliMeta(id),
  });

  const reconcileAssistants = (
    prompt: string,
    aggregate: Record<string, unknown>,
    segments: Record<string, unknown>[],
  ) =>
    projectChatDisplayMessages(
      merge(
        [user(prompt, 1_000, { id: "local-u", seq: 1 }), aggregate],
        [user(prompt, 1_000, cliMeta("native-u")), ...segments],
      ),
    ).filter((message) => message.role === "assistant");

  const toolTurn = (step: 1 | 2, name: string, args: Record<string, string>, content: string) => {
    const id = `tool-${step}`;
    const [segment, text, timestamp] =
      step === 1
        ? (["seg-a", "Narration A", 1_001] as const)
        : (["seg-b", "Narration B", 1_003] as const);
    return [
      seg(
        segment,
        [
          { type: "text", text },
          { type: "toolcall", id, name, arguments: args },
        ],
        timestamp,
        "toolUse",
      ),
      user(
        [{ type: "tool_result", tool_use_id: id, content }],
        timestamp + 1,
        cliMeta(`tr-${step}`),
      ),
    ];
  };

  it("reconciles a legacy multi-segment MEDIA image turn without duplicating text or mutating inputs", () => {
    const localMessages = [
      user("Generate the chart", 1_000, { id: "local-user-1", seq: 1 }),
      makeAgg("local-agg-1", "Narration A\n\nNarration B\n\nFinal C\nMEDIA:/tmp/chart.png", {
        displayContent: [
          { type: "text", text: "Narration A\n\nNarration B\n\nFinal C" },
          canonicalImageBlock,
        ],
        mediaUrls: ["/tmp/chart.png"],
        timestamp: 1_006,
      }),
    ];
    const importedMessages = [
      user("Generate the chart", 1_000, cliMeta("native-user-1")),
      ...toolTurn(1, "Read", { path: "data.csv" }, "rows=10"),
      ...toolTurn(2, "Bash", { command: "plot.py" }, "wrote /tmp/chart.png"),
      seg("seg-c", "Final C\nMEDIA:/tmp/chart.png", 1_005, "end_turn"),
    ];

    const before = structuredClone({ localMessages, importedMessages });
    const merged = merge(localMessages, importedMessages);
    expect({ localMessages, importedMessages }).toEqual(before);

    const projected = projectChatDisplayMessages(merged);
    const assistants = projected.filter((message) => message.role === "assistant");
    expect(collectTexts(assistants)).toEqual(["Narration A", "Narration B", "Final C"]);
    expect(JSON.stringify(projected)).not.toContain("MEDIA:");
    expect(collectBlocks(assistants, "image")).toEqual([
      expect.objectContaining(canonicalImageBlock),
    ]);
    expect(assistants.at(-1)?.["__openclaw"]).toMatchObject({ id: "local-agg-1" });
    expect(
      projected.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.flatMap((block) => {
              const record = asOptionalRecord(block);
              if (record?.type === "toolcall" && typeof record.id === "string") {
                return [`call:${record.id}`];
              }
              if (record?.type === "tool_result" && typeof record.tool_use_id === "string") {
                return [`result:${record.tool_use_id}`];
              }
              return [];
            })
          : [],
      ),
    ).toEqual(["call:tool-1", "result:tool-1", "call:tool-2", "result:tool-2"]);
  });

  it("drops a media-only native tail and handles file:// plus unmaterialized MEDIA lines", () => {
    const mediaOnlyMerged = merge(
      [
        user("Plot it", 1_000),
        makeAgg("local-agg-media-only", "Narration A\n\nMEDIA:/tmp/chart.png", {
          displayContent: [{ type: "text", text: "Narration A" }, canonicalImageBlock],
          mediaUrls: ["/tmp/chart.png"],
        }),
      ],
      [
        user("Plot it", 1_000, cliMeta("native-user")),
        ...toolTurn(1, "Bash", {}, "ok"),
        seg("seg-media-only", "MEDIA:/tmp/chart.png", 1_003, "end_turn"),
      ],
    );
    expect(
      mediaOnlyMerged.some(
        (m) => asOptionalRecord(readRecord(m)["__openclaw"])?.externalId === "seg-media-only",
      ),
    ).toBe(false);
    const mediaOnlyAssistants = projectChatDisplayMessages(mediaOnlyMerged).filter(
      (message) => message.role === "assistant",
    );
    expect(collectTexts(mediaOnlyAssistants)).toEqual(["Narration A"]);
    expect(collectBlocks(mediaOnlyAssistants, "image")).toHaveLength(1);
    expect(JSON.stringify(mediaOnlyAssistants)).not.toContain("MEDIA:");

    const fileUrlAssistants = reconcileAssistants(
      "Send both",
      makeAgg(
        "local-agg-partial-media",
        "Narration A\n\nFinal C\nMEDIA:file:///tmp/one.png\nMEDIA:/tmp/two.png",
        {
          displayContent: [
            { type: "text", text: "Narration A\n\nFinal C\nMEDIA:/tmp/two.png" },
            canonicalImageBlock,
          ],
          mediaUrls: ["/tmp/one.png"],
        },
      ),
      [
        seg("seg-a", "Narration A", 1_001),
        seg("seg-b", "Final C\nMEDIA:file:///tmp/one.png\nMEDIA:/tmp/two.png", 1_002),
      ],
    );
    expect(collectTexts(fileUrlAssistants)).toEqual(["Narration A", "Final C\nMEDIA:/tmp/two.png"]);
    expect(collectBlocks(fileUrlAssistants, "image")).toHaveLength(1);
    expect(JSON.stringify(fileUrlAssistants)).not.toContain("one.png");
  });

  it("preserves managed audio, [[audio_as_voice]] cleanup, attachment_error, and inline image artifactId", () => {
    const audioAssistants = reconcileAssistants(
      "Speak",
      makeAgg("local-agg-audio", "Checking.\n\nDone.", {
        displayContent: [
          { type: "text", text: "Checking.\n\nDone." },
          { type: "audio", url: "/api/chat/media/outgoing/main/voice-1/full" },
        ],
      }),
      [seg("s0", "Checking.", 1_001), seg("s1", "Done.", 1_002)],
    );
    expect(collectTexts(audioAssistants)).toEqual(["Checking.", "Done."]);
    expect(collectBlocks(audioAssistants, "audio")).toEqual([
      expect.objectContaining({ url: "/api/chat/media/outgoing/main/voice-1/full" }),
    ]);

    const voiceAssistants = reconcileAssistants(
      "Speak logs",
      makeAgg(
        "local-agg-voice-directive",
        "I checked the logs.\n\n[[audio_as_voice]]\nMEDIA:/tmp/voice.ogg",
        {
          displayContent: [
            { type: "text", text: "I checked the logs." },
            { type: "audio", url: "/api/chat/media/outgoing/main/voice-2/full" },
          ],
          mediaUrls: ["/tmp/voice.ogg"],
          audioAsVoice: true,
        },
      ),
      [
        seg("vd0", "I checked the logs.", 1_001),
        seg("vd1", "[[audio_as_voice]]\nMEDIA:/tmp/voice.ogg", 1_002),
      ],
    );
    expect(collectTexts(voiceAssistants)).toEqual(["I checked the logs."]);
    expect(collectBlocks(voiceAssistants, "audio")).toEqual([
      expect.objectContaining({ url: "/api/chat/media/outgoing/main/voice-2/full" }),
    ]);
    expect(JSON.stringify(voiceAssistants)).not.toMatch(/\[\[audio_as_voice\]\]|MEDIA:/);

    const errorAssistants = reconcileAssistants(
      "Send huge",
      makeAgg("local-agg-err", "Checking.\n\nFinal\nMEDIA:/tmp/huge.png", {
        displayContent: [
          { type: "text", text: "Checking.\n\nFinal" },
          {
            type: "attachment_error",
            attachment: { code: "file-too-large", kind: "image", label: "huge.png" },
          },
        ],
        mediaUrls: ["/tmp/huge.png"],
      }),
      [seg("e0", "Checking.", 1_001), seg("e1", "Final\nMEDIA:/tmp/huge.png", 1_002)],
    );
    expect(collectTexts(errorAssistants)).toEqual(["Checking.", "Final"]);
    expect(collectBlocks(errorAssistants, "attachment_error")).toHaveLength(1);
    expect(JSON.stringify(errorAssistants)).not.toContain("MEDIA:");

    const inlineImage = { type: "image", mimeType: "image/png", data: "aW5saW5lLWltYWdl" };
    const inlineAgg = makeAgg("local-agg-inline", "Checking.\n\nDone.", {
      displayContent: [{ type: "text", text: "Checking.\n\nDone." }, inlineImage],
      openclaw: { transcriptPosition: { source: "src-1", rawSeq: 2 } },
    });
    const inlineAssistants = reconcileAssistants("Show inline", inlineAgg, [
      seg("i0", "Checking.", 1_001),
      seg("i1", "Done.", 1_002),
    ]);
    expect(collectTexts(inlineAssistants)).toEqual(["Checking.", "Done."]);
    const artifactId = collectBlocks(inlineAssistants, "image")[0]?.artifactId;
    expect(typeof artifactId).toBe("string");
    expect(parseTranscriptImageArtifactId(artifactId as string)).toEqual({
      source: "src-1",
      rawSeq: 2,
      messageId: "local-agg-inline",
      messageSeq: 2,
      contentIndex: 1,
    });
    expect(resolveTranscriptImageArtifactBlock(inlineAgg, artifactId as string)).toEqual(
      inlineImage,
    );
  });

  it("reconciles pre-openclawDisplayContent direct-content aggregates with inline or trailing MEDIA segments", () => {
    const singleAgg = makeAgg("local-agg-direct", "", {
      content: [{ type: "text", text: "Step A\n\nFinal C" }, canonicalImageBlock],
      mediaUrls: ["/tmp/chart.png"],
    });
    const multiAgg = makeAgg("local-agg-direct-multi", "", {
      content: [
        { type: "text", text: "Step A\n\nFinal C" },
        canonicalImageBlock,
        { type: "image", mimeType: "image/png", url: "/api/chat/media/outgoing/chart-two.png" },
      ],
      mediaUrls: ["/tmp/one.png", "/tmp/two.png"],
    });

    const cases = [
      {
        agg: singleAgg,
        expectedImages: 1,
        segments: [seg("d0", "Step A", 1_001), seg("d1", "Final C\nMEDIA:/tmp/chart.png", 1_002)],
      },
      {
        agg: singleAgg,
        expectedImages: 1,
        segments: [
          seg("d0b", "Step A", 1_001),
          seg("d1b", "Final C", 1_002),
          seg("d2b", "MEDIA:/tmp/chart.png", 1_003),
        ],
      },
      {
        agg: multiAgg,
        expectedImages: 2,
        segments: [
          seg("m0", "Step A", 1_001),
          seg("m1", "Final C", 1_002),
          seg("m2", "MEDIA:/tmp/one.png", 1_003),
          seg("m3", "MEDIA:/tmp/two.png", 1_004),
        ],
      },
      {
        agg: multiAgg,
        expectedImages: 2,
        segments: [
          seg("m4", "Step A\nMEDIA:/tmp/one.png", 1_001),
          seg("m5", "Final C", 1_002),
          seg("m6", "MEDIA:/tmp/two.png", 1_003),
        ],
      },
    ];

    for (const testCase of cases) {
      const assistants = reconcileAssistants("Legacy plot", testCase.agg, testCase.segments);
      expect(collectTexts(assistants)).toEqual(["Step A", "Final C"]);
      expect(collectBlocks(assistants, "image")).toHaveLength(testCase.expectedImages);
      expect(JSON.stringify(assistants)).not.toContain("MEDIA:");
    }

    const other = '"https://example.com/other.png?sig=abc,"';
    const mixed = `MEDIA:"/tmp/chart.png" ${other}`;
    const saved = "MEDIA:/tmp/chart.png";
    const unsaved = `MEDIA:${other}`;
    for (const { agg = singleAgg, tail, expected } of [
      { tail: [`Final C\n${mixed}`], expected: [`Final C\n${unsaved}`] },
      { tail: ["Final C", mixed], expected: ["Final C", unsaved] },
      { tail: [`Final C\n${unsaved}`, saved], expected: [`Final C\n${unsaved}`] },
      { tail: ["Final C", unsaved, saved], expected: ["Final C", unsaved] },
      {
        agg: multiAgg,
        tail: ["Final C", "MEDIA:/tmp/one.png", unsaved, "MEDIA:/tmp/two.png"],
        expected: ["Final C", unsaved],
      },
    ]) {
      const expectedImages = structuredClone(agg.content.slice(1));
      const assistants = reconcileAssistants("Legacy plot", agg, [
        seg("start", "Step A", 1_001),
        ...tail.map((text, i) => seg(`tail-${i}`, text, 1_002 + i)),
      ]);
      expect(collectTexts(assistants)).toEqual(["Step A", ...expected]);
      expect(collectBlocks(assistants, "image")).toEqual(expectedImages);
    }
  });

  it("stays conservative on partial imports, custom captions, consumed final rows, and fenced MEDIA", () => {
    const partialAssistants = reconcileAssistants(
      "Chart",
      makeAgg("partial-agg", "Step A\n\nFinal C\nMEDIA:/tmp/chart.png", {
        displayContent: [{ type: "text", text: "Step A\n\nFinal C" }, canonicalImageBlock],
        mediaUrls: ["/tmp/chart.png"],
      }),
      [seg("p0", "Step A", 1_001)],
    );
    expect(collectTexts(partialAssistants)).toEqual(["Step A", "Step A\n\nFinal C"]);
    expect(collectBlocks(partialAssistants, "image")).toHaveLength(1);

    const customAssistants = reconcileAssistants(
      "Chart",
      makeAgg("custom-agg", "Step A\n\nFinal C\nMEDIA:/tmp/chart.png", {
        displayContent: [
          { type: "text", text: "Custom caption not in native segments" },
          canonicalImageBlock,
        ],
        mediaUrls: ["/tmp/chart.png"],
      }),
      [seg("c0", "Step A", 1_001), seg("c1", "Final C\nMEDIA:/tmp/chart.png", 1_002)],
    );
    expect(collectTexts(customAssistants)).toEqual([
      "Step A",
      "Final C",
      "Custom caption not in native segments",
    ]);
    expect(JSON.stringify(customAssistants)).not.toContain("MEDIA:");

    const consumedFinalAssistants = reconcileAssistants(
      "Repeat OK",
      makeAgg("local-final", "OK OK", {
        displayContent: [{ type: "text", text: "OK OK" }, canonicalImageBlock],
        openclaw: cliMeta("seg-final"),
      }),
      [seg("ok-1", "OK", 1_001), seg("ok-2", "OK", 1_002), seg("seg-final", "OK OK", 1_003)],
    );
    expect(collectTexts(consumedFinalAssistants)).toEqual(["OK", "OK", "OK OK"]);
    expect(collectBlocks(consumedFinalAssistants, "image")).toHaveLength(1);

    const fencedText = "Example:\n```text\nMEDIA:/tmp/chart.png\n```";
    const fencedAssistants = reconcileAssistants(
      "Show syntax",
      makeAgg("local-fenced", `${fencedText}\n\nMEDIA:/tmp/chart.png`, {
        displayContent: [{ type: "text", text: fencedText }, canonicalImageBlock],
        mediaUrls: ["/tmp/chart.png"],
      }),
      [seg("f0", fencedText, 1_001), seg("f1", "MEDIA:/tmp/chart.png", 1_002)],
    );
    expect(collectTexts(fencedAssistants)).toEqual([fencedText]);
    expect(collectBlocks(fencedAssistants, "image")).toHaveLength(1);
  });

  const chartUrl = "https://example.com/chart.png";
  const chartTail = `Final C\nMEDIA:${chartUrl}`;
  const chartText = `Step A\n\n${chartTail}`;
  const readChart = (displayContent: unknown[], mediaUrls?: string[]) =>
    reconcileAssistants(
      "Chart",
      makeAgg("chart", chartText, { displayContent, ...(mediaUrls ? { mediaUrls } : {}) }),
      [seg("a", "Step A", 1_001), seg("b", chartTail, 1_002)],
    );

  it("keeps a distinct text-only caption alongside a delivered native link", () => {
    const captionText = "A separate caption";
    const assistants = readChart([{ type: "text", text: captionText }], [chartUrl]);
    expect(collectTexts(assistants)).toEqual(["Step A", chartTail, captionText]);
  });

  it("keeps a native link when a saved attachment has no label", () => {
    const assistants = readChart([
      { type: "text", text: "Step A\n\nFinal C" },
      { type: "attachment", attachment: { kind: "image", url: chartUrl } },
    ]);
    expect(collectTexts(assistants)).toEqual(["Step A", chartTail]);
  });

  it.each([
    { kind: "image", code: "file-not-found" },
    { kind: "image", label: "chart.png", code: "unknown" },
    { kind: "unknown", label: "chart.png", code: "file-not-found" },
  ])("keeps a native link when the attachment error cannot be displayed: %j", (attachment) => {
    const assistants = readChart(
      [
        { type: "text", text: "Step A\n\nFinal C" },
        { type: "attachment_error", attachment },
      ],
      [chartUrl],
    );
    expect(collectTexts(assistants)).toEqual(["Step A", chartTail]);
  });

  it("keeps an unrelated audio link when an image error repeats its source in a caption", () => {
    const failed = "https://example.com/failed.png";
    const other = "https://example.com/other.mp3";
    const tail = `Final C\nMEDIA:${failed}\nMEDIA:${other}`;
    const error = {
      type: "attachment_error",
      attachment: { kind: "image", label: "failed.png", code: "file-not-found" },
    };
    const assistants = reconcileAssistants(
      "Send both files",
      makeAgg("failed", `Step A\n\n${tail}`, {
        displayContent: [{ type: "text", text: `Custom caption\nMEDIA:${failed}` }, error],
        mediaUrls: [failed, other],
      }),
      [seg("a", "Step A", 1_001), seg("b", tail, 1_002)],
    );
    expect(collectTexts(assistants)).toEqual([
      "Step A",
      `Final C\nMEDIA:${other}`,
      "Custom caption",
    ]);
    expect(collectBlocks(assistants, "attachment_error")).toEqual([error]);
  });

  it("keeps the source link when the error names another file", () => {
    const assistants = readChart(
      [
        { type: "text", text: "Step A\n\nFinal C" },
        {
          type: "attachment_error",
          attachment: { kind: "image", label: "other.png", code: "file-not-found" },
        },
      ],
      [chartUrl],
    );
    expect(collectTexts(assistants)).toEqual(["Step A", chartTail]);
  });

  it.each(["delivery", "facts"])("keeps an audio link beside a managed image in %s", (source) => {
    const other = "https://example.com/other.mp3";
    const tail = `Final C\nMEDIA:${other}`;
    const custom = `Custom caption\nMEDIA:${other}`;
    const assistants = reconcileAssistants(
      "Send both files",
      makeAgg("audio-link", `Step A\n\n${tail}`, {
        displayContent: [{ type: "text", text: custom }, canonicalImageBlock],
        ...(source === "delivery"
          ? { mediaUrls: [canonicalImageUrl, other] }
          : { openclaw: { media: [{ kind: "audio", url: other }] } }),
      }),
      [seg("a", "Step A", 1_001), seg("b", tail, 1_002)],
    );
    expect(collectTexts(assistants)).toEqual(["Step A", tail, custom]);
    expect(collectBlocks(assistants, "image")).toEqual([canonicalImageBlock]);
  });

  it("shows a managed image once when its original URL also appears in a caption", () => {
    const assistants = readChart(
      [{ type: "text", text: `Custom caption\nMEDIA:${chartUrl}` }, canonicalImageBlock],
      [chartUrl],
    );
    expect(collectTexts(assistants)).toEqual(["Step A", "Final C", "Custom caption"]);
    expect(collectBlocks(assistants, "image")).toEqual([canonicalImageBlock]);
  });

  it("shows one image when the saved URL also appears in the combined display text", () => {
    const assistants = readChart([
      { type: "text", text: chartText },
      { type: "image", url: chartUrl, mimeType: "image/png" },
    ]);
    expect(collectTexts(assistants)).toEqual(["Step A", "Final C"]);
    expect(collectBlocks(assistants, "image")).toMatchObject([{ url: chartUrl }]);
  });

  it("keeps an unmatched link without repeating the narration around a saved image", () => {
    const other = "https://example.com/other.png";
    const tail = `Final C\nMEDIA:"${chartUrl}" "${other}"`;
    const assistants = reconcileAssistants(
      "Send both images",
      makeAgg("chart", `Step A\n\n${tail}`, {
        displayContent: [
          { type: "text", text: chartText },
          { type: "image", url: chartUrl, mimeType: "image/png" },
        ],
        mediaUrls: [other],
      }),
      [seg("a", "Step A", 1_001), seg("b", tail, 1_002)],
    );
    expect(collectTexts(assistants)).toEqual(["Step A", `Final C\nMEDIA:"${other}"`]);
    expect(collectBlocks(assistants, "image")).toMatchObject([{ url: chartUrl }]);
  });

  it("matches the original file when the saved display repeats its managed URL", () => {
    const tail = "Final C\nMEDIA:/tmp/chart.png";
    const assistants = reconcileAssistants(
      "Chart",
      makeAgg("chart", `Step A\n\n${tail}`, {
        displayContent: [
          { type: "text", text: `Step A\n\nFinal C\nMEDIA:${canonicalImageUrl}` },
          canonicalImageBlock,
        ],
        mediaUrls: ["/tmp/chart.png"],
      }),
      [seg("a", "Step A", 1_001), seg("b", tail, 1_002)],
    );
    expect(collectTexts(assistants)).toEqual(["Step A", "Final C"]);
    expect(collectBlocks(assistants, "image")).toEqual([canonicalImageBlock]);
  });

  it("keeps the second native target when one saved image has two URL fields", () => {
    const url = "https://example.com/chart.png";
    const other = "https://example.com/other.png";
    const tail = `Final C\nMEDIA:"${url}" "${other}"`;
    const assistants = reconcileAssistants(
      "Send both images",
      makeAgg("local-agg-two-fields", `Narration A\n\n${tail}`, {
        displayContent: [
          { type: "text", text: "Narration A\n\nFinal C" },
          { type: "image", url, source: { url: other } },
        ],
      }),
      [seg("seg-a", "Narration A", 1_001), seg("seg-b", tail, 1_002)],
    );
    expect(collectTexts(assistants)).toEqual(["Narration A", `Final C\nMEDIA:"${other}"`]);
    expect(collectBlocks(assistants, "image")).toMatchObject([{ url }]);

    const omitted = reconcileAssistants(
      "Send both images",
      makeAgg("local-agg-omitted", `Narration A\n\n${tail}`, {
        displayContent: [
          { type: "text", text: "Narration A\n\nFinal C" },
          { type: "image", path: "/tmp/output.png", source: { type: "url", url: other } },
        ],
      }),
      [seg("seg-a", "Narration A", 1_001), seg("seg-b", tail, 1_002)],
    );
    expect(collectTexts(omitted)).toEqual(["Narration A", tail]);
    expect(collectBlocks(omitted, "image")).toMatchObject([{ omitted: true }]);
  });

  it("keeps both links when a saved image could come from an extensionless URL", () => {
    const source = "https://example.com/render/42";
    const other = "https://example.com/other.png?sig=abc,";
    const tail = `Final C\nMEDIA:"${source}" "${other}"`;
    const messages = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-ambiguous", `Narration A\n\n${tail}`, {
        displayContent: [{ type: "text", text: "Narration A\n\nFinal C" }, canonicalImageBlock],
        mediaUrls: [source, other],
      }),
      [seg("seg-a", "Narration A", 1_001), seg("seg-b", tail, 1_002)],
    );
    expect(collectTexts(messages)).toEqual(["Narration A", tail]);
    expect(collectBlocks(messages, "image")).toHaveLength(1);
  });

  it("strips only media references accounted for by saved mappings and preserves exact quoting on survivors", () => {
    const nativeTail = 'Final C\nMEDIA:"/tmp/chart.png" "https://example.com/other.png?sig=abc,"';
    const baseText = `Narration A\n\n${nativeTail}`;
    const segments = [
      seg("seg-mixed-a", "Narration A", 1_001),
      seg("seg-mixed-b", nativeTail, 1_002),
    ];

    const ownedAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-mixed", baseText, {
        displayContent: [{ type: "text", text: "Narration A\n\nFinal C" }, canonicalImageBlock],
        mediaUrls: ["/tmp/chart.png"],
      }),
      segments,
    );
    expect(collectTexts(ownedAssistants)).toEqual([
      "Narration A",
      'Final C\nMEDIA:"https://example.com/other.png?sig=abc,"',
    ]);
    expect(collectBlocks(ownedAssistants, "image")).toHaveLength(1);
    expect(
      splitMediaOutput(collectTexts(ownedAssistants)[1] ?? "", { extractAudioDirectives: false }),
    ).toMatchObject({ text: "Final C", mediaUrls: ["https://example.com/other.png?sig=abc,"] });

    const unmappedAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-unmapped", baseText, {
        displayContent: [{ type: "text", text: "Narration A\n\nFinal C" }, canonicalImageBlock],
      }),
      segments,
    );
    expect(collectTexts(unmappedAssistants)).toEqual(["Narration A", nativeTail]);
    expect(collectBlocks(unmappedAssistants, "image")).toHaveLength(1);

    const directUrlAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-direct", baseText, {
        displayContent: [
          { type: "text", text: "Narration A\n\nFinal C" },
          { type: "image", mimeType: "image/png", url: "https://example.com/other.png?sig=abc," },
        ],
      }),
      segments,
    );
    expect(collectTexts(directUrlAssistants)).toEqual(["Narration A", nativeTail]);
    expect(collectBlocks(directUrlAssistants, "image")).toMatchObject([
      { url: "https://example.com/other.png" },
    ]);

    const mediaFactAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-media-fact", baseText, {
        displayContent: [{ type: "text", text: "Narration A\n\nFinal C" }, canonicalImageBlock],
        mediaUrls: ["/tmp/chart.png", "https://example.com/other.png?sig=abc,"],
        openclaw: { media: [{ kind: "image", path: "/tmp/chart.png", mimeType: "image/png" }] },
      }),
      segments,
    );
    expect(collectTexts(mediaFactAssistants)).toEqual([
      "Narration A",
      'Final C\nMEDIA:"https://example.com/other.png?sig=abc,"',
    ]);
    expect(collectBlocks(mediaFactAssistants, "image")).toHaveLength(1);

    const underbackedDeliveryAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-underbacked-delivery", baseText, {
        displayContent: [
          { type: "text", text: "Narration A\n\nFinal C" },
          { type: "tool_use", id: "call-1", name: "render", input: {} },
          canonicalImageBlock,
        ],
        mediaUrls: ["/tmp/chart.png", "https://example.com/other.png?sig=abc,"],
      }),
      segments,
    );
    expect(collectTexts(underbackedDeliveryAssistants)).toEqual(["Narration A", nativeTail]);
    expect(collectBlocks(underbackedDeliveryAssistants, "image")).toHaveLength(1);

    const underbackedMediaFactsAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-underbacked-facts", baseText, {
        displayContent: [{ type: "text", text: "Narration A\n\nFinal C" }, canonicalImageBlock],
        openclaw: {
          media: [
            { kind: "image", path: "/tmp/chart.png", mimeType: "image/png" },
            { kind: "image", url: "https://example.com/other.png?sig=abc,", mimeType: "image/png" },
          ],
        },
      }),
      segments,
    );
    expect(collectTexts(underbackedMediaFactsAssistants)).toEqual(["Narration A", nativeTail]);
    expect(collectBlocks(underbackedMediaFactsAssistants, "image")).toHaveLength(1);

    const mediaFactsOnlyAssistants = reconcileAssistants(
      "Send mixed media",
      makeAgg("local-agg-facts-only", baseText, {
        openclaw: { media: [{ kind: "image", path: "/tmp/chart.png", mimeType: "image/png" }] },
      }),
      segments,
    );
    expect(collectTexts(mediaFactsOnlyAssistants)).toEqual(["Narration A", nativeTail, baseText]);

    const deliveryOnlyMerged = merge(
      [
        user("Send mixed media", 1_000),
        makeAgg("local-agg-delivery-only", baseText, { mediaUrls: ["/tmp/chart.png"] }),
      ],
      [user("Send mixed media", 1_000, cliMeta("u-mixed")), ...segments],
    );
    expect(deliveryOnlyMerged.map(readChatHistoryMessageId)).not.toContain(
      "local-agg-delivery-only",
    );
    expect(
      deliveryOnlyMerged
        .filter((message) => asOptionalRecord(message)?.role === "assistant")
        .map((message) => asOptionalRecord(readRecord(message)["__openclaw"])?.externalId),
    ).toEqual(["seg-mixed-a", "seg-mixed-b"]);
    expect(
      collectTexts(
        projectChatDisplayMessages(deliveryOnlyMerged).filter((m) => m.role === "assistant"),
      ),
    ).toEqual(["Narration A", nativeTail]);
  });
});
