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
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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
  { label: "counts a display-only attachment append as unread activity", heartbeat: false },
  {
    label: "keeps a bare heartbeat acknowledgement out of unread activity",
    heartbeat: true,
  },
])("$label", ({ heartbeat }, test) =>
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
        ? [{ type: "text", text: "HEARTBEAT_OK" }]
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
      expect(
        await appendInjectedAssistantMessageToTranscript({
          ...fixture,
          message: heartbeat ? "HEARTBEAT_OK" : "",
          content,
          config: {},
          idempotencyKey: `${fixture.sessionId}:activity`,
        }),
      ).toMatchObject({ ok: true });
      const entry = loadSessionEntry({
        agentId: fixture.agentId,
        sessionKey: fixture.sessionKey,
        storePath: fixture.storePath,
        readConsistency: "latest",
      });
      expect(entry?.updatedAt).toBeGreaterThan(settled);
      if (heartbeat) {
        expect(entry?.lastActivityAt).toBe(settled);
      } else {
        expect(entry?.lastActivityAt).toBeGreaterThan(settled);
      }
    },
  ),
);

it.each([
  {
    label: "keeps an ACP delivery duplicate out of unread activity",
    duplicate: true,
    bookkeeping: false,
  },
  {
    label: "counts a distinct post after an ACP delivery as unread activity",
    duplicate: false,
    bookkeeping: false,
  },
  {
    label: "keeps a duplicate out of unread activity after an ACP bookkeeping entry",
    duplicate: true,
    bookkeeping: true,
  },
  {
    label: "counts a distinct post after an ACP bookkeeping entry as unread activity",
    duplicate: false,
    bookkeeping: true,
  },
])("$label", ({ duplicate, bookkeeping }, test) =>
  withOpenClawTestState(
    {
      label: `chat-inject-acp-${duplicate ? "duplicate" : "distinct"}${bookkeeping ? "-bookkeeping" : ""}`,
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
        message: {
          role: "assistant",
          provider: "openclaw",
          model: "acp-runtime",
          content: [{ type: "text", text: reply }],
          timestamp: settled,
        },
      });
      if (bookkeeping) {
        expect(
          await appendTranscriptEvent(fixture, {
            type: "future-metadata",
            id: "acp-bookkeeping",
            parentId: null,
            future: "bookkeeping",
          }),
        ).toBe(true);
      }
      const text = duplicate ? reply : "Report received again";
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
      if (duplicate) {
        expect(entry?.lastActivityAt).toBe(settled);
      } else {
        expect(entry?.lastActivityAt).toBeGreaterThan(settled);
      }
    },
  ),
);
