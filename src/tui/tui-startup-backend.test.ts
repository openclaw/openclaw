import { describe, expect, it, vi } from "vitest";
import type { CommandEntry } from "../../packages/gateway-protocol/src/index.js";
import { isAbortError } from "../infra/abort-signal.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { TuiBackend } from "./tui-backend.js";
import { createDeferredTuiBackend } from "./tui-startup-backend.js";

function createFakeBackend(url = "ws://127.0.0.1:18789"): TuiBackend {
  return {
    connection: { url },
    start: vi.fn(),
    stop: vi.fn(),
    subscribeSessionEvents: vi.fn(async () => ({ ok: true })),
    sendChat: vi.fn(async () => ({ runId: "run-1" })),
    abortChat: vi.fn(async () => ({ ok: true, aborted: false })),
    loadHistory: vi.fn(async () => ({ messages: [] })),
    listSessions: vi.fn(async () => ({ ts: 0, path: "", count: 0, sessions: [] })),
    describeSession: vi.fn(async () => ({ session: null })),
    listAgents: vi.fn(async () => ({
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender" as const,
      agents: [],
    })),
    patchSession: vi.fn(async () => ({
      ok: true as const,
      path: "",
      key: "agent:main:main",
      entry: { sessionId: "sess-1", updatedAt: 1 },
    })),
    createSession: vi.fn(async () => ({ ok: true })),
    resetSession: vi.fn(async () => ({ ok: true })),
    getGatewayStatus: vi.fn(async () => ({})),
    listModels: vi.fn(async () => []),
    getKnownModels: vi.fn(() => [{ id: "m1", name: "M1", provider: "p1" }]),
    listCommands: vi.fn(async () => []),
    listPluginApprovals: vi.fn(async () => []),
    listQuestions: vi.fn(async () => ({ questions: [] })),
    listTaskSuggestions: vi.fn(async () => []),
  };
}

describe("createDeferredTuiBackend", () => {
  it("loads asynchronously, forwards handlers, updates connection url, and delegates calls", async () => {
    const gate = createDeferredCore<TuiBackend>();
    const onLoaded = vi.fn();
    const backend = createFakeBackend("ws://gateway.example:18789");

    const deferred = createDeferredTuiBackend({
      mode: "gateway",
      initialUrl: "gateway",
      load: () => gate.promise,
      onLoaded,
    });

    expect(deferred.connection.url).toBe("gateway");
    expect(deferred.isLoaded).toBe(false);
    expect(deferred.getKnownModels?.()).toBeUndefined();
    expect(deferred.subscribeSessionEvents).toBeTypeOf("function");
    expect(deferred.runGoalCommand).toBeUndefined();

    const onConnected = vi.fn();
    const onEvent = vi.fn();
    deferred.onConnected = onConnected;
    deferred.onEvent = onEvent;

    deferred.start();
    const agentsPromise = deferred.listAgents();

    gate.resolve(backend);
    await expect(agentsPromise).resolves.toEqual({
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [],
    });

    expect(deferred.isLoaded).toBe(true);
    expect(deferred.connection.url).toBe("ws://gateway.example:18789");
    expect(onLoaded).toHaveBeenCalledWith(backend);
    expect(backend.start).toHaveBeenCalledOnce();
    expect(backend.onConnected).toBe(onConnected);
    expect(backend.onEvent).toBe(onEvent);
    expect(deferred.getKnownModels?.()).toEqual([{ id: "m1", name: "M1", provider: "p1" }]);
    await expect(deferred.listQuestions?.()).resolves.toEqual({ questions: [] });
    await expect(deferred.getQuestion?.("missing")).rejects.toThrow(
      "TUI backend does not support getQuestion",
    );
  });

  it.each(["local", "gateway"] as const)(
    "lists the selected session's commands in %s mode",
    async (mode) => {
      const review: CommandEntry = {
        name: "review",
        description: "Review changes",
        source: "skill",
        scope: "text",
        acceptsArgs: false,
        skillReferenceable: true,
      };
      const backend = createFakeBackend();
      backend.listCommands = async (opts) =>
        opts?.agentId === "work" &&
        opts.sessionKey === "agent:work:main" &&
        opts.scope === "text" &&
        opts.includeArgs === false
          ? [review]
          : [];
      const deferred = createDeferredTuiBackend({
        mode,
        initialUrl: mode,
        load: async () => backend,
      });

      await expect(
        deferred.listCommands?.({
          agentId: "work",
          sessionKey: "agent:work:main",
          scope: "text",
          includeArgs: false,
        }),
      ).resolves.toEqual([review]);
    },
  );

  it("stops cleanly while backend load is still pending with zero unhandled rejections", async () => {
    const gate = createDeferredCore<TuiBackend>();
    const onLoadError = vi.fn();
    const backend = createFakeBackend();

    const deferred = createDeferredTuiBackend({
      mode: "local",
      initialUrl: "local embedded",
      load: () => gate.promise,
      onLoadError,
    });

    expect(deferred.subscribeSessionEvents).toBeUndefined();
    expect(deferred.getKnownModels).toBeUndefined();
    expect(deferred.runGoalCommand).toBeTypeOf("function");

    deferred.start();
    const pendingCall = deferred.listModels();

    const stopPromise = deferred.stop();
    await expect(pendingCall).rejects.toSatisfy(isAbortError);

    gate.resolve(backend);
    await stopPromise;

    expect(backend.start).not.toHaveBeenCalled();
    expect(backend.stop).toHaveBeenCalledOnce();
    expect(onLoadError).not.toHaveBeenCalled();
  });

  it("reports load errors only when not stopped", async () => {
    const gate = createDeferredCore<TuiBackend>();
    const onLoadError = vi.fn();
    const error = new Error("missing gateway credentials");

    const deferred = createDeferredTuiBackend({
      mode: "gateway",
      initialUrl: "gateway",
      load: () => gate.promise,
      onLoadError,
    });

    deferred.start();
    gate.reject(error);
    await vi.waitFor(() => {
      expect(onLoadError).toHaveBeenCalledWith(error);
    });
  });

  it("swallows load rejection after stop without calling onLoadError", async () => {
    const gate = createDeferredCore<TuiBackend>();
    const onLoadError = vi.fn();

    const deferred = createDeferredTuiBackend({
      mode: "gateway",
      initialUrl: "gateway",
      load: () => gate.promise,
      onLoadError,
    });

    deferred.start();
    const stopPromise = deferred.stop();
    gate.reject(new Error("aborted bootstrap"));
    await expect(stopPromise).resolves.toBeUndefined();
    expect(onLoadError).not.toHaveBeenCalled();
  });

  it("deduplicates repeated start() calls and gates RPCs until onLoaded and backend.start() finish", async () => {
    const loadGate = createDeferredCore<TuiBackend>();
    const onLoadedGate = createDeferredCore();
    const order: string[] = [];
    const backend = createFakeBackend();
    backend.start = vi.fn(() => {
      order.push("backend.start");
    });
    backend.listAgents = vi.fn(async () => {
      order.push("listAgents");
      return { defaultId: "main", mainKey: "main", scope: "per-sender" as const, agents: [] };
    });
    const load = vi.fn(() => loadGate.promise);
    const onLoaded = vi.fn(async () => {
      order.push("onLoaded:begin");
      await onLoadedGate.promise;
      order.push("onLoaded:end");
    });

    const deferred = createDeferredTuiBackend({
      mode: "gateway",
      initialUrl: "gateway",
      load,
      onLoaded,
    });

    deferred.start();
    deferred.start();
    const agentsPromise = deferred.listAgents();

    loadGate.resolve(backend);
    await vi.waitFor(() => {
      expect(onLoaded).toHaveBeenCalledOnce();
    });
    expect(backend.start).not.toHaveBeenCalled();
    expect(backend.listAgents).not.toHaveBeenCalled();

    onLoadedGate.resolve();
    await agentsPromise;

    expect(load).toHaveBeenCalledOnce();
    expect(backend.start).toHaveBeenCalledOnce();
    expect(order).toEqual(["onLoaded:begin", "onLoaded:end", "backend.start", "listAgents"]);
  });
});
