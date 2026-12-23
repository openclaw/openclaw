import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  resolveSessionTranscriptDatabasePath,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE } from "../internal-runtime-context.js";
import { parseOpaqueLeafEntry } from "./session-manager-codec.js";
import {
  assistantText as buildAssistantMessage,
  sessionScope,
} from "./session-manager-fixtures.test-support.js";
import { CURRENT_SESSION_VERSION, SessionManager } from "./session-manager.js";
import { text } from "./session-message-fixtures.test-support.js";
import { cleanupTrackedSessionState } from "./session-state-cleanup.test-support.js";

const tempDirs = createTempDirTracker();
const replayLimits = { maxBytes: 100_000, maxEvents: 100 };
afterEach(async () => {
  await cleanupTrackedSessionState(tempDirs.dirs, tempDirs.cleanup);
});

function createScope(sessionId: string) {
  const dir = tempDirs.make("openclaw-session-manager-compat-");
  const scope = sessionScope(path.join(dir, "openclaw-agent.sqlite"), sessionId);
  const persist = (eventId: string, message: unknown) =>
    appendTranscriptMessage(scope, { cwd: dir, eventId, message });
  const open = (limits?: Parameters<typeof SessionManager.open>[2]) =>
    SessionManager.open(scope, dir, limits);
  const read = () => loadTranscriptEvents(scope);
  return { dir, scope, persist, open, read };
}

function header(id: string, cwd: string, version = CURRENT_SESSION_VERSION) {
  return { type: "session", version, id, timestamp: new Date(0).toISOString(), cwd };
}

function row(type: string, id: string, parent: string | null, fields: Record<string, unknown>) {
  return { type, id, parentId: parent, timestamp: new Date(1).toISOString(), ...fields };
}

describe("SessionManager persistence compatibility", () => {
  it("reopens a pre-hosted Claude plugin fetch call and result with their original identity", async () => {
    const { scope, read } = createScope("retired-fetch-tool");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const writer = await SessionManager.openAsync(scope);
    const question = makeUserMessage("Read this page", 1);
    const name = "openclaw_web_fetch";
    const call = {
      ...buildAssistantMessage(""),
      provider: "anthropic",
      api: "anthropic-messages" as const,
      stopReason: "toolUse" as const,
      content: [
        {
          type: "toolCall" as const,
          name,
          id: "toolu_old",
          arguments: { url: "https://example.org/" },
        },
      ],
    };
    const result = {
      role: "toolResult" as const,
      toolCallId: "toolu_old",
      toolName: name,
      content: text("Plugin result"),
      isError: false,
      timestamp: 3,
    };
    for (const message of [question, call, result]) {
      await writer.appendMessageAsync(message);
    }
    const rows = (await read()).flatMap((entry) =>
      isRecord(entry) && entry.type === "message" ? [entry.message] : [],
    );
    expect(rows).toEqual([question, call, result]);
    const reopened = await SessionManager.openAsync(scope);
    expect(reopened.buildSessionContext().messages).toEqual([question, call, result]);
  });
  it("persists canonical delivery facts and keeps the live assistant bytes identical", async () => {
    const { open, read } = createScope("directive-session");
    const manager = open();
    const tagged = buildAssistantMessage(
      "[[reply_to_current]]\n[[reply_to:message-7]]\n[[audio_as_voice]]\n[[tts:provider=mock voiceId=voice-7]]\nFinal answer [[tts:text]]Spoken answer[[/tts:text]]",
    );
    const cases: Array<[string, string?]> = [
      [
        "Use `[[reply_to_current]]` literally.\nUse `[[tts:text]]spoken[[/tts:text]]` literally.\n```text\n[[audio_as_voice]]\n[[tts:provider=mock voiceId=voice-7]]\n```",
      ],
      ["    [[reply_to_current]]\n    [[audio_as_voice]]"],
      ["[[reply_to_current]\nVisible reply", "Visible reply"],
      ["Visible reply\n[[reply_to_current] literally"],
      ["Generated image\nMEDIA:./render.png"],
      ["  Leading  spaces\r\n\r\n\r\n    indented code\r\n```ts\r\nconst value = 1;\r\n```\r\n"],
    ];
    manager.appendMessage(tagged);
    expect(tagged.content).toEqual(text("Final answer"));
    expect(tagged).toMatchObject({
      openclawDelivery: {
        audioAsVoice: true,
        replyToId: "message-7",
        tts: {
          tagged: true,
          text: "Spoken answer",
          directives: [{ provider: "mock", values: { voiceid: "voice-7" } }],
        },
      },
    });
    const messages = [
      tagged,
      ...cases.map(([input, expected]) => {
        const message = buildAssistantMessage(input);
        manager.appendMessage(message);
        expect(message.content).toEqual(text(expected ?? input));
        expect(message).not.toHaveProperty("openclawDelivery");
        return message;
      }),
    ];
    const persisted = (await read()).flatMap((event) =>
      isRecord(event) && event.type === "message" ? [event.message] : [],
    );
    expect(persisted).toEqual(messages);
    expect(open().buildSessionContext().messages).toEqual(messages);
  });

  it("removes an active tail followed by a later inactive raw row", async () => {
    const { dir, scope, open, read } = createScope("later-inactive-row-session");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    expect(
      replaceTranscriptEventsSync(scope, [
        header(scope.sessionId, dir, 3),
        row("message", "root", null, { message: { role: "user", content: "root" } }),
        row("message", "active", "root", { message: buildAssistantMessage("active") }),
        row("message", "inactive", "root", {
          appendMode: "side",
          message: buildAssistantMessage("inactive"),
        }),
        row("leaf", "active-leaf", "inactive", { targetId: "active", appendParentId: "active" }),
      ]),
    ).toBe(true);
    await waitForSessionTranscriptIndexReconcile({
      agentId: scope.agentId,
      path: path.join(dir, "openclaw-agent.sqlite"),
    });

    const manager = open();
    expect(manager.removeTrailingEntries((entry) => entry.id === "active")).toBe(1);

    const events = await read();
    expect(events).not.toContainEqual(expect.objectContaining({ id: "active" }));
    expect(events).toContainEqual(
      expect.objectContaining({ id: "inactive", parentId: "root", appendMode: "side" }),
    );
  });

  it("retains the append transaction fence when another write starts after commit", async () => {
    const { scope, persist, open, read } = createScope("sqlite-append-fence-session");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await persist("base", { role: "user", content: "question" });
    const manager = open();
    const temporaryId = manager.appendMessage(buildAssistantMessage("temporary"));
    const afterAppend = await read();
    const base = afterAppend[1];
    assert(base && typeof base === "object", "Expected persisted base transcript event");
    expect(
      replaceTranscriptEventsSync(scope, [
        afterAppend[0],
        { ...base, message: { role: "user", content: "rewritten question" } },
        afterAppend[2],
      ]),
    ).toBe(true);

    expect(() => manager.removeTrailingEntries((entry) => entry.id === temporaryId)).toThrow(
      "SQLite transcript changed while preparing suffix removal",
    );
    expect(await read()).toMatchObject([
      { type: "session" },
      { id: "base", message: { role: "user", content: "rewritten question" } },
      { id: temporaryId },
    ]);
  });

  it("keeps the bounded tree unchanged after a rejected tail rewrite", async () => {
    const { scope, open } = createScope("tail-rewrite");
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      activeWriterRunId: "original-writer",
      lifecycleRevision: "original-lifecycle",
    });
    const seed = open();
    const earlierId = seed.appendMessage(makeUserMessage("earlier history", 1));
    const questionId = seed.appendMessage(makeUserMessage("question", 2));
    const temporaryId = seed.appendMessage(buildAssistantMessage("temporary error"));
    const metadataId = seed.appendCustomEntry("preserved-state", { retained: true });
    const labelId = seed.appendLabelChange(temporaryId, "temporary label");
    const originalEvents = loadTranscriptEventsSync(scope);
    const limits = { maxEvents: 3, maxBytes: 4096 };
    const manager = open(limits);
    const database = openOpenClawAgentDatabase({
      agentId: scope.agentId,
      path: resolveSessionTranscriptDatabasePath(scope),
    });
    const readRows = () =>
      database.db
        .prepare("SELECT seq, event_json FROM transcript_events WHERE session_id = ? ORDER BY seq")
        .all(scope.sessionId);
    const readManager = () => ({
      entries: manager.getEntries(),
      leafId: manager.getLeafId(),
      appendParentId: manager.getAppendParentId(),
      label: manager.getLabel(temporaryId),
      target: manager.getSessionTarget(),
      context: manager.buildSessionContext(),
    });
    const beforeRows = readRows();
    const beforeManager = structuredClone(readManager());
    const target = manager.getSessionTarget();
    assert(target, "Expected persisted session target");
    const beforeTarget = Object.fromEntries(
      Reflect.ownKeys(target).map((key) => [key, structuredClone(Reflect.get(target, key))]),
    );
    database.db.exec(`CREATE TRIGGER reject_tail_rewrite BEFORE INSERT ON transcript_events
          BEGIN SELECT RAISE(ABORT, 'tail rewrite failed'); END;`);
    const rewrite = () =>
      withOwnedSessionTranscriptWrites(
        { withTranscriptWrite: async (run) => await run() },
        async () =>
          manager.removeTrailingEntries((entry) => entry.id === temporaryId, {
            preserveTrailing: (entry) => entry.type === "custom" || entry.type === "label",
          }),
      );

    await expect(rewrite()).rejects.toThrow();
    expect(readRows()).toEqual(beforeRows);
    expect(structuredClone(readManager())).toEqual(beforeManager);
    expect(manager.getSessionTarget()).toEqual(beforeTarget);

    database.db.exec("DROP TRIGGER reject_tail_rewrite");
    await expect(rewrite()).resolves.toBe(1);
    expect(manager.getEntry(temporaryId)).toBeUndefined();
    expect(manager.getLabel(temporaryId)).toBeUndefined();
    const reopened = open(limits);
    const expectedRetained = structuredClone(
      originalEvents.filter(
        (event) => !isRecord(event) || (event.id !== temporaryId && event.id !== labelId),
      ),
    );
    for (const event of expectedRetained) {
      if (isRecord(event) && event.id === metadataId) {
        event.parentId = questionId;
      }
    }
    const durable = loadTranscriptEventsSync(scope);
    const controls = durable.filter((event) => parseOpaqueLeafEntry(event));
    expect(controls).toHaveLength(1);
    const control = parseOpaqueLeafEntry(controls[0]);
    expect(control).toMatchObject({ parentId: metadataId, targetId: questionId });
    expect(control?.appendParentId ?? control?.targetId).toBe(questionId);
    expect(durable.filter((event) => !parseOpaqueLeafEntry(event))).toEqual(expectedRetained);
    const full = open();
    expect(full.getBranch().map((entry) => entry.id)).toEqual([earlierId, questionId]);
    expect(reopened.getBranch()).toEqual(full.getBranch());
    expect(reopened.buildSessionContext()).toEqual(full.buildSessionContext());
    const isMetadata = (event: unknown): event is Record<string, unknown> =>
      isRecord(event) && event.id === metadataId;
    const metadata = expectedRetained.filter(isMetadata);
    expect(manager.getEntries()).toEqual(metadata.map((event) => ({ ...event, parentId: null })));
    expect(manager.getPersistedEntries().filter(isMetadata)).toEqual(metadata);
    expect(manager.getLeafId()).toBe(questionId);
    expect(manager.getAppendParentId()).toBe(questionId);
  });
});

async function userSession() {
  const { dir, scope } = createScope("user-replay");
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const user = { ...makeUserMessage("question", 1), idempotencyKey: "run:user" };
  const persist = (eventId: string, message: unknown, parentId?: string) =>
    appendTranscriptMessage(scope, { cwd: dir, eventId, message, now: 1, parentId });
  return { dir, scope, user, persist };
}

async function appendSetupMetadata(manager: SessionManager) {
  const modelId = await manager.appendModelChange("openai", "gpt-5.5");
  const thinkingId = await manager.appendThinkingLevelChange("off");
  const metadataId = manager.appendCustomEntry("model-snapshot", {
    modelApi: "openai-responses",
    modelId: "gpt-5.5",
    provider: "openai",
  });
  return { modelId, thinkingId, metadataId };
}

function expectSingleUser(events: unknown[], key: string) {
  expect(
    events.filter(
      (event) =>
        isRecord(event) &&
        isRecord(event.message) &&
        event.message.role === "user" &&
        event.message.idempotencyKey === key,
    ),
  ).toHaveLength(1);
}

describe("SessionManager user idempotency", () => {
  it.each(["subagent-completion-direct", "channel-final", undefined] as const)(
    "acknowledges keyed replay behind a %s mirror without changing the turn",
    async (kind) => {
      const { dir, scope, user, persist } = await userSession();
      await persist("wake-user", user);
      expect(
        await appendAssistantMessageToSessionTranscript({
          ...scope,
          text: "Synthetic child result",
          idempotencyKey: "announce:child:text-direct",
          ...(kind ? { deliveryMirror: { kind } } : {}),
        }),
      ).toMatchObject({ ok: true });
      const manager = await SessionManager.openBoundedAsync(scope, { cwd: dir, ...replayLimits });
      const tail = manager.getAppendParentId();
      expect(await manager.appendMessageWithTranscriptAnchorAsync(user)).toMatchObject({
        entryId: "wake-user",
        appended: false,
      });
      expect(manager.appendMessageWithTranscriptAnchor(user)).toMatchObject({
        entryId: "wake-user",
        appended: false,
      });
      expect(() => manager.appendMessage({ ...user, content: "Different input" })).toThrow(
        "conflicts with the admitted message",
      );
      expect(manager.getAppendParentId()).toBe(tail);
      expectSingleUser(await loadTranscriptEvents(scope), user.idempotencyKey);
    },
  );

  it("allows an explicitly caller-checked keyed user append", () => {
    const manager = SessionManager.inMemory();
    const message = {
      ...makeUserMessage("caller-owned user", 1),
      idempotencyKey: "caller-checked:user",
    };
    const first = manager.appendMessage(message);
    expect(manager.appendMessage(message, { idempotencyLookup: "caller-checked" })).not.toBe(first);
  });

  it("acknowledges a keyed user replay behind an excluded assistant", async () => {
    const { dir, scope, user, persist } = await userSession();
    const excluded = { ...user, excludeFromContext: true };
    await persist("pre-persisted-user", excluded);
    await persist(
      "persisted-assistant",
      { ...buildAssistantMessage("answer"), excludeFromContext: true },
      "pre-persisted-user",
    );
    const manager = SessionManager.openBounded(scope, { cwd: dir, ...replayLimits });
    expect(manager.appendMessageWithTranscriptAnchor(excluded)).toMatchObject({
      entryId: "pre-persisted-user",
      appended: false,
    });
    expect(manager.getAppendParentId()).toBe("persisted-assistant");
    expect(manager.resolveCurrentTurnEntryId(() => true)).toBe("persisted-assistant");
    expectSingleUser(await loadTranscriptEvents(scope), user.idempotencyKey);
  });

  it("adopts a keyed user persisted after the manager loaded", async () => {
    const { dir, scope, user, persist } = await userSession();
    await persist("existing-assistant", buildAssistantMessage("previous answer"));
    const manager = SessionManager.open(scope, dir);
    await persist("ingress-persisted-user", user, "existing-assistant");
    const { modelId, thinkingId, metadataId } = await appendSetupMetadata(manager);
    expect(manager.appendMessage(user)).toBe("ingress-persisted-user");
    expect(manager.getAppendParentId()).toBe(metadataId);
    const assistantId = manager.appendMessage(buildAssistantMessage("answer"));
    const events = await loadTranscriptEvents(scope);
    expect(events).toMatchObject([
      { type: "session" },
      { id: "existing-assistant" },
      { id: "ingress-persisted-user" },
      { id: modelId, parentId: "ingress-persisted-user" },
      { id: thinkingId, parentId: modelId },
      { id: metadataId, parentId: thinkingId },
      { id: assistantId, parentId: metadataId },
    ]);
    expectSingleUser(events, user.idempotencyKey);
  });

  it.each([
    ["session setup metadata", true],
    ["runtime context and compaction", false],
  ] as const)("adopts a persisted user across %s", async (_name, excluded) => {
    const { dir, scope, user, persist } = await userSession();
    const input = excluded ? { ...user, excludeFromContext: true } : user;
    if (!excluded) {
      await persist("requester-final", buildAssistantMessage("Earlier requester turn is complete"));
    }
    await persist("pre-persisted-user", input);
    const manager = excluded
      ? SessionManager.openBounded(scope, { cwd: dir, ...replayLimits })
      : SessionManager.open(scope, dir);
    let parentId: string;
    if (excluded) {
      parentId = (await appendSetupMetadata(manager)).metadataId;
      expect(manager.appendMessageWithTranscriptAnchor({ ...input, timestamp: 2 })).toMatchObject({
        entryId: "pre-persisted-user",
        message: input,
        anchor: { entryId: "pre-persisted-user", idempotencyKey: user.idempotencyKey },
      });
    } else {
      manager.appendCustomMessageEntry(
        OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
        "Child completed; summarize its result.",
        false,
      );
      parentId = manager.appendCompaction("Compacted history", "pre-persisted-user", 100);
      expect(manager.appendMessage(input)).toBe("pre-persisted-user");
    }
    expect(manager.getAppendParentId()).toBe(parentId);
    const id = manager.appendMessage(buildAssistantMessage("answer"));
    const events = await loadTranscriptEvents(scope);
    expect(events).toContainEqual(expect.objectContaining({ id, parentId }));
    expectSingleUser(events, user.idempotencyKey);
  });
});
