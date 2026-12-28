import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { closeOpenClawStateDatabaseForTest } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTelegramRuntime } from "./runtime.js";
import { createTelegramDeadLetterNotice } from "./telegram-ingress-dead-letter.js";

const OWNER_ID = 111;
const OTHER_ID = 222;
const STRANGER_ID = 999;
const cfg: OpenClawConfig = {
  channels: {
    telegram: { dmPolicy: "allowlist", allowFrom: [String(OWNER_ID), String(OTHER_ID)] },
  },
};

beforeEach(() => setTelegramRuntime(createPluginRuntimeMock()));
afterEach(() => {
  vi.restoreAllMocks();
  closeOpenClawStateDatabaseForTest();
});

const dm = (senderId: number) => ({
  update_id: 7,
  message: {
    message_id: 70,
    date: 1_754_000_000,
    chat: { id: senderId, type: "private" },
    from: { id: senderId, is_bot: false, first_name: "QA" },
    text: "hello",
  },
});
const tap = (senderId: number) => ({
  update_id: 8,
  callback_query: {
    id: "cb-1",
    from: { id: senderId, is_bot: false, first_name: "QA" },
    data: "approval",
    message: dm(senderId).message,
  },
});
const restart = { reason: "session-restart-required" };

function setup(accountId: string, config: OpenClawConfig = cfg, abortSignal?: AbortSignal) {
  const sendMessage = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({}));
  const onLog = vi.fn();
  const create = () =>
    createTelegramDeadLetterNotice({
      api: { getChat: async () => ({}), sendMessage },
      accountId,
      getConfig: () => config,
      onLog,
      ...(abortSignal ? { abortSignal } : {}),
    });
  const waitForNotices = (...chatIds: number[]) =>
    vi.waitFor(() => expect(sendMessage.mock.calls.map(([chatId]) => chatId)).toEqual(chatIds));
  return { notice: create(), create, sendMessage, onLog, waitForNotices };
}

it("tells an authorized sender once per chat that the Gateway needs a restart", async () => {
  const { notice, sendMessage, waitForNotices } = setup("once-per-chat");
  notice(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID);
  notice(dm(OWNER_ID), restart);
  notice(dm(OTHER_ID), restart);
  await waitForNotices(OWNER_ID, OTHER_ID);
  expect(sendMessage.mock.calls[0]).toEqual([
    OWNER_ID,
    expect.stringMatching(/Gateway restarts.*send your message again/),
    undefined,
    expect.any(AbortSignal),
  ]);
});

it("stays silent for other dead-letter reasons and for senders who cannot act on it", async () => {
  const { notice, sendMessage, onLog } = setup("silent");
  notice(dm(OWNER_ID), { reason: "retry-limit-exceeded" });
  notice(dm(STRANGER_ID), restart);
  await vi.waitFor(() =>
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining("not command-authorized")),
  );
  expect(sendMessage).not.toHaveBeenCalled();
});

it("keeps one notice per chat across ingress monitor replacements and concurrent lanes", async () => {
  const { create, waitForNotices } = setup("replaced-monitor");
  create()(tap(OWNER_ID), restart);
  create()(dm(OWNER_ID), restart);
  await waitForNotices(OWNER_ID);
  create()(tap(OWNER_ID), restart);
  create()(tap(OTHER_ID), restart);
  await waitForNotices(OWNER_ID, OTHER_ID);
});

it("tells a chat again after the Gateway restarts in the same process", async () => {
  const { create, waitForNotices } = setup("in-process-restart");
  create()(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID);
  // SAFETY: Gateway close runs the resets that global singletons register under this key.
  const resets = Reflect.get(
    globalThis,
    Symbol.for("openclaw.globalSingletonLifecycleResets"),
  ) as Map<symbol, { lifecycle: string; reset: () => void | Promise<void> }>;
  const notices = resets.get(Symbol.for("openclaw.telegram.restart-notices"));
  expect(notices?.lifecycle).toBe("close-and-restart");
  await notices?.reset();

  create()(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID, OWNER_ID);
});

it("lets the next refusal notify the chat when a queued notice misses its deadline", async () => {
  const { notice, sendMessage, onLog, waitForNotices } = setup("missed-deadline");
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  sendMessage.mockImplementationOnce(() => new Promise(() => {}));
  notice(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID);
  notice(tap(OWNER_ID), restart);
  notice(tap(OTHER_ID), restart);
  await waitForNotices(OWNER_ID, OTHER_ID);

  deadline.abort();
  await vi.waitFor(() =>
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining("notice failed for chat 111")),
  );
  notice(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID, OTHER_ID, OWNER_ID);
});

it("cancels a pending notice when the ingress monitor stops", async () => {
  const stop = new AbortController();
  const { notice, sendMessage, onLog, waitForNotices } = setup("stopped-monitor", cfg, stop.signal);
  sendMessage.mockImplementationOnce(() => new Promise(() => {}));
  notice(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID);
  expect(sendMessage.mock.calls[0]?.[3]).toHaveProperty("aborted", false);

  stop.abort();
  expect(sendMessage.mock.calls[0]?.[3]).toHaveProperty("aborted", true);
  await vi.waitFor(() =>
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining("notice failed for chat 111")),
  );
});

it("follows reply visibility for ordinary messages but still answers a button tap", async () => {
  const { notice, sendMessage, onLog, waitForNotices } = setup("message-tool-only", {
    ...cfg,
    messages: { visibleReplies: "message_tool" },
  });
  notice(dm(OWNER_ID), restart);
  await vi.waitFor(() =>
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining("message-tool only")),
  );
  expect(sendMessage).not.toHaveBeenCalled();
  notice(tap(OWNER_ID), restart);
  await waitForNotices(OWNER_ID);
});

it("keeps an explicit command's notice visible when replies are message-tool only", async () => {
  const { notice, waitForNotices } = setup("message-tool-command", {
    ...cfg,
    messages: { visibleReplies: "message_tool" },
  });
  const command = dm(OWNER_ID);
  command.message.text = "/status";
  notice(command, restart);
  await waitForNotices(OWNER_ID);
});
