import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { runWithSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { findTalkConsultReply } from "../gateway/talk/client-transcript.js";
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
  const appendConsultReply = (text = CONSULT_REPLY, runId?: string) =>
    runWithSessionTranscriptReadFence({ ...anchor, logicalTurnId: label, role: "user" }, () =>
      SessionManager.openBounded(scope, { cwd: dir, maxBytes: 8192, maxEvents: 16 }).appendMessage(
        Object.assign(
          makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp: 5 }),
          runId ? { __openclaw: { runId } } : {},
        ),
      ),
    );
  return { appendConsultReply, scope, sessionKey, storePath };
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
    line: { role: "user" | "assistant"; text: string; consultDelivery?: { runId?: string } },
    agentStore = false,
    consultReply: string | null = reply,
    findConsultReply: typeof findTalkConsultReply = findTalkConsultReply,
    retryLookup?: typeof findTalkConsultReply,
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
    const target = {
      agentId,
      sessionKey,
      sessionTarget: { sessionKey, storePath },
      voiceSessionId,
    };
    const result = await appendClientVoiceTranscript({
      ...target,
      ...line,
      entryId: "1",
      findConsultReply,
    });
    const replay = retryLookup
      ? await appendClientVoiceTranscript({
          ...target,
          ...line,
          entryId: "1",
          findConsultReply: retryLookup,
        })
      : undefined;
    release();
    await closeClientVoiceSession({ ...target, config });
    return { replyId, result, replay, messages: readMessageTexts(scope) };
  }

  it.each([
    ["a delegation delivery in a separate", { runId }, false],
    ["a delegation delivery in the agent", { runId }, true],
  ] as const)(
    "keeps the consult reply once for %s store and reports the spoken copy as a duplicate",
    async (label, consultDelivery, agentStore) => {
      const { replyId, result, messages } = await speakAfterConsultReply(
        `voice-consult-${label.replaceAll(" ", "-")}`,
        { role: "assistant", text: spoken, consultDelivery },
        agentStore,
      );

      expect(result).toEqual({ duplicateOf: replyId });
      expect(messages).toEqual(["earlier question", QUESTION, reply]);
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
