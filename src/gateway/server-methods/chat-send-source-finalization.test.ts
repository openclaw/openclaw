// Regression for openclaw#215116: a length-stopped turn must still surface the
// runner's host truncation notice in the settled WebChat final frame.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../../test/helpers/temp-dir.js";
import { TRUNCATED_REPLY_NOTICE_TEXT } from "../../agents/embedded-agent-runner/run/incomplete-turn-resolution.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { createSqliteTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { createGatewayRequestContext } from "../server-request-context.js";
import { makeContextParams } from "../server-request-context.test-support.js";
import type { DeliveredChatSendReply } from "./chat-send-command-replies.js";
import { finalizeChatSendSourceReplies } from "./chat-send-source-finalization.js";

const tempDirs: string[] = [];
const sessionKey = "agent:main:main";

afterEach(async () => {
  clearRuntimeConfigSnapshot();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  cleanupTempDirs(tempDirs);
  vi.restoreAllMocks();
});

async function createFixture() {
  const dir = makeTempDir(tempDirs, "openclaw-chat-source-finalization-");
  const target = createSqliteTranscriptTarget({
    dir,
    sessionId: "finalization-session",
    sessionKey,
  });
  const cfg = { session: { store: target.storePath } };
  setRuntimeConfigSnapshot(cfg);
  await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
  const context = createGatewayRequestContext(makeContextParams());
  const finalize = (
    deliveredReplies: DeliveredChatSendReply[],
    hasReturnedAgentErrorPayloads = false,
  ) =>
    finalizeChatSendSourceReplies({
      accountId: undefined,
      context,
      terminalEntry: undefined,
      emitFirstAssistantServerTiming: () => {},
      session: {
        agentId: "main",
        backingSessionId: target.sessionId,
        cfg,
        clientRunId: "finalization-run",
        sessionKey,
        sessionLoadOptions: { agentId: "main" },
        storePath: target.storePath,
      },
      deliveredReplies,
      hasReturnedAgentErrorPayloads,
    });
  const finalFrames = () =>
    vi
      .mocked(context.broadcast)
      .mock.calls.filter(
        ([event, payload]) =>
          event === "chat" && (payload as { state?: string } | undefined)?.state === "final",
      )
      .map(([, payload]) => payload as { message?: { text?: string } });
  return { finalize, finalFrames };
}

const truncationNoticeEntry: DeliveredChatSendReply = {
  input: {
    kind: "raw",
    payload: setReplyPayloadMetadata({ text: TRUNCATED_REPLY_NOTICE_TEXT }, { hostNotice: true }),
  },
  kind: "final",
};

describe("chat.send settled source reply finalization", () => {
  it("delivers the host truncation notice when a length-stopped turn settles", async () => {
    const { finalize, finalFrames } = await createFixture();
    await finalize([truncationNoticeEntry]);
    const frames = finalFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.message?.text).toEqual(expect.stringContaining(TRUNCATED_REPLY_NOTICE_TEXT));
  });

  it("still suppresses the notice when the agent returned error payloads", async () => {
    const { finalize, finalFrames } = await createFixture();
    await finalize([truncationNoticeEntry], true);
    expect(finalFrames()).toHaveLength(0);
  });

  it("does not project plain model text without delivery authority", async () => {
    const { finalize, finalFrames } = await createFixture();
    await finalize([{ input: { kind: "raw", payload: { text: "model answer" } }, kind: "final" }]);
    expect(finalFrames()).toHaveLength(0);
  });
});
