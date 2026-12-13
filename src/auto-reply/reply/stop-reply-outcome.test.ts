import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionStopOutcome } from "../../sessions/session-controller.stop.js";
import { resetSessionControllerStateForTest } from "../../sessions/session-lifecycle-admission.test-support.js";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import { formatAbortReplyText, resolveAbortReplyOutcome } from "./abort.js";
import { handleStopCommand } from "./commands-session-abort.js";
import { buildSessionCommandTestParams } from "./commands-session-params.test-support.js";
import type { HandleCommandsParams } from "./commands-types.js";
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

const stopMessage = {
  Body: "/stop",
  CommandBody: "/stop",
  RawBody: "/stop",
  Provider: "slack",
  Surface: "slack",
  From: "slack:U12345678",
  To: "slack:G12345678",
  SenderId: "U12345678",
  CommandAuthorized: true,
} as const;

async function idleStopParams(): Promise<HandleCommandsParams> {
  const root = await dirs.make("case");
  const storePath = path.join(root, "sessions.json");
  const cfg = { session: { store: storePath }, commands: { allowFrom: { "*": ["*"] } } };
  setRuntimeConfigSnapshot(cfg);
  const entry = { sessionId: "session-a", updatedAt: Date.now() };
  await replaceSessionEntry({ storePath, sessionKey }, entry);
  const ctx = buildTestCtx({
    ...stopMessage,
    CommandSource: "native",
    SessionKey: "slack:slash:U12345678",
    CommandTargetSessionKey: sessionKey,
  });
  return buildSessionCommandTestParams(
    {
      commandBodyNormalized: "/stop",
      rawBodyNormalized: "/stop",
      isAuthorizedSender: true,
      senderIsOwner: true,
      senderId: "U12345678",
      channel: "slack",
      surface: "slack",
      ownerList: [],
    },
    {
      cfg,
      ctx,
      elevated: { enabled: false, allowed: false, failures: [] },
      sessionKey: ctx.SessionKey ?? "",
      sessionStore: { [sessionKey]: entry },
      storePath,
      workspaceDir: root,
      defaultGroupActivation: () => "always",
      resolvedBlockStreamingBreak: "text_end",
      model: "gpt-test",
      contextTokens: 1000,
      isGroup: true,
      opts: {
        isCommandTargetCurrent: () =>
          loadSessionEntry({ storePath, sessionKey })?.sessionId === entry.sessionId,
      },
    },
  );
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

it.each([
  { dropped: {}, repeats: 2, text: "⚙️ Nothing was running." },
  {
    dropped: { CommandCancelledQueuedCount: 1 },
    repeats: 1,
    text: "⚙️ Cancelled 1 queued message.",
  },
])(
  "idle chat /stop dispatched $repeats time(s) reports $text",
  async ({ dropped, repeats, text }) => {
    stopChildren.mockImplementation(async (params) => {
      await params.beforeKill?.(() => {});
      return { stopped: 0, failed: 0 };
    });
    const { cfg, opts } = await idleStopParams();
    const ctx = buildTestCtx({ ...stopMessage, SessionKey: sessionKey, ...dropped });
    for (let attempt = 0; attempt < repeats; attempt++) {
      const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
      const sendFinalReply = vi.spyOn(dispatcher, "sendFinalReply");
      await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyOptions: opts });
      expect(sendFinalReply).toHaveBeenCalledWith(expect.objectContaining({ text }));
    }
  },
);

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
