import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionStopOutcome } from "../../sessions/session-controller.stop.js";
import { resetSessionControllerStateForTest } from "../../sessions/session-lifecycle-admission.test-support.js";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import { formatAbortReplyText, resolveAbortReplyOutcome } from "./abort.js";
import { handleStopCommand } from "./commands-session-abort.js";
import type { HandleCommandsParams } from "./commands-types.js";
import { parseInlineSessionDirectives } from "./directive-handling.parse.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

const stopChildren = vi.hoisted(() => vi.fn());

// The sub-agent registry reports its own result; the Stop kernel and the reply stay real.
vi.mock(import("./abort-operation.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  stopSubagentsForRequester: stopChildren,
}));

const dirs = createSuiteTempRootTracker({ prefix: "openclaw-stop-reply-" });
const sessionKey = "agent:main:slack:group:g12345678";

beforeAll(() => dirs.setup());
afterAll(() => dirs.cleanup());
afterEach(() => {
  resetSessionControllerStateForTest();
  clearRuntimeConfigSnapshot();
});

async function idleStopParams(): Promise<HandleCommandsParams> {
  const root = await dirs.make("case");
  const storePath = path.join(root, "sessions.json");
  const cfg = { session: { store: storePath }, commands: { allowFrom: { "*": ["*"] } } };
  setRuntimeConfigSnapshot(cfg);
  const entry = { sessionId: "session-a", updatedAt: Date.now() };
  await replaceSessionEntry({ storePath, sessionKey }, entry);
  const ctx = buildTestCtx({
    Body: "/stop",
    CommandBody: "/stop",
    RawBody: "/stop",
    Provider: "slack",
    Surface: "slack",
    From: "slack:U12345678",
    To: "slack:G12345678",
    SenderId: "U12345678",
    CommandSource: "native",
    CommandAuthorized: true,
    SessionKey: "slack:slash:U12345678",
    CommandTargetSessionKey: sessionKey,
  });
  return {
    cfg,
    ctx,
    command: {
      commandBodyNormalized: "/stop",
      rawBodyNormalized: "/stop",
      isAuthorizedSender: true,
      senderIsOwner: true,
      senderId: "U12345678",
      channel: "slack",
      surface: "slack",
      ownerList: [],
    },
    agentId: "main",
    directives: parseInlineSessionDirectives(""),
    elevated: { enabled: false, allowed: false, failures: [] },
    sessionKey: ctx.SessionKey ?? "",
    runtimePolicySessionKey: ctx.SessionKey ?? "",
    sessionStore: { [sessionKey]: entry },
    storePath,
    workspaceDir: root,
    defaultGroupActivation: () => "always",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolvedBlockStreamingBreak: "text_end",
    resolveDefaultThinkingLevel: async () => undefined,
    provider: "openai",
    model: "gpt-test",
    contextTokens: 1000,
    isGroup: true,
    opts: {
      isCommandTargetCurrent: () =>
        loadSessionEntry({ storePath, sessionKey })?.sessionId === entry.sessionId,
    },
  };
}

it("/stop with no turn but a finished sub-agent's command running says it stopped work", async () => {
  stopChildren.mockImplementation(async (params) => {
    await params.beforeKill?.(() => {});
    return { stopped: 0, failed: 0, execAborted: true };
  });
  expect(await handleStopCommand(await idleStopParams(), true)).toMatchObject({
    shouldContinue: false,
    reply: { text: "⚙️ Agent was aborted." },
  });
});

// A real dispatch reserves the /stop message's own reply-source input before the fast Stop.
it("idle /stop twice says nothing was running, not its own message as queued", async () => {
  stopChildren.mockImplementation(async (params) => {
    await params.beforeKill?.(() => {});
    return { stopped: 0, failed: 0 };
  });
  const base = await idleStopParams();
  // A chat /stop: the message's own session is the Stop's target.
  const ctx = buildTestCtx({
    Body: "/stop",
    CommandBody: "/stop",
    RawBody: "/stop",
    Provider: "slack",
    Surface: "slack",
    From: "slack:U12345678",
    To: "slack:G12345678",
    SenderId: "U12345678",
    CommandAuthorized: true,
    SessionKey: sessionKey,
  });
  for (const _ of [1, 2]) {
    const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
    const sendFinalReply = vi.spyOn(dispatcher, "sendFinalReply");
    await dispatchReplyFromConfig({ ctx, cfg: base.cfg, dispatcher, replyOptions: base.opts });
    expect(sendFinalReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: "⚙️ Nothing was running." }),
    );
  }
});

// A channel that dropped the sender's batched messages for this Stop reports the count on the
// Stop's context; without the field, the reply is unchanged (the test above).
it("idle /stop counts the batched messages its channel dropped", async () => {
  stopChildren.mockImplementation(async (params) => {
    await params.beforeKill?.(() => {});
    return { stopped: 0, failed: 0 };
  });
  const base = await idleStopParams();
  const ctx = buildTestCtx({
    Body: "/stop",
    CommandBody: "/stop",
    RawBody: "/stop",
    Provider: "slack",
    Surface: "slack",
    From: "slack:U12345678",
    To: "slack:G12345678",
    SenderId: "U12345678",
    CommandAuthorized: true,
    SessionKey: sessionKey,
    CommandCancelledQueuedCount: 1,
  });
  const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
  const sendFinalReply = vi.spyOn(dispatcher, "sendFinalReply");
  await dispatchReplyFromConfig({ ctx, cfg: base.cfg, dispatcher, replyOptions: base.opts });
  expect(sendFinalReply).toHaveBeenCalledWith(
    expect.objectContaining({ text: "⚙️ Cancelled 1 queued message." }),
  );
});

const idle: SessionStopOutcome = {
  aborted: false,
  alreadyFinalizing: false,
  queuedCancelled: 0,
  activeCancelled: 0,
  childrenStopped: 0,
  childFailures: 0,
  childCommandsCancelled: false,
  settled: Promise.resolve(),
  failures: [],
};

// Every Stop path (fast, /stop command, ACP cancel) replies through this one reading.
it.each([
  { row: "turn active", outcome: { aborted: true }, text: "⚙️ Agent was aborted." },
  {
    row: "no turn, a child's command cancelled",
    outcome: { childCommandsCancelled: true },
    text: "⚙️ Agent was aborted.",
  },
  {
    row: "finalizing with aborted work",
    outcome: { aborted: true, alreadyFinalizing: true },
    text: "⚙️ Agent was aborted.",
  },
  {
    row: "finalizing without aborted work",
    outcome: { alreadyFinalizing: true, queuedCancelled: 1 },
    text: "Agent reply is already finalizing and can no longer be aborted. Cancelled 1 queued message.",
  },
  {
    row: "queued input withdrawn",
    outcome: { queuedCancelled: 2 },
    text: "⚙️ Cancelled 2 queued messages.",
  },
  {
    row: "incomplete cancel",
    outcome: { aborted: true, childrenStopped: 1, childFailures: 1 },
    text: "⚙️ Agent was aborted. Stopped 1 sub-agent. Cancellation was incomplete for 1 sub-agent. Retry /stop.",
  },
  { row: "nothing", outcome: {}, text: "⚙️ Nothing was running." },
])("a Stop reply names what it stopped: $row", ({ outcome, text }) => {
  expect(formatAbortReplyText(resolveAbortReplyOutcome({ ...idle, ...outcome }))).toBe(text);
});

// The channel-dropped count is plugin input: anything but a positive whole number is no count.
it.each([
  { dropped: 1, text: "⚙️ Cancelled 1 queued message." },
  { dropped: -1, text: "⚙️ Nothing was running." },
  { dropped: Number.NaN, text: "⚙️ Nothing was running." },
  { dropped: 1.5, text: "⚙️ Nothing was running." },
])("a channel-dropped count of $dropped gives: $text", ({ dropped, text }) => {
  expect(formatAbortReplyText(resolveAbortReplyOutcome(idle, dropped))).toBe(text);
});
