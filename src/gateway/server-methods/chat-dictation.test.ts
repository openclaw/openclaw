import { beforeEach, expect, it, vi } from "vitest";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { dispatchInboundMessageMock, installGatewayTestHooks, testState } from "../test-helpers.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatRpc } from "./chat-rpc-fixture.test-support.js";
import {
  setClientProfile,
  useBrowserFollowupFixture,
} from "./chat-send-pending-inputs.test-support.js";

const audio = vi.hoisted(() => ({
  support: vi.fn(async (): Promise<false | { maxRequestBytes?: number }> => ({})),
  dispatch: vi.fn(
    async (_input: unknown, run: (state: { confirmed: boolean }) => Promise<unknown>) =>
      run({ confirmed: true }),
  ),
  receipt: vi.fn(async () => {}),
}));
vi.mock("../../agents/dictation-audio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/dictation-audio.js")>()),
  supportsDictationAudio: audio.support,
  withDictationAudio: audio.dispatch,
}));
vi.mock("../dictation-receipt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dictation-receipt.js")>()),
  confirmDictationReceipt: audio.receipt,
}));
installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();
beforeEach(() => {
  audio.support.mockClear();
  audio.dispatch.mockClear();
  audio.receipt.mockClear();
});
const wavBase64 = Buffer.from(
  "524946462800000057415645666d74201000000001000100401f0000803e000002001000646174610400000001000200",
  "hex",
).toString("base64");
async function browser(options: Parameters<typeof createFixture>[0]) {
  const profile = ensureProfileForEmail("dictation-owner@example.test");
  const fixture = await createFixture({
    ...options,
    createdActor: { type: "human", source: "profile", id: profile.id },
  });
  setClientProfile(fixture.client, profile);
  fixture.client.internal = { authenticatedControlUi: true, authenticatedOperator: true };
  fixture.client.connect.client.id = "openclaw-control-ui";
  const context = await createHistoryReadContext(fixture.context);
  const rpc = (method: string, params: Record<string, unknown>) =>
    chatRpc(context, fixture.client, method, params);
  return {
    ...fixture,
    support: () =>
      rpc("chat.dictationSupport", { sessionKey: fixture.scope.sessionKey, thinking: "high" }),
    sendAudio: (overrides: Record<string, unknown> = {}) =>
      rpc("chat.send", {
        ...fixture.params,
        thinking: "high",
        dictationAudio: { wavBase64 },
        ...overrides,
      }),
  };
}

it("sends one transient WAV for an idle established empty chat and confirms only after dispatch", async () => {
  await using chat = await browser({ active: false, emptyTranscript: true });
  chat.client.connect.scopes = ["operator.sessions.read", "operator.sessions.write"];
  audio.support.mockResolvedValueOnce({ maxRequestBytes: 19_999_999 });
  expect(await chat.support()).toEqual(
    expect.arrayContaining([true, { supported: true, maxRequestBytes: 19_999_999 }]),
  );
  expect((await chat.sendAudio()).slice(0, 2)).toMatchObject([true, { status: "started" }]);
  expect(audio.support).toHaveBeenCalledTimes(2);
  expect(audio.support).toHaveBeenCalledWith(expect.objectContaining({ thinking: "high" }));
  expect(audio.receipt).not.toHaveBeenCalled();
  await chat.finishDispatch();
  expect(audio.dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ wavBase64, runId: chat.params.idempotencyKey }),
    expect.any(Function),
  );
  expect(audio.receipt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionId: chat.scope.sessionId, runId: chat.params.idempotencyKey }),
  );
  const transcript = JSON.stringify(chat.readTranscript());
  expect(transcript).toContain(chat.params.message);
  expect(transcript).not.toContain(wavBase64);
});

it("keeps the first send after an automatic session reset text only", async () => {
  testState.sessionConfig = { reset: { mode: "idle", idleMinutes: 30 } };
  await using chat = await browser({ active: false, emptyTranscript: true });
  expect((await chat.support()).slice(0, 2)).toEqual([true, { supported: true }]);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60 * 1000);
  try {
    expect((await chat.support()).slice(0, 2)).toEqual([true, { supported: false }]);
    expect(audio.support).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("does not queue a recording behind a running turn", async () => {
  await using chat = await browser({ active: true });
  expect((await chat.support()).slice(0, 2)).toEqual([true, { supported: false }]);
  expect((await chat.sendAudio())[0]).toBe(false);
  expect(audio.dispatch).not.toHaveBeenCalled();
});

it("rejects a changed route or unrelated input without sending as text", async () => {
  await using chat = await browser({ active: false });
  expect((await chat.support())[1]).toEqual({ supported: true });
  audio.support.mockResolvedValueOnce(false);
  for (const overrides of [
    {},
    { message: "/stop" },
    { queueMode: "steer" },
    { dictationAudio: { wavBase64: "not a wav" } },
    { sessionKey: "agent:main:uncreated" },
  ]) {
    expect((await chat.sendAudio(overrides))[0]).toBe(false);
  }
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

it("never retries or confirms a failed dictation dispatch", async () => {
  await using chat = await browser({ active: false, transientProjectionFailures: 1 });
  expect((await chat.sendAudio())[0]).toBe(true);
  await chat.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
  expect(audio.receipt).not.toHaveBeenCalled();
});

it("does not issue a receipt for an unconfirmed dispatch", async () => {
  await using chat = await browser({ active: false });
  audio.dispatch.mockImplementationOnce(async (_input, run) => run({ confirmed: false }));
  expect((await chat.sendAudio())[0]).toBe(true);
  await chat.finishDispatch();
  expect(audio.dispatch).toHaveBeenCalledTimes(1);
  expect(audio.receipt).not.toHaveBeenCalled();
});
