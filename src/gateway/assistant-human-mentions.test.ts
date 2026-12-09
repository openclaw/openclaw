import { expect, it, vi } from "vitest";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { setDisplayName } from "../state/user-profile-writes.worker.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { injectAssistantMessageWithHumanMentions } from "./assistant-human-mentions.js";
import { SESSION_ID, SESSION_KEY, withMentionInbox } from "./mention-inbox.test-support.js";
import { injectGatewayAssistantMessage } from "./server-methods/chat-inject.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

const transcriptAppend = vi.hoisted(() => ({ entered: false }));
vi.mock("./server-methods/chat-transcript-inject.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./server-methods/chat-transcript-inject.js")>();
  return {
    ...actual,
    appendInjectedAssistantMessageToTranscript: (
      ...args: Parameters<typeof actual.appendInjectedAssistantMessageToTranscript>
    ) => {
      transcriptAppend.entered = true;
      return actual.appendInjectedAssistantMessageToTranscript(...args);
    },
  };
});

type Fixture = Parameters<Parameters<typeof withMentionInbox>[0]>[0];
const scope = { agentId: "main", sessionKey: SESSION_KEY };
const TEXT = "Welcome! @Bob invited you.";

const contextFor = (f: Fixture) => ({
  getRuntimeConfig: () => ({}),
  broadcast: vi.fn(),
  nodeSendToSession: vi.fn(),
  mentionInbox: f.inbox,
});

function insert(f: Fixture, overrides: Record<string, unknown> = {}, guard?: () => void) {
  const context = contextFor(f);
  const result = injectAssistantMessageWithHumanMentions(
    context,
    {
      sessionKey: SESSION_KEY,
      agentId: "main",
      text: TEXT,
      mentions: [{ profileId: f.bob.id, start: 9, end: 13 }],
      onBehalfOfProfileId: f.alice.id,
      idempotencyKey: "welcome:invitation-1",
      ...overrides,
    },
    guard,
  );
  return { context, result };
}

async function assistantRows() {
  const events = await loadTranscriptEvents({ ...scope, sessionId: SESSION_ID });
  return events.flatMap((event) => {
    const message = (event as { message?: { role?: string } }).message;
    return message?.role === "assistant" ? [message] : [];
  });
}

it("records one Inbox mention and involvement for a Gateway-authored assistant message", () =>
  withMentionInbox(async (f) => {
    const text = `${TEXT} Please test [[audio_as_voice]] replies.`;
    const first = insert(f, { text });
    const inserted = await first.result;
    expect(inserted).toMatchObject({ ok: true, value: { messageId: expect.any(String) } });
    expect(first.context.broadcast).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({
        message: expect.objectContaining({
          __openclaw: { humanMentions: [{ profileId: f.bob.id, start: 9, end: 13 }] },
        }),
      }),
      expect.anything(),
    );
    expect(await assistantRows()).toMatchObject([
      {
        role: "assistant",
        content: [{ type: "text", text }],
        __openclaw: { humanMentions: [{ profileId: f.bob.id, start: 9, end: 13 }] },
      },
    ]);
    const items = await f.items();
    expect(items).toMatchObject([
      {
        senderProfileId: f.alice.id,
        sessionKey: SESSION_KEY,
        messageId: inserted.ok ? inserted.value.messageId : "",
        excerpt: text,
      },
    ]);
    expect(loadSessionEntry(scope)?.profileInvolvement?.profiles[f.bob.id]).toMatchObject({
      hidden: false,
      lastMention: expect.any(Object),
    });
    expect(f.push).toHaveBeenCalledOnce();

    // A retry after success, or after an interrupted delivery, replays the same row.
    const retry = insert(f, { text });
    expect(await retry.result).toMatchObject({ ok: true, value: { replayed: true } });
    expect(retry.context.broadcast).not.toHaveBeenCalled();
    expect(await assistantRows()).toHaveLength(1);
    expect(await f.items()).toEqual(items);
    expect(f.push).toHaveBeenCalledOnce();
  }));

it("rechecks caller authority at the transcript commit, after the append started", () =>
  withMentionInbox(async (f) => {
    transcriptAppend.entered = false;
    // Authority ends while the append waits for its target: no row and no Inbox entry.
    const guard = () => {
      if (transcriptAppend.entered) {
        throw new Error("Visitor access ended");
      }
    };
    const result = await insert(f, {}, guard).result;
    expect(transcriptAppend.entered).toBe(true);
    expect(result.ok).toBe(false);
    expect(await assistantRows()).toEqual([]);
    expect(await f.items()).toEqual([]);
  }));

it("finishes an interrupted Inbox delivery on retry", () =>
  withMentionInbox(async (f) => {
    // The row committed, but the process stopped before Inbox delivery.
    const interrupted = await injectGatewayAssistantMessage(contextFor(f), {
      sessionKey: SESSION_KEY,
      agentId: "main",
      message: TEXT,
      idempotencyKey: "assistant-mention:welcome:invitation-1",
      humanMentions: [{ profileId: f.bob.id, start: 9, end: 13 }],
    });
    expect(interrupted.ok).toBe(true);
    expect(await f.items()).toEqual([]);
    expect(await insert(f).result).toMatchObject({ ok: true, value: { replayed: true } });
    expect(await assistantRows()).toHaveLength(1);
    expect(await f.items()).toMatchObject([{ senderProfileId: f.alice.id, excerpt: TEXT }]);
  }));

it("keeps the message but skips the Inbox when the recipient cannot read the session", () =>
  withMentionInbox(async (f) => {
    await f.setSession({ visibility: "draft" });
    expect(await insert(f).result).toMatchObject({ ok: true });
    expect(await assistantRows()).toHaveLength(1);
    expect(await f.items()).toEqual([]);
    expect(loadSessionEntry(scope)).not.toHaveProperty("profileInvolvement");
  }));

it.each([
  ["self-mention", (f: Fixture) => ({ onBehalfOfProfileId: f.bob.id })],
  [
    "span without an @label",
    (f: Fixture) => ({ mentions: [{ profileId: f.bob.id, start: 0, end: 7 }] }),
  ],
  ["no mentions", () => ({ mentions: [] })],
  ["untrimmed text", () => ({ text: ` ${TEXT}` })],
  ["missing idempotency key", () => ({ idempotencyKey: " " })],
  ["incognito session", () => ({ sessionKey: "agent:main:dashboard:incognito-welcome" })],
])("rejects %s before writing", (_name, overrides) =>
  withMentionInbox(async (f) => {
    expect(await insert(f, overrides(f)).result).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(await assistantRows()).toEqual([]);
    expect(await f.items()).toEqual([]);
  }),
);

function pageSender(f: Fixture) {
  const pluginRegistry = createEmptyPluginRegistry();
  pluginRegistry.plugins.push(createPluginRecord({ id: "notes", name: "Notes" }));
  const context = Object.assign(createContext(), contextFor(f));
  const runtime = createPluginRuntime();
  return (profileId = f.bob.id, record = "garden") =>
    withPluginRuntimeGatewayRequestScope(
      {
        context,
        client: f.aliceClient,
        pluginRegistry,
        pluginId: "notes",
        isWebchatConnect: () => false,
      },
      () =>
        runtime.gateway.notifyPage({
          sessionKey: SESSION_KEY,
          profileId,
          page: { id: "detail", params: { record } },
          idempotencyKey: "garden-review",
        }),
    );
}

it("reports a rejected Inbox write and recovers the committed page notification", () =>
  withMentionInbox(async (f) => {
    const notify = pageSender(f);
    const { db } = openOpenClawStateDatabase();
    db.exec(`CREATE TRIGGER reject_page BEFORE INSERT ON config_machine_state
      WHEN NEW.state_key LIKE 'notifications.mentions.%'
      BEGIN SELECT RAISE(ABORT, 'synthetic mention write failure'); END`);
    try {
      await expect(notify()).rejects.toThrow(/mention notifications could not be delivered/i);
      expect(await f.items()).toEqual([]);
    } finally {
      db.exec("DROP TRIGGER reject_page");
    }
    setDisplayName(f.bob.id, "Robert");
    const retry = await notify();
    expect(retry.replayed).toBe(true);
    expect(await assistantRows()).toHaveLength(1);
    expect(await f.items(f.bobClient, f.openInbox())).toMatchObject([
      {
        messageId: retry.messageId,
        excerpt: "@Bob please review this page in Notes.",
        pluginPage: { pluginId: "notes", id: "detail", params: { record: "garden" } },
      },
    ]);
    expect(f.push).toHaveBeenCalledOnce();
  }));

it("reuses a page notification after the recipient is renamed", () =>
  withMentionInbox(async (f) => {
    const notify = pageSender(f);
    const first = await notify();
    setDisplayName(f.bob.id, "Robert");
    await expect(notify()).resolves.toEqual({ ...first, replayed: true });
    await expect(notify(f.carol.id)).rejects.toThrow(/does not match/);
    await expect(notify(f.bob.id, "different")).rejects.toThrow(/does not match/);
    expect(await assistantRows()).toHaveLength(1);
    expect(f.push).toHaveBeenCalledOnce();
  }));

it("normalizes the page notification and its mention range together", () =>
  withMentionInbox(async (f) => {
    setDisplayName(f.bob.id, "Jose\u0301");
    await pageSender(f)();
    const text = "@José please review this page in Notes.";
    expect(await assistantRows()).toMatchObject([
      {
        content: [{ type: "text", text }],
        __openclaw: { humanMentions: [{ profileId: f.bob.id, start: 0, end: 5 }] },
      },
    ]);
    expect(await f.items()).toMatchObject([{ excerpt: text }]);
  }));

it("reports why an injection was refused when the retained session row no longer matches", () =>
  withMentionInbox(async (f) => {
    const replaceOnce = () => {
      replaceSessionEntrySync(scope, { sessionId: "replacement-session", updatedAt: Date.now() });
    };
    const result = await injectGatewayAssistantMessage(
      contextFor(f),
      { sessionKey: SESSION_KEY, agentId: "main", message: TEXT, idempotencyKey: "replaced:1" },
      replaceOnce,
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: expect.stringMatching(/changed while starting work\. Retry\.$/),
        details: { reason: "retained_session_changed" },
      },
    });
    expect(await assistantRows()).toEqual([]);
  }));
