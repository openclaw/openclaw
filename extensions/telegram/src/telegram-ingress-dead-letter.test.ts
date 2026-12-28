import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { closeOpenClawStateDatabaseForTest } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTelegramRuntime } from "./runtime.js";
import { createTelegramDeadLetterNotice } from "./telegram-ingress-dead-letter.js";

const OWNER_ID = 111;
const STRANGER_ID = 999;
const cfg: OpenClawConfig = {
  channels: { telegram: { dmPolicy: "allowlist", allowFrom: [String(OWNER_ID)] } },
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
      api: { sendMessage },
      accountId,
      getConfig: () => config,
      onLog,
      ...(abortSignal ? { abortSignal } : {}),
    });
  return { notice: create(), create, sendMessage, onLog, signal: new AbortController().signal };
}

it("tells an authorized sender once per chat that the Gateway needs a restart", async () => {
  const { notice, sendMessage, signal } = setup("once-per-chat");
  await notice(tap(OWNER_ID), restart, signal);
  await notice(dm(OWNER_ID), restart, signal);
  expect(sendMessage.mock.calls).toEqual([
    [
      OWNER_ID,
      expect.stringMatching(/Gateway restarts.*send your message again/),
      undefined,
      expect.any(AbortSignal),
    ],
  ]);
});

it("stays silent for other dead-letter reasons and for senders who cannot act on it", async () => {
  const { notice, sendMessage, onLog, signal } = setup("silent");
  await notice(dm(OWNER_ID), { reason: "retry-limit-exceeded" }, signal);
  await notice(dm(STRANGER_ID), restart, signal);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(onLog).toHaveBeenCalledWith(expect.stringContaining("not command-authorized"));
});

it("keeps one notice per chat across ingress monitor replacements and concurrent lanes", async () => {
  const { create, sendMessage, signal } = setup("replaced-monitor");
  await Promise.all([
    create()(tap(OWNER_ID), restart, signal),
    create()(dm(OWNER_ID), restart, signal),
  ]);
  await create()(tap(OWNER_ID), restart, signal);
  expect(sendMessage).toHaveBeenCalledTimes(1);
});

it("tells a chat again after the Gateway restarts in the same process", async () => {
  const { create, sendMessage, signal } = setup("in-process-restart");
  await create()(tap(OWNER_ID), restart, signal);
  // SAFETY: Gateway close runs the resets that global singletons register under this key.
  const resets = Reflect.get(
    globalThis,
    Symbol.for("openclaw.globalSingletonLifecycleResets"),
  ) as Map<symbol, { lifecycle: string; reset: () => void | Promise<void> }>;
  const notices = resets.get(Symbol.for("openclaw.telegram.restart-notices"));
  expect(notices?.lifecycle).toBe("close-and-restart");
  await notices?.reset();

  await create()(tap(OWNER_ID), restart, signal);
  expect(sendMessage).toHaveBeenCalledTimes(2);
});

it("lets the next refusal notify the chat when a queued notice misses its deadline", async () => {
  const { notice, sendMessage, onLog, signal } = setup("missed-deadline");
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  sendMessage.mockImplementationOnce(() => new Promise(() => {}));
  const returned = vi.fn();
  void notice(tap(OWNER_ID), restart, signal).then(returned);
  await vi.waitFor(() => expect(returned).toHaveBeenCalledOnce());
  await notice(tap(OWNER_ID), restart, signal);
  expect(sendMessage).toHaveBeenCalledTimes(1);

  deadline.abort();
  await vi.waitFor(() =>
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining("notice failed for chat 111")),
  );
  await notice(tap(OWNER_ID), restart, signal);
  expect(sendMessage).toHaveBeenCalledTimes(2);
});

it("cancels a pending notice when the ingress monitor stops", async () => {
  const stop = new AbortController();
  const { notice, sendMessage, onLog, signal } = setup("stopped-monitor", cfg, stop.signal);
  sendMessage.mockImplementationOnce(() => new Promise(() => {}));
  const returned = vi.fn();
  void notice(tap(OWNER_ID), restart, signal).then(returned);
  await vi.waitFor(() => expect(returned).toHaveBeenCalledOnce());
  expect(sendMessage.mock.calls[0]?.[3]).toHaveProperty("aborted", false);

  stop.abort();
  expect(sendMessage.mock.calls[0]?.[3]).toHaveProperty("aborted", true);
  await vi.waitFor(() =>
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining("notice failed for chat 111")),
  );
});

it("follows reply visibility for ordinary messages but still answers a button tap", async () => {
  const { notice, sendMessage, onLog, signal } = setup("message-tool-only", {
    ...cfg,
    messages: { visibleReplies: "message_tool" },
  });
  await notice(dm(OWNER_ID), restart, signal);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(onLog).toHaveBeenCalledWith(expect.stringContaining("message-tool only"));
  await notice(tap(OWNER_ID), restart, signal);
  expect(sendMessage).toHaveBeenCalledTimes(1);
});

it("keeps an explicit command's notice visible when replies are message-tool only", async () => {
  const { notice, sendMessage, signal } = setup("message-tool-command", {
    ...cfg,
    messages: { visibleReplies: "message_tool" },
  });
  const command = dm(OWNER_ID);
  command.message.text = "/status";
  await notice(command, restart, signal);
  expect(sendMessage).toHaveBeenCalledTimes(1);
});
