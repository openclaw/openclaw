import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { prioritizeChatReconnect } from "../../app/connection-bootstrap-reconnect.test-support.ts";
import { createGatewayMetadataObserver } from "../../app/gateway-observers.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { buildCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { ComposerMicrophoneOwner } from "./composer-microphone-picker.ts";
import * as realtimeTalkInput from "./talk/input.ts";

const catalog = (ready: boolean) => ({ realtime: { ready }, transcription: { ready } });
type Request = (method: string) => Promise<unknown>;
let picker: ComposerMicrophoneOwner;
function expectStatus(status: string) {
  expect(picker).toMatchObject({ realtimeStatus: status, dictationStatus: status });
}
function connect(request: Request, update: () => void = vi.fn(), sessionKey?: string) {
  const client = { request } as unknown as GatewayBrowserClient;
  picker = new ComposerMicrophoneOwner();
  picker.subscribe(update);
  picker.syncCatalog(client, true, sessionKey);
  return client;
}

afterEach(() => {
  picker?.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(
  ["claude", "codex", "beam"].flatMap((catalogId) =>
    [undefined, "other"].map((agentId) =>
      buildCatalogSessionKey(
        {
          catalogId,
          hostId: "gateway:local",
          threadId: "native:thread/123",
        },
        agentId,
      ),
    ),
  ),
)("waits for adoption before discovering Talk for %s", async (sessionKey) => {
  const request = vi.fn(async (method: string) => (method === "talk.config" ? {} : catalog(true)));
  const client = connect(request, undefined, sessionKey);
  window.dispatchEvent(new Event("focus"));
  expect(await picker.readDictationReady()).toBe("deferred");
  expect(request).not.toHaveBeenCalled();
  expectStatus("deferred");
  picker.syncCatalog(client, true, "agent:other:adopted-native");
  await vi.waitFor(() => expectStatus("ready"));
  expect(request).toHaveBeenCalledWith("talk.catalog", {
    sessionKey: "agent:other:adopted-native",
  });
});

it("notifies the composer once when a ready session enters an external catalog", async () => {
  const request = vi.fn(async (method: string) => (method === "talk.config" ? {} : catalog(true)));
  const observed: string[][] = [];
  const client = connect(
    request,
    () => observed.push([picker.realtimeStatus, picker.dictationStatus]),
    "agent:main:main",
  );
  await vi.waitFor(() => expect(observed.at(-1)).toEqual(["ready", "ready"]));
  observed.length = 0;
  request.mockClear();
  const key = "agent:main:catalog:claude:gateway:42";
  picker.syncCatalog(client, true, key);
  expect(observed).toEqual([["deferred", "deferred"]]);
  picker.syncCatalog(client, true, key);
  expect(observed).toHaveLength(1);
  expect(request).not.toHaveBeenCalled();
});

it("retires pending discovery when navigation enters an external catalog", async () => {
  const pending = createDeferred<ReturnType<typeof catalog>>();
  const request = vi.fn((method: string) =>
    method === "talk.config" ? Promise.resolve({}) : pending.promise,
  );
  const client = connect(request, undefined, "agent:main:main");
  picker.syncCatalog(client, true, "agent:main:catalog:claude:gateway:123");
  pending.resolve(catalog(true));
  await pending.promise;
  await Promise.resolve();
  expectStatus("deferred");
  expect(request).toHaveBeenCalledTimes(2);
});

it("does not send write-scoped dictation discovery for an external catalog", async () => {
  const request = vi.fn();
  const client = {
    request,
    auth: { role: "operator", scopes: ["operator.sessions.write"] },
  } as unknown as GatewayBrowserClient;
  picker = new ComposerMicrophoneOwner();
  picker.syncCatalog(client, true, "agent:main:catalog:claude:gateway:123");
  expect(await picker.readDictationReady()).toBe("deferred");
  expect(request).not.toHaveBeenCalled();
  expectStatus("deferred");
});

it("keeps adopted discovery behind the pending reconnect reply", async () => {
  const request = vi.fn(async (method: string) => (method === "talk.config" ? {} : catalog(true)));
  const client = { request } as unknown as GatewayBrowserClient;
  const host = { sessionKey: "agent:other:adopted-native" };
  const coordinator = prioritizeChatReconnect(host, client, { replyRunId: () => "reply-1" });
  coordinator.synchronize({ client, connected: true });
  picker = new ComposerMicrophoneOwner();
  picker.syncCatalog(client, true, "agent:main:catalog:claude:gateway:123");
  picker.syncCatalog(client, true, host.sessionKey);
  await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
  coordinator.reset();
  await Promise.resolve();
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expectStatus("ready"));
  expect(request).toHaveBeenCalledWith("talk.catalog", { sessionKey: host.sessionKey });
});

it.each(["session", "dispose"] as const)(
  "retires stale catalog requests after %s",
  async (transition) => {
    const session = transition === "session";
    const stale = createDeferred<ReturnType<typeof catalog>>();
    const current = createDeferred<ReturnType<typeof catalog>>();
    const readCatalog = vi
      .fn()
      .mockResolvedValueOnce(catalog(session))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);
    if (!session) {
      readCatalog.mockResolvedValue(catalog(true));
    }
    const request = vi.fn((method: string) =>
      method === "talk.config" ? Promise.resolve({}) : readCatalog(),
    );
    let updated = createDeferred();
    const onCatalogChange = vi.fn(() => {
      if (picker.realtimeStatus !== "checking") {
        updated.resolve();
      }
    });
    const client = connect(request, onCatalogChange, session ? "agent:first:main" : undefined);
    await updated.promise;
    expectStatus(session ? "ready" : "unavailable");
    window.dispatchEvent(new Event("focus"));
    updated = createDeferred();
    if (session) {
      picker.syncCatalog(client, true, "agent:second:main");
      expectStatus("checking");
      expect(request).toHaveBeenCalledWith("talk.catalog", { sessionKey: "agent:second:main" });
    } else {
      expect(readCatalog).toHaveBeenCalledTimes(2);
      picker.dispose();
      window.dispatchEvent(new Event("focus"));
      expect(readCatalog).toHaveBeenCalledTimes(2);
      expect(picker.realtimeStatus).toBe("unknown");
      picker.syncCatalog(client, true);
    }
    current.resolve(catalog(!session));
    await updated.promise;
    const status = session ? "unavailable" : "ready";
    expectStatus(status);
    onCatalogChange.mockClear();
    stale.resolve(catalog(session));
    await stale.promise;
    await Promise.resolve();
    expectStatus(status);
    expect(onCatalogChange).not.toHaveBeenCalled();
    if (session) {
      picker.syncCatalog(client, true, "agent:second:main");
      expect(readCatalog).toHaveBeenCalledTimes(3);
    } else {
      window.dispatchEvent(new Event("focus"));
      expect(readCatalog).toHaveBeenCalledTimes(4);
      picker.syncCatalog(client, false);
      window.dispatchEvent(new Event("focus"));
      expect(readCatalog).toHaveBeenCalledTimes(4);
    }
  },
);

it("refreshes after returning from login on the same Gateway connection", async () => {
  let ready = false;
  const request = vi.fn(async (method: string) => (method === "talk.config" ? {} : catalog(ready)));
  connect(request);
  await vi.waitFor(() => expect(picker.realtimeStatus).toBe("unavailable"));

  ready = true;
  window.dispatchEvent(new Event("focus"));

  await vi.waitFor(() => expect(picker.realtimeStatus).toBe("ready"));
  expect(picker).toMatchObject({ dictationStatus: "ready", open: false });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenCalledWith("talk.catalog", {});
});

it.each([
  ["configured Talk", "openai", true, false, false, true],
  ["unconfigured Talk", "openai", false, false, false, false],
  ["configured TTS", undefined, false, true, false, true],
  ["TTS fallback", undefined, false, false, true, true],
  ["no speech", undefined, false, false, false, false],
] as const)(
  "admits split Talk only with %s output",
  async (_, talkProvider, talkReady, ttsReady, fallbackReady, ready) => {
    const loaded = createDeferred();
    const responses: Record<string, unknown> = {
      "talk.config": {
        config: { talk: { provider: talkProvider, realtime: { mode: "stt-tts" } } },
      },
      "tts.status": {
        provider: "openai",
        providerStates: [{ id: "openai", configured: ttsReady }],
        fallbackProviders: fallbackReady ? ["kokoro"] : [],
      },
      "talk.catalog": {
        realtime: { ready: false },
        transcription: { ready: true },
        speech: {
          activeProvider: talkProvider,
          providers: [
            { id: "openai", configured: talkReady, apiKeyRequired: !talkReady },
            { id: "other", configured: true },
          ],
        },
      },
    };
    const request = vi.fn(async (method: string) => responses[method]);
    connect(request, () => {
      if (picker.realtimeStatus !== "checking") {
        loaded.resolve();
      }
    });
    await loaded.promise;
    expect(picker).toMatchObject({
      realtimeStatus: ready ? "ready" : "unavailable",
      dictationStatus: "ready",
      apiKeyProviders: { speech: ready ? undefined : "openai" },
    });
    expect(request.mock.calls.some(([method]) => method === "tts.status")).toBe(!talkProvider);
  },
);

it.each(["close", "dispose", "replace", "remain open"] as const)(
  "media permission lifetime: %s during pending discovery",
  async (transition) => {
    const initial = createDeferred<MediaDeviceInfo[]>();
    const replacement = createDeferred<MediaDeviceInfo[]>();
    const enumerateDevices = vi.fn().mockReturnValueOnce(initial.promise);
    if (transition === "replace") {
      enumerateDevices.mockReturnValueOnce(replacement.promise);
    }
    enumerateDevices.mockResolvedValue([]);
    const stop = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal("navigator", {
      mediaDevices: { enumerateDevices, getUserMedia, addEventListener, removeEventListener },
    });
    const discovery = vi.spyOn(realtimeTalkInput, "discoverRealtimeTalkInputs");
    picker = new ComposerMicrophoneOwner();
    picker.handleOpen();
    expect(enumerateDevices).toHaveBeenCalledOnce();
    expect(getUserMedia).not.toHaveBeenCalled();
    if (transition === "dispose") {
      picker.dispose();
    } else if (transition !== "remain open") {
      picker.handleClose();
    }
    if (transition === "replace") {
      picker.handleOpen();
    }
    initial.resolve([]);
    await discovery.mock.results[0]!.value;
    const staleProbes = getUserMedia.mock.calls.length;
    if (transition === "replace") {
      replacement.resolve([]);
      await discovery.mock.results[1]!.value;
    }
    expect(staleProbes).toBe(transition === "remain open" ? 1 : 0);
    const permits = transition === "remain open" || transition === "replace";
    expect(getUserMedia).toHaveBeenCalledTimes(permits ? 1 : 0);
    expect(stop).toHaveBeenCalledTimes(permits ? 1 : 0);
    expect(picker.open).toBe(permits);
    picker.dispose();
    expect(removeEventListener.mock.calls).toEqual(addEventListener.mock.calls);
  },
);

it("loads only session-scoped dictation readiness for a guest", async () => {
  const request = vi.fn().mockResolvedValue(catalog(true));
  const client = {
    request,
    auth: { role: "operator", scopes: ["operator.sessions.write"] },
  } as unknown as GatewayBrowserClient;
  picker = new ComposerMicrophoneOwner();
  picker.syncCatalog(client, true, "agent:roboclaw:guest-chat");
  await vi.waitFor(() => expect(picker.dictationStatus).toBe("ready"));
  expect(request.mock.calls).toEqual([
    ["talk.catalog", { sessionKey: "agent:roboclaw:guest-chat" }],
  ]);
  expect(picker.realtimeStatus).toBe("unavailable");
  expect(picker.canConfigure).toBe(false);
});

it.each([undefined, "agent:roboclaw:guest-chat"])(
  "does not discover dictation without writable session authority (%s)",
  async (sessionKey) => {
    const request = vi.fn();
    const client = {
      request,
      auth: {
        role: "operator",
        scopes: sessionKey ? ["operator.sessions.read"] : ["operator.sessions.write"],
      },
    } as unknown as GatewayBrowserClient;
    picker = new ComposerMicrophoneOwner();
    picker.syncCatalog(client, true, sessionKey);
    expect(request).not.toHaveBeenCalled();
    expectStatus("unavailable");
    expect(picker.canConfigure).toBe(false);
  },
);

const catalogKeys = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls
    .filter(([method]) => method === "talk.catalog")
    .map(([, params]) => (params as { sessionKey?: string }).sessionKey);

function openChat(client: GatewayBrowserClient, sessionKey: string) {
  picker.dispose();
  picker = new ComposerMicrophoneOwner();
  picker.syncCatalog(client, true, sessionKey);
}

it("opens other chats of an agent with voice ready and keeps agents apart", async () => {
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? catalog(true) : {}));
  const client = connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));

  openChat(client, "agent:other:first");
  expectStatus("checking");
  await vi.waitFor(() => expectStatus("ready"));

  for (const chat of ["agent:main:second", "agent:other:second", "agent:main:first"]) {
    openChat(client, chat);
    expectStatus("ready");
    await expect(picker.readDictationReady()).resolves.toBe(true);
  }
  expect(catalogKeys(request)).toEqual(["agent:main:first", "agent:other:first"]);

  picker.handleOpen(false);
  expectStatus("ready");
  await vi.waitFor(() => expect(catalogKeys(request)).toHaveLength(3));
  expect(catalogKeys(request)[2]).toBe("agent:main:first");
});

it("reads voice again in the next chat while voice is not ready", async () => {
  let ready = false;
  const request = async (method: string) => (method === "talk.catalog" ? catalog(ready) : {});
  const client = connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("unavailable"));
  ready = true;
  openChat(client, "agent:main:second");
  await vi.waitFor(() => expectStatus("ready"));
});

it.each([
  ["config.changed", {}],
  ["plugins.changed", {}],
  ["chat.metadata.changed", { authChanged: true }],
  ["reconnect", {}],
])("reads voice again after %s, even when a read was pending", async (event, payload) => {
  const pending = createDeferred<ReturnType<typeof catalog>>();
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(catalog(true));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  const client = connect(request, undefined, "agent:main:first");
  const observer = createGatewayMetadataObserver(() => true);
  const invalidate = () => {
    if (event === "reconnect") {
      const connected = { client, hello: null, phase: "connected" };
      observer.synchronize(
        connected as unknown as ApplicationGatewaySnapshot,
        { ...connected, phase: "connecting" } as unknown as ApplicationGatewaySnapshot,
      );
    } else {
      observer.receive({ type: "event", event, payload }, { client, hello: null });
    }
  };

  invalidate();
  pending.resolve(catalog(true));
  await vi.waitFor(() => expectStatus("ready"));
  openChat(client, "agent:main:second");
  expectStatus("checking");
  await vi.waitFor(() => expectStatus("ready"));

  invalidate();
  openChat(client, "agent:main:third");
  expectStatus("checking");
  expect(catalogKeys(request)).toHaveLength(3);
});

it("does not reuse a ready answer for a guest", async () => {
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? catalog(true) : {}));
  const client = connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));
  Object.assign(client, { auth: { role: "operator", scopes: ["operator.sessions.write"] } });
  openChat(client, "agent:main:second");
  await vi.waitFor(() => expect(picker.dictationStatus).toBe("ready"));
  expect(picker.realtimeStatus).toBe("unavailable");
  expect(catalogKeys(request)).toHaveLength(2);
});

it("uses the latest readiness when a focus refresh overtakes a pending dictation check", async () => {
  const first = createDeferred<ReturnType<typeof catalog>>();
  const load = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(catalog(false));
  connect(async (method) => (method === "talk.catalog" ? load() : {}));
  const answer = picker.readDictationReady();
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expectStatus("unavailable"));
  first.resolve(catalog(true));
  await expect(answer).resolves.toBe(false);
});

it("coalesces a ready closed picker's pending focus refresh across blur and return", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi.fn().mockResolvedValueOnce(catalog(true)).mockReturnValue(focus.promise);
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));
  for (let i = 0; i < 3; i++) {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  }
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "talk.catalog",
    "talk.config",
    "talk.catalog",
    "talk.config",
  ]);
  focus.resolve(catalog(true));
  await vi.waitFor(() => expectStatus("ready"));
});

it("coalesces repeated automatic focus events while the first focus refresh is pending", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi.fn().mockResolvedValueOnce(catalog(true)).mockReturnValue(focus.promise);
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "talk.catalog",
    "talk.config",
    "talk.catalog",
    "talk.config",
  ]);
  focus.resolve(catalog(false));
  await vi.waitFor(() => expectStatus("unavailable"));
});

it("does not suppress a pending focus refresh after returning from login", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(false))
    .mockReturnValueOnce(focus.promise)
    .mockResolvedValue(catalog(true));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  connect(request);
  await vi.waitFor(() => expectStatus("unavailable"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expectStatus("ready"));
  focus.resolve(catalog(false));
});

it("does not suppress focus after invalidation while a focus read is pending", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(true))
    .mockReturnValueOnce(focus.promise)
    .mockResolvedValue(catalog(false));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  const client = connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));
  window.dispatchEvent(new Event("focus"));
  createGatewayMetadataObserver(() => true).receive(
    { type: "event", event: "config.changed", payload: {} },
    { client, hello: null },
  );
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expectStatus("unavailable"));
  focus.resolve(catalog(true));
});

it("lets focus overtake explicit dictation started during a pending focus read", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(true))
    .mockReturnValueOnce(focus.promise)
    .mockResolvedValue(catalog(false));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  connect(request);
  await vi.waitFor(() => expectStatus("ready"));
  window.dispatchEvent(new Event("focus"));
  const answer = picker.readDictationReady();
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expectStatus("unavailable"));
  focus.resolve(catalog(true));
  await expect(answer).resolves.toBe(false);
});

it("retries focus after the prior focus request fails", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(false))
    .mockReturnValueOnce(focus.promise)
    .mockResolvedValue(catalog(true));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  const updated = vi.fn();
  connect(request, updated);
  await vi.waitFor(() => expectStatus("unavailable"));
  window.dispatchEvent(new Event("focus"));
  updated.mockClear();
  focus.reject(new Error("Offline"));
  await vi.waitFor(() => expect(updated).toHaveBeenCalled());
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expectStatus("ready"));
});

it("does not coalesce focus while prior readiness is unavailable", async () => {
  const pending = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(false))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(catalog(true));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  connect(request);
  await vi.waitFor(() => expectStatus("unavailable"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expectStatus("ready"));
  pending.resolve(catalog(false));
});

it("does not suppress a new focus from a failed refresh notification", async () => {
  const pending = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(true))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(catalog(false));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  let retryOnNotification = false;
  connect(request, () => {
    if (retryOnNotification) {
      retryOnNotification = false;
      window.dispatchEvent(new Event("focus"));
    }
  });
  await vi.waitFor(() => expectStatus("ready"));
  window.dispatchEvent(new Event("focus"));
  retryOnNotification = true;
  pending.reject(new Error("Offline"));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expectStatus("unavailable"));
});

it("keeps repeated focus behind the reconnect reply and sends one refresh after release", async () => {
  const { releasePendingReconnectReply } = await import("../../app/connection-bootstrap.ts");
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? catalog(true) : {}));
  const client = connect(request, undefined, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));
  const host = { sessionKey: "agent:main:first" };
  const coordinator = prioritizeChatReconnect(host, client, { replyRunId: () => "reply-1" });
  coordinator.synchronize({ client, connected: true });
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(2);
  releasePendingReconnectReply(client, host, "reply-1");
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "talk.catalog",
    "talk.config",
    "talk.catalog",
    "talk.config",
  ]);
});

it.each(["session", "client", "dispose"] as const)(
  "retires a held focus burst on %s replacement",
  async (transition) => {
    const { releasePendingReconnectReply } = await import("../../app/connection-bootstrap.ts");
    const request = vi.fn(async (method: string) =>
      method === "talk.catalog" ? catalog(true) : {},
    );
    const client = connect(request, undefined, "agent:first:main");
    await vi.waitFor(() => expectStatus("ready"));
    const host = { sessionKey: "agent:first:main" };
    const coordinator = prioritizeChatReconnect(host, client, { replyRunId: () => "reply-1" });
    coordinator.synchronize({ client, connected: true });
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    expect(request).toHaveBeenCalledTimes(2);
    const next = vi.fn(async (method: string) => (method === "talk.catalog" ? catalog(true) : {}));
    if (transition === "session") {
      picker.syncCatalog(client, true, "agent:second:main");
    } else if (transition === "client") {
      picker.syncCatalog(
        { request: next } as unknown as GatewayBrowserClient,
        true,
        "agent:first:main",
      );
    } else {
      picker.dispose();
    }
    releasePendingReconnectReply(client, host, "reply-1");
    if (transition === "session") {
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
      expect(request.mock.calls[2]).toEqual(["talk.catalog", { sessionKey: "agent:second:main" }]);
    } else {
      await Promise.resolve();
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(2);
      if (transition === "client") {
        await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(2));
      }
    }
  },
);

it("does not coalesce explicit focus refreshes while the picker is open", async () => {
  const pending = createDeferred<ReturnType<typeof catalog>>();
  const read = vi.fn().mockResolvedValueOnce(catalog(true)).mockReturnValue(pending.promise);
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  vi.stubGlobal("navigator", {
    mediaDevices: {
      enumerateDevices: async () => [],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  connect(request);
  await vi.waitFor(() => expectStatus("ready"));
  picker.handleOpen(false);
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(4);
  pending.resolve(catalog(true));
});

it("does not share in-flight focus reads between owners on the same connection", async () => {
  const pending = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(true))
    .mockResolvedValueOnce(catalog(true))
    .mockReturnValue(pending.promise);
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  const client = connect(request, undefined, "agent:main:first");
  const other = new ComposerMicrophoneOwner();
  try {
    other.syncCatalog(client, true, "agent:main:second");
    await vi.waitFor(() => expect(other.dictationStatus).toBe("ready"));
    await vi.waitFor(() => expectStatus("ready"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    expect(read).toHaveBeenCalledTimes(4);
    pending.resolve(catalog(true));
  } finally {
    other.dispose();
    pending.resolve(catalog(true));
  }
});

it("refreshes again after a successful focus read settles", async () => {
  const focus = createDeferred<ReturnType<typeof catalog>>();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog(true))
    .mockReturnValueOnce(focus.promise)
    .mockResolvedValue(catalog(false));
  const request = vi.fn(async (method: string) => (method === "talk.catalog" ? read() : {}));
  const updated = vi.fn();
  connect(request, updated, "agent:main:first");
  await vi.waitFor(() => expectStatus("ready"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(2);
  updated.mockClear();
  focus.resolve(catalog(true));
  await vi.waitFor(() => expect(updated).toHaveBeenCalled());
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expectStatus("unavailable"));
});
