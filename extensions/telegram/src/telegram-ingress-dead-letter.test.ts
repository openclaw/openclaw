import { INGRESS_SESSION_RESTART_REQUIRED_REASON } from "openclaw/plugin-sdk/channel-outbound";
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
afterEach(() => closeOpenClawStateDatabaseForTest());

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
const restart = { reason: INGRESS_SESSION_RESTART_REQUIRED_REASON };

function setup() {
  const sendMessage = vi.fn(async () => ({}));
  const onLog = vi.fn();
  const notice = createTelegramDeadLetterNotice({
    api: { sendMessage },
    accountId: "default",
    getConfig: () => cfg,
    onLog,
  });
  return { notice, sendMessage, onLog, signal: new AbortController().signal };
}

it("tells an authorized sender once per chat that the Gateway needs a restart", async () => {
  const { notice, sendMessage, signal } = setup();
  await notice(tap(OWNER_ID), restart, signal);
  await notice(dm(OWNER_ID), restart, signal);
  expect(sendMessage.mock.calls).toEqual([
    [OWNER_ID, expect.stringMatching(/Gateway restarts.*send your message again/), undefined],
  ]);
});

it("stays silent for other dead-letter reasons and for senders who cannot act on it", async () => {
  const { notice, sendMessage, onLog, signal } = setup();
  await notice(dm(OWNER_ID), { reason: "retry-limit-exceeded" }, signal);
  await notice(dm(STRANGER_ID), restart, signal);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(onLog).toHaveBeenCalledWith(expect.stringContaining("not command-authorized"));
});
