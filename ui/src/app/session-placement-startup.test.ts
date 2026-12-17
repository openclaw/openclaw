import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { listStoredChatOutboxes } from "../lib/chat/outbox-store-projection.ts";
import { sessionPlacementRecoveryExactStorageKey } from "../lib/sessions/session-placement-recovery-storage-key.ts";
import {
  readSessionPlacementRecovery,
  pauseSessionPlacementRecovery,
  type SessionPlacementRecovery,
  writeSessionPlacementRecovery,
} from "../lib/sessions/session-placement-recovery.ts";
import { makeChatHost } from "../pages/chat/chat-host.test-support.ts";
import { admitHostQueueItems } from "../pages/chat/chat-outbox-recovery.test-support.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "../pages/chat/chat-pending-inputs.ts";
import { finishChatDeliveryAdmission } from "../pages/chat/chat-send-queue-state.ts";
import { admitChatSubmission, reduceChatSessionProjection } from "../pages/chat/history-merge.ts";
import { useChatSendBrowserFixture } from "../pages/chat/outbox-browser.test-support.ts";
import { restoreMocksAndGlobals } from "../test-helpers/mock-cleanup.ts";
import {
  createPlacementStartupHarness,
  readStartupRecovery,
  startupCalls,
  startupMethods,
  startupRequest,
  createStartupPlacement,
  flushStartupMicrotasks,
} from "./session-placement-startup.test-support.ts";
import {
  createApplicationPlacementStartup,
  type ApplicationPlacementStartupStatus,
  type ApplicationPlacementStartupRuntime,
} from "./session-placement-startup.ts";

type PlacementStartupInput = Parameters<ApplicationPlacementStartupRuntime["start"]>[0];

type RuntimeModule = Awaited<
  ReturnType<NonNullable<Parameters<typeof createApplicationPlacementStartup>[1]>>
>;

function createFakeRuntime() {
  let status: ApplicationPlacementStartupStatus | null = null;
  let publish = () => {};
  const runtime: ApplicationPlacementStartupRuntime = {
    get: () => status,
    hasPendingTurn: () => status !== null,
    hasPendingStoredTurn: () => status !== null,
    resumeRecovery: vi.fn(),
    start: vi.fn((input: PlacementStartupInput) => {
      status = {
        sessionKey: input.recovery.sessionKey,
        phase: "pending",
        targetKind: input.recovery.target.kind,
        startedAt: input.createdAt,
      };
      publish();
    }),
    retry: vi.fn(),
    discard: vi.fn(),
    pause: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    runtime,
    factory: vi.fn<RuntimeModule["default"]>((_dependencies, onChange) => {
      publish = onChange;
      return runtime;
    }),
  };
}

describe("application session placement startup", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => restoreMocksAndGlobals());

  it("keeps empty connections lazy until a memory-only Start", async () => {
    const moduleLoad = createDeferred<RuntimeModule>();
    const fake = createFakeRuntime();
    const loader = vi.fn(() => moduleLoad.promise);
    const request = vi.fn();
    const { startup, input, key, gateway } = createPlacementStartupHarness(request, {
      loadRuntime: loader,
    });
    sessionStorage.clear();

    startup.resumeRecovery();
    const onSnapshot = expectDefined(
      vi.mocked(gateway.subscribe).mock.calls[0]?.[0],
      "gateway snapshot subscription",
    );
    onSnapshot(gateway.snapshot);
    expect(loader).not.toHaveBeenCalled();
    expect(startup.hasPendingTurn(key)).toBe(false);
    expect(startup.get(key)).toBeNull();

    for (const otherOwner of [
      { gatewayUrl: "ws://other.example" },
      { recoveryScope: "principal-b" },
    ]) {
      expect(writeSessionPlacementRecovery({ ...input.recovery, ...otherOwner })).toBe(true);
    }
    onSnapshot(gateway.snapshot);
    expect(loader).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    startup.start({ ...input, persistRecovery: false });
    expect(loader).toHaveBeenCalledOnce();
    expect(startup.hasPendingTurn(key)).toBe(true);
    expect(startup.get(key)?.initialTurn?.text).toBe(input.recovery.message);
    moduleLoad.resolve({ default: fake.factory });
    await flushStartupMicrotasks();
    expect(fake.runtime.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...input, persistRecovery: false }),
    );
  });

  it.each([false, true])(
    "discovers recovery added after an empty connection (required=%s)",
    async (required) => {
      const moduleLoad = createDeferred<RuntimeModule>();
      const fake = createFakeRuntime();
      const loader = vi.fn(() => moduleLoad.promise);
      const { startup, input, key, gateway } = createPlacementStartupHarness(vi.fn(), {
        loadRuntime: loader,
      });
      sessionStorage.clear();
      startup.resumeRecovery();
      expect(loader).not.toHaveBeenCalled();

      expect(
        writeSessionPlacementRecovery({
          ...input.recovery,
          target: required
            ? { kind: "profile", profileId: "aws", required: true }
            : input.recovery.target,
        }),
      ).toBe(true);
      const onSnapshot = expectDefined(
        vi.mocked(gateway.subscribe).mock.calls[0]?.[0],
        "gateway snapshot subscription",
      );
      onSnapshot(gateway.snapshot);
      onSnapshot(gateway.snapshot);
      expect(loader).toHaveBeenCalledOnce();
      expect(startup.hasPendingTurn(key)).toBe(true);
      expect(startup.get(key)).toMatchObject({ phase: "pending" });

      moduleLoad.resolve({ default: fake.factory });
      await flushStartupMicrotasks();
      expect(fake.factory).toHaveBeenCalledOnce();
      expect(fake.runtime.resumeRecovery).toHaveBeenCalledOnce();
    },
  );

  it("does not install a runtime that finishes loading after disposal", async () => {
    const moduleLoad = createDeferred<RuntimeModule>();
    const fake = createFakeRuntime();
    const factory = fake.factory;
    const { key, startup, input } = createPlacementStartupHarness(vi.fn(), {
      loadRuntime: () => moduleLoad.promise,
    });
    const listener = vi.fn();
    startup.subscribe(listener);

    startup.start(input);
    expect(listener).toHaveBeenCalledOnce();
    startup.dispose();
    moduleLoad.resolve({ default: factory });
    await flushStartupMicrotasks();

    expect(factory).not.toHaveBeenCalled();
    expect(fake.runtime.start).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledOnce();
    expect(startup.get(key)).toBeNull();
  });

  it("bounds coalesced starts and fences an older same-session completion", async () => {
    const moduleLoad = createDeferred<RuntimeModule>();
    const fake = createFakeRuntime();
    const loader = vi.fn(() => moduleLoad.promise);
    const { startup, input } = createPlacementStartupHarness(vi.fn(), { loadRuntime: loader });
    const starts: PlacementStartupInput[] = [];
    for (let index = 0; index < 32; index += 1) {
      const next = {
        ...input,
        recovery: { ...input.recovery, sessionKey: `agent:cloud:bounded-${index}` },
      };
      starts.push(next);
      startup.start(next);
    }
    const replaced = {
      ...input,
      recovery: { ...input.recovery, sessionKey: "agent:cloud:durable", messageId: "replaced" },
    };
    const replacement = {
      ...input,
      recovery: { ...input.recovery, sessionKey: "agent:cloud:durable", messageId: "replacement" },
    };
    startup.start(replaced);
    startup.start(replacement);

    expect(loader).toHaveBeenCalledOnce();
    expect(startup.get(starts[0]!.recovery.sessionKey)).toBeNull();
    moduleLoad.resolve({ default: fake.factory });
    await flushStartupMicrotasks();

    expect(fake.runtime.start).toHaveBeenCalledTimes(32);
    expect(fake.runtime.start).not.toHaveBeenCalledWith(expect.objectContaining(replaced));
    expect(fake.runtime.start).toHaveBeenCalledWith(expect.objectContaining(replacement));
    startup.dispose();
  });

  it("lets Start own recovery when it arrives during a restored recovery load", async () => {
    const moduleLoad = createDeferred<RuntimeModule>();
    const fake = createFakeRuntime();
    const factory = fake.factory;
    const loader = vi.fn(() => moduleLoad.promise);
    const { startup, input } = createPlacementStartupHarness(vi.fn(), { loadRuntime: loader });

    startup.resumeRecovery();
    startup.start(input);
    moduleLoad.resolve({ default: factory });
    await flushStartupMicrotasks();

    expect(loader).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith(expect.anything(), expect.any(Function));
    expect(fake.runtime.start).toHaveBeenCalledWith(expect.objectContaining(input));
    startup.dispose();
  });

  it.each([false, true])(
    "shows a failed restored startup and reloads its runtime through Retry (required=%s)",
    async (required) => {
      const fake = createFakeRuntime();
      const factory = fake.factory;
      const loader = vi
        .fn<NonNullable<Parameters<typeof createApplicationPlacementStartup>[1]>>()
        .mockRejectedValueOnce(new Error("cloud startup chunk unavailable"))
        .mockResolvedValueOnce({ default: factory });
      const { key, startup, input } = createPlacementStartupHarness(vi.fn(), {
        loadRuntime: loader,
      });
      if (required) {
        expect(
          writeSessionPlacementRecovery({
            ...input.recovery,
            target: { kind: "profile", profileId: "aws", required: true },
          }),
        ).toBe(true);
      }

      startup.resumeRecovery();
      await flushStartupMicrotasks();
      expect(loader).toHaveBeenCalledOnce();
      expect(startup.hasPendingTurn(key)).toBe(true);
      expect(startup.get(key)).toMatchObject({
        phase: "failed",
        error: "cloud startup chunk unavailable",
        retryable: true,
      });
      expect(startup.get(key)).not.toHaveProperty("targetKind");
      expect(startup.get(key)).not.toHaveProperty("initialTurn");

      startup.retry(key);
      expect(startup.get(key)?.phase).toBe("pending");
      expect(startup.hasPendingTurn(key)).toBe(true);
      await flushStartupMicrotasks();
      expect(loader).toHaveBeenCalledTimes(2);
      expect(factory).toHaveBeenCalledOnce();
      startup.dispose();
    },
  );

  it("resumes every persisted session once and clears them independently", async () => {
    const secondSend = createDeferred<{ messageSeq: number }>();
    const activePlacement = createStartupPlacement("active", 2);
    const request = vi.fn((method: string, params?: unknown) => {
      const key =
        (params as { key?: string; sessionKey?: string } | undefined)?.sessionKey ??
        (params as { key?: string } | undefined)?.key;
      if (method === "sessions.describe") {
        return Promise.resolve({ session: { placement: activePlacement } });
      }
      if (method === "chat.send") {
        return key === "agent:cloud:startup"
          ? Promise.resolve({ messageSeq: 11 })
          : secondSend.promise;
      }
      throw new Error(`unexpected method ${method}`);
    });
    const loader = vi.fn(() => import("./session-placement-startup.runtime.ts"));
    const { key, startup, input } = createPlacementStartupHarness(request, {
      loadRuntime: loader,
      recoveryBeforeStartup: true,
    });
    const secondRecovery: SessionPlacementRecovery = {
      ...input.recovery,
      sessionKey: "agent:cloud:two",
      messageId: "message-two",
      message: "resume another task",
    };
    expect(writeSessionPlacementRecovery(secondRecovery)).toBe(true);

    startup.resumeRecovery();
    await vi.waitFor(() => {
      expect(startupCalls(request, "chat.send")).toHaveLength(2);
    });
    expect(readStartupRecovery(input.recovery)).toBeNull();
    expect(readStartupRecovery(secondRecovery)).toMatchObject({
      phase: "sending",
      messageId: secondRecovery.messageId,
    });

    secondSend.resolve({ messageSeq: 12 });
    await vi.waitFor(() => {
      expect(readStartupRecovery(secondRecovery)).toBeNull();
    });
    const sends = startupCalls(request, "chat.send");
    expect(
      sends.map(([, params]) => (params as { sessionKey: string }).sessionKey).toSorted(),
    ).toEqual([key, secondRecovery.sessionKey]);
    startup.dispose();
  });

  it.each([{ kind: "device", deviceId: "test-device" }] as const)(
    "retains $kind targeting and queues once during startup progress",
    async (target) => {
      const dispatch = createDeferred<{ placement: ReturnType<typeof createStartupPlacement> }>();
      const send = createDeferred<{ messageSeq: number }>();
      const request = startupRequest({
        "sessions.dispatch": () => dispatch.promise,
        "sessions.describe": () =>
          Promise.resolve({ session: { placement: createStartupPlacement("requested", 1) } }),
        "chat.send": () => send.promise,
      });
      const { key, startup, input, client, sessions, state, chatSubmissions } =
        createPlacementStartupHarness(request);
      input.recovery = { ...input.recovery, target };
      const published = vi.fn();
      startup.subscribe(published);
      startup.start(input);
      expect(startup.get(key)).toMatchObject({
        phase: "pending",
        targetKind: target.kind,
      });
      expect(published).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(startupCalls(request, "chat.send")).toHaveLength(1);
      });
      const publishedBeforePlacementChanges = published.mock.calls.length;

      for (const [phase, generation] of [
        ["requested", 1],
        ["provisioning", 2],
        ["syncing", 3],
        ["starting", 4],
      ] as const) {
        state.result.sessions[0] = {
          ...state.result.sessions[0],
          placement: createStartupPlacement(phase, generation),
        } as GatewaySessionRow;
        expect(startup.get(key)).toMatchObject({
          phase: "sending",
          targetKind: target.kind,
        });
        expect(startupCalls(request, "chat.send")).toHaveLength(1);
      }
      expect(published).toHaveBeenCalledTimes(publishedBeforePlacementChanges);
      expect(startupCalls(request, "sessions.describe")).toHaveLength(1);

      dispatch.resolve({ placement: createStartupPlacement("active", 5) });
      send.resolve({ messageSeq: 7 });
      await vi.waitFor(() => {
        expect(request).toHaveBeenCalledWith(
          "chat.send",
          {
            sessionKey: key,
            sessionId: input.recovery.sessionId,
            expectedLeafEntryId: null,
            agentId: input.recovery.agentId,
            message: input.recovery.message,
            attachments: undefined,
            idempotencyKey: input.recovery.messageId,
          },
          expect.anything(),
        );
        expect(startup.get(key)).toBeNull();
      });
      expect(chatSubmissions.readInitial(key, client)).toMatchObject({
        pendingRunId: "message-stable",
        message: {
          role: "user",
          __openclaw: { idempotencyKey: "message-stable:user" },
        },
      });
      const handoff = chatSubmissions.readInitial(key, client)!;
      const handoffMessage = expectDefined(handoff.message, "pending initial display");
      expect(handoffMessage["__openclaw"]).not.toHaveProperty("seq");
      const pane = makeChatHost({
        sessionKey: key,
        chatSubmissions,
        client: client as never,
      });
      admitChatSubmission(pane, getChatPendingInputs(pane)?.page.items);
      expect(pane.chatMessages).toHaveLength(1);
      applyChatPendingInputs(pane, {
        total: 1,
        items: [
          {
            id: "remote-custody",
            runId: input.recovery.messageId,
            acceptedAt: 1000,
            state: "queued",
            message: handoffMessage,
          },
        ],
      });
      expect(pane.chatMessages).toEqual([]);
      reduceChatSessionProjection(
        pane,
        { type: "snapshotLoaded", messages: [] },
        { runActive: true },
      );
      expect(admitChatSubmission(pane, getChatPendingInputs(pane)?.page.items)).toBe(false);
      expect(pane.chatMessages).toEqual([]);
      expect(sessions.invalidate).not.toHaveBeenCalled();
      startup.dispose();
    },
  );

  it("advances two sessions in one recovery scope without replacing either owner", async () => {
    const firstDispatch = createDeferred<{
      placement: ReturnType<typeof createStartupPlacement>;
    }>();
    const secondDispatch = createDeferred<{
      placement: ReturnType<typeof createStartupPlacement>;
    }>();
    const request = vi.fn((method: string, params?: unknown) => {
      const key =
        (params as { key?: string; sessionKey?: string } | undefined)?.sessionKey ??
        (params as { key?: string } | undefined)?.key;
      if (method === "sessions.dispatch") {
        return key === "agent:cloud:startup" ? firstDispatch.promise : secondDispatch.promise;
      }
      if (method === "chat.send") {
        return Promise.resolve({ messageSeq: key === "agent:cloud:startup" ? 7 : 8 });
      }
      throw new Error(`unexpected method ${method}`);
    });
    const { key, startup, input, client, chatSubmissions } = createPlacementStartupHarness(request);
    const secondInput = {
      ...input,
      recovery: {
        ...input.recovery,
        sessionKey: "agent:cloud:second",
        messageId: "message-second",
        message: "start the second task",
      },
    };

    startup.start(input);
    startup.start(secondInput);
    await vi.waitFor(() => {
      expect(startupCalls(request, "sessions.dispatch")).toHaveLength(2);
    });
    expect(startup.get(key)?.phase).toBe("requested");
    expect(startup.get(secondInput.recovery.sessionKey)?.phase).toBe("pending");
    expect(startupCalls(request, "sessions.delete")).toHaveLength(0);
    expect(startupCalls(request, "sessions.abort")).toHaveLength(0);
    expect(startupCalls(request, "environments.destroy")).toHaveLength(0);

    firstDispatch.resolve({ placement: createStartupPlacement("active", 2) });
    await vi.waitFor(() => {
      expect(startupCalls(request, "chat.send")).toHaveLength(1);
    });
    expect(
      readSessionPlacementRecovery(
        "ws://gateway.example",
        "principal-a",
        secondInput.recovery.sessionKey,
      ),
    ).toMatchObject({
      messageId: secondInput.recovery.messageId,
      phase: "dispatching",
    });
    expect(chatSubmissions.readInitial(key, client)).not.toBeNull();
    expect(startup.get(secondInput.recovery.sessionKey)).not.toBeNull();

    secondDispatch.resolve({ placement: createStartupPlacement("active", 3) });
    await vi.waitFor(() => {
      expect(startupCalls(request, "chat.send")).toHaveLength(2);
    });
    const sends = startupCalls(request, "chat.send");
    expect(sends.map(([, params]) => (params as { sessionKey: string }).sessionKey)).toEqual([
      key,
      secondInput.recovery.sessionKey,
    ]);
    expect(
      readSessionPlacementRecovery(
        "ws://gateway.example",
        "principal-a",
        secondInput.recovery.sessionKey,
      ),
    ).toBeNull();
    expect(chatSubmissions.readInitial(secondInput.recovery.sessionKey, client)).not.toBeNull();
    for (const method of ["sessions.delete", "sessions.abort", "environments.destroy"]) {
      expect(request.mock.calls.filter(([candidate]) => candidate === method)).toHaveLength(0);
    }
    startup.dispose();
  });

  it.each([
    {
      target: {
        kind: "profile",
        profileId: "aws",
        os: "windows/wsl2",
        machineClass: "fast",
      } as const,
      message: "retain this submission",
      wire: { profileId: "aws", os: "windows/wsl2", machineClass: "fast" },
    },
    { target: { kind: "auto-device" } as const, message: "", wire: { autoDevice: true } },
  ])(
    "retains a rejected $target.kind submission across reload until explicit retry",
    async ({ target, message, wire }) => {
      const retryDispatch = createDeferred<{
        placement: ReturnType<typeof createStartupPlacement>;
      }>();
      let dispatches = 0;
      const request = startupRequest({
        "sessions.describe": () => Promise.resolve({ session: { sessionId: "session-startup" } }),
        "sessions.dispatch": () => {
          if (++dispatches > 1) {
            return retryDispatch.promise;
          }
          return Promise.reject(
            new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "cloud profile was removed",
              retryable: false,
            }),
          );
        },
        "chat.send": () => Promise.resolve({ messageSeq: 19 }),
      });
      const { key, startup, input, sessions, dependencies, chatSubmissions, client } =
        createPlacementStartupHarness(request);
      const attachments = [
        { type: "file", mimeType: "text/plain", fileName: "note.txt", content: "SGk=" },
      ];
      input.recovery = {
        ...input.recovery,
        sessionId: "session-startup",
        target,
        message,
        attachments,
      };
      expect(writeSessionPlacementRecovery(input.recovery)).toBe(true);
      startup.start(input);
      const pendingTurn = startup.get(key)?.initialTurn;
      expect(pendingTurn).toMatchObject({
        text: message,
        attachments: [{ fileName: "note.txt", dataUrl: "data:text/plain;base64,SGk=" }],
      });
      await vi.waitFor(() => {
        expect(startup.get(key)).toMatchObject({
          phase: "failed",
          targetKind: target.kind,
          error: "cloud profile was removed",
          retryable: true,
          initialTurn: {
            text: message,
            attachments: [{ fileName: "note.txt", dataUrl: "data:text/plain;base64,SGk=" }],
          },
        });
      });
      expect(startup.get(key)?.initialTurn?.attachments).toBe(pendingTurn?.attachments);
      expect(readStartupRecovery(input.recovery)).toMatchObject({
        phase: "paused",
        message,
        attachments,
        target,
        messageId: input.recovery.messageId,
      });
      expect(sessions.invalidate).toHaveBeenCalledOnce();
      expect(sessions.refresh).not.toHaveBeenCalled();
      expect(startupCalls(request, "chat.send")).toHaveLength(0);
      startup.dispose();
      const reloaded = createApplicationPlacementStartup(dependencies);
      reloaded.resumeRecovery();
      await vi.waitFor(() =>
        expect(reloaded.get(key)).toMatchObject({
          phase: "failed",
          targetKind: target.kind,
          error: "cloud profile was removed",
        }),
      );
      expect(startupMethods(request)).toEqual(["sessions.dispatch", "sessions.describe"]);
      reloaded.retry(key);
      reloaded.retry(key);
      await vi.waitFor(() => expect(dispatches).toBe(2));
      expect(startupCalls(request, "sessions.dispatch").at(-1)?.[1]).toEqual({
        key,
        agentId: input.recovery.agentId,
        ...wire,
      });
      expect(startupCalls(request, "chat.send")).toHaveLength(0);
      retryDispatch.resolve({ placement: createStartupPlacement("active", 2) });
      await vi.waitFor(() => expect(reloaded.get(key)).toBeNull());
      expect(startupCalls(request, "chat.send")).toHaveLength(1);
      expect(request).toHaveBeenLastCalledWith(
        "chat.send",
        {
          sessionKey: key,
          sessionId: input.recovery.sessionId,
          expectedLeafEntryId: null,
          agentId: input.recovery.agentId,
          message,
          attachments,
          idempotencyKey: input.recovery.messageId,
        },
        expect.anything(),
      );
      expect(chatSubmissions.readInitial(key, client)).not.toBeNull();
      expect(readStartupRecovery(input.recovery)).toBeNull();
      reloaded.dispose();
    },
  );

  it("resends incognito delivery in memory with the same message identity", async () => {
    const activePlacement = createStartupPlacement("active", 2);
    let sends = 0;
    const request = startupRequest({
      "sessions.dispatch": () => Promise.resolve({ placement: activePlacement }),
      "chat.send": () =>
        ++sends === 1
          ? Promise.reject(new Error("send response lost"))
          : Promise.resolve({ runId: "message-stable", status: "ok" }),
    });
    const { key, startup, input, client, gateway } = createPlacementStartupHarness(request);
    sessionStorage.clear();
    startup.start({ ...input, persistRecovery: false });
    await vi.waitFor(() => {
      expect(startup.get(key)).toMatchObject({
        phase: "reconnecting",
        initialTurn: { sendState: "waiting-reconnect" },
      });
    });

    Object.assign(gateway.snapshot, { client: { ...client } });
    startup.resumeRecovery();
    await vi.waitFor(() => expect(startup.get(key)).toBeNull());
    const attempts = startupCalls(request, "chat.send");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.[1]).toEqual(attempts[0]?.[1]);
    expect(attempts[1]?.[1]).toMatchObject({ idempotencyKey: input.recovery.messageId });
    expect(sessionStorage.length).toBe(0);
    startup.dispose();
  });

  it("uses retained recovery identity and refuses resend after gateway identity changes", async () => {
    const activePlacement = createStartupPlacement("active", 2);
    const request = startupRequest({
      "sessions.dispatch": () => Promise.resolve({ placement: activePlacement }),
      "sessions.describe": () => Promise.resolve({ session: { placement: activePlacement } }),
      "chat.send": () => Promise.reject(new Error("send response lost")),
    });
    const { key, startup, input, client, gateway } = createPlacementStartupHarness(request);
    startup.start(input);
    await vi.waitFor(() => {
      expect(startup.get(key)?.phase).toBe("reconnecting");
    });

    const storage = sessionStorage;
    const storageRead = vi.fn(storage.getItem.bind(storage));
    vi.stubGlobal("sessionStorage", {
      getItem: storageRead,
      setItem: storage.setItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
    });
    expect(startup.get(key)?.initialTurn?.sendRunId).toBe(input.recovery.messageId);
    expect(storageRead).toHaveBeenCalledWith(
      sessionPlacementRecoveryExactStorageKey("ws://gateway.example", "principal-a", key),
    );
    expect(startupCalls(request, "chat.send")).toHaveLength(1);

    const requestCount = request.mock.calls.length;
    (gateway.connection as { gatewayUrl: string }).gatewayUrl = "ws://other.example";
    expect(startup.get(key)).toBeNull();
    startup.retry(key);
    startup.resumeRecovery();
    await flushStartupMicrotasks();
    expect(request).toHaveBeenCalledTimes(requestCount);

    (gateway.connection as { gatewayUrl: string }).gatewayUrl = input.recovery.gatewayUrl;
    client.recoveryScope = "principal-b";
    expect(startup.get(key)).toBeNull();
    startup.retry(key);
    startup.resumeRecovery();
    await flushStartupMicrotasks();
    expect(request).toHaveBeenCalledTimes(requestCount);
    startup.dispose();
  });

  it("does not start a duplicate operation for an equivalent session key", async () => {
    const dispatch = createDeferred<{ placement: ReturnType<typeof createStartupPlacement> }>();
    const request = startupRequest({
      "sessions.dispatch": () => dispatch.promise,
    });
    const { startup, input } = createPlacementStartupHarness(request);
    startup.start({
      ...input,
      recovery: { ...input.recovery, sessionKey: "agent:main:main" },
    });
    startup.start({ ...input, recovery: { ...input.recovery, sessionKey: "main" } });
    await vi.waitFor(() => {
      expect(startupCalls(request, "sessions.dispatch")).toHaveLength(1);
    });
    startup.dispose();
  });

  it("replaces a stale persistent operation without letting its settlement clean up", async () => {
    const oldDispatch = createDeferred<{ placement: ReturnType<typeof createStartupPlacement> }>();
    const oldRequest = startupRequest({
      "sessions.dispatch": () => oldDispatch.promise,
    });
    const { key, startup, input, gateway, chatSubmissions } =
      createPlacementStartupHarness(oldRequest);
    startup.start(input);
    await vi.waitFor(() => {
      expect(oldRequest).toHaveBeenCalledWith("sessions.dispatch", expect.anything());
    });

    const newRequest = startupRequest({
      "sessions.describe": () =>
        Promise.resolve({ session: { placement: createStartupPlacement("active", 3) } }),
      "chat.send": () => Promise.resolve({ messageSeq: 21 }),
    });
    const newClient = {
      request: newRequest,
      recoveryScope: "principal-a",
      recoveryScopeReady: true,
    };
    const nextSnapshot = { ...gateway.snapshot, client: newClient };
    (gateway as unknown as { snapshot: typeof nextSnapshot }).snapshot = nextSnapshot;
    const gatewayListener = vi.mocked(gateway.subscribe).mock.calls[0]?.[0];
    expect(gatewayListener).toBeDefined();
    gatewayListener?.(nextSnapshot as never);

    await vi.waitFor(() => {
      expect(newRequest).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ idempotencyKey: input.recovery.messageId }),
        expect.anything(),
      );
    });
    expect(startup.get(key)).toBeNull();
    expect(chatSubmissions.readInitial(key, newClient as never)).not.toBeNull();

    oldDispatch.resolve({ placement: createStartupPlacement("active", 2) });
    await flushStartupMicrotasks();
    for (const method of ["sessions.delete", "sessions.abort", "environments.destroy"]) {
      expect(oldRequest.mock.calls.filter(([candidate]) => candidate === method)).toHaveLength(0);
    }
    expect(startup.get(key)).toBeNull();
    expect(chatSubmissions.readInitial(key, newClient as never)).not.toBeNull();
    startup.dispose();
  });

  it.each(["client replacement"])(
    "reclaims the worker and deletes incognito startup after %s",
    async (interruption) => {
      const dispatch = createDeferred<{ placement: ReturnType<typeof createStartupPlacement> }>();
      const request = vi.fn((method: string) => {
        if (method === "sessions.dispatch") {
          return dispatch.promise;
        }
        if (method === "sessions.describe") {
          return dispatch.promise.then(() => ({
            session: {
              sessionId: "physical-startup-session",
              placement: createStartupPlacement("active", 2),
            },
          }));
        }
        if (method === "sessions.delete") {
          return Promise.resolve({ ok: true, deleted: true });
        }
        if (method === "sessions.reclaim" || method === "sessions.patch") {
          return Promise.resolve({ ok: true });
        }
        throw new Error(`unexpected method ${method}`);
      });
      const { key, startup, input, gateway } = createPlacementStartupHarness(request);
      sessionStorage.clear();
      startup.start({ ...input, persistRecovery: false });
      await vi.waitFor(() => {
        expect(request).toHaveBeenCalledWith("sessions.dispatch", expect.anything());
      });

      if (interruption === "transport reconnect") {
        gateway.snapshot.phase = "reconnecting";
        vi.mocked(gateway.subscribe).mock.calls[0]?.[0](gateway.snapshot);
        gateway.snapshot.phase = "connected";
        vi.mocked(gateway.subscribe).mock.calls[0]?.[0](gateway.snapshot);
      } else {
        const nextSnapshot = {
          ...gateway.snapshot,
          client: {
            request: vi.fn(),
            recoveryScope: "principal-a",
            recoveryScopeReady: true,
          },
        };
        (gateway as unknown as { snapshot: typeof nextSnapshot }).snapshot = nextSnapshot;
        vi.mocked(gateway.subscribe).mock.calls[0]?.[0](nextSnapshot as never);
      }
      dispatch.resolve({ placement: createStartupPlacement("active", 2) });

      await vi.waitFor(() => {
        expect(request).toHaveBeenCalledWith("sessions.reclaim", {
          key,
          agentId: input.recovery.agentId,
        });
        expect(request).toHaveBeenCalledWith("sessions.patch", {
          key,
          agentId: input.recovery.agentId,
          archived: true,
          expectedSessionId: "physical-startup-session",
        });
        expect(request).toHaveBeenCalledWith("sessions.delete", {
          key,
          agentId: input.recovery.agentId,
          deleteTranscript: true,
          expectedSessionId: "physical-startup-session",
          archivedOnly: true,
        });
        expect(startup.hasPendingTurn(key)).toBe(false);
      });
      expect(startup.get(key)).toMatchObject({
        phase: "cancelled",
        retryable: false,
        initialTurn: { text: input.recovery.message, sendState: "failed" },
        error: expect.stringContaining("Session setup was interrupted"),
      });
      expect(request).not.toHaveBeenCalledWith(
        "sessions.patch",
        expect.objectContaining({ archived: false }),
      );
      expect(request).not.toHaveBeenCalledWith("sessions.abort", expect.anything());
      expect(request).not.toHaveBeenCalledWith("environments.destroy", expect.anything());
      expect(sessionStorage.length).toBe(0);
      const completedRequests = request.mock.calls.length;
      startup.retry(key);
      startup.pause(key, "late pause", {
        readSessionPlacementRecovery,
        pauseSessionPlacementRecovery,
      });
      startup.resumeRecovery();
      startup.start({ ...input, persistRecovery: false });
      await flushStartupMicrotasks();
      expect(request).toHaveBeenCalledTimes(completedRequests);
      expect(startup.get(key)?.phase).toBe("cancelled");
      Object.assign(gateway, { connectionRevision: gateway.connectionRevision + 1 });
      expect(startup.get(key)).toBeNull();
      startup.dispose();
    },
  );
});

describe("stored initial-turn outbox guards", () => {
  useChatSendBrowserFixture();

  it.each(["memory", "storage"] as const)(
    "keeps %s placement raw while blocking its stored address",
    async (kind) => {
      const moduleLoad = createDeferred<RuntimeModule>();
      const fake = createFakeRuntime();
      const { startup, input, gateway } = createPlacementStartupHarness(vi.fn(), {
        loadRuntime: () => moduleLoad.promise,
      });
      sessionStorage.clear();
      const first = "agent:cloud:main:thread:$Ab";
      const second = "agent:cloud:main:thread:$ab";
      const recovery = { ...input.recovery, sessionKey: first };
      if (kind === "memory") {
        startup.start({ ...input, recovery, persistRecovery: false });
      } else {
        expect(writeSessionPlacementRecovery(recovery)).toBe(true);
        startup.resumeRecovery();
      }
      expect(startup.hasPendingTurn(first)).toBe(true);
      expect(startup.hasPendingTurn(second)).toBe(false);
      expect(startup.hasPendingStoredTurn(first)).toBe(true);
      expect(startup.hasPendingStoredTurn(second)).toBe(true);
      const host = makeChatHost({
        sessionKey: first,
        requestHandlers: {},
        chatQueue: [
          {
            id: "pending-placement",
            text: "Queued later",
            createdAt: 1,
            sendState: "waiting-idle",
          },
        ],
        hasPendingInitialTurn: (key) => startup.hasPendingTurn(key),
        hasPendingStoredInitialTurn: (key) => startup.hasPendingStoredTurn(key),
      });
      admitHostQueueItems(host);
      const outbox = expectDefined(listStoredChatOutboxes(host)[0], "stored placement outbox");
      const item = expectDefined(outbox.queue[0], "stored queued input");
      expect(outbox.sessionKey).toBe(first.toLowerCase());
      expect(finishChatDeliveryAdmission(host, item, "durable", outbox.sessionKey)).toBe("pending");
      Object.assign(gateway, { connectionRevision: gateway.connectionRevision + 1 });
      expect(startup.hasPendingStoredTurn(second)).toBe(false);
      startup.dispose();
      moduleLoad.resolve({ default: fake.factory });
      await flushStartupMicrotasks();
      expect(fake.factory).not.toHaveBeenCalled();
    },
  );

  it("keeps a second live Matrix placement pending after its folded sibling retires", async () => {
    const request = vi.fn(() => new Promise(() => {}));
    const { startup, input } = createPlacementStartupHarness(request);
    sessionStorage.clear();
    const first = "agent:cloud:main:thread:$Ab";
    const second = "agent:cloud:main:thread:$ab";
    startup.start({
      ...input,
      recovery: { ...input.recovery, sessionKey: first, messageId: "first" },
    });
    startup.start({
      ...input,
      recovery: { ...input.recovery, sessionKey: second, messageId: "second" },
    });
    await flushStartupMicrotasks();
    expect(startup.hasPendingTurn(first)).toBe(true);
    expect(startup.hasPendingTurn(second)).toBe(true);
    startup.discard(first);
    expect(startup.hasPendingTurn(first)).toBe(false);
    expect(startup.hasPendingStoredTurn(first)).toBe(true);
    expect(startup.hasPendingTurn(second)).toBe(true);
    startup.dispose();
  });
});
