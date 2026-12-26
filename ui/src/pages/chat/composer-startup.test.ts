import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { refreshChatModelAuthStatus } from "./chat-state-refresh.ts";
import { createSessionEventState } from "./chat-state.test-support.ts";
import { ComposerMicrophoneOwner } from "./composer-microphone-picker.ts";

afterEach(() => {
  vi.useRealTimers();
});

function openChat(startDiscovery = true) {
  vi.useFakeTimers();
  const request = createGatewayRequestMock(async () => ({ transcription: { ready: true } }));
  const client = createTestGatewayClient(request);
  const coordinator = createConnectionBootstrapCoordinator();
  const picker = new ComposerMicrophoneOwner();
  const sessionKey = "agent:main:initial";
  const pane = {};
  const present = (transcriptPending: boolean) => {
    const state = { client, sessionKey, ready: true, transcriptPending };
    coordinator.setForegroundPane(pane, state);
  };
  onTestFinished(() => {
    picker.dispose();
    coordinator.reset();
  });
  coordinator.setForegroundRoute(sessionKey);
  coordinator.synchronize({ client, connected: true });
  present(true);
  if (startDiscovery) {
    picker.syncCatalog(client, true, sessionKey);
  }
  const reads = () => request.mock.calls.map(([method]) => method);
  return { coordinator, picker, client, present, reads, request };
}

function createModelState(client: ReturnType<typeof createTestGatewayClient>) {
  return createSessionEventState({
    client,
    connected: true,
    connectionEpoch: 1,
    modelAuthStatusRequestVersion: 0,
  }).state;
}

const voiceReads = ["talk.catalog", "talk.config"];

it("reads provider status for a saved failure without waiting for idle discovery", async () => {
  const { client, reads, present } = openChat();
  const state = createModelState(client);
  state.chatRunError = { runId: "failed", summary: "Provider rejected the API key" };
  present(false);
  const status = refreshChatModelAuthStatus(state);
  expect(reads()).toEqual(["models.authStatus"]);
  await status;
  await vi.advanceTimersByTimeAsync(500);
  expect(reads()).toEqual(["models.authStatus", ...voiceReads]);
});

it("rechecks the chat connection before requesting held model status", async () => {
  const { picker, client, reads, present } = openChat();
  picker.dispose();
  const state = createModelState(client);
  const stale = refreshChatModelAuthStatus(state);
  state.connectionEpoch += 1;
  present(false);
  await vi.advanceTimersByTimeAsync(500);
  await stale;
  expect(reads()).toEqual([]);
  await refreshChatModelAuthStatus(state);
  expect(reads()).toEqual(["models.authStatus"]);
});

it("defers automatic voice reads past cached rows until initial history settles and the pane rests", async () => {
  const { reads, present } = openChat();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toEqual([]);
  present(false);
  await vi.advanceTimersByTimeAsync(100);
  expect(reads()).toEqual([]);
  present(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(reads()).toEqual([]);
  present(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(reads()).toEqual(voiceReads);
});

it("admits explicit dictation immediately without replaying queued discovery", async () => {
  const { picker, reads, present } = openChat();
  expect(reads()).toEqual([]);
  await expect(picker.readDictationReady()).resolves.toBe(true);
  expect(reads()).toEqual(voiceReads);
  present(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads()).toEqual(voiceReads);
});

it("retires the original connection's work and does not delay reconnect", async () => {
  const { coordinator, client, reads, picker } = openChat();
  coordinator.synchronize({ client, connected: false });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads()).toEqual([]);
  picker.syncCatalog(client, false);
  coordinator.synchronize({ client, connected: true });
  picker.syncCatalog(client, true);
  expect(reads()).toEqual(voiceReads);
});

it.each(["navigation", "timeout"])(
  "releases held work on %s even without a committed pane",
  async (exit) => {
    const { coordinator, reads } = openChat();
    expect(reads()).toEqual([]);
    if (exit === "navigation") {
      coordinator.setForegroundRoute(null);
    }
    await vi.advanceTimersByTimeAsync(exit === "navigation" ? 0 : 30_000);
    expect(reads()).toEqual(voiceReads);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("starts automatic voice discovery ahead of earlier queued model status without replaying it", async () => {
  const { picker, client, reads, present } = openChat(false);
  const state = createModelState(client);
  const status = refreshChatModelAuthStatus(state);
  picker.syncCatalog(client, true, state.sessionKey);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual(voiceReads);
  await vi.advanceTimersByTimeAsync(250);
  await status;
  expect(reads()).toEqual([...voiceReads, "models.authStatus"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("drops held model status when disconnected after discovery starts", async () => {
  const { client, reads, present, coordinator } = openChat();
  const state = createModelState(client);
  const status = refreshChatModelAuthStatus(state);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  coordinator.synchronize({ client, connected: false });
  await status;
  expect(reads()).toEqual(voiceReads);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not add another interval when no voice discovery is waiting", async () => {
  const { client, reads, present } = openChat(false);
  const state = createModelState(client);
  const status = refreshChatModelAuthStatus(state);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual(["models.authStatus"]);
  await status;
  expect(vi.getTimerCount()).toBe(0);
});

it("does not stretch the startup bound for late voice discovery", async () => {
  const { client, reads, present } = openChat();
  const state = createModelState(client);
  const status = refreshChatModelAuthStatus(state);
  await vi.advanceTimersByTimeAsync(29_600);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual(voiceReads);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(150);
  expect(reads()).toEqual([...voiceReads, "models.authStatus"]);
  await status;
  expect(vi.getTimerCount()).toBe(0);
});

it("drops the old session discovery when the selected voice owner changes", async () => {
  const { picker, client, request, present } = openChat();
  picker.syncCatalog(client, true, "agent:main:other");
  present(false);
  await vi.advanceTimersByTimeAsync(500);
  const catalogs = request.mock.calls.filter(([method]) => method === "talk.catalog");
  expect(catalogs).toHaveLength(1);
  assert.isDefined(catalogs[0]);
  expect(catalogs[0][1]).toEqual({ sessionKey: "agent:main:other" });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not repeat the voice head start if the transcript becomes unsettled again", async () => {
  const { client, reads, present } = openChat();
  const state = createModelState(client);
  const status = refreshChatModelAuthStatus(state);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual(voiceReads);
  present(true);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual([...voiceReads, "models.authStatus"]);
  await status;
  expect(vi.getTimerCount()).toBe(0);
});

it("holds a newly selected session after the first voice discovery starts", async () => {
  const { picker, client, reads, request, present } = openChat();
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual(voiceReads);
  present(true);
  picker.syncCatalog(client, true, "agent:main:other");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads()).toEqual(voiceReads);
  present(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(reads()).toEqual([...voiceReads, ...voiceReads]);
  const catalogs = request.mock.calls.filter(([method]) => method === "talk.catalog");
  assert.isDefined(catalogs[1]);
  expect(catalogs[1][1]).toEqual({ sessionKey: "agent:main:other" });
  expect(vi.getTimerCount()).toBe(0);
});

it("restarts the quiet interval when another connection bootstrap read starts", async () => {
  const { coordinator, reads, present } = openChat();
  const work = Promise.withResolvers<void>();
  present(false);
  await vi.advanceTimersByTimeAsync(200);
  const pending = coordinator.run("session-observer", () => work.promise);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads()).toEqual([]);
  } finally {
    work.resolve();
    await pending;
  }
  await vi.advanceTimersByTimeAsync(249);
  expect(reads()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads()).toEqual(voiceReads);
});

it("bounds the wait even when connection bootstrap work never settles", async () => {
  const { coordinator, reads, present } = openChat();
  const work = Promise.withResolvers<void>();
  const pending = coordinator.run("agents", () => work.promise);
  present(false);
  try {
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reads()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toEqual(voiceReads);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    work.resolve();
    await pending;
  }
});
