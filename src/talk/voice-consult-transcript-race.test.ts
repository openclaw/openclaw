import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { collectTextContentBlocks } from "../agents/content-blocks.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  loadTranscriptEventsSync as loadEvents,
} from "../config/sessions/session-accessor.js";
import { readSessionTranscriptModelContext } from "../config/sessions/session-accessor.sqlite-model-context.js";
import { runWithSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import { readSessionTranscriptReplayGroupsCore } from "../config/sessions/session-transcript-replay.kernel.js";
import { searchSessionTranscripts } from "../config/sessions/session-transcript-search.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { projectChatDisplayMessage } from "../gateway/chat-display-projection.core.js";
import { readSessionMessageByIdAsync } from "../gateway/session-transcript-readers.js";
import { findTalkConsultReply } from "../gateway/talk/client-transcript.js";
import { onInternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { ensureClientVoiceAgentSessionEntry } from "./client-voice-session-write.js";
import {
  appendClientVoiceTranscript,
  appendRelayVoiceTranscript as appendRelay,
  closeClientVoiceSession,
  createOrResumeClientVoiceSession as createVoiceSession,
  registerClientVoiceConsultRun,
} from "./client-voice-session.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
const agentId = "main";
const CONSULT_REPLY = "Two meetings.";
const QUESTION = "Calendar tomorrow?";

type ConsultReply = string | { type: "text"; text: string; openclawFallback?: boolean }[];

function readMessageTexts(scope: Parameters<typeof loadEvents>[0]): string[] {
  return loadEvents(scope).flatMap((event) => {
    const content = (event as { message?: { content?: unknown } } | null)?.message?.content;
    return typeof content === "string" ? [content] : collectTextContentBlocks(content);
  });
}

async function prepareConsultTurn(label: string, agentStore = false) {
  const dir = tempDirs.make(`openclaw-${label}-`);
  setTestEnvValue("OPENCLAW_STATE_DIR", dir);
  const storePath = agentStore
    ? resolveOpenClawAgentSqlitePath({ agentId, env: process.env })
    : path.join(dir, "sessions.sqlite");
  const sessionKey = `agent:${agentId}:${label}`;
  const sessionId = await ensureClientVoiceAgentSessionEntry({ agentId, sessionKey, storePath });
  const scope = { agentId, sessionId, sessionKey, storePath };
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({ role: "user", content: "earlier question", timestamp: 1 });
  const input = { role: "user" as const, content: QUESTION, timestamp: 2 };
  const { anchor } = manager.appendMessageWithTranscriptAnchor(input);
  if (!anchor) {
    throw new Error("missing current-turn anchor");
  }
  const appendConsultReply = (
    reply: ConsultReply = CONSULT_REPLY,
    runId?: string,
    mirror?: { mirrorOrigin: string; runTerminal?: true },
  ) =>
    runWithSessionTranscriptReadFence({ ...anchor, logicalTurnId: label, role: "user" }, () =>
      SessionManager.openBounded(scope, { cwd: dir, maxBytes: 8192, maxEvents: 16 }).appendMessage(
        Object.assign(
          makeAgentAssistantMessage({
            content: typeof reply === "string" ? [{ type: "text", text: reply }] : reply,
            timestamp: 5,
          }),
          runId ? { __openclaw: { runId, ...mirror } } : {},
        ),
      ),
    );
  return { appendConsultReply, scope, sessionKey, storePath, stateDir: dir };
}

afterEach(async () => {
  for (const stateDir of tempDirs.dirs) {
    await cleanupSessionStateForTest({ stateDir });
  }
  envSnapshot.restore();
});

it("keeps the voice transcript from failing an in-flight agent consult", async () => {
  const { appendConsultReply, scope, sessionKey, storePath } =
    await prepareConsultTurn("voice-consult-relay");
  const voiceSessionId = await createVoiceSession({
    agentId,
    sessionKey,
    origin: "relay",
    provider: "realtime",
  });
  const target = {
    agentId,
    sessionKey,
    sessionTarget: { sessionKey, storePath },
    voiceSessionId,
  };
  await appendRelay({ ...target, entryId: "utterance-1", role: "user", text: QUESTION });
  await appendRelay({ ...target, entryId: "filler-1", role: "assistant", text: "Checking." });
  expect(() => appendConsultReply()).not.toThrow();
  const messages = readMessageTexts(scope);
  expect(messages).toEqual(["earlier question", QUESTION, QUESTION, "Checking.", CONSULT_REPLY]);
});

it.each([
  ["no-channel", { kind: "realtime_voice" }],
  ["foreign-channel", { kind: "realtime_voice", sourceChannel: "discord" }],
  ["foreign-kind", { kind: "typed_chat", sourceChannel: "talk" }],
] as const)(
  "still rejects a consult reply superseded by a %s user row",
  async (label, provenance) => {
    const { appendConsultReply, scope } = await prepareConsultTurn(`voice-consult-${label}`);
    await appendTranscriptMessage(scope, {
      eventId: `forged:${label}`,
      message: { role: "user", content: [{ type: "text", text: "new" }], timestamp: 3, provenance },
      now: 3,
    });

    expect(() => appendConsultReply()).toThrow("Transcript changed while preparing rewrite");
    expect(readMessageTexts(scope)).not.toContain(CONSULT_REPLY);
  },
);

describe("spoken copy of a consult reply", () => {
  const runId = "talk-realtime-consult-spoken";
  const reply =
    "I found five files: AGENTS.md, BOOTSTRAP.md, IDENTITY.md, SOUL.md, and USER.md. There are also two hidden folders: .git and .openclaw.";
  const spoken =
    "I found five files: AGENTS, BOOTSTRAP, IDENTITY, SOUL, and USER, all Markdown files. There are also two hidden folders: .git and .openclaw.";
  const config = {} as OpenClawConfig;

  beforeEach(() => setRuntimeConfigSnapshot(config));
  afterEach(() => clearRuntimeConfigSnapshot());

  async function speakAfterConsultReply(
    label: string,
    line: {
      role: "user" | "assistant";
      text: string;
      consultDelivery?: { runId?: string; messageId?: string; spokenResponseOrder?: number };
    },
    agentStore = false,
    consultReply: ConsultReply | null = reply,
    findConsultReply: typeof findTalkConsultReply = findTalkConsultReply,
    retryLookup?: typeof findTalkConsultReply,
    followUp?: { text: string; partial?: string },
  ) {
    const { appendConsultReply, scope, sessionKey, storePath } = await prepareConsultTurn(
      label,
      agentStore,
    );
    const voiceSessionId = await createVoiceSession({
      agentId,
      sessionKey,
      origin: "client",
      provider: "realtime",
    });
    const release = await registerClientVoiceConsultRun({
      agentId,
      sessionKey,
      voiceSessionId,
      runId,
    });
    const replyId = consultReply ? appendConsultReply(consultReply, runId) : undefined;
    const transcript =
      line.consultDelivery && replyId
        ? { ...line, consultDelivery: { messageId: replyId, ...line.consultDelivery } }
        : line;
    const target = {
      agentId,
      sessionKey,
      sessionTarget: { sessionKey, storePath },
      voiceSessionId,
    };
    if (followUp?.partial) {
      await appendClientVoiceTranscript({
        ...target,
        ...transcript,
        entryId: "sideband",
        text: followUp.partial,
        providerOwned: true,
        findConsultReply,
      });
    }
    const nextTurn = followUp
      ? SessionManager.open(scope, path.dirname(storePath)).appendMessageWithTranscriptAnchor({
          role: "user",
          content: followUp.text,
          timestamp: 6,
        }).anchor
      : undefined;
    const result = await appendClientVoiceTranscript({
      ...target,
      ...transcript,
      entryId: "1",
      findConsultReply,
    });
    const replay = retryLookup
      ? await appendClientVoiceTranscript({
          ...target,
          ...transcript,
          entryId: "1",
          findConsultReply: retryLookup,
        })
      : undefined;
    release();
    await closeClientVoiceSession({ ...target, config });
    return { scope, nextTurn, replyId, result, replay, messages: readMessageTexts(scope) };
  }

  it.each([false, true])(
    "checks the terminal marker on a mirrored answer (final %s)",
    async (final) => {
      const { appendConsultReply, scope } = await prepareConsultTurn("voice-consult-mirror");
      const messageId = appendConsultReply(reply, runId, {
        mirrorOrigin: "codex-app-server",
        ...(final ? { runTerminal: true } : {}),
      });
      const expected = final ? { id: messageId, text: reply } : undefined;
      await expect(findTalkConsultReply(scope, runId, { text: reply })).resolves.toEqual(expected);
      await expect(findTalkConsultReply(scope, runId, { messageId })).resolves.toEqual(expected);
    },
  );

  it.each([false, true])(
    "rechecks a bound answer after it leaves recent history (agent store: %s)",
    async (agentStore) => {
      const { appendConsultReply, scope } = await prepareConsultTurn(
        "voice-consult-busy",
        agentStore,
      );
      const messageId = appendConsultReply(reply, runId);
      const answer = await findTalkConsultReply(scope, runId, { text: reply });
      expect(answer).toEqual({ id: messageId, text: reply });
      const manager = await SessionManager.openAsync(scope, path.dirname(scope.storePath));
      for (let i = 0; i < 32; i++) {
        await manager.appendMessageAsync({
          role: "user",
          content: `Later message ${i}`,
          timestamp: 10 + i,
        });
      }
      await expect(findTalkConsultReply(scope, runId, { messageId })).resolves.toEqual(answer);
      await expect(
        findTalkConsultReply(scope, "another-run", { messageId }),
      ).resolves.toBeUndefined();
      await manager.appendResetBoundaryAsync("reset");
      await expect(findTalkConsultReply(scope, runId, { messageId })).resolves.toBeUndefined();
    },
  );

  it("matches the full saved answer beyond the Chat preview before binding speech", async () => {
    const { appendConsultReply, scope } = await prepareConsultTurn("voice-consult-long", true);
    const prefix = "News ".repeat(2399);
    const text = prefix + "Paris";
    const messageId = appendConsultReply(text, runId);
    await expect(
      findTalkConsultReply(scope, runId, { text: prefix + "Tokyo" }),
    ).resolves.toBeUndefined();
    const bound = await findTalkConsultReply(scope, runId, { text });
    expect(bound?.id).toBe(messageId);
    expect(bound?.text).toBe(text);
    await expect(findTalkConsultReply(scope, runId, { messageId })).resolves.toEqual(bound);
  });

  it("binds the saved answer before speech, never an earlier update from its run", async () => {
    const { appendConsultReply, scope } = await prepareConsultTurn("voice-consult-answer");
    const messageId = appendConsultReply(reply, runId);
    await expect(
      findTalkConsultReply(scope, runId, { text: "Different answer." }),
    ).resolves.toBeUndefined();
    await expect(findTalkConsultReply(scope, runId, { text: reply })).resolves.toEqual({
      id: messageId,
      text: reply,
    });
  });

  it.each([
    ["a delegation delivery in a separate", { runId }, false],
    ["a delegation delivery in the agent", { runId, spokenResponseOrder: 2 }, true],
  ] as const)(
    "keeps the consult reply once for %s store and reports the spoken copy as a duplicate",
    async (label, consultDelivery, agentStore) => {
      const refreshed: string[] = [];
      onTestFinished(
        onInternalSessionTranscriptUpdate((update) => {
          if (update.singleMessageRewrite && update.messageId) {
            refreshed.push(update.messageId);
          }
        }),
      );
      const { scope, replyId, result, messages } = await speakAfterConsultReply(
        `voice-consult-${label.replaceAll(" ", "-")}`,
        { role: "assistant", text: spoken, consultDelivery },
        agentStore,
      );

      expect(result).toEqual({ duplicateOf: replyId });
      expect(refreshed).toEqual([replyId]);
      expect(messages).toEqual(["earlier question", QUESTION, reply]);
      const { message } = await readSessionMessageByIdAsync(scope, replyId!, {
        currentOnly: true,
        maxBytes: 256 * 1024,
      });
      expect(projectChatDisplayMessage(message)).toMatchObject({
        content: [{ type: "text", text: reply }],
        __openclaw: { id: replyId, runId, spokenResponse: spoken },
      });
      const context = readSessionTranscriptModelContext(scope, undefined, {
        maxBytes: 8192,
        maxEvents: 16,
      });
      const answer = context.events.at(-1);
      expect(answer).toMatchObject({
        type: "message",
        message: { content: [{ type: "text", text: reply }] },
      });
      expect(answer).not.toHaveProperty("message.__openclaw.spokenResponse");
      expect(answer).not.toHaveProperty("message.__openclaw.spokenResponseOrder");
      for (const query of ["all Markdown files", "AGENTS.md"]) {
        const { hits } = await searchSessionTranscripts({
          ...scope,
          query,
          role: "assistant",
          recentWindow: true,
        });
        expect(hits).toMatchObject([
          { messageId: replyId, snippet: expect.stringContaining(query) },
        ]);
      }
    },
  );

  it.each([
    ["an untagged assistant line", { role: "assistant", text: spoken }],
    [
      "a tagged assistant line with no exact run",
      { role: "assistant", text: spoken, consultDelivery: {} },
    ],
    [
      "a line tagged with another run",
      { role: "assistant", text: spoken, consultDelivery: { runId: "other" } },
    ],
    ["a tagged user line", { role: "user", text: reply, consultDelivery: { runId } }],
  ] as const)("saves %s", async (label, line) => {
    const { result, messages } = await speakAfterConsultReply(
      `voice-consult-${label.replaceAll(" ", "-")}`,
      line,
    );

    expect(result).toBeUndefined();
    expect(messages).toEqual(["earlier question", QUESTION, reply, line.text]);
  });

  it.each([false, true])(
    "keeps speech when only hidden fallback text was saved (agent store %s)",
    async (agentStore) => {
      const { result, messages } = await speakAfterConsultReply(
        "voice-consult-hidden",
        { role: "assistant", text: spoken, consultDelivery: { runId } },
        agentStore,
        [{ type: "text", text: "Hidden fallback.", openclawFallback: true }],
      );
      expect(result).toBeUndefined();
      expect(messages).toEqual(["earlier question", QUESTION, "Hidden fallback.", spoken]);
    },
  );

  it.each([
    [
      "runtime context",
      "OpenClaw runtime context:\nprivate current-turn facts\nEnd OpenClaw runtime context.",
    ],
    ["thinking", "<think>plan</think>"],
    ["heartbeat", "HEARTBEAT_OK"],
  ])("keeps speech when Chat hides a %s response", async (_, hidden) => {
    const { result, messages } = await speakAfterConsultReply(
      "voice-consult-nonanswer",
      { role: "assistant", text: spoken, consultDelivery: { runId } },
      false,
      hidden,
    );
    expect(result).toBeUndefined();
    expect(messages.at(-1)).toBe(spoken);
  });

  it("still matches the visible reply beside a hidden fallback block", async () => {
    const { result, replyId, messages } = await speakAfterConsultReply(
      "voice-consult-mixed",
      { role: "assistant", text: spoken, consultDelivery: { runId } },
      false,
      [
        { type: "text", text: "Hidden fallback.", openclawFallback: true },
        { type: "text", text: reply },
      ],
    );
    expect(result).toEqual({ duplicateOf: replyId });
    expect(messages).not.toContain(spoken);
  });

  it("keeps speech when only a progress update from the same run is visible", async () => {
    const { result, messages } = await speakAfterConsultReply(
      "voice-consult-progress",
      { role: "assistant", text: spoken, consultDelivery: { runId, messageId: "missing-answer" } },
      false,
      "I’ll check the headlines.",
    );
    expect(result).toBeUndefined();
    expect(messages.at(-1)).toBe(spoken);
  });

  it("saves the spoken delivery of a consult run that has no reply", async () => {
    const { result, messages } = await speakAfterConsultReply(
      "voice-consult-no-reply",
      { role: "assistant", text: spoken, consultDelivery: { runId } },
      false,
      null,
    );

    expect(result).toBeUndefined();
    expect(messages).toEqual(["earlier question", QUESTION, spoken]);
  });

  it.each([false, true])("preserves the next user turn (partial %s)", async (partial) => {
    const { scope, nextTurn, result, replyId } = await speakAfterConsultReply(
      "voice-consult-overlap",
      { role: "assistant", text: spoken, consultDelivery: { runId, spokenResponseOrder: 2 } },
      true,
      reply,
      findTalkConsultReply,
      undefined,
      { text: "What about tomorrow?", partial: partial ? "I found five files" : undefined },
    );
    expect(result).toEqual({ duplicateOf: replyId });
    if (!nextTurn) {
      throw new Error("missing follow-up anchor");
    }
    runWithSessionTranscriptReadFence(
      { ...nextTurn, logicalTurnId: "follow-up", role: "user" },
      () => {
        const groups = readSessionTranscriptReplayGroupsCore(scope, {
          entryIds: [nextTurn.entryId],
        });
        expect(groups).toMatchObject([
          { entryId: nextTurn.entryId, message: { role: "user", content: "What about tomorrow?" } },
        ]);
      },
    );
  });

  it("reopens an existing Talk session and keeps its standalone speech beside a new readback", async () => {
    const { appendConsultReply, scope, sessionKey, storePath, stateDir } = await prepareConsultTurn(
      "voice-consult-reopen",
      true,
    );
    const voiceSessionId = await createVoiceSession({
      agentId,
      sessionKey,
      origin: "client",
      provider: "realtime",
    });
    const target = {
      agentId,
      sessionKey,
      voiceSessionId,
      sessionTarget: { sessionKey, storePath },
    };
    const release = await registerClientVoiceConsultRun({ ...target, runId });
    release();
    const intro = "Let me check.";
    await appendClientVoiceTranscript({ ...target, entryId: "1", role: "assistant", text: intro });
    const messageId = appendConsultReply(reply, runId);
    await cleanupSessionStateForTest({ stateDir });

    const before = loadEvents(scope);
    expect(readMessageTexts(scope)).toEqual(["earlier question", QUESTION, intro, reply]);
    expect(before.at(-1)).not.toHaveProperty("message.__openclaw.spokenResponse");
    const readback = {
      ...target,
      entryId: "2",
      role: "assistant" as const,
      text: spoken,
      consultDelivery: { runId, messageId },
      findConsultReply: findTalkConsultReply,
    };
    await expect(appendClientVoiceTranscript(readback)).resolves.toEqual({
      duplicateOf: messageId,
    });
    await cleanupSessionStateForTest({ stateDir });
    await expect(appendClientVoiceTranscript(readback)).resolves.toEqual({
      duplicateOf: messageId,
    });
    await closeClientVoiceSession({ ...target, config });
    const after = loadEvents(scope);
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(after.at(-1)).toMatchObject({
      message: { content: [{ type: "text", text: reply }], __openclaw: { spokenResponse: spoken } },
    });
  });

  it("replays a duplicate receipt without looking up the consult again", async () => {
    const lookup = vi.fn(async () => {
      throw new Error("transcript read unavailable");
    });
    const { replyId, result, replay, messages } = await speakAfterConsultReply(
      "voice-consult-duplicate-replay",
      { role: "assistant", text: spoken, consultDelivery: { runId } },
      true,
      reply,
      findTalkConsultReply,
      lookup,
    );
    expect(result).toEqual({ duplicateOf: replyId });
    expect(replay).toEqual(result);
    expect(lookup).not.toHaveBeenCalled();
    expect(messages).toEqual(["earlier question", QUESTION, reply]);
  });

  it.each([false, true])(
    "replays saved speech after a failed lookup when the reply becomes readable (agent store: %s)",
    async (agentStore) => {
      const retryLookup = vi.fn(findTalkConsultReply);
      const { result, replay, messages } = await speakAfterConsultReply(
        "voice-consult-lookup-failure",
        { role: "assistant", text: spoken, consultDelivery: { runId } },
        agentStore,
        reply,
        async () => {
          throw new Error("transcript read unavailable");
        },
        retryLookup,
      );

      expect(result).toBeUndefined();
      expect(replay).toBeUndefined();
      expect(retryLookup).not.toHaveBeenCalled();
      expect(messages).toEqual(["earlier question", QUESTION, reply, spoken]);
    },
  );
});
