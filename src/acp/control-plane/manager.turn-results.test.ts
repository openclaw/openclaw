import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AcpRuntimeEvent,
  AcpRuntimeTurn,
  AcpRuntimeTurnResult,
} from "@openclaw/acp-core/runtime/types";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { ACPX_STALE_HANDLE, AcpRuntimeError } from "../runtime/errors.js";
import * as acpPromptBootstrap from "./acp-prompt-bootstrap.js";
import { createAcceptedFixture } from "./manager.ownership.test-support.js";
import {
  extractStatesFromUpserts,
  installAcpSessionManagerTestLifecycle,
  mockParentedAcpSessionEntries,
  readySessionMeta,
  resolvedIdentity,
  runtimeHandle,
  runtimeTurn as turn,
} from "./manager.test-helpers.js";

const runtimeExit = { code: "ACP_TURN_FAILED", message: "acpx exited with code 1" };

describe("AcpSessionManager turn results", () => {
  installAcpSessionManagerTestLifecycle();

  function setupRuntime(meta = readySessionMeta(), sessionKey = "agent:codex:acp:session-1") {
    const f = createAcceptedFixture({ sessionKey, meta });
    const run = (overrides: Partial<Parameters<typeof f.manager.runTurn>[0]> = {}) =>
      f.run("turn-result", { text: "Do work", ...overrides });
    const start = (result: (requestId: string) => Partial<AcpRuntimeTurn> = () => ({})) => {
      const startTurn = vi.fn<NonNullable<typeof f.runtime.startTurn>>((input) =>
        turn(input.requestId, result(input.requestId)),
      );
      f.runtime.startTurn = startTurn;
      return startTurn;
    };
    return { ...f, sessionKey, sessionMeta: f.persisted, run, start };
  }

  function parentSession(
    sessionKey: string,
    state: ReturnType<typeof setupRuntime>["sessionMeta"],
  ) {
    mockParentedAcpSessionEntries({
      childSessionKey: sessionKey,
      parentSessionKey: "agent:main:main",
      state,
    });
  }

  function setupPersistentRuntime(
    cursors?: readonly [string | null | undefined, string | null | undefined],
  ) {
    const sessionKey = "agent:claude:acp:binding:discord:default:retry-no-session";
    const state = setupRuntime(
      readySessionMeta({
        agent: "claude",
        runtimeSessionName: sessionKey,
        identity: resolvedIdentity({ acpxSessionId: "acpx-sid-stale" }),
      }),
      sessionKey,
    );
    const ensureMeta: (typeof state.sessionMeta.currentMeta)[] = [];
    state.ensureSession.mockImplementation(async (input) => {
      ensureMeta.push(state.sessionMeta.currentMeta);
      return runtimeHandle(input.sessionKey, `${input.sessionKey}:${input.mode}:runtime`, {
        backendSessionId: input.resumeSessionId ? "acpx-sid-stale" : "acpx-sid-fresh",
        lastRequestId: cursors?.[input.resumeSessionId ? 0 : 1],
      });
    });
    state.getStatus.mockResolvedValue({
      summary: "status=alive",
      backendSessionId: "acpx-sid-fresh",
      details: { status: "alive" },
    });
    return { state, meta: state.sessionMeta, sessionKey, ensureMeta };
  }

  it("rejects expired admission before submitting to the runtime", async () => {
    const state = setupRuntime();
    const startTurn = state.start();
    const onBeforePrompt = vi.fn(() => {
      throw new Error("gateway admission deadline elapsed");
    });
    await expect(state.run({ onBeforePrompt })).rejects.toThrow(
      "gateway admission deadline elapsed",
    );
    expect(onBeforePrompt).toHaveBeenCalledOnce();
    expect(startTurn).not.toHaveBeenCalled();
    expect(state.runTurn).not.toHaveBeenCalled();
  });

  it("notifies submission after readiness and finishes work despite an observer failure", async () => {
    const state = setupRuntime();
    const transitions: string[] = [];
    const result = createDeferred<AcpRuntimeTurnResult>();
    const startTurn = state.start(() => {
      transitions.push("turn-created");
      return {
        promptStarted: Promise.resolve().then(() => {
          transitions.push("prompt-started");
        }),
        result: result.promise,
      };
    });
    await expect(
      state.run({
        onBeforePrompt: () => {
          transitions.push("admission-accepted");
        },
        onLifecycle: () => {
          transitions.push("observer-failed");
          queueMicrotask(() => {
            transitions.push("turn-cleaned-up");
            result.resolve({ status: "completed" });
          });
          throw new Error("lifecycle observer unavailable");
        },
      }),
    ).resolves.toBeUndefined();
    expect(transitions).toEqual([
      "admission-accepted",
      "turn-created",
      "prompt-started",
      "observer-failed",
      "turn-cleaned-up",
    ]);
    expect(startTurn).toHaveBeenCalledOnce();
    expect(state.ensureSession).toHaveBeenCalledOnce();
  });

  it.each(["pending", "rejected"] as const)(
    "retries only after canonical cleanup with %s readiness, without publishing abandoned submission",
    async (readiness) => {
      const state = setupRuntime();
      const promptStarted = createDeferred();
      const result = createDeferred<AcpRuntimeTurnResult>();
      const created = createDeferred();
      const closing = createDeferred();
      const onLifecycle = vi.fn();
      let attempt = 0;
      const startTurn = state.start(() => {
        if (attempt++ > 0) {
          return { promptStarted: Promise.resolve() };
        }
        created.resolve();
        return {
          promptStarted: promptStarted.promise,
          result: result.promise,
          closeStream: vi.fn(async () => {
            closing.resolve();
          }),
        };
      });
      const operation = state.run({ onLifecycle });
      const failure = { status: "failed" as const, error: runtimeExit };
      try {
        await created.promise;
        if (readiness === "rejected") {
          promptStarted.reject(new Error(failure.error.message));
          await closing.promise;
        }
        expect(startTurn).toHaveBeenCalledOnce();
        expect(onLifecycle).not.toHaveBeenCalled();
        result.resolve(failure);
        await operation;
        expect(startTurn).toHaveBeenCalledTimes(2);
        expect(state.ensureSession).toHaveBeenCalledTimes(2);
        expect(onLifecycle).toHaveBeenCalledOnce();
        promptStarted.resolve();
        await Promise.resolve();
        expect(onLifecycle).toHaveBeenCalledOnce();
      } finally {
        promptStarted.resolve();
        result.resolve(failure);
        await operation.catch(() => {});
      }
    },
  );

  it("does not replay a submitted parented prompt after an early runtime exit", async () => {
    await withStateDirEnv("openclaw-acp-manager-", async () => {
      const state = setupRuntime();
      parentSession(state.sessionKey, state.sessionMeta);
      const startTurn = state.start(() => ({
        promptStarted: Promise.resolve(),
        result: Promise.resolve({ status: "failed", error: runtimeExit }),
      }));
      await expect(state.run()).rejects.toMatchObject({
        code: "ACP_TURN_FAILED",
        message: "acpx exited with code 1",
      });
      expect(state.ensureSession).toHaveBeenCalledOnce();
      expect(startTurn).toHaveBeenCalledOnce();
    });
  });

  it.each(["completed", "cancelled"] as const)(
    "drains parented output before publishing the %s terminal result",
    async (status) => {
      await withStateDirEnv("openclaw-acp-manager-", async () => {
        const state = setupRuntime();
        parentSession(state.sessionKey, state.sessionMeta);
        const closed = createDeferred();
        let streamClosed = false;
        const closeStream = vi.fn(async () => {
          streamClosed = true;
          closed.resolve();
        });
        const result: AcpRuntimeTurnResult =
          status === "completed" ? { status, stopReason: "end_turn" } : { status };
        const output = { type: "text_delta", stream: "output", text: "partial output" } as const;
        state.start(() => ({
          events: (async function* () {
            await Promise.resolve();
            if (streamClosed) {
              return;
            }
            yield output;
            if (status === "completed") {
              await closed.promise;
            }
          })(),
          result: Promise.resolve(result),
          closeStream,
        }));
        const events: AcpRuntimeEvent[] = [];
        await state.run({
          onEvent: (event) => {
            events.push(event);
          },
        });
        expect(state.runTurn).not.toHaveBeenCalled();
        expect(closeStream).toHaveBeenCalledWith({ reason: `turn-result-${status}` });
        expect(events).toEqual([output, { type: "done", ...result }]);
        const states = extractStatesFromUpserts();
        expect(states).toEqual(expect.arrayContaining(["running", "idle"]));
        expect(states).not.toContain("error");
      });
    },
  );

  it.each([
    ["incomplete stream", "ACP turn ended without a terminal done event."],
    ["generic Internal error without resume-required detail", "Internal error"],
  ])("does not retry or discard a persistent session after %s", async (kind, message) => {
    const { state } = setupPersistentRuntime();
    state.runTurn.mockImplementation(async function* () {
      if (kind !== "incomplete stream") {
        yield { type: "error", code: "ACP_TURN_FAILED", message };
      }
    });
    await expect(state.run()).rejects.toMatchObject({ code: "ACP_TURN_FAILED", message });
    if (kind === "incomplete stream") {
      const states = extractStatesFromUpserts();
      expect(states).toContain("running");
      expect(states.at(-1)).toBe("error");
    }
    expect(state.prepareFreshSession).not.toHaveBeenCalled();
    expect(state.ensureSession).toHaveBeenCalledOnce();
    if (kind !== "incomplete stream") {
      expect(state.runTurn).toHaveBeenCalledOnce();
    }
  });

  it("marks the session errored when runtime initialization fails before turn start", async () => {
    const state = setupRuntime(readySessionMeta({ state: "running" }));
    state.ensureSession.mockRejectedValue(new Error("acpx exited with code 1"));
    await expect(state.run()).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: "acpx exited with code 1",
    });
    const states = extractStatesFromUpserts();
    expect(states).not.toContain("running");
    expect(states.at(-1)).toBe("error");
  });

  const staleHandle = new AcpRuntimeError("ACP_TURN_FAILED", "stale record", {
    detailCode: ACPX_STALE_HANDLE,
  });
  const failedBeforeSend = () => ({
    promptStarted: Promise.reject(staleHandle),
    result: Promise.resolve({ status: "failed" as const, error: staleHandle }),
  });

  it.each(["first", "drifted"])(
    "retains the prior turn cursor after status eviction (rebound=%s)",
    async (rebound) => {
      const { state } = setupPersistentRuntime([undefined, rebound]);
      state.getStatus.mockResolvedValue({ summary: "alive" });
      const start = state.start();
      await state.run({ requestId: "first" });
      expect(start.mock.calls[0]?.[0].handle.lastRequestId).toBe("first");
      if (rebound === "first") {
        state.getStatus.mockRejectedValueOnce(staleHandle);
      } else {
        state.getStatus.mockResolvedValueOnce({
          backendSessionId: "foreign",
          lastRequestId: "drifted",
        });
      }
      const ensure = state.ensureSession.getMockImplementation()!;
      state.ensureSession.mockImplementationOnce(async (input) => ({
        ...(await ensure(input)),
        lastRequestId: "first",
      }));
      start.mockImplementationOnce((input) => {
        input.handle.lastRequestId = undefined;
        return turn(input.requestId, failedBeforeSend());
      });
      const next = state.run({ requestId: "second" });
      if (rebound === "first") {
        await next;
        expect(start).toHaveBeenCalledTimes(3);
        expect(start.mock.calls[2]?.[0].handle.lastRequestId).toBe("second");
      } else {
        await expect(next).rejects.toMatchObject({
          detailCode: AcpRuntimeError.sessionChangedBeforeSend,
        });
        expect(start).toHaveBeenCalledTimes(2);
      }
      expect(state.ensureSession).toHaveBeenCalledTimes(3);
      expect(state.ensureSession.mock.calls[2]?.[0].persistedHandle).toBeUndefined();
    },
  );

  it("never resets the replacement when re-opening after an ownership eviction fails", async () => {
    const { state } = setupPersistentRuntime();
    state.getStatus.mockResolvedValue({ summary: "alive" });
    await state.run({ requestId: "first" });
    state.getStatus.mockRejectedValueOnce(staleHandle);
    const missing = new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "missing target", {
      detailCode: "SESSION_RESUME_REQUIRED",
    });
    state.ensureSession.mockRejectedValue(missing);
    await expect(state.run({ requestId: "second" })).rejects.toMatchObject({
      detailCode: "SESSION_RESUME_REQUIRED",
    });
    expect(state.ensureSession).toHaveBeenCalledTimes(2);
    expect(state.ensureSession.mock.calls[1]?.[0].persistedHandle).toBeUndefined();
    expect(state.ensureSession.mock.calls[1]?.[0].resumeSessionId).toBeUndefined();
    expect(state.prepareFreshSession).not.toHaveBeenCalled();
    expect(state.runTurn).toHaveBeenCalledOnce();
    state.ensureSession.mockResolvedValueOnce(
      runtimeHandle(state.sessionKey, "replacement", { lastRequestId: "someone-else" }),
    );
    await expect(state.run({ requestId: "third" })).rejects.toMatchObject({
      detailCode: AcpRuntimeError.sessionChangedBeforeSend,
    });
    expect(state.ensureSession.mock.calls[2]?.[0].persistedHandle).toBeUndefined();
    expect(state.close).not.toHaveBeenCalled();
    expect(state.runTurn).toHaveBeenCalledOnce();
  });

  it("drops the old eviction guard when an accepted replacement prompt is cancelled", async () => {
    const { state } = setupPersistentRuntime([undefined, "first"]);
    state.getStatus.mockResolvedValue({ summary: "alive" });
    const start = state.start();
    await state.run({ requestId: "first" });
    state.getStatus.mockRejectedValueOnce(staleHandle);
    start.mockImplementationOnce((input) => {
      input.handle.lastRequestId = input.requestId;
      return turn(input.requestId, {
        promptStarted: Promise.resolve(),
        result: Promise.resolve({ status: "cancelled" }),
      });
    });
    await state.run({ requestId: "second" });
    await state.run({ requestId: "third" });
    expect(state.ensureSession).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("preserves the cursor recorded by the runtime when a later status omits it", async () => {
    const { state } = setupPersistentRuntime();
    state.getStatus.mockResolvedValue({ summary: "alive" });
    const start = state.start();
    start.mockImplementationOnce((input) => {
      input.handle.lastRequestId = "adapter-checkpoint";
      return turn(input.requestId);
    });
    await state.run({ requestId: "first" });
    let observed: string | null | undefined;
    start.mockImplementationOnce((input) => {
      observed = input.handle.lastRequestId;
      return turn(input.requestId);
    });
    await state.run({ requestId: "second" });
    expect(observed).toBe("adapter-checkpoint");
    expect(state.ensureSession).toHaveBeenCalledOnce();
  });

  it.each(["authoritative", "legacy"])(
    "does not replay stale ownership after %s submission",
    async (kind) => {
      const { state } = setupPersistentRuntime([null, "newer"]);
      if (kind === "authoritative") {
        state.start(() => ({
          promptStarted: Promise.resolve(),
          result: Promise.resolve({ status: "failed", error: staleHandle }),
        }));
      } else {
        state.runTurn.mockImplementationOnce(async function* () {
          yield {
            type: "error",
            code: "ACP_TURN_FAILED",
            detailCode: ACPX_STALE_HANDLE,
            message: "stale record",
          };
        });
      }
      await expect(state.run()).rejects.toMatchObject({ detailCode: ACPX_STALE_HANDLE });
      expect(state.ensureSession).toHaveBeenCalledOnce();
    },
  );

  it("cancels instead of reporting drift when rebound ensure is aborted", async () => {
    const { state } = setupPersistentRuntime([null, "newer"]);
    const ctl = new AbortController();
    const ensure = state.ensureSession.getMockImplementation()!;
    state.ensureSession.mockImplementation(async (input) => {
      const h = await ensure(input);
      if (!input.persistedHandle) {
        ctl.abort();
      }
      return h;
    });
    const start = state.start(failedBeforeSend);
    await state.run({ signal: ctl.signal });
    expect(start).toHaveBeenCalledOnce();
    expect(state.ensureSession).toHaveBeenCalledTimes(2);
  });

  it("does not clear metadata or retry when the first pre-send failure also aborts", async () => {
    const { state } = setupPersistentRuntime();
    state.getStatus.mockResolvedValue({ summary: "alive" });
    const ctl = new AbortController();
    state.start(() => {
      ctl.abort();
      return failedBeforeSend();
    });
    await expect(state.run({ signal: ctl.signal })).rejects.toThrow();
    expect(state.ensureSession).toHaveBeenCalledOnce();
    expect(state.sessionMeta.currentMeta.identity?.acpxSessionId).toBe("acpx-sid-stale");
  });

  it.each([
    [" original ", "original", false],
    [undefined, "", false],
    [undefined, "first-observed", false],
    ["  ", null, false],
    [null, "new", true],
    [null, undefined, true],
    ["original", "newer", true],
  ] as const)(
    "checks rebound cursor %j against %j (changed=%s)",
    async (original, refreshed, advanced) => {
      const { state, ensureMeta } = setupPersistentRuntime([original, refreshed]);
      const start = state.start();
      start.mockImplementationOnce((input) => turn(input.requestId, failedBeforeSend()));
      if (advanced) {
        await expect(state.run()).rejects.toMatchObject({
          detailCode: "ACP_SESSION_CHANGED_BEFORE_SEND",
          message: expect.stringContaining("Your message was not sent"),
        });
        expect(extractStatesFromUpserts().at(-1)).toBe("idle");
        expect(state.manager.getObservabilitySnapshot().turns.failed).toBe(0);
        expect(start).toHaveBeenCalledTimes(1);
      } else {
        await state.run();
        expect(start.mock.calls[1]?.[0].handle.backendSessionId).toBe("acpx-sid-fresh");
      }
      expect(ensureMeta[1]?.runtimeSessionName).toBe(`${state.sessionKey}:persistent:runtime`);
      expect(ensureMeta[1]?.identity).toBeUndefined();
      expect(state.ensureSession).toHaveBeenCalledTimes(2);
      expect(state.ensureSession.mock.calls[0]?.[0].resumeSessionId).toBe("acpx-sid-stale");
      expect(state.ensureSession.mock.calls[1]?.[0].resumeSessionId).toBeUndefined();
      expect(state.ensureSession.mock.calls[1]?.[0].persistedHandle).toBeUndefined();
      expect(state.prepareFreshSession).not.toHaveBeenCalled();
    },
  );

  it.each(["event", "cause"] as const)(
    "discards stale persistent identity for a structured resume-required %s with generic wording",
    async (source) => {
      const { state, meta, sessionKey } = setupPersistentRuntime();
      state.runTurn.mockImplementationOnce(async function* () {
        const message =
          "Persistent ACP session acpx-sid-stale could not be resumed: Internal error";
        const detailCode = "SESSION_RESUME_REQUIRED";
        if (source === "cause") {
          throw Object.assign(new Error(message), { detailCode });
        }
        yield { type: "error" as const, code: "NO_SESSION", detailCode, message };
      });
      await expect(state.run()).resolves.toBeUndefined();
      const persistedHandle = {
        sessionKey,
        agentId: "claude",
        backend: "acpx",
        runtimeSessionName: `${sessionKey}:persistent:runtime`,
        cwd: undefined,
        acpxRecordId: undefined,
      };
      expect(state.prepareFreshSession.mock.calls).toEqual([
        [
          {
            sessionKey,
            agentId: "claude",
            persistedHandle: { ...persistedHandle, backendSessionId: "acpx-sid-stale" },
          },
        ],
        [{ sessionKey, agentId: "claude", persistedHandle }],
      ]);
      expect(state.ensureSession).toHaveBeenCalledTimes(2);
      expect(state.ensureSession.mock.calls[0]?.[0]).toMatchObject({
        sessionKey,
        agentId: "claude",
        resumeSessionId: "acpx-sid-stale",
      });
      expect(state.ensureSession.mock.calls[1]?.[0].resumeSessionId).toBeUndefined();
      expect(state.ensureSession.mock.calls[1]?.[0].agentId).toBe("claude");
      expect(meta.currentMeta.identity).toMatchObject({
        acpxSessionId: "acpx-sid-fresh",
        state: "resolved",
      });
      const states = extractStatesFromUpserts();
      expect(states).toEqual(expect.arrayContaining(["running", "idle"]));
      expect(states).not.toContain("error");
    },
  );

  it("injects scoped workspace instructions at the resolved-session boundary and re-injects on handle replacement", async () => {
    const staleDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-stale-"));
    const resolvedDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-resolved-"));
    try {
      await fs.writeFile(path.join(staleDir, "SOUL.md"), "Stale workspace.", "utf8");
      await fs.writeFile(path.join(resolvedDir, "SOUL.md"), "Resolved workspace.", "utf8");
      await fs.writeFile(path.join(resolvedDir, "MEMORY.md"), "Private DM memory.", "utf8");

      const state = setupRuntime(
        readySessionMeta({
          cwd: staleDir,
          runtimeOptions: { cwd: resolvedDir },
          identity: resolvedIdentity({ agentSessionId: "agent-sid-1" }),
        }),
        "agent:codex:acp:bootstrap-boundary",
      );
      state.ensureSession.mockImplementation(async (input) =>
        runtimeHandle(input.sessionKey, `${input.sessionKey}:${input.mode}:runtime`, {
          cwd: input.cwd,
          agentSessionId: input.resumeSessionId ? "agent-sid-1" : "agent-sid-2",
        }),
      );
      const sentTexts: string[] = [];
      state.runTurn.mockImplementation(async function* (input) {
        sentTexts.push(input.text);
        yield { type: "done" as const };
      });

      await state.run({ text: "Turn 1", chatType: "direct" });
      expect(sentTexts[0]).toContain("Resolved workspace.");
      expect(sentTexts[0]).toContain("Private DM memory.");
      expect(sentTexts[0]).not.toContain("Stale workspace.");
      expect(sentTexts[0]).toContain("Turn 1");

      await state.run({ text: "Turn 2", chatType: "direct" });
      expect(sentTexts[1]).toBe("Turn 2");

      await state.run({ text: "Turn 3", chatType: "group", requestId: "req-3" });
      expect(sentTexts[2]).toContain("Resolved workspace.");
      expect(sentTexts[2]).not.toContain("Private DM memory.");
      expect(sentTexts[2]).toContain("Turn 3");

      state.getStatus.mockRejectedValueOnce(staleHandle);
      state.ensureSession.mockResolvedValueOnce(
        runtimeHandle(state.sessionKey, `${state.sessionKey}:persistent:runtime`, {
          cwd: resolvedDir,
          agentSessionId: "agent-sid-2",
          lastRequestId: "req-3",
        }),
      );
      await state.run({ text: "Turn 4", chatType: "group", requestId: "req-4" });
      expect(sentTexts[3]).toContain("Resolved workspace.");
      expect(sentTexts[3]).not.toContain("Private DM memory.");
      expect(sentTexts[3]).toContain("Turn 4");
    } finally {
      await Promise.all([
        fs.rm(staleDir, { recursive: true, force: true }),
        fs.rm(resolvedDir, { recursive: true, force: true }),
      ]);
    }
  });

  it("omits private MEMORY.md when chatType is unknown on ACP turns", async () => {
    const resolvedDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-unknown-"));
    try {
      await fs.writeFile(path.join(resolvedDir, "SOUL.md"), "Shared workspace.", "utf8");
      await fs.writeFile(path.join(resolvedDir, "MEMORY.md"), "Private DM memory.", "utf8");

      const state = setupRuntime(
        readySessionMeta({
          runtimeOptions: { cwd: resolvedDir },
          identity: resolvedIdentity({ agentSessionId: "agent-sid-unknown-1" }),
        }),
        "agent:codex:acp:bootstrap-unknown-audience",
      );
      const sentTexts: string[] = [];
      state.runTurn.mockImplementation(async function* (input) {
        sentTexts.push(input.text);
        yield { type: "done" as const };
      });

      await state.run({ text: "Steer turn" });
      expect(sentTexts[0]).toContain("Shared workspace.");
      expect(sentTexts[0]).not.toContain("Private DM memory.");
      expect(sentTexts[0]).not.toContain("MEMORY.md");
      expect(sentTexts[0]).toContain("Steer turn");
    } finally {
      await fs.rm(resolvedDir, { recursive: true, force: true });
    }
  });

  it("skips ACP bootstrap loading when the turn is aborted before preparation", async () => {
    const resolvedDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-aborted-"));
    const prepareSpy = vi.spyOn(acpPromptBootstrap, "prepareAcpTurnPromptContext");
    try {
      await fs.writeFile(path.join(resolvedDir, "SOUL.md"), "Workspace rules.", "utf8");
      const state = setupRuntime(
        readySessionMeta({
          runtimeOptions: { cwd: resolvedDir },
          identity: resolvedIdentity({ agentSessionId: "agent-sid-abort-1" }),
        }),
        "agent:codex:acp:bootstrap-aborted",
      );
      const controller = new AbortController();
      state.ensureSession.mockImplementationOnce(async (input) => {
        controller.abort("stopped");
        return runtimeHandle(input.sessionKey, `${input.sessionKey}:${input.mode}:runtime`, {
          cwd: input.cwd,
          agentSessionId: "agent-sid-abort-1",
        });
      });

      await state.run({ text: "Stopped turn", signal: controller.signal });
      expect(prepareSpy).not.toHaveBeenCalled();
      expect(state.runTurn).not.toHaveBeenCalled();
    } finally {
      prepareSpy.mockRestore();
      await fs.rm(resolvedDir, { recursive: true, force: true });
    }
  });
});
