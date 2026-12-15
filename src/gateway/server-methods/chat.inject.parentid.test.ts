import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { projectAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "../chat-display-projection.js";
import {
  attachManagedOutgoingMediaToMessage,
  createManagedOutgoingMediaBlocks,
} from "../managed-image-attachments.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";

it("joins committed media before publication and preserves source text", (test) =>
  withOpenClawTestState({ label: "chat-inject", scenario: "minimal" }, async (state) => {
    const fixture = {
      dir: state.stateDir,
      agentId: "main",
      sessionKey: "main",
      sessionId: "inject-session",
      storePath: state.statePath("sessions.json"),
    };
    setRuntimeConfigSnapshot({});
    await replaceSessionEntry(fixture, { sessionId: fixture.sessionId, updatedAt: Date.now() });
    const updates: Array<{ message?: unknown; sessionKey?: string; agentId?: string }> = [];
    const unsubscribe = onSessionTranscriptUpdate((update) => updates.push(update));
    const entered = createDeferred();
    const release = createDeferred();
    const message = "Here is your key: sk-proj-FAKEKEYFORTESTINGONLY1234567890";
    const content = [{ type: "text", text: message }];
    const bytes = createSolidPngBuffer(1, 1, { r: 34, g: 51, b: 68 });
    let pending: ReturnType<typeof appendInjectedAssistantMessageToTranscript> | undefined;
    try {
      const blocks = await createManagedOutgoingMediaBlocks({
        sessionKey: fixture.sessionKey,
        agentId: fixture.agentId,
        stateDir: fixture.dir,
        items: [{ url: `data:image/png;base64,${bytes.toString("base64")}`, trustedLocal: false }],
      });
      pending = appendInjectedAssistantMessageToTranscript({
        ...fixture,
        sessionKey: "global",
        message,
        config: {},
        content: [...content, ...blocks],
        stopReason: "aborted",
        onMessageCommitted: (receipt, acceptCompletion) => {
          acceptCompletion(async () => {
            entered.resolve();
            await release.promise;
            expect(
              await attachManagedOutgoingMediaToMessage({
                messageId: receipt.messageId,
                blocks,
                stateDir: fixture.dir,
              }),
            ).toBe(true);
          });
        },
      });
      await racePromiseWithAbortSignal(
        awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Injection never accepted media completion",
        ),
        test.signal,
      );
      expect(updates).toEqual([]);
      release.resolve();
      expect(await pending).toMatchObject({
        ok: true,
        message: { content: [...content, ...blocks], stopReason: "aborted" },
      });
      expect(updates).toHaveLength(1);
      const entries = await listManagedImageRecordEntries({ stateDir: fixture.dir });
      expect(entries.map(({ record }) => record)).toMatchObject([
        { messageId: expect.any(String), retentionClass: "history" },
      ]);
      const last = (await loadTranscriptEvents(fixture)).at(-1);
      expect(last).toMatchObject({
        message: {
          content,
          openclawDisplayContent: [...content, ...blocks],
          stopReason: "aborted",
        },
      });
      expect(updates[0]).toMatchObject({ sessionKey: "agent:main:main", agentId: "main" });
      expect(last).toHaveProperty("message", updates[0]?.message);
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
      unsubscribe();
    }
  }));

it("ends a stopped partial's model content with the interruption tag, never empty", () =>
  withOpenClawTestState({ label: "chat-inject-stopped", scenario: "minimal" }, async (state) => {
    const fixture = {
      agentId: "main",
      sessionKey: "main",
      sessionId: "stopped-session",
      storePath: state.statePath("sessions.json"),
    };
    setRuntimeConfigSnapshot({});
    await replaceSessionEntry(fixture, { sessionId: fixture.sessionId, updatedAt: Date.now() });
    const tag = { type: "text", text: STOPPED_PARTIAL_MODEL_TAG };
    const blocks = await createManagedOutgoingMediaBlocks({
      sessionKey: fixture.sessionKey,
      agentId: fixture.agentId,
      stateDir: state.stateDir,
      items: [
        {
          url: `data:image/png;base64,${createSolidPngBuffer(1, 1, { r: 1, g: 2, b: 3 }).toString("base64")}`,
          trustedLocal: false,
        },
      ],
    });
    // Display-only media keeps no model content of its own; Bedrock rejects `content: []`.
    for (const [runId, message, content, modelContent] of [
      [
        "text-partial",
        "partial answer",
        [{ type: "text", text: "partial answer" }],
        [{ type: "text", text: "partial answer" }, tag],
      ],
      ["media-partial", "", blocks, [tag]],
    ] as const) {
      expect(
        await appendInjectedAssistantMessageToTranscript({
          ...fixture,
          message,
          content: [...content],
          config: {},
          abortMeta: { aborted: true, origin: "rpc", runId },
          idempotencyKey: `${runId}:assistant`,
        }),
      ).toMatchObject({ ok: true });
      expect((await loadTranscriptEvents(fixture)).at(-1)).toMatchObject({
        message: { content: modelContent, openclawDisplayContent: content },
      });
    }
  }));

it.each([
  ["counts a display-only attachment as unread activity", undefined],
  ["keeps a bare heartbeat out of unread activity", "HEARTBEAT_OK"],
  ["keeps a prepared heartbeat out of unread activity", "NO_REPLY\nHEARTBEAT_OK\nNO_REPLY"],
])("%s", (_label, heartbeat) =>
  withOpenClawTestState(
    {
      label: heartbeat ? "chat-inject-heartbeat" : "chat-inject-attachment",
      scenario: "minimal",
    },
    async (state) => {
      const fixture = {
        dir: state.stateDir,
        agentId: "main",
        sessionKey: "main",
        sessionId: "inject-session",
        storePath: state.statePath("sessions.json"),
      };
      setRuntimeConfigSnapshot({});
      const settled = Date.now() - 60_000;
      await replaceSessionEntry(fixture, {
        sessionId: fixture.sessionId,
        updatedAt: settled,
        lastActivityAt: settled,
      });
      const content = heartbeat
        ? [{ type: "text", text: heartbeat }]
        : await createManagedOutgoingMediaBlocks({
            sessionKey: fixture.sessionKey,
            agentId: fixture.agentId,
            stateDir: fixture.dir,
            items: [
              {
                url: `data:image/png;base64,${createSolidPngBuffer(1, 1, { r: 7, g: 8, b: 9 }).toString("base64")}`,
                trustedLocal: false,
              },
            ],
          });
      const appended = await appendInjectedAssistantMessageToTranscript({
        ...fixture,
        message: heartbeat ?? "",
        content,
        config: {},
        idempotencyKey: `${fixture.sessionId}:activity`,
      });
      expect(appended).toMatchObject({ ok: true });
      const entry = loadSessionEntry({
        agentId: fixture.agentId,
        sessionKey: fixture.sessionKey,
        storePath: fixture.storePath,
        readConsistency: "latest",
      });
      expect(entry?.updatedAt).toBeGreaterThan(settled);
      if (heartbeat) {
        expect(entry?.lastActivityAt).toBe(settled);
        expect(
          projectChatDisplayMessages([{ ...appended.message, openclawDisplayContent: content }]),
        ).toEqual([]);
      } else {
        expect(entry?.lastActivityAt).toBeGreaterThan(settled);
      }
    },
  ),
);

it.each([
  {
    label: "keeps an ACP delivery duplicate out of unread activity",
    boundary: "none",
    duplicate: true,
    advances: false,
  },
  {
    label: "counts a distinct post after an ACP delivery as unread activity",
    boundary: "none",
    duplicate: false,
    advances: true,
  },
  {
    label: "keeps a duplicate out of unread activity after an ACP bookkeeping entry",
    boundary: "bookkeeping",
    duplicate: true,
    advances: false,
  },
  {
    label: "counts a distinct post after an ACP bookkeeping entry as unread activity",
    boundary: "bookkeeping",
    duplicate: false,
    advances: true,
  },
  {
    label: "keeps a duplicate out of unread activity after an empty completed assistant row",
    boundary: "empty-assistant",
    duplicate: true,
    advances: false,
  },
  {
    label: "counts a distinct post after an empty completed assistant row as unread activity",
    boundary: "empty-assistant",
    duplicate: false,
    advances: true,
  },
  {
    label: "keeps a duplicate out of unread activity after a private assistant row",
    boundary: "private-assistant",
    duplicate: true,
    advances: false,
  },
  {
    label: "counts a distinct post after a private assistant row as unread activity",
    boundary: "private-assistant",
    duplicate: false,
    advances: true,
  },
  {
    label: "counts a duplicate ACP post after a displayed compaction as unread activity",
    boundary: "compaction",
    duplicate: true,
    advances: true,
  },
  {
    label: "counts a distinct ACP post after a displayed compaction as unread activity",
    boundary: "compaction",
    duplicate: false,
    advances: true,
  },
  {
    label: "keeps a normalized ACP repost with a leading control line out of unread activity",
    boundary: "none",
    duplicate: true,
    advances: false,
    message: "NO_REPLY\nReport received",
    history: ["Report received"],
  },
  {
    label: "counts an ACP post with a literal indented control line as unread activity",
    boundary: "none",
    duplicate: false,
    advances: true,
    message: "  NO_REPLY\nReport received",
    history: ["Report received", "  NO_REPLY\nReport received"],
  },
  {
    label: "keeps the literal trailing control line in ACP-adjacent history",
    boundary: "none",
    duplicate: false,
    advances: true,
    message: "NO_REPLY\nReport received\nNO_REPLY",
    history: ["Report received", "Report received\nNO_REPLY"],
  },
])("$label", ({ boundary, duplicate, advances, message, history }) =>
  withOpenClawTestState(
    {
      label: `chat-inject-acp-${duplicate ? "duplicate" : "distinct"}-${boundary}${message ? "-normalized" : ""}`,
      scenario: "minimal",
    },
    async (state) => {
      const fixture = {
        agentId: "main",
        sessionKey: "main",
        sessionId: "inject-session",
        storePath: state.statePath("sessions.json"),
      };
      setRuntimeConfigSnapshot({});
      const settled = Date.now() - 60_000;
      await replaceSessionEntry(fixture, {
        sessionId: fixture.sessionId,
        updatedAt: settled,
        lastActivityAt: settled,
      });
      const reply = "Report received";
      await appendTranscriptMessage(fixture, {
        eventId: "acp-reply",
        message: {
          role: "assistant",
          provider: "openclaw",
          model: "acp-runtime",
          content: [{ type: "text", text: reply }],
          timestamp: settled,
        },
      });
      if (boundary === "bookkeeping") {
        expect(
          await appendTranscriptEvent(fixture, {
            type: "future-metadata",
            id: "acp-bookkeeping",
            parentId: null,
            future: "bookkeeping",
          }),
        ).toBe(true);
      }
      if (boundary === "compaction") {
        expect(
          await appendTranscriptEvent(fixture, {
            type: "compaction",
            id: "acp-compaction",
            parentId: "acp-reply",
            timestamp: new Date(settled + 1).toISOString(),
            summary: "Compacted earlier turns.",
            firstKeptEntryId: "acp-reply",
            tokensBefore: 1200,
          }),
        ).toBe(true);
      }
      if (boundary === "empty-assistant") {
        // Chat history removes completed assistant rows without display material before
        // it compares neighbouring deliveries.
        await appendTranscriptMessage(fixture, {
          eventId: "acp-empty-assistant",
          message: {
            role: "assistant",
            content: [],
            stopReason: "stop",
            timestamp: settled,
          },
        });
      }
      if (boundary === "private-assistant") {
        await appendTranscriptMessage(fixture, {
          eventId: "acp-private-assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Private CLI completion" }],
            stopReason: "stop",
            display: false,
            timestamp: settled,
          },
        });
      }
      const text = message ?? (duplicate ? reply : "Report received again");
      expect(
        await appendInjectedAssistantMessageToTranscript({
          ...fixture,
          message: text,
          content: [{ type: "text", text }],
          config: {},
          idempotencyKey: `${fixture.sessionId}:acp-${duplicate}`,
        }),
      ).toMatchObject({ ok: true });
      const entry = loadSessionEntry({
        agentId: fixture.agentId,
        sessionKey: fixture.sessionKey,
        storePath: fixture.storePath,
        readConsistency: "latest",
      });
      expect(entry?.updatedAt).toBeGreaterThan(settled);
      if (advances) {
        expect(entry?.lastActivityAt).toBeGreaterThan(settled);
      } else {
        expect(entry?.lastActivityAt).toBe(settled);
      }
      if (history) {
        const events = await loadTranscriptEvents(fixture);
        const messages = events.flatMap((event) =>
          typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
        );
        const visibleMessages = messages.map((storedMessage) => {
          const record = asOptionalRecord(storedMessage);
          return record ? projectAssistantDisplayContent(record) : storedMessage;
        });
        expect(projectChatDisplayMessages(visibleMessages)).toMatchObject(
          history.map((expectedText) => ({ content: [{ type: "text", text: expectedText }] })),
        );
      }
    },
  ),
);
