import fs from "node:fs";
import path from "node:path";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { expect, it, vi } from "vitest";
import { setReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import { CommandTranscriptDestinationChangedError } from "../../config/sessions/command-transcript-destination-error.js";
import {
  appendTranscriptMessage,
  loadSessionEntryReadOnly,
} from "../../config/sessions/session-accessor.js";
import { getMediaDir } from "../../media/store.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { UserTurnTranscriptPersistResult } from "../../sessions/user-turn-transcript.types.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import * as managedImageAttachments from "../managed-image-attachments.js";
import { installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { finalizeChatSendDispatchedReplies } from "./chat-send-reply-finalization.js";
import { createChatSendWorkAdmission } from "./chat-send-work-admission.js";
import type { GatewayChatUserTurnPersist } from "./chat-user-turn-recorder.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function persistedCommandInput(
  fixture: Fixture,
  commandText = "/think ultra",
): Promise<UserTurnTranscriptPersistResult> {
  const entryId = "persisted-command-input";
  const message: UserTurnTranscriptPersistResult["message"] = {
    role: "user",
    content: commandText,
    timestamp: Date.now(),
  };
  return Promise.resolve({
    appended: true,
    sessionFile: path.join(
      path.dirname(fixture.scope.storePath),
      `${fixture.scope.sessionId}.jsonl`,
    ),
    sessionEntry: loadSessionEntryReadOnly({
      agentId: fixture.scope.agentId,
      storePath: fixture.scope.storePath,
      sessionKey: fixture.scope.sessionKey,
    }),
    messageId: entryId,
    message,
    admission: {
      agentId: fixture.scope.agentId,
      sessionId: fixture.scope.sessionId,
      sessionKey: fixture.scope.sessionKey,
      storePath: fixture.scope.storePath,
      generation: "test-generation",
      entryId,
      rawSeq: 1,
      effectiveParentId: null,
      activeMessagePosition: 0,
      logicalTurnId: "mid-turn-command-run",
      role: "user",
    },
  });
}

async function readMessages(fixture: Fixture, sessionId = fixture.scope.sessionId) {
  return (
    await readVisibleSessionTranscriptMessageEntries({
      agentId: fixture.scope.agentId,
      storePath: fixture.scope.storePath,
      sessionKey: fixture.scope.sessionKey,
      sessionId,
    })
  ).map((entry) => entry.message);
}

async function finalizeCommand(
  fixture: Fixture,
  payload: ReplyPayload,
  commandText: string,
  persistUserTurnTranscript: GatewayChatUserTurnPersist = async () => undefined,
  overrides: {
    retainDeferredCommandPersistence?: () => () => void;
    assertDeferredCommandDestination?: () => void;
    resolveDeferredCommandInputSessionId?: () => Promise<string | undefined>;
    clientRunId?: string;
    requesterConnId?: string;
  } = {},
) {
  await finalizeChatSendDispatchedReplies({
    accountId: undefined,
    context: fixture.context,
    emitFirstAssistantServerTiming: () => {},
    terminalEntry: undefined,
    session: {
      agentId: fixture.scope.agentId,
      backingSessionId: fixture.scope.sessionId,
      cfg: fixture.context.getRuntimeConfig(),
      clientRunId: overrides.clientRunId ?? "mid-turn-command-run",
      sessionKey: fixture.scope.sessionKey,
      sessionLoadOptions: { agentId: fixture.scope.agentId },
      storePath: fixture.scope.storePath,
    },
    deliveredReplies: [{ kind: "final", input: { kind: "raw", payload } }],
    foldCommandBlocks: true,
    persistUserTurnTranscript,
    ...overrides,
    runtimeOwnsTranscript: false,
    state: "final",
    commandText,
    suppressReplies: false,
  });
}

function writeTtsAudio() {
  const audioPath = path.join(getMediaDir(), "mid-turn-tts.mp3");
  fs.mkdirSync(path.dirname(audioPath), { recursive: true });
  fs.writeFileSync(audioPath, Buffer.from([0xff, 0xfb, 0x90, 0x00]));
  return audioPath;
}

async function withActiveFixture(
  run: (fixture: Fixture, activeRun: NonNullable<Fixture["activeRun"]>) => Promise<void>,
) {
  const fixture = await createFixture({ active: true });
  const activeRun = fixture.activeRun;
  if (!activeRun) {
    throw new Error("expected the fixture's active run");
  }
  markReplyOperationExecutionStarted(activeRun);
  try {
    await run(fixture, activeRun);
  } finally {
    activeRun.complete();
    await fixture.cleanup();
  }
}

async function expectTranscriptUntouchedWhileActive(fixture: Fixture, before: unknown[]) {
  await vi.waitFor(async () => expect(await readMessages(fixture)).toEqual(before), {
    timeout: 5_000,
  });
}

async function expectExchangeAfterSettle(
  fixture: Fixture,
  before: unknown[],
  persistUserTurnTranscript: ReturnType<typeof vi.fn>,
  assertAck: (ack: Record<string, unknown>) => void,
) {
  await vi.waitFor(
    async () => {
      const messages = await readMessages(fixture);
      expect(messages.length).toBe(before.length + 1);
      const ack = messages.at(-1) as Record<string, unknown>;
      expect(ack).toMatchObject({
        role: "assistant",
        model: "gateway-injected",
        api: "openai-responses",
        provider: "openclaw",
      });
      expect(ack).not.toHaveProperty("excludeFromContext");
      assertAck(ack);
    },
    { timeout: 15_000 },
  );
  expect(persistUserTurnTranscript).toHaveBeenCalledTimes(1);
}

it("records a mid-turn command exchange through finalization only after the session settles", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    const persistUserTurnTranscript = vi.fn(() => persistedCommandInput(fixture, "/think ultra"));
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistUserTurnTranscript,
    );
    await expectTranscriptUntouchedWhileActive(fixture, before);
    expect(persistUserTurnTranscript).not.toHaveBeenCalled();
    activeRun.complete();
    await expectExchangeAfterSettle(fixture, before, persistUserTurnTranscript, (ack) => {
      expect(ack.content).toEqual([{ type: "text", text: "Thinking level set to ultra." }]);
    });
  });
});

it("stores a deferred acknowledgement with the same Gateway serialization as an idle one", async () => {
  const idle = await createFixture({ active: false });
  let idleAck: Record<string, unknown> | undefined;
  try {
    await finalizeCommand(
      idle,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      vi.fn(() => persistedCommandInput(idle, "/think ultra")),
    );
    idleAck = (await readMessages(idle)).at(-1) as Record<string, unknown> | undefined;
  } finally {
    await idle.cleanup();
  }
  expect(idleAck).toMatchObject({ role: "assistant", model: "gateway-injected" });
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      vi.fn(() => persistedCommandInput(fixture, "/think ultra")),
    );
    await expectTranscriptUntouchedWhileActive(fixture, before);
    activeRun.complete();
    await vi.waitFor(
      async () => {
        const deferredAck = (await readMessages(fixture)).at(-1) as
          | Record<string, unknown>
          | undefined;
        expect(deferredAck).toMatchObject({
          role: idleAck?.role,
          api: idleAck?.api,
          provider: idleAck?.provider,
          model: idleAck?.model,
          stopReason: idleAck?.stopReason,
        });
        expect(deferredAck?.content).toEqual(idleAck?.content);
      },
      { timeout: 15_000 },
    );
  });
});

it("keeps the live and stored acknowledgement ids equal", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Device pairing code: ABC-123" }, { commandReply: true }),
      "/pair",
      vi.fn(() => persistedCommandInput(fixture, "/pair")),
    );
    const finalChatEvent = vi
      .mocked(fixture.context.broadcast)
      .mock.calls.findLast(
        ([event, payload]) =>
          event === "chat" &&
          typeof payload === "object" &&
          payload !== null &&
          "state" in payload &&
          payload.state === "final",
      );
    const finalPayload = finalChatEvent?.[1];
    const terminalMessage =
      typeof finalPayload === "object" && finalPayload !== null && "message" in finalPayload
        ? finalPayload.message
        : undefined;
    const liveId = (terminalMessage as Record<string, unknown> | undefined)?.["__openclaw"];
    expect(liveId).toMatchObject({ id: expect.any(String) });
    await expectTranscriptUntouchedWhileActive(fixture, before);
    activeRun.complete();
    await vi.waitFor(
      async () => {
        const entries = await readVisibleSessionTranscriptMessageEntries({
          agentId: fixture.scope.agentId,
          storePath: fixture.scope.storePath,
          sessionKey: fixture.scope.sessionKey,
          sessionId: fixture.scope.sessionId,
        });
        expect(entries.at(-1)?.entryId).toBe((liveId as { id: string }).id);
      },
      { timeout: 15_000 },
    );
  });
});

it("keeps prepared rich content and its TTS marker on the deferred acknowledgement", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const audioPath = writeTtsAudio();
    const before = await readMessages(fixture);
    const persistUserTurnTranscript = vi.fn(() =>
      persistedCommandInput(fixture, "/tts audio Hello"),
    );
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata(
        {
          mediaUrl: audioPath,
          trustedLocalMedia: true,
          ttsSupplement: { spokenText: "Hello" },
        },
        { commandReply: true },
      ),
      "/tts audio Hello",
      persistUserTurnTranscript,
    );
    await expectTranscriptUntouchedWhileActive(fixture, before);
    activeRun.complete();
    await expectExchangeAfterSettle(fixture, before, persistUserTurnTranscript, (ack) => {
      expect(ack.openclawTtsSupplement).toEqual({ textSha256: expect.any(String) });
      expect(readAssistantDisplayContent(ack).some((block) => block.type !== "text")).toBe(true);
    });
  });
});

it("keeps the live audio fallback on the terminal event when managed media preparation fails", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const audioPath = writeTtsAudio();
    const prepareSpy = vi
      .spyOn(managedImageAttachments, "createManagedOutgoingMediaBlocks")
      .mockImplementationOnce(async (params) => {
        params.onPrepareError?.(new Error("managed media store unavailable"));
        return [];
      });
    const before = await readMessages(fixture);
    const persistUserTurnTranscript = vi.fn(() =>
      persistedCommandInput(fixture, "/tts audio Hello"),
    );
    try {
      await finalizeCommand(
        fixture,
        setReplyPayloadMetadata(
          {
            mediaUrl: audioPath,
            trustedLocalMedia: true,
            ttsSupplement: { spokenText: "Hello" },
          },
          { commandReply: true },
        ),
        "/tts audio Hello",
        persistUserTurnTranscript,
      );
      const broadcastCalls = vi.mocked(fixture.context.broadcast).mock.calls;
      const finalChatEvent = broadcastCalls.findLast(([event, payload]) => {
        if (event !== "chat" || typeof payload !== "object" || payload === null) {
          return false;
        }
        return "state" in payload && payload.state === "final";
      });
      const finalPayload = finalChatEvent?.[1];
      const terminalMessage =
        typeof finalPayload === "object" && finalPayload !== null && "message" in finalPayload
          ? finalPayload.message
          : undefined;
      expect(terminalMessage).toBeDefined();
      expect(readAssistantDisplayContent(terminalMessage)).toContainEqual(
        expect.objectContaining({
          type: "attachment",
          attachment: expect.objectContaining({
            kind: "audio",
            label: path.basename(audioPath),
            mimeType: "audio/mpeg",
          }),
        }),
      );
      await expectTranscriptUntouchedWhileActive(fixture, before);
      activeRun.complete();
      await vi.waitFor(() => expect(persistUserTurnTranscript).toHaveBeenCalledTimes(1), {
        timeout: 15_000,
      });
    } finally {
      prepareSpy.mockRestore();
    }
  });
});

it("keeps the admitted user turn alive after command cleanup releases its admission", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    let admissionReleased = false;
    const work = createChatSendWorkAdmission({
      admission: {
        release: () => {
          admissionReleased = true;
        },
      },
      logGateway: fixture.context.logGateway,
    });
    const persistUserTurnTranscript = vi.fn(async () => {
      if (admissionReleased) {
        throw new Error("Chat input actor has no live admission");
      }
      await appendTranscriptMessage(
        {
          agentId: fixture.scope.agentId,
          sessionKey: fixture.scope.sessionKey,
          sessionId: fixture.scope.sessionId,
          storePath: fixture.scope.storePath,
        },
        { message: { role: "user", content: "/think ultra", timestamp: Date.now() } },
      );
      return persistedCommandInput(fixture, "/think ultra");
    });
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistUserTurnTranscript,
      { retainDeferredCommandPersistence: work.retain },
    );
    work.release();
    expect(admissionReleased).toBe(false);
    await expectTranscriptUntouchedWhileActive(fixture, before);
    activeRun.complete();
    await vi.waitFor(
      async () => {
        const messages = await readMessages(fixture);
        expect(messages.length).toBe(before.length + 2);
        expect(messages.at(-2)).toMatchObject({ role: "user", content: "/think ultra" });
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          model: "gateway-injected",
          api: "openai-responses",
          provider: "openclaw",
        });
      },
      { timeout: 15_000 },
    );
    expect(persistUserTurnTranscript).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(admissionReleased).toBe(true), { timeout: 5_000 });
  });
});

it("skips the acknowledgement when the acknowledged input does not persist", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    let admissionReleased = false;
    const work = createChatSendWorkAdmission({
      admission: {
        release: () => {
          admissionReleased = true;
        },
      },
      logGateway: fixture.context.logGateway,
    });
    const persistUserTurnTranscript = vi.fn(async () => undefined);
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistUserTurnTranscript,
      { retainDeferredCommandPersistence: work.retain, requesterConnId: "requester" },
    );
    work.release();
    expect(admissionReleased).toBe(false);
    await expectTranscriptUntouchedWhileActive(fixture, before);
    expect(fixture.context.broadcastToConnIds).not.toHaveBeenCalled();
    activeRun.complete();
    await vi.waitFor(() => expect(admissionReleased).toBe(true), { timeout: 15_000 });
    expect(persistUserTurnTranscript).toHaveBeenCalledTimes(1);
    expect(await readMessages(fixture)).toEqual(before);
    expect(fixture.context.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
      "agent",
      expect.objectContaining({
        runId: "mid-turn-command-run",
        sessionKey: fixture.scope.sessionKey,
        stream: "notice",
        data: {
          phase: "command_history_not_saved",
          message: "Command history could not be saved.",
        },
      }),
      new Set(["requester"]),
      { sessionKeys: [fixture.scope.sessionKey] },
    );
  });
});

it("skips the acknowledgement when the session destination rebinds while waiting", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    const reboundSessionId = "rebound-cloud-session";
    const debug = vi.spyOn(fixture.context.logGateway, "debug");
    let admissionReleased = false;
    const work = createChatSendWorkAdmission({
      admission: {
        release: () => {
          admissionReleased = true;
        },
      },
      logGateway: fixture.context.logGateway,
    });
    const assertDeferredCommandDestination = vi.fn(() => {
      const current = loadSessionEntryReadOnly({
        agentId: fixture.scope.agentId,
        storePath: fixture.scope.storePath,
        sessionKey: fixture.scope.sessionKey,
      });
      if (current?.sessionId !== fixture.scope.sessionId) {
        throw new CommandTranscriptDestinationChangedError();
      }
    });
    const persistUserTurnTranscript = vi.fn(() => persistedCommandInput(fixture, "/think ultra"));
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistUserTurnTranscript,
      {
        retainDeferredCommandPersistence: work.retain,
        assertDeferredCommandDestination,
        requesterConnId: "requester",
      },
    );
    work.release();
    expect(admissionReleased).toBe(false);
    await expectTranscriptUntouchedWhileActive(fixture, before);
    await upsertSessionEntry({
      agentId: fixture.scope.agentId,
      storePath: fixture.scope.storePath,
      sessionKey: fixture.scope.sessionKey,
      entry: { sessionId: reboundSessionId, updatedAt: Date.now() + 1 },
    });
    activeRun.complete();
    await vi.waitFor(() => expect(admissionReleased).toBe(true), { timeout: 15_000 });
    expect(persistUserTurnTranscript).toHaveBeenCalledTimes(1);
    expect(assertDeferredCommandDestination).toHaveBeenCalled();
    expect(await readMessages(fixture)).toEqual(before);
    expect(await readMessages(fixture, reboundSessionId)).toEqual([]);
    expect(debug).toHaveBeenCalledWith(
      `deferred command transcript not recorded (destination changed) for session ${fixture.scope.sessionKey}`,
    );
    expect(fixture.context.broadcastToConnIds).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({
        data: {
          phase: "command_history_not_saved",
          message: "Command history was not saved because the session changed.",
        },
      }),
      new Set(["requester"]),
      { sessionKeys: [fixture.scope.sessionKey] },
    );
  });
});

it("keeps the acknowledgement when a compaction leaves the destination current", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    const persistUserTurnTranscript = vi.fn(() => persistedCommandInput(fixture, "/think ultra"));
    const assertDeferredCommandDestination = vi.fn(() => {
      const current = loadSessionEntryReadOnly({
        agentId: fixture.scope.agentId,
        storePath: fixture.scope.storePath,
        sessionKey: fixture.scope.sessionKey,
      });
      if (current?.sessionId !== fixture.scope.sessionId) {
        throw new Error("Committed chat input session changed");
      }
    });
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistUserTurnTranscript,
      { assertDeferredCommandDestination },
    );
    await expectTranscriptUntouchedWhileActive(fixture, before);
    await upsertSessionEntry({
      agentId: fixture.scope.agentId,
      storePath: fixture.scope.storePath,
      sessionKey: fixture.scope.sessionKey,
      entry: {
        sessionId: fixture.scope.sessionId,
        lifecycleRevision: "compacted-revision",
        updatedAt: Date.now() + 1,
      },
    });
    activeRun.complete();
    await expectExchangeAfterSettle(fixture, before, persistUserTurnTranscript, (ack) => {
      expect(ack.content).toEqual([{ type: "text", text: "Thinking level set to ultra." }]);
    });
    expect(assertDeferredCommandDestination).toHaveBeenCalled();
  });
});

it("keeps the deferred acknowledgement across an admitted compaction successor", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    const successorSessionId = "compacted-successor-session";
    const recorder = createUserTurnTranscriptRecorder({
      input: {
        text: "/think ultra",
        timestamp: Date.now(),
        idempotencyKey: "compaction-successor-command-input",
      },
      target: {
        agentId: fixture.scope.agentId,
        sessionId: fixture.scope.sessionId,
        sessionKey: fixture.scope.sessionKey,
        storePath: fixture.scope.storePath,
        config: fixture.context.getRuntimeConfig(),
      },
    });
    const resolveDeferredCommandInputSessionId = vi.fn(async () => successorSessionId);
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      (options) => recorder.persistFallback(options),
      { resolveDeferredCommandInputSessionId },
    );
    await expectTranscriptUntouchedWhileActive(fixture, before);
    await upsertSessionEntry({
      agentId: fixture.scope.agentId,
      storePath: fixture.scope.storePath,
      sessionKey: fixture.scope.sessionKey,
      entry: { sessionId: successorSessionId, updatedAt: Date.now() + 1 },
    });
    activeRun.complete();
    await vi.waitFor(
      async () => {
        const successorMessages = await readMessages(fixture, successorSessionId);
        expect(successorMessages.length).toBe(2);
        expect(successorMessages[0]).toMatchObject({ role: "user", content: "/think ultra" });
        expect(successorMessages[1]).toMatchObject({
          role: "assistant",
          model: "gateway-injected",
          content: [{ type: "text", text: "Thinking level set to ultra." }],
        });
      },
      { timeout: 20_000 },
    );
    expect(await readMessages(fixture)).toEqual(before);
    expect(resolveDeferredCommandInputSessionId).toHaveBeenCalled();
  });
});

it("settles deferred command exchanges on one turn in transcript order", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    const persistCommand = (commandText: string) =>
      vi.fn(async () => {
        await appendTranscriptMessage(
          {
            agentId: fixture.scope.agentId,
            sessionKey: fixture.scope.sessionKey,
            sessionId: fixture.scope.sessionId,
            storePath: fixture.scope.storePath,
          },
          { message: { role: "user", content: commandText, timestamp: Date.now() } },
        );
        return persistedCommandInput(fixture, commandText);
      });
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistCommand("/think ultra"),
      { clientRunId: "ordered-command-a" },
    );
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Reasoning effort set to off." }, { commandReply: true }),
      "/reasoning off",
      persistCommand("/reasoning off"),
      { clientRunId: "ordered-command-b" },
    );
    await expectTranscriptUntouchedWhileActive(fixture, before);
    activeRun.complete();
    await vi.waitFor(
      async () => {
        const messages = await readMessages(fixture);
        expect(messages.length).toBe(before.length + 4);
        expect(messages.slice(-4)).toMatchObject([
          { role: "user", content: "/think ultra" },
          { role: "assistant", model: "gateway-injected" },
          { role: "user", content: "/reasoning off" },
          { role: "assistant", model: "gateway-injected" },
        ]);
      },
      { timeout: 20_000 },
    );
  });
});

it("keeps an inline command behind a deferred exchange that is still settling", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    let releaseFirstPersist: () => void = () => {};
    const firstPersistGate = new Promise<void>((resolve) => {
      releaseFirstPersist = resolve;
    });
    const persistCommand = (commandText: string, gate?: Promise<void>) =>
      vi.fn(async () => {
        if (gate) {
          await gate;
        }
        await appendTranscriptMessage(
          {
            agentId: fixture.scope.agentId,
            sessionKey: fixture.scope.sessionKey,
            sessionId: fixture.scope.sessionId,
            storePath: fixture.scope.storePath,
          },
          { message: { role: "user", content: commandText, timestamp: Date.now() } },
        );
        return persistedCommandInput(fixture, commandText);
      });
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistCommand("/think ultra", firstPersistGate),
      { clientRunId: "settling-command-a" },
    );
    // The turn ends before the first exchange's input write; the second command now finalizes
    // with no active turn while the first deferred write is still settling.
    activeRun.complete();
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Reasoning effort set to off." }, { commandReply: true }),
      "/reasoning off",
      persistCommand("/reasoning off"),
      { clientRunId: "settling-command-b" },
    );
    releaseFirstPersist();
    await vi.waitFor(
      async () => {
        const messages = await readMessages(fixture);
        expect(messages.length).toBe(before.length + 4);
        expect(messages.slice(-4)).toMatchObject([
          { role: "user", content: "/think ultra" },
          { role: "assistant", model: "gateway-injected" },
          { role: "user", content: "/reasoning off" },
          { role: "assistant", model: "gateway-injected" },
        ]);
      },
      { timeout: 20_000 },
    );
  });
});
