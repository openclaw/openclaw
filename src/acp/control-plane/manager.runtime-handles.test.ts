import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  formatAcpErrorChain,
  formatAcpRuntimeErrorText,
  readAcpDisconnectCause,
} from "../runtime/errors.js";
import { createAcceptedFixture } from "./manager.ownership.test-support.js";
import {
  AcpRuntimeError,
  AcpSessionManager,
  baseCfg,
  createRuntime,
  disposeAcpSessionManagerInstance,
  expectCalledWith,
  hoisted,
  installAcpSessionManagerTestLifecycle,
  readySessionMeta,
  resolvedIdentity,
  runtimeHandle,
  runtimeTurn,
  type OpenClawConfig,
  type SessionAcpMeta,
} from "./manager.test-helpers.js";
import type { AcpRunTurnInput, WriteManagerSessionMeta } from "./manager.types.js";

const backendFailure = () => ({
  status: "failed" as const,
  error: { code: "ACP_TURN_FAILED", message: "backend unavailable" },
});

describe("AcpSessionManager runtime handles", () => {
  installAcpSessionManagerTestLifecycle();

  function fixture(overrides: Partial<SessionAcpMeta> = {}, cfg: OpenClawConfig = baseCfg) {
    return createAcceptedFixture({
      sessionKey: `agent:${overrides.agent ?? "codex"}:acp:runtime-handles`,
      meta: overrides,
      cfg,
    });
  }

  it("reuses idle handles across policy edits but replaces a changed backend owner", async () => {
    const f = fixture();
    const allowlistCfg = {
      ...baseCfg,
      tools: { exec: { mode: "allowlist", safeBins: ["git"] } },
    } satisfies OpenClawConfig;
    const denyCfg = {
      ...baseCfg,
      tools: { exec: { mode: "deny", safeBins: ["node"] } },
    } satisfies OpenClawConfig;
    await f.run("first", { cfg: allowlistCfg });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 24 * 60 * 60 * 1_000);
    try {
      await f.run("second", { cfg: denyCfg });
    } finally {
      clock.mockRestore();
    }
    expect(f.ensureSession).toHaveBeenCalledOnce();
    expect(f.runTurn).toHaveBeenCalledTimes(2);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.manager.getObservabilitySnapshot().runtimeCache).toEqual({
      activeSessions: 1,
      idleTtlMs: 0,
      evictedTotal: 0,
    });
    const successor = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: successor.runtime,
    });
    await f.run("third", { cfg: denyCfg });
    expect(successor.ensureSession).toHaveBeenCalledOnce();
    expect(successor.runTurn).toHaveBeenCalledOnce();
    expectCalledWith(f.close, { reason: "runtime-handle-replaced" });
  });

  it("disposes every retained handle and cancels the active turn before its close", async () => {
    const f = fixture();
    const idleSessionKey = "agent:claude:acp:idle";
    const persisted = new Map<string, SessionAcpMeta>();
    hoisted.readAcpSessionEntryMock.mockImplementation(
      ({ sessionKey }: { sessionKey: string }) => ({
        sessionKey,
        storeSessionKey: sessionKey,
        acp: persisted.get(sessionKey) ?? readySessionMeta(),
      }),
    );
    hoisted.upsertAcpSessionMetaMock.mockImplementation(
      async (input: Parameters<WriteManagerSessionMeta>[0]) => {
        const current = persisted.get(input.sessionKey) ?? readySessionMeta();
        const entry = { sessionId: input.sessionKey, updatedAt: 1, acp: current };
        const next = input.mutate(current, entry);
        if (next) {
          persisted.set(input.sessionKey, next);
        }
        return { ...entry, acp: next ?? current };
      },
    );
    const entered = createDeferred();
    const release = createDeferred();
    const lifecycle: string[] = [];
    f.runTurn.mockImplementation(async function* ({ handle }) {
      if (handle.sessionKey === f.target.sessionKey) {
        entered.resolve();
        await release.promise;
      }
      yield { type: "done" };
    });
    f.cancel.mockImplementation(async ({ handle }) => {
      lifecycle.push(`cancel:${handle.sessionKey}`);
      release.resolve();
    });
    f.close.mockImplementation(async ({ handle }) => {
      lifecycle.push(`close:${handle.sessionKey}`);
    });
    await f.run("idle", { sessionKey: idleSessionKey });
    const active = f.run("active");
    const settled = Promise.allSettled([active]);
    try {
      await entered.promise;
      await disposeAcpSessionManagerInstance(f.manager, "gateway-shutdown");
      await settled;
    } finally {
      release.resolve();
      await settled;
    }
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(new Set(f.close.mock.calls.map(([input]) => input.handle.sessionKey))).toEqual(
      new Set([idleSessionKey, f.target.sessionKey]),
    );
    expect(lifecycle.filter((event) => event.endsWith(f.target.sessionKey))).toEqual([
      `cancel:${f.target.sessionKey}`,
      `close:${f.target.sessionKey}`,
    ]);
    expect(f.manager.getObservabilitySnapshot().runtimeCache.activeSessions).toBe(0);
  });

  it("closes a dead cached runtime before ensuring its replacement", async () => {
    const f = fixture();
    const lifecycle: string[] = [];
    f.ensureSession
      .mockImplementationOnce(async ({ sessionKey }) => {
        lifecycle.push("ensure:old");
        return runtimeHandle(sessionKey, "runtime-old");
      })
      .mockImplementationOnce(async ({ sessionKey }) => {
        lifecycle.push("ensure:new");
        return runtimeHandle(sessionKey, "runtime-new");
      });
    f.close.mockImplementation(async ({ handle }) => {
      lifecycle.push(`close:${handle.runtimeSessionName}`);
    });
    f.getStatus
      .mockResolvedValueOnce({ summary: "status=alive", details: { status: "alive" } })
      .mockResolvedValueOnce({ summary: "status=dead", details: { status: "dead" } })
      .mockResolvedValueOnce({ summary: "status=alive", details: { status: "alive" } });
    await f.run("first");
    await f.run("second");
    expect(f.ensureSession).toHaveBeenCalledTimes(2);
    expect(f.getStatus).toHaveBeenCalledTimes(3);
    expect(f.runTurn).toHaveBeenCalledTimes(2);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledWith({
      handle: expect.objectContaining({ runtimeSessionName: "runtime-old" }),
      reason: "runtime-handle-replaced",
    });
    expect(lifecycle).toEqual(["ensure:old", "close:runtime-old", "ensure:new"]);
  });

  it("re-ensures cached handles when persisted session identity changes", async () => {
    const identity = (generation: number) =>
      resolvedIdentity({
        acpxRecordId: "record-1",
        acpxSessionId: `acpx-session-${generation}`,
        agentSessionId: `agent-session-${generation}`,
      });
    const f = fixture({ runtimeSessionName: "runtime-1", identity: identity(1) });
    for (const generation of [1, 2]) {
      f.ensureSession.mockResolvedValueOnce({
        ...runtimeHandle(f.target.sessionKey, `runtime-${generation}`),
        acpxRecordId: "record-1",
        backendSessionId: `acpx-session-${generation}`,
        agentSessionId: `agent-session-${generation}`,
      });
    }
    await f.run("first");
    f.persisted.currentMeta = readySessionMeta({
      runtimeSessionName: "runtime-2",
      identity: identity(2),
    });
    await f.run("second");
    expect(f.ensureSession).toHaveBeenCalledTimes(2);
    expect(f.runTurn).toHaveBeenCalledTimes(2);
  });

  it("resumes a name-only record on upgrade and again after the manager restarts", async () => {
    const savedName = "opaque-backend-conversation";
    const history = ["before upgrade"];
    let saved = readySessionMeta({ runtimeSessionName: savedName });
    for (const text of ["after upgrade", "after restart"]) {
      const f = fixture(structuredClone(saved));
      f.ensureSession.mockImplementation(async ({ sessionKey, persistedHandle }) =>
        runtimeHandle(sessionKey, persistedHandle?.runtimeSessionName ?? "new-conversation"),
      );
      f.runTurn.mockImplementation(async function* (turn) {
        expect(turn.handle.runtimeSessionName).toBe(savedName);
        history.push(turn.text);
        yield { type: "done" };
      });
      await f.run(text, { text });
      expect(f.ensureSession.mock.calls[0]?.[0].persistedHandle).toMatchObject({
        backend: "acpx",
        runtimeSessionName: savedName,
        sessionKey: f.target.sessionKey,
      });
      expect(f.persisted.currentMeta.identity).toBeUndefined();
      saved = structuredClone(f.persisted.currentMeta);
      await disposeAcpSessionManagerInstance(f.manager, "gateway-shutdown");
    }
    expect(history).toEqual(["before upgrade", "after upgrade", "after restart"]);
  });

  it("restores persisted identity, cwd and thinking into a new runtime after restart", async () => {
    const f = fixture({
      cwd: "/workspace/stale",
      runtimeOptions: { cwd: "/workspace/project", thinking: "high" },
      identity: resolvedIdentity({ acpxSessionId: "acpx-sid-1" }),
    });
    await f.run();
    expectCalledWith(f.ensureSession, {
      sessionKey: f.target.sessionKey,
      agent: "codex",
      resumeSessionId: "acpx-sid-1",
      cwd: "/workspace/project",
      thinking: "high",
    });
    expect(f.prepareFreshSession).not.toHaveBeenCalled();
    expect(f.persisted.currentMeta.identity?.acpxSessionId).toBe("acpx-sid-1");
    await expect(f.manager.getSessionStatus(f.target)).resolves.toMatchObject({
      identity: { acpxSessionId: "acpx-sid-1" },
    });
  });

  it("does not resurrect source identity when the destination returns no identifiers", async () => {
    const cfg = {
      acp: { ...baseCfg.acp, backend: "destination-backend" },
    } satisfies OpenClawConfig;
    const f = fixture(
      {
        backend: "source-backend",
        runtimeSessionName: "source-runtime",
        identity: resolvedIdentity({
          acpxRecordId: "source-record",
          acpxSessionId: "source-session",
          agentSessionId: "source-agent-session",
        }),
      },
      cfg,
    );
    f.ensureSession.mockImplementation(async ({ sessionKey }) =>
      runtimeHandle(sessionKey, "destination-runtime", { backend: "destination-backend" }),
    );
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "destination-backend",
      runtime: f.runtime,
    });
    await f.run();
    expect(f.prepareFreshSession).not.toHaveBeenCalled();
    expect(f.ensureSession.mock.calls[0]?.[0].resumeSessionId).toBeUndefined();
    expect(f.runTurn.mock.calls[0]?.[0].handle).not.toHaveProperty("agentSessionId");
    expect(f.persisted.currentMeta).toMatchObject({
      backend: "destination-backend",
      runtimeSessionName: "destination-runtime",
    });
    expect(f.persisted.currentMeta.identity).toBeUndefined();
  });

  it.each([
    { agent: "codex", model: "openai/gpt-5.4", supportsModel: true },
    { agent: "opencode", model: "inherited/default", supportsModel: false },
  ])(
    "preserves legacy $agent model state across status and turn restart",
    async ({ agent, model, supportsModel }) => {
      const f = fixture({ agent });
      f.ensureSession.mockImplementation(async (input) => {
        if (!supportsModel && input.modelExplicit) {
          throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Backend has no model capability");
        }
        return {
          ...runtimeHandle(input.sessionKey, "legacy-runtime"),
          backendSessionId: "legacy-session",
        };
      });
      if (!supportsModel) {
        f.setConfigOption.mockRejectedValue(
          new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "Model replay is unsupported"),
        );
      }
      await f.manager.initializeSession({
        ...f.target,
        agent,
        mode: "persistent",
        runtimeOptions: { model },
        modelExplicit: supportsModel,
      });
      expect(f.persisted.currentMeta.runtimeOptions?.model).toBe(model);
      for (const [index, manager] of [f.manager, new AcpSessionManager()].entries()) {
        await expect(manager.getSessionStatus(f.target)).resolves.toMatchObject({
          runtimeOptions: { model },
        });
        const turn = manager.runTurn({
          ...f.target,
          provenance: "system",
          mode: "prompt",
          text: "work",
          requestId: `model-replay-${index}`,
        });
        if (supportsModel) {
          await turn;
        } else {
          await expect(turn).rejects.toMatchObject({ code: "ACP_BACKEND_UNSUPPORTED_CONTROL" });
        }
      }
      expect(f.runTurn).toHaveBeenCalledTimes(supportsModel ? 2 : 0);
      expect(f.setConfigOption).toHaveBeenCalledTimes(2);
      expect(f.setConfigOption.mock.calls[1]?.[0]).toMatchObject({
        key: "model",
        value: model,
      });
      expect(f.persisted.currentMeta.runtimeOptions?.model).toBe(model);
    },
  );

  it("prefers the agent resume id then retries fresh without resurrecting stale identifiers", async () => {
    const f = fixture({
      identity: resolvedIdentity({
        acpxSessionId: "acpx-sid-stale",
        agentSessionId: "agent-sid-stale",
      }),
    });
    f.ensureSession.mockImplementation(async (input) => {
      if (input.resumeSessionId) {
        throw new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          "failed to resume persisted ACP session",
        );
      }
      return {
        ...runtimeHandle(input.sessionKey, "fresh-runtime"),
        backendSessionId: "acpx-sid-fresh",
      };
    });
    f.getStatus.mockResolvedValue({
      summary: "status=alive",
      backendSessionId: "acpx-sid-fresh",
      details: { status: "alive" },
    });
    await f.run();
    expect(f.ensureSession).toHaveBeenCalledTimes(2);
    expect(f.ensureSession.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: f.target.sessionKey,
      agent: "codex",
      resumeSessionId: "agent-sid-stale",
    });
    expect(f.ensureSession.mock.calls[1]?.[0].resumeSessionId).toBeUndefined();
    expect(f.runTurn.mock.calls[0]?.[0].handle.backendSessionId).toBe("acpx-sid-fresh");
    expect(f.runTurn.mock.calls[0]?.[0].handle.agentSessionId).toBeUndefined();
    expect(f.persisted.currentMeta.identity?.acpxSessionId).toBe("acpx-sid-fresh");
    expect(f.persisted.currentMeta.identity?.agentSessionId).toBeUndefined();
  });
});

function failoverFixture(primaryUnavailableError?: Error) {
  const sessionKey = "agent:codex:acp:failover";
  const cfg = { acp: { ...baseCfg.acp, backend: "primary", fallbacks: ["fallback"] } };
  const primary = createAcceptedFixture({
    sessionKey,
    cfg,
    meta: { backend: "primary", runtimeSessionName: "primary-runtime" },
  });
  const fallback = createRuntime();
  for (const [backend, runtime] of [
    ["primary", primary],
    ["fallback", fallback],
  ] as const) {
    runtime.ensureSession.mockImplementation(async () =>
      runtimeHandle(sessionKey, `${backend}-runtime`, { backend }),
    );
  }
  hoisted.requireAcpRuntimeBackendMock.mockImplementation((backend?: string) => {
    if (backend === "primary" && primaryUnavailableError) {
      throw primaryUnavailableError;
    }
    if (backend !== "primary" && backend !== "fallback") {
      throw new Error(`Unexpected backend ${backend}`);
    }
    return { id: backend, runtime: backend === "primary" ? primary.runtime : fallback.runtime };
  });
  return {
    primary,
    fallback,
    turn(requestId: string, observers: Pick<AcpRunTurnInput, "onEvent" | "onLifecycle"> = {}) {
      return primary.run(requestId, { text: requestId, ...observers });
    },
  };
}

describe("AcpSessionManager backend failover", () => {
  installAcpSessionManagerTestLifecycle();

  it.each([
    "confirmed",
    "silent",
    "stream-close",
    "runtime-close",
    "text",
    "tool",
    "state",
    "drift",
    "nonretryable",
    "auth",
    "config",
  ] as const)(
    "handles a submitted ACP failure after %s without replaying effects",
    async (phase) => {
      const f = failoverFixture();
      if (phase === "runtime-close") {
        f.primary.close.mockRejectedValueOnce(new Error("worker still active"));
      }
      const message =
        phase === "auth"
          ? "authentication required"
          : phase === "config"
            ? "invalid configuration"
            : "acpx exited with code 1";
      const startTurn = vi.fn<NonNullable<typeof f.primary.runtime.startTurn>>((input) =>
        runtimeTurn(input.requestId, {
          promptStarted: Promise.resolve().then(() => {
            input.handle.lastRequestId = phase === "drift" ? "another-request" : input.requestId;
          }),
          events: (async function* () {
            if (phase === "text") {
              yield { type: "text_delta" as const, text: "partial" };
            }
            if (phase === "tool") {
              yield { type: "tool_call" as const, text: "write" };
            }
            if (phase === "state") {
              yield { type: "status" as const, tag: "compaction_update", text: "compacted" };
            }
          })(),
          closeStream: async () => {
            if (phase === "stream-close") {
              throw new Error("stream still active");
            }
          },
          result: Promise.resolve({
            status: "failed",
            ...(phase === "silent" ? {} : { replaySafe: true }),
            error: {
              code: "ACP_TURN_FAILED",
              message,
              ...(phase === "silent" ? { retryable: true } : {}),
              ...(phase === "nonretryable" ? { retryable: false } : {}),
            },
          }),
        }),
      );
      f.primary.runtime.startTurn = startTurn;
      const onEvent = vi.fn();
      const operation = f.turn(phase, { onEvent });
      if (phase === "confirmed") {
        await operation;
        expect(f.primary.close).toHaveBeenCalledOnce();
        expect(f.primary.close).toHaveBeenCalledBefore(f.fallback.ensureSession);
        expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["done"]);
        expect(f.fallback.runTurn).toHaveBeenCalledOnce();
      } else {
        const error = await operation.catch((caught: unknown) => caught);
        const dropped = phase !== "auth" && phase !== "config";
        expect(error).toMatchObject({
          code: "ACP_TURN_FAILED",
          message,
          detailCode: dropped ? "AGENT_DISCONNECTED" : undefined,
        });
        expect(readAcpDisconnectCause(error)).toEqual(
          dropped
            ? {
                provider: "primary",
                failoverReason: "timeout",
                providerRuntimeFailureKind: "connection",
              }
            : undefined,
        );
        if (phase === "silent" || phase === "runtime-close" || phase === "stream-close") {
          expect(error).toBeInstanceOf(AcpRuntimeError);
          if (error instanceof AcpRuntimeError) {
            expect(formatAcpRuntimeErrorText(error)).toContain("Check the conversation");
          }
          expect(f.fallback.ensureSession).not.toHaveBeenCalled();
        }
        const plain = `AcpRuntimeError [ACP_TURN_FAILED]: ${message}`;
        expect(f.primary.persisted.currentMeta.lastError).toBe(plain);
        expect(formatAcpErrorChain(error)).toBe(plain);
        expect(f.fallback.runTurn).not.toHaveBeenCalled();
      }
      expect(startTurn).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])("handles an incomplete legacy stream (output=%s)", async (output) => {
    const f = failoverFixture();
    f.primary.runTurn.mockImplementation(async function* () {
      if (output) {
        yield { type: "text_delta", text: "partial" };
      }
    });
    const onEvent = vi.fn();
    await expect(f.turn("incomplete", { onEvent })).rejects.toMatchObject({
      code: "ACP_TURN_FAILED",
      message: "ACP turn ended without a terminal done event.",
      detailCode: undefined,
    });
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(output ? ["text_delta"] : []);
    expect(f.fallback.ensureSession).not.toHaveBeenCalled();
    expect(f.primary.runTurn).toHaveBeenCalledOnce();
  });

  it("does not forward a buffered error after cancellation", async () => {
    const f = failoverFixture();
    const controller = new AbortController();
    f.primary.runTurn.mockImplementation(async function* () {
      yield { type: "error", code: "ACP_TURN_FAILED", message: "acpx exited with code 1" };
      controller.abort();
    });
    const onEvent = vi.fn();
    await expect(
      f.primary.run("cancel", { signal: controller.signal, onEvent }),
    ).resolves.toBeUndefined();
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { type: "done", status: "cancelled", stopReason: "cancel" },
    ]);
    expect(f.primary.persisted.currentMeta.state).toBe("idle");
    expect(f.primary.persisted.currentMeta.lastError).toBeUndefined();
    expect(f.fallback.runTurn).not.toHaveBeenCalled();
  });

  it("settles Stop during disconnect cleanup without switching backends", async () => {
    const f = failoverFixture();
    const controller = new AbortController();
    f.primary.runtime.startTurn = ({ requestId }) =>
      runtimeTurn(requestId, {
        promptStarted: Promise.resolve(),
        result: Promise.resolve({
          status: "failed",
          replaySafe: true,
          error: { message: "acpx exited with code 1" },
        }),
      });
    f.primary.close.mockImplementationOnce(async () => controller.abort());
    const { turn, events } = f.primary.startTurn("stop-during-close", {
      signal: controller.signal,
    });
    await expect(turn).resolves.toBeUndefined();
    expect(events).toEqual([{ type: "done", status: "cancelled", stopReason: "cancel" }]);
    expect(f.primary.persisted.currentMeta.state).toBe("idle");
    expect(f.fallback.ensureSession).not.toHaveBeenCalled();
  });

  it("does not forward a trailing disconnect after done", async () => {
    const f = failoverFixture();
    f.primary.runTurn.mockImplementation(async function* () {
      yield { type: "text_delta", text: "answer" };
      yield { type: "done" };
      throw new Error("acpx exited with code 1");
    });
    const onEvent = vi.fn();
    await expect(f.turn("trailing", { onEvent })).resolves.toBeUndefined();
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["text_delta", "done"]);
    expect(f.primary.persisted.currentMeta.state).toBe("idle");
    expect(f.primary.persisted.currentMeta.lastError).toBeUndefined();
    expect(f.fallback.runTurn).not.toHaveBeenCalled();
  });

  it("keeps the last disconnect structured when both backends fail", async () => {
    const f = failoverFixture();
    for (const backend of [f.primary, f.fallback]) {
      backend.runtime.startTurn = ({ requestId }) =>
        runtimeTurn(requestId, {
          promptStarted: Promise.resolve(),
          result: Promise.resolve({
            status: "failed",
            replaySafe: true,
            error: { message: "acpx exited with code 1" },
          }),
        });
    }
    const error = await f.turn("exhausted").catch((caught: unknown) => caught);
    expect(readAcpDisconnectCause(error)).toMatchObject({
      provider: "fallback",
      providerRuntimeFailureKind: "connection",
    });
    expect(formatAcpErrorChain(error)).toContain("All ACP backends failed (2)");
    expect(formatAcpErrorChain(error)).not.toContain(" <- ");
  });

  it("reports both unavailable backends", async () => {
    const f = failoverFixture(
      new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "primary backend unavailable"),
    );
    f.fallback.ensureSession.mockRejectedValue(
      new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "fallback backend unavailable"),
    );
    const turn = f.turn("unavailable");
    await expect(turn).rejects.toMatchObject({
      code: "ACP_BACKEND_UNAVAILABLE",
      message: expect.stringMatching(/All ACP backends failed \(2\)/),
    });
    expect(f.fallback.runTurn).not.toHaveBeenCalled();
    expect(hoisted.requireAcpRuntimeBackendMock).toHaveBeenCalledWith("primary");
    expect(hoisted.requireAcpRuntimeBackendMock).toHaveBeenCalledWith("fallback");
  });

  it.each(["submitted", "output"] as const)("does not fail over after %s", async (phase) => {
    const f = failoverFixture();
    const events: unknown[] = [];
    const startTurn = vi.fn<NonNullable<typeof f.primary.runtime.startTurn>>((input) =>
      runtimeTurn(input.requestId, {
        promptStarted: Promise.resolve(),
        result: Promise.resolve(backendFailure()),
      }),
    );
    if (phase === "submitted") {
      f.primary.runtime.startTurn = startTurn;
    } else {
      f.primary.runTurn.mockImplementation(async function* () {
        yield { type: "text_delta", text: "partial" };
        throw new AcpRuntimeError("ACP_TURN_FAILED", "backend unavailable");
      });
    }
    await expect(
      f.turn(phase, {
        onEvent: (event) => {
          events.push(event);
        },
      }),
    ).rejects.toMatchObject(backendFailure().error);
    if (phase === "submitted") {
      expect(startTurn).toHaveBeenCalledOnce();
    } else {
      expect(events).toEqual([expect.objectContaining({ type: "text_delta", text: "partial" })]);
    }
    expect(f.fallback.runTurn).not.toHaveBeenCalled();
  });

  it("fails over only after rejected prompt readiness reaches canonical terminal cleanup", async () => {
    const f = failoverFixture();
    const transitions: string[] = [];
    const promptStarted = Promise.reject(new Error("backend unavailable"));
    promptStarted.catch(() => {});
    f.primary.runtime.startTurn = vi.fn((input) =>
      runtimeTurn(input.requestId, {
        promptStarted,
        result: Promise.resolve().then(() => {
          transitions.push("primary-cleaned-up");
          return backendFailure();
        }),
      }),
    );
    f.fallback.runTurn.mockImplementation(async function* () {
      transitions.push("fallback-started");
      yield { type: "done" };
    });
    const lifecycleEvents: string[] = [];
    await f.turn("unsubmitted", {
      onLifecycle: (event) => {
        lifecycleEvents.push(event.type);
      },
    });
    expect(transitions).toEqual(["primary-cleaned-up", "fallback-started"]);
    expect(lifecycleEvents).toEqual(["prompt_submitted"]);
    expect(f.fallback.runTurn).toHaveBeenCalledOnce();
  });
});
