import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { setReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";
import { getMediaDir } from "../../media/store.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { finalizeChatSendDispatchedReplies } from "./chat-send-reply-finalization.js";
import { createChatSendWorkAdmission } from "./chat-send-work-admission.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function readMessages(fixture: Fixture) {
  return (
    await readVisibleSessionTranscriptMessageEntries({
      agentId: fixture.scope.agentId,
      storePath: fixture.scope.storePath,
      sessionKey: fixture.scope.sessionKey,
      sessionId: fixture.scope.sessionId,
    })
  ).map((entry) => entry.message);
}

async function finalizeCommand(
  fixture: Fixture,
  payload: ReplyPayload,
  commandText: string,
  persistUserTurnTranscript: () => Promise<unknown> = async () => undefined,
  overrides: {
    retainDeferredCommandPersistence?: () => () => void;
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
      clientRunId: "mid-turn-command-run",
      sessionKey: fixture.scope.sessionKey,
      sessionLoadOptions: {},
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

/** A deferred write must not touch the transcript until the owning turn settles. */
async function expectTranscriptUntouchedWhileActive(fixture: Fixture, before: unknown[]) {
  await vi.waitFor(async () => expect(await readMessages(fixture)).toEqual(before), {
    timeout: 5_000,
  });
}

// The fixture stubs the Gateway's admitted user-turn persistence; production defers that
// authenticated write through the recorder, so only the acknowledgement lands here.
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
      expect(ack).toMatchObject({ role: "assistant", model: "command" });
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
    const persistUserTurnTranscript = vi.fn(async () => undefined);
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

it("keeps prepared rich content and its TTS marker on the deferred acknowledgement", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const audioPath = writeTtsAudio();
    const before = await readMessages(fixture);
    const persistUserTurnTranscript = vi.fn(async () => undefined);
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
      // A text-only exchange would lose the audio attachment the reply delivered.
      expect(readAssistantDisplayContent(ack).some((block) => block.type !== "text")).toBe(true);
    });
  });
});

it("keeps the admitted user turn alive after command cleanup releases its admission", async () => {
  await withActiveFixture(async (fixture, activeRun) => {
    const before = await readMessages(fixture);
    // Production releases the work admission when the command request returns, while the
    // deferred write is still waiting for the running answer. Keep the same lifetime here:
    // the admitted recorder rejects once its admission has ended.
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
      return { message: {} };
    });
    await finalizeCommand(
      fixture,
      setReplyPayloadMetadata({ text: "Thinking level set to ultra." }, { commandReply: true }),
      "/think ultra",
      persistUserTurnTranscript,
      { retainDeferredCommandPersistence: work.retain },
    );
    // Command dispatch releases its own reference as soon as finalization returns.
    work.release();
    expect(admissionReleased).toBe(false);
    await expectTranscriptUntouchedWhileActive(fixture, before);
    activeRun.complete();
    await vi.waitFor(
      async () => {
        const messages = await readMessages(fixture);
        expect(messages.length).toBe(before.length + 2);
        // The attributed command input commits before the acknowledgement it belongs to.
        expect(messages.at(-2)).toMatchObject({ role: "user", content: "/think ultra" });
        expect(messages.at(-1)).toMatchObject({ role: "assistant", model: "command" });
      },
      { timeout: 15_000 },
    );
    expect(persistUserTurnTranscript).toHaveBeenCalledTimes(1);
    expect(admissionReleased).toBe(true);
  });
});
