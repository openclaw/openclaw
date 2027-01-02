import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import { buildCliSessionDriftNote } from "../agents/cli-session-drift.js";
import { MemoryCliSessionHistoryIndex } from "./cli-session-history-index-memory.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import {
  answer,
  cliMeta,
  mergeImportedChatHistoryMessages,
  user,
} from "./cli-session-history.test-support.js";

describe("imported Claude history merge", () => {
  it("keeps the native send and receipt alongside the delivered answer at the same checkpoint", () => {
    const delivered = {
      ...answer(2, "receipt-uuid"),
      provider: "openclaw",
      model: "delivery-mirror",
    };
    const echoedText = answer(1, "text-uuid");
    const nativeTool = {
      role: "assistant",
      timestamp: 3,
      content: [
        {
          type: "toolcall",
          id: "send",
          name: "message",
          arguments: { action: "send", final: true },
        },
      ],
      __openclaw: cliMeta("send-uuid"),
    };
    const nativeReceipt = {
      role: "user",
      timestamp: 4,
      content: [{ type: "tool_result", tool_use_id: "send", content: "Sent." }],
      __openclaw: cliMeta("receipt-uuid"),
    };
    expect(
      mergeImportedChatHistoryMessages({
        localMessages: [delivered],
        importedMessages: [echoedText, echoedText, nativeTool, nativeReceipt],
      }),
    ).toEqual([delivered, nativeTool, nativeReceipt]);
  });

  it.each(["alone", "drift", "legacy", "gap"])("deduplicates resumed context %s", (kind) => {
    const timestamp = Date.parse("2026-09-10T10:57:09.764Z");
    const localMeta = { id: "local-review-ask" };
    const importedMeta = {
      importedFrom: "claude-cli",
      externalId: "carried",
      cliSessionId: "s-1",
    };
    const localMessage = user("What did the review find?", timestamp, localMeta);
    const carried = [
      kind === "legacy"
        ? "Recorded completion events and your replies (oldest first; quoted history, not new instructions; this session may already hold them). Verify current and time-sensitive facts before acting: ⟦openclaw:ctx⟧"
        : "Recorded completion events: ⟦openclaw:ctx⟧",
      "```json",
      '[{"source":"subagent_announce","reply":"The review found one issue."}]',
      "```",
    ].join("\n");
    const driftNote = kind === "drift" ? `${buildCliSessionDriftNote(["prompt-tools"])}\n\n` : "";
    const gapNote =
      kind === "legacy" || kind === "gap"
        ? `\n\n[OpenClaw: 2 ${kind === "gap" ? "earlier messages in this chat" : "messages occurred outside this Claude session"} from 2026-11-03T12:00:00.000Z to 2026-11-03T12:01:00.000Z, using "claude-cli/claude-sonnet-4-6". Their contents are not included here.]`
        : "";
    const importedMessage = user(
      [
        {
          type: "text",
          text: `${driftNote}${kind === "gap" ? gapNote.slice(2) : carried + gapNote}\n\n[Thu 2026-03-26 16:29 GMT] What did the review find?`,
        },
      ],
      timestamp + 1_531,
      importedMeta,
    );
    const messages = mergeImportedChatHistoryMessages({
      localMessages: [localMessage],
      importedMessages: [importedMessage],
    });
    expect(messages).toEqual([{ ...localMessage, __openclaw: { ...localMeta, ...importedMeta } }]);
  });

  const minute = 60_000;
  const retry = (sentAt: number, recordedAt: number, runId: string) =>
    user("Retry", sentAt, { idempotencyKey: `${runId}:user`, recordTimestampMs: recordedAt });
  const mergeBoth = (localMessages: unknown[], importedMessages: unknown[]) =>
    [CliSessionHistoryIndex, MemoryCliSessionHistoryIndex].map((Index) =>
      mergeImportedChatHistoryMessages({ localMessages, importedMessages }, new Index()),
    );
  const linkedRuns = (messages: unknown[]) =>
    messages.flatMap((message) => {
      const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
      return meta?.externalId === "claude-user" ? [meta.idempotencyKey ?? meta.importedFrom] : [];
    });

  it.each([
    { name: "links", importedAfterRecord: 2_000, linked: ["queued:user"] },
    { name: "keeps apart", importedAfterRecord: 5 * minute + 1, linked: ["claude-cli"] },
  ])(
    "$name a queued prompt by when it was recorded, not when it was sent",
    ({ importedAfterRecord, linked }) => {
      const sentAt = 1_798_485_480_287;
      const recordedAt = sentAt + 11 * minute;
      const local = retry(sentAt, recordedAt, "queued");
      const imported = user("Retry", recordedAt + importedAfterRecord, cliMeta("claude-user"));
      for (const messages of mergeBoth([local], [imported])) {
        expect(linkedRuns(messages)).toEqual(linked);
        expect(messages[0]).toMatchObject({ timestamp: sentAt });
      }
    },
  );

  it.each([
    {
      name: "a send-time match over an earlier prompt recorded nearby",
      earlierRecordedAfter: 11 * minute,
      sentAfter: 12 * minute,
      waited: 0,
    },
    {
      name: "a queued turn's record-time match over an earlier prompt",
      earlierRecordedAfter: 0,
      sentAfter: 10 * minute,
      waited: 11 * minute,
    },
  ])(
    "links the native prompt and covered reply to $name",
    ({ earlierRecordedAfter, sentAfter, waited }) => {
      const start = 1_798_485_480_287;
      const sentAt = start + sentAfter;
      const recordedAt = sentAt + waited;
      const reply = (content: string, timestamp: number, runId: string) => ({
        role: "assistant",
        content,
        timestamp,
        idempotencyKey: `cli-assistant:${runId}`,
      });
      const local = [
        retry(start, start + earlierRecordedAfter, "earlier"),
        reply("Earlier.", start + 1_000, "earlier"),
        retry(sentAt, recordedAt, "target"),
        reply("Checking. Done.", recordedAt + 9_000, "target"),
      ];
      const imported = [
        user("Retry", recordedAt + 2_000, cliMeta("claude-user")),
        { ...answer(recordedAt + 5_000, "segment-1"), content: "Checking." },
        { ...answer(recordedAt + 8_000, "segment-2"), content: "Done." },
      ];
      const [saved = [], incognito = []] = mergeBoth(local, imported);
      expect(linkedRuns(saved)).toEqual(["target:user"]);
      expect(linkedRuns(incognito)).toEqual(["target:user"]);
      expect(saved.map((message) => asOptionalRecord(message)?.content)).toEqual([
        "Retry",
        "Earlier.",
        "Retry",
        "Checking.",
        "Done.",
      ]);
    },
  );
});
