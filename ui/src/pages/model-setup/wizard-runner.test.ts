import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { GatewayPendingRequests } from "../../../../packages/gateway-client/src/pending-request.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError, GatewayBrowserClient } from "../../api/gateway.ts";
import type { WizardNextResult } from "../../api/types.ts";
import { bindUiTimeouts } from "../../lib/ui-timeouts.ts";
import * as uuid from "../../lib/uuid.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { ModelSetupWizardRunner } from "./wizard-runner.ts";

type RunnerOptions = ConstructorParameters<typeof ModelSetupWizardRunner>[0];

function createRunner(options: Pick<RunnerOptions, "getClient"> & Partial<RunnerOptions>) {
  return new ModelSetupWizardRunner({
    getAgentId: () => null,
    onChange: () => undefined,
    requestFailedMessage: () => "failed",
    cancelledMessage: () => "cancelled",
    sessionExpiredMessage: () => "expired",
    gatewayNotRespondingMessage: () => "not responding",
    ...options,
  });
}

function useWizardTimeouts(startMs: number, cancelMs: number): void {
  onTestFinished(
    bindUiTimeouts((key) =>
      key === "ui.model-setup.wizard-start"
        ? startMs
        : key === "ui.model-setup.wizard-cancel"
          ? cancelMs
          : undefined,
    ),
  );
}

describe("ModelSetupWizardRunner", () => {
  it.each(["clicked", "inactive", "secret", "restored"] as const)(
    "hands off one HTTP(S) URL only for a clicked browser sign-in in WebKit (%s)",
    async (source) => {
      const activation = { isActive: source !== "inactive" };
      const postMessage = vi.fn();
      vi.stubGlobal("webkit", { messageHandlers: { openclawLink: { postMessage } } });
      vi.stubGlobal("navigator", { userActivation: activation });
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      onTestFinished(() => {
        vi.unstubAllGlobals();
        open.mockRestore();
      });
      const client = new GatewayBrowserClient({ url: "ws://gateway.example.test" });
      const request = vi.spyOn(client, "request");
      const runner = createRunner({ getClient: () => client });
      onTestFinished(() => runner.close());
      if (source === "restored") {
        runner.restore({ sessionId: "saved", authChoice: "docs", authKind: "oauth" }, () => {});
      } else {
        runner.prepareSignIn(source === "secret" ? "secret" : "oauth", "Docs");
        request.mockResolvedValueOnce({ done: false, status: "running" });
      }
      activation.isActive = false;
      const url = "https://issuer.example.test/authorize";
      const urls =
        source === "clicked"
          ? ["blob:https://gateway.example.test/id", url, url + "?later"]
          : [url];
      for (const externalUrl of urls) {
        request.mockResolvedValueOnce({
          done: false,
          status: "running",
          step: { id: "authorize", type: "note", externalUrl },
        });
      }
      request.mockResolvedValueOnce({ done: true, status: "done" });
      await (source === "restored" ? runner.resume() : runner.startMcpLogin("docs"));
      expect(postMessage.mock.calls).toEqual(
        source === "clicked" ? [[{ type: "open-link", target: "external", url }]] : [],
      );
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("binds runtime enablement to its explicit agent and cancels late admission on the original client", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000002";
    const generateUUID = vi.spyOn(uuid, "generateUUID").mockReturnValue(sessionId);
    const admission = createDeferred<WizardNextResult>();
    const original = new GatewayBrowserClient({ url: "ws://gateway-a.example.test" });
    const replacement = new GatewayBrowserClient({ url: "ws://gateway-b.example.test" });
    const originalRequest = vi
      .spyOn(original, "request")
      .mockReturnValueOnce(admission.promise)
      .mockResolvedValue({ status: "cancelled" });
    const replacementRequest = vi.spyOn(replacement, "request");
    let client = original;
    const getAgentId = vi.fn(() => "wrong-agent");
    const runner = createRunner({ getClient: () => client, getAgentId });
    const params = {
      agentId: "research",
      runtimeId: "acp-opencode",
      configPatch: {
        plugins: { entries: { acpx: { config: { nativeAgents: { opencode: true } } } } },
      },
    };
    try {
      const start = runner.startRuntime(params, "OpenCode");
      expect(originalRequest).toHaveBeenCalledWith(
        "openclaw.setup.runtime.start",
        { ...params, sessionId },
        {
          timeoutMs: 60_000,
          background: true,
          signal: expect.any(AbortSignal),
          retainSentResultOnAbort: true,
          onLateResponse: expect.any(Function),
        },
      );
      expect(getAgentId).not.toHaveBeenCalled();
      client = replacement;
      await runner.cancel();
      admission.resolve({ done: false, status: "running" });
      await expect(start).resolves.toBeNull();
      expect(originalRequest).toHaveBeenCalledTimes(3);
      expect(originalRequest.mock.calls.slice(1)).toEqual([
        [
          "wizard.cancel",
          { sessionId, closeInput: true },
          { timeoutMs: 30_000, defaultTimeout: true },
        ],
        [
          "wizard.cancel",
          { sessionId, closeInput: true },
          { timeoutMs: 30_000, defaultTimeout: true },
        ],
      ]);
      expect(replacementRequest).not.toHaveBeenCalled();
      expect(runner.state).toEqual({ phase: "idle" });
    } finally {
      admission.resolve({ done: true, status: "cancelled" });
      await runner.cancel();
      originalRequest.mockRestore();
      replacementRequest.mockRestore();
      generateUUID.mockRestore();
    }
  });

  it("cleans a late MCP admission on the captured client without replaying or selecting an agent", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000001";
    const generateUUID = vi.spyOn(uuid, "generateUUID").mockReturnValue(sessionId);
    const admission = createDeferred<WizardNextResult>();
    const original = new GatewayBrowserClient({ url: "ws://gateway-a.example.test" });
    const replacement = new GatewayBrowserClient({ url: "ws://gateway-b.example.test" });
    const originalRequest = vi
      .spyOn(original, "request")
      .mockReturnValueOnce(admission.promise)
      .mockResolvedValue({ status: "cancelled" });
    const replacementRequest = vi.spyOn(replacement, "request");
    let client = original;
    const getAgentId = vi.fn(() => "selected-agent");
    const onStart = vi.fn();
    const runner = createRunner({ getClient: () => client, getAgentId, onStart });
    try {
      const start = runner.startMcpLogin("docs");
      expect(originalRequest).toHaveBeenCalledWith(
        "mcp.authLogin",
        { sessionId, serverName: "docs" },
        {
          timeoutMs: 60_000,
          background: true,
          signal: expect.any(AbortSignal),
          retainSentResultOnAbort: true,
          onLateResponse: expect.any(Function),
        },
      );
      expect(getAgentId).not.toHaveBeenCalled();
      expect(onStart).toHaveBeenCalledWith("mcp.authLogin", undefined);

      client = replacement;
      await runner.cancel();
      const cancellation = originalRequest.mock.calls[1];
      expect(cancellation).toEqual([
        "wizard.cancel",
        { sessionId, closeInput: true },
        { timeoutMs: 30_000, defaultTimeout: true },
      ]);
      admission.resolve({ done: false, status: "running" });
      await expect(start).resolves.toBeNull();
      expect(originalRequest).toHaveBeenCalledTimes(3);
      expect(originalRequest.mock.calls[2]).toEqual(cancellation);
      expect(replacementRequest).not.toHaveBeenCalled();
      expect(runner.state).toEqual({ phase: "idle" });
    } finally {
      admission.resolve({ done: true, status: "cancelled" });
      await runner.cancel();
      originalRequest.mockRestore();
      replacementRequest.mockRestore();
      generateUUID.mockRestore();
    }
  });

  it.each([
    { id: "name", type: "text", executor: "client" },
    { id: "warning", type: "note", executor: "client", format: "plain" },
  ] satisfies Array<NonNullable<WizardNextResult["step"]>>)(
    "reads the terminal receipt when cancellation skips a client $type step",
    async (step) => {
      const client = new GatewayBrowserClient({ url: "ws://gateway.example.test" });
      const request = vi.spyOn(client, "request").mockResolvedValueOnce({ done: false });
      request.mockResolvedValueOnce({
        done: false,
        step,
      });
      request.mockResolvedValueOnce({ status: "running" });
      request.mockResolvedValueOnce({ done: true, status: "done" });
      const publish = vi.fn(async () => {});
      const runner = createRunner({ getClient: () => client, onBackgroundCompletion: publish });

      await runner.start("provider-auth", "models.authLogin");
      expect(runner.state.phase).toBe("step");
      await runner.requestCancellation();

      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "models.authLogin",
        "wizard.next",
        "wizard.cancel",
        "wizard.next",
      ]);
      expect(runner.state.phase).toBe("done");
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ startMethod: "models.authLogin" }),
      );
    },
  );

  it("shares a failed in-flight cancellation with teardown", async () => {
    const pending = createDeferred<unknown>();
    const request = vi.fn(async (method: string) => {
      if (method === "openclaw.setup.auth.start") {
        return { done: false, status: "running" };
      }
      if (method === "wizard.cancel") {
        return await pending.promise;
      }
      return { done: false, status: "running", step: { id: "key", type: "text" } };
    });
    const terminal = vi.fn();
    const runner = createRunner({
      getClient: () => ({ request }) as unknown as GatewayBrowserClient,
      getAgentId: () => "main",
      onStart: () => terminal,
    });
    await runner.start("provider-auth");
    const explicit = runner.requestCancellation();
    const teardown = runner.cancel();
    const callsBeforeAcknowledgment = request.mock.calls.filter(
      ([method]) => method === "wizard.cancel",
    );
    pending.reject(new Error("Cancellation transport disconnected"));
    await expect(Promise.all([explicit, teardown])).resolves.toEqual([undefined, undefined]);
    expect(callsBeforeAcknowledgment).toHaveLength(1);
    expect(runner.state).toEqual({ phase: "idle" });
    expect(terminal).not.toHaveBeenCalled();
  });

  it("cancels independently after transport rebind and retries settled cancellation attempts", async () => {
    const oldCancellation = createDeferred<unknown>();
    const originalRequest = vi.fn(async (method: string) => {
      if (method === "openclaw.setup.auth.start") {
        return { done: false, status: "running" };
      }
      if (method === "wizard.cancel") {
        return await oldCancellation.promise;
      }
      return { done: false, status: "running", step: { id: "key", type: "text" } };
    });
    let cancellations = 0;
    const replacementRequest = vi.fn(async (method: string) => {
      if (method === "wizard.next") {
        return { done: false, status: "running", step: { id: "key", type: "text" } };
      }
      if (method === "wizard.cancel") {
        cancellations += 1;
        if (cancellations === 1) {
          return { status: "running" };
        }
        if (cancellations === 2) {
          throw new Error("Cancellation transport disconnected");
        }
        return { status: "cancelled" };
      }
      throw new Error(`Unexpected wizard request: ${method}`);
    });
    let client = { request: originalRequest } as unknown as GatewayBrowserClient;
    const terminal = vi.fn();
    const runner = createRunner({
      getClient: () => client,
      getAgentId: () => "main",
      onStart: () => terminal,
    });
    await runner.start("provider-auth");
    const pending = runner.requestCancellation();
    runner.suspend();
    client = { request: replacementRequest } as unknown as GatewayBrowserClient;
    await runner.resume();
    await expect(runner.requestCancellation()).resolves.toBe("running");
    await expect(runner.requestCancellation()).rejects.toThrow(
      "Cancellation transport disconnected",
    );
    expect(runner.state).toMatchObject({ phase: "step", authChoice: "provider-auth" });
    await expect(runner.requestCancellation()).resolves.toBe("cancelled");
    expect(cancellations).toBe(3);
    expect(terminal).toHaveBeenCalledExactlyOnceWith({ done: true, status: "cancelled" });
    oldCancellation.resolve({ status: "cancelled" });
    await expect(pending).resolves.toBeUndefined();
    expect(terminal).toHaveBeenCalledOnce();
    expect(runner.state).toEqual({ phase: "idle" });
    expect(
      originalRequest.mock.calls.filter(([method]) => method === "wizard.cancel"),
    ).toHaveLength(1);
    expect(replacementRequest.mock.calls.map(([method]) => method)).toEqual([
      "wizard.next",
      "wizard.cancel",
      "wizard.cancel",
      "wizard.cancel",
    ]);
  });

  it("retires detached admission authority before a client can represent another owner", async () => {
    const lateReply = createDeferred<WizardNextResult>();
    const request = vi.fn(async (method: string) => {
      if (method === "openclaw.setup.auth.start") {
        return await lateReply.promise;
      }
      if (method === "wizard.next") {
        return { done: false, status: "running", step: { id: "key", type: "text" } };
      }
      if (method === "wizard.cancel") {
        return await lateReply.promise;
      }
      throw new Error(`Unexpected wizard request: ${method}`);
    });
    const client = { request } as unknown as GatewayBrowserClient;
    const onTerminal = vi.fn();
    const runner = createRunner({
      getClient: () => client,
      getAgentId: () => "main",
      onStart: () => onTerminal,
    });
    const pending = runner.start("original-provider");
    runner.close({ retireOwner: true });
    const requestsAtRetirement = request.mock.calls.length;
    lateReply.resolve({ done: false, status: "running" });
    await pending;
    expect(request).toHaveBeenCalledTimes(requestsAtRetirement);
    expect(onTerminal).not.toHaveBeenCalled();
    expect(runner.state).toEqual({ phase: "idle" });
  });

  it("reconciles an interrupted answer without replaying it or cancelling the resumed wizard", async () => {
    const interrupted = createDeferred<unknown>();
    let nextCalls = 0;
    const originalRequest = vi.fn(async (method: string) => {
      if (method === "openclaw.setup.auth.start") {
        return { done: false, status: "running" };
      }
      nextCalls += 1;
      if (nextCalls === 1) {
        return { done: false, status: "running", step: { id: "key", type: "text" } };
      }
      return interrupted.promise;
    });
    const replacementRequest = vi.fn(
      async (_method: string, _params?: unknown, _options?: unknown) => ({
        done: false,
        status: "running",
        step: { id: "model-review", type: "note" },
      }),
    );
    let client = { request: originalRequest } as unknown as GatewayBrowserClient;
    const terminal = vi.fn();
    const runner = createRunner({
      getClient: () => client,
      getAgentId: () => "research",
      onStart: () => terminal,
    });
    await runner.start("meta-api-key");
    const answer = runner.answer("synthetic-key");
    runner.suspend();
    client = { request: replacementRequest } as unknown as GatewayBrowserClient;
    await runner.resume();
    expect(replacementRequest).toHaveBeenCalledExactlyOnceWith(
      "wizard.next",
      { sessionId: expect.any(String) },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    interrupted.resolve({ done: true, status: "cancelled" });
    await answer;
    expect(terminal).not.toHaveBeenCalled();
    expect(runner.state).toMatchObject({
      phase: "step",
      authChoice: "meta-api-key",
      step: { id: "model-review" },
    });
    expect(
      originalRequest.mock.calls.filter(([method]) => method === "wizard.cancel"),
    ).toHaveLength(0);
  });

  it("uses a terminal reply received while disconnected without repeating a Gateway request", async () => {
    const terminalReply = createDeferred<unknown>();
    let nextCalls = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "openclaw.setup.auth.start") {
        return { done: false, status: "running" };
      }
      if (++nextCalls === 1) {
        return { done: false, status: "running", step: { id: "key", type: "text" } };
      }
      return terminalReply.promise;
    });
    const afterReconnect = vi.fn();
    let client = { request } as unknown as GatewayBrowserClient;
    const onTerminal = vi.fn();
    const runner = createRunner({
      getClient: () => client,
      getAgentId: () => "research",
      onStart: () => onTerminal,
    });
    await runner.start("meta-api-key");
    const answer = runner.answer("synthetic-key");
    runner.suspend();
    terminalReply.resolve({
      done: true,
      status: "done",
      modelActivation: { modelRef: "meta/fixture-model" },
    });
    await answer;
    expect(onTerminal).not.toHaveBeenCalled();
    client = { request: afterReconnect } as unknown as GatewayBrowserClient;
    expect(await runner.resume()).toMatchObject({
      modelActivation: { modelRef: "meta/fixture-model" },
    });
    expect(afterReconnect).not.toHaveBeenCalled();
    expect(onTerminal).toHaveBeenCalledOnce();
  });

  it("starts, advances an unbounded note step, and guards duplicate answers", async () => {
    let resolveDone: ((value: unknown) => void) | null = null;
    const request = vi.fn((method: string, _params?: unknown, _options?: unknown) => {
      if (method === "openclaw.setup.auth.start") {
        return Promise.resolve({ sessionId: "session-1", done: false, status: "running" });
      }
      if (method === "wizard.next" && !resolveDone) {
        resolveDone = () => undefined;
        return Promise.resolve({
          done: false,
          status: "running",
          step: { id: "note-1", type: "note", message: "Continue in browser" },
        });
      }
      if (method === "wizard.next") {
        return new Promise((resolve) => {
          resolveDone = resolve;
        });
      }
      return Promise.resolve({});
    });
    const client = { request } as unknown as GatewayBrowserClient;
    const runner = createRunner({
      getClient: () => client,
      getAgentId: () => "research",
    });

    await runner.start("openai-oauth");
    expect(request).toHaveBeenNthCalledWith(
      1,
      "openclaw.setup.auth.start",
      { sessionId: expect.any(String), agentId: "research", authChoice: "openai-oauth" },
      {
        timeoutMs: 60_000,
        background: true,
        signal: expect.any(AbortSignal),
        retainSentResultOnAbort: true,
        onLateResponse: expect.any(Function),
      },
    );
    expect(runner.state).toMatchObject({ phase: "step" });
    const answer = runner.answer(undefined, false);
    void runner.answer(undefined, false);
    expect(request).toHaveBeenCalledTimes(3);
    const nextCalls = request.mock.calls.filter(([method]) => method === "wizard.next");
    expect(nextCalls[1]?.[1]).toEqual({
      sessionId: expect.any(String),
      answer: { stepId: "note-1" },
    });
    expect(nextCalls[1]?.[2]).toEqual(
      expect.objectContaining({ timeoutMs: null, signal: expect.any(AbortSignal) }),
    );
    resolveDone!({ done: true, status: "done" });
    await expect(answer).resolves.toEqual({ startMethod: "openclaw.setup.auth.start" });
    expect(runner.state).toEqual({ phase: "done" });
  });

  it("displays a plain client note after naming instead of silently acknowledging it", async () => {
    const client = new GatewayBrowserClient({ url: "ws://gateway.example.test" });
    const notice = {
      id: "notice",
      type: "note",
      executor: "client",
      format: "plain",
      message: "Account connected, but its name was not saved.",
    } satisfies NonNullable<WizardNextResult["step"]>;
    const request = vi.spyOn(client, "request").mockResolvedValueOnce({ done: false });
    request.mockResolvedValueOnce({ done: false, step: { id: "name", type: "text" } });
    request.mockResolvedValueOnce({ done: false, step: notice });
    request.mockResolvedValueOnce({ done: true, status: "done" });
    const runner = createRunner({ getClient: () => client });
    runner.prepareSignIn("oauth", "Example");

    await runner.start("example-oauth", "models.authLogin");
    await expect(runner.answer("Work")).resolves.toBeNull();
    expect(runner.state).toMatchObject({ phase: "step", step: notice, busy: false });
    expect(request).toHaveBeenCalledTimes(3);

    await expect(runner.answer(undefined, false)).resolves.toEqual({
      startMethod: "models.authLogin",
    });
    expect(runner.state).toMatchObject({ phase: "done" });
  });

  it.each([
    ["close", "running"],
    ["deadline", "running"],
    ["deadline", "busy"],
  ] as const)(
    "handles a late %s start result (%s) and lets setup restart",
    async (when, status) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const method = "openclaw.setup.auth.start";
      const pending = new GatewayPendingRequests({ createRequestId: () => "start" });
      const send = vi.fn();
      let firstSessionId: string | undefined;
      let runningSession: string | undefined;
      const request = vi.fn<GatewayRequestHandler>((name, raw, options) => {
        const { sessionId } = raw as { sessionId: string };
        if (name === method) {
          if (!firstSessionId) {
            firstSessionId = sessionId;
            return pending.request({ send }, name, raw, options);
          }
          if (runningSession) {
            throw new Error("wizard already running");
          }
          return { sessionId, done: true, status: "done" };
        }
        if (name !== "wizard.cancel" || runningSession !== sessionId) {
          throw new Error("wizard not found");
        }
        runningSession = undefined;
        return { status: "cancelled" };
      });
      const client = createTestGatewayClient(request);
      const terminalResult = vi.fn();
      const runner = createRunner({ getClient: () => client, onStart: () => terminalResult });
      const start = runner.start("original", method);
      if (when === "close") {
        runner.close();
      } else {
        await vi.advanceTimersByTimeAsync(30_000);
        await start;
        expect(runner.state).toEqual({ phase: "error", message: "not responding" });
      }

      const frame = send.mock.calls[0]?.[0];
      assert(typeof frame === "string");
      const { id } = JSON.parse(frame);
      if (status === "busy") {
        pending.handleResponse({
          type: "res",
          id,
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Setup busy",
            details: { code: "SETUP_ADMISSION_BUSY" },
          },
        });
      } else {
        runningSession = firstSessionId;
        pending.handleResponse({
          type: "res",
          id,
          ok: true,
          payload: { sessionId: firstSessionId, done: false, status: "running" },
        });
      }
      await start;
      await vi.advanceTimersByTimeAsync(0);
      expect(runningSession).toBeUndefined();
      expect(terminalResult).toHaveBeenCalledOnce();
      expect(terminalResult).toHaveBeenCalledWith(
        expect.objectContaining({
          done: true,
          status: status === "busy" ? "not-admitted" : "cancelled",
        }),
      );
      const cancellations = request.mock.calls.filter(([name]) => name === "wizard.cancel");
      const cancel = [
        "wizard.cancel",
        { sessionId: firstSessionId },
        { timeoutMs: 30_000, defaultTimeout: true },
      ];
      expect(cancellations).toEqual(
        when === "deadline" && status === "running" ? [cancel, cancel] : [cancel],
      );

      await runner.cancel();
      await expect(runner.start("replacement", method)).resolves.toEqual({ startMethod: method });
      expect(runner.state).toEqual({ phase: "done" });
    },
  );

  it.each([
    [undefined, undefined, false],
    [750, 450, false],
    [45_000, 35_000, false],
    [750, 450, true],
  ] as const)(
    "reconciles an admission after both deadlines (%s + %s, retire=%s)",
    async (startMs, cancelMs, retire) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      if (startMs !== undefined && cancelMs !== undefined) {
        useWizardTimeouts(startMs, cancelMs);
      }
      const pending = new GatewayPendingRequests({ createRequestId: () => "wizard" });
      const send = vi.fn<(frame: string) => void>();
      let running: string | undefined;
      let firstId: string | undefined;
      const method = "mcp.authLogin";
      const request = vi.fn<GatewayRequestHandler>((name, raw, options) => {
        const { sessionId, closeInput } = raw as { sessionId: string; closeInput?: true };
        if (name === method) {
          if (!firstId) {
            firstId = sessionId;
            return pending.request({ send }, name, raw, options);
          }
          if (running) {
            throw new GatewayRequestError({
              code: "UNAVAILABLE",
              message: "Setup busy",
              details: { code: "SETUP_ADMISSION_BUSY" },
            });
          }
          return { sessionId, done: true, status: "done" };
        }
        expect(name).toBe("wizard.cancel");
        if (running !== sessionId) {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "wizard not found",
            details: { code: "WIZARD_NOT_FOUND" },
          });
        }
        expect(closeInput).toBe(true);
        running = undefined;
        return { status: "cancelled" };
      });
      const client = createTestGatewayClient(request);
      const runner = createRunner({ getClient: () => client });
      const start = runner.startMcpLogin("first");
      await vi.advanceTimersByTimeAsync((startMs ?? 30_000) + (cancelMs ?? 30_000) + 1);
      await start;
      expect(runner.state).toEqual({ phase: "error", message: "not responding" });
      expect(pending.hasPending).toBe(false);
      expect(
        request.mock.calls.some(
          ([name, raw]) =>
            name === "wizard.cancel" && (raw as { sessionId: string }).sessionId === firstId,
        ),
      ).toBe(true);
      const before = request.mock.calls.length;
      running = firstId;
      const { id } = JSON.parse(send.mock.calls[0]![0]);
      const frame = {
        type: "res" as const,
        id,
        ok: true,
        payload: { sessionId: firstId, done: false, status: "running" },
      };
      pending.handleResponse(frame);
      pending.handleResponse(frame);
      if (retire) {
        runner.close({ retireOwner: true });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(request.mock.calls.slice(before)).toEqual(
        retire
          ? []
          : [
              [
                "wizard.cancel",
                { sessionId: firstId, closeInput: true },
                {
                  timeoutMs: cancelMs ?? 30_000,
                  ...(cancelMs === undefined ? { defaultTimeout: true } : {}),
                },
              ],
            ],
      );
      expect(running).toBe(retire ? firstId : undefined);
      runner.close();
      const replacement = await runner.startMcpLogin("replacement");
      expect(running).toBe(retire ? firstId : undefined);
      expect(replacement).toEqual(retire ? null : { startMethod: method });
      expect(request.mock.calls.filter(([name]) => name === method)).toHaveLength(2);
      expect(pending.hasPending).toBe(false);
    },
  );

  it.each([
    ["running", "missing"],
    ["running", "cancelled"],
    ["running", "scope changed"],
    ["running", "client rebound"],
    ["error", "missing"],
    ["done", "missing"],
    ["cancelled", "cancelled"],
  ] as const)(
    "handles retired %s admission while its cancellation is pending (%s)",
    async (status, cancellation) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      useWizardTimeouts(750, 450);
      const wire = new GatewayPendingRequests({
        createRequestId: () => "wizard",
        createRequestError: (error) => new GatewayRequestError(error),
      });
      const frames: { id: string; method: string; params: { sessionId: string } }[] = [];
      const client = createTestGatewayClient((method, params, options) =>
        wire.request({ send: (frame) => frames.push(JSON.parse(frame)) }, method, params, options),
      );
      let activeClient = client;
      const replacementRequest = vi.fn();
      const terminal = vi.fn();
      const runner = createRunner({ getClient: () => activeClient, onStart: () => terminal });
      const start = runner.startMcpLogin("docs");
      const admission = frames[0]!;
      const missing = {
        code: "INVALID_REQUEST",
        message: "wizard not found",
        details: { code: "WIZARD_NOT_FOUND" },
      };
      await vi.advanceTimersByTimeAsync(750);
      await expect(start).resolves.toBeNull();
      wire.handleResponse({ type: "res", id: frames[1]!.id, ok: false, error: missing });
      await vi.advanceTimersByTimeAsync(450);
      expect(frames.map((f) => f.method)).toEqual([
        "mcp.authLogin",
        "wizard.cancel",
        "wizard.cancel",
      ]);
      const activeCancel = frames[2]!;
      const payload = { sessionId: admission.params.sessionId, done: status !== "running", status };
      wire.handleResponse({ type: "res", id: admission.id, ok: true, payload });
      await vi.advanceTimersByTimeAsync(0);
      expect(frames).toHaveLength(3);
      if (cancellation === "scope changed") {
        Object.defineProperty(client, "recoveryScope", { get: () => "other-scope" });
      } else if (cancellation === "client rebound") {
        activeClient = createTestGatewayClient(replacementRequest);
      }
      wire.handleResponse(
        cancellation === "cancelled"
          ? { type: "res", id: activeCancel.id, ok: true, payload: { status: "cancelled" } }
          : { type: "res", id: activeCancel.id, ok: false, error: missing },
      );
      await vi.advanceTimersByTimeAsync(0);
      if (
        status === "running" &&
        (cancellation === "missing" || cancellation === "client rebound")
      ) {
        expect(frames.slice(3)).toEqual([
          {
            type: "req",
            method: "wizard.cancel",
            id: expect.any(String),
            params: { sessionId: admission.params.sessionId, closeInput: true },
          },
        ]);
        wire.handleResponse({
          type: "res",
          id: frames[3]!.id,
          ok: true,
          payload: { status: "cancelled" },
        });
        await vi.advanceTimersByTimeAsync(0);
      } else {
        expect(frames).toHaveLength(3);
      }
      if (cancellation === "scope changed" || status === "done") {
        expect(terminal).not.toHaveBeenCalled();
      } else {
        expect(terminal).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            done: true,
            status: status === "error" ? "error" : "cancelled",
          }),
        );
      }
      expect(runner.state).toEqual({ phase: "error", message: "not responding" });
      expect(replacementRequest).not.toHaveBeenCalled();
      expect(wire.hasPending).toBe(false);
    },
  );

  it.each(["busy", "timeout"])(
    "keeps a missing admission recoverable after a replacement reports %s",
    async (outcome) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      useWizardTimeouts(750, 450);
      const pending = new GatewayPendingRequests({ createRequestId: () => "start" });
      const send = vi.fn();
      const ids: string[] = [];
      let running: string | undefined;
      const client = createTestGatewayClient((method, raw, options) => {
        const { sessionId } = raw as { sessionId: string };
        if (method === "wizard.cancel") {
          if (sessionId === running) {
            running = undefined;
            return { status: "cancelled" };
          }
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "wizard not found",
            details: { code: "WIZARD_NOT_FOUND" },
          });
        }
        expect(method).toBe("mcp.authLogin");
        ids.push(sessionId);
        if (ids.length === 1 || (ids.length === 2 && outcome === "timeout")) {
          return pending.request({ send }, method, raw, options);
        }
        if (ids.length === 2 || running) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Setup busy",
            details: { code: "SETUP_ADMISSION_BUSY" },
          });
        }
        return { sessionId, done: true, status: "done" };
      });
      const runner = createRunner({ getClient: () => client });
      const first = runner.startMcpLogin("original");
      await vi.advanceTimersByTimeAsync(1_201);
      await first;
      expect(pending.hasPending).toBe(false);
      runner.close();
      const retry = runner.startMcpLogin("retry");
      await vi.advanceTimersByTimeAsync(1_201);
      await expect(retry).resolves.toBeNull();
      running = ids[0];
      runner.close();
      await expect(runner.startMcpLogin("after admission")).resolves.toEqual({
        startMethod: "mcp.authLogin",
      });
      expect(running).toBeUndefined();
      expect(new Set(ids).size).toBe(3);
    },
  );

  it.each(["running", "timeout", "retained", "scope change"] as const)(
    "keeps a replacement off the wire until the previous admission is settled (%s)",
    async (mode) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      useWizardTimeouts(750, 450);
      const wire = new GatewayPendingRequests({ createRequestId: () => "wizard" });
      const send = vi.fn();
      const starts: string[] = [];
      const cancellations: string[] = [];
      let retrying = false;
      let missing = false;
      const client = createTestGatewayClient((name, raw, options) => {
        const { sessionId } = raw as { sessionId: string };
        if (name === "mcp.authLogin") {
          starts.push(sessionId);
          return starts.length === 1
            ? wire.request({ send }, name, raw, options)
            : { sessionId, done: true, status: "done" };
        }
        expect(name).toBe("wizard.cancel");
        cancellations.push(sessionId);
        if (retrying && !missing) {
          return mode === "timeout"
            ? wire.request({ send }, name, raw, options)
            : { status: "running" };
        }
        throw new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "wizard not found",
          details: { code: "WIZARD_NOT_FOUND" },
        });
      });
      const runner = createRunner({ getClient: () => client });
      const original = runner.startMcpLogin("first");
      await vi.advanceTimersByTimeAsync(mode === "retained" ? 750 : 1_200);
      await original;
      expect(runner.state.phase).toBe("error");
      runner.close();
      retrying = true;
      const blocked = runner.startMcpLogin("replacement");
      await vi.advanceTimersByTimeAsync(450);
      expect(await blocked).toBeNull();
      expect(runner.state.phase).toBe("error");
      expect(starts).toHaveLength(1);
      expect(new Set(cancellations)).toEqual(new Set(starts));
      expect(wire.hasPending).toBe(false);

      const before = cancellations.length;
      if (mode === "scope change") {
        Object.defineProperty(client, "recoveryScope", { get: () => "replacement-scope" });
      } else {
        missing = true;
      }
      runner.close();
      expect(await runner.startMcpLogin("replacement")).toEqual({ startMethod: "mcp.authLogin" });
      expect(starts).toHaveLength(2);
      expect(cancellations.slice(before)).toEqual(mode === "scope change" ? [] : [starts[0]]);
      expect(wire.hasPending).toBe(false);
    },
  );

  it.each(["continue", "close", "change scope", "change client"] as const)(
    "waits for slow admission cleanup before the replacement start window (%s)",
    async (action) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      useWizardTimeouts(750, 1_500);
      const wire = new GatewayPendingRequests({
        createRequestId: () => "wizard",
        createRequestError: (error) => new GatewayRequestError(error),
      });
      const frames: { id: string; method: string; params: { sessionId: string } }[] = [];
      const client = createTestGatewayClient((name, params, options) =>
        wire.request({ send: (frame) => frames.push(JSON.parse(frame)) }, name, params, options),
      );
      let activeClient = client;
      const runner = createRunner({ getClient: () => activeClient });
      const original = runner.startMcpLogin("first");
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(original).resolves.toBeNull();
      expect(wire.hasPending).toBe(false);
      const originalId = frames[0]!.params.sessionId;
      frames.length = 0;
      runner.close();

      const retry = runner.startMcpLogin("replacement");
      await expect(runner.startMcpLogin("duplicate")).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(frames).toEqual([
        {
          id: expect.any(String),
          type: "req",
          method: "wizard.cancel",
          params: { sessionId: originalId, closeInput: true },
        },
      ]);
      expect(runner.state.phase).toBe("starting");
      if (action === "close") {
        runner.close({ retireOwner: true });
      } else if (action === "change scope") {
        Object.defineProperty(client, "recoveryScope", { get: () => "new-scope" });
      } else if (action === "change client") {
        activeClient = createTestGatewayClient(() => assert.fail("unexpected replacement request"));
      }
      wire.handleResponse({
        type: "res",
        id: frames[0]!.id,
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "wizard not found",
          details: { code: "WIZARD_NOT_FOUND" },
        },
      });
      await vi.advanceTimersByTimeAsync(749);
      if (action === "continue") {
        expect(frames.map(({ method }) => method)).toEqual(["wizard.cancel", "mcp.authLogin"]);
        expect(frames[1]!.params.sessionId).not.toBe(originalId);
        expect(runner.state.phase).toBe("starting");
        wire.handleResponse({
          type: "res",
          id: frames[1]!.id,
          ok: true,
          payload: { done: true, status: "done" },
        });
        await expect(retry).resolves.toEqual({ startMethod: "mcp.authLogin" });
      } else {
        await expect(retry).resolves.toBeNull();
        expect(frames).toHaveLength(1);
      }
      expect(wire.hasPending).toBe(false);
    },
  );

  it.each(["queued", "sent"])(
    "retires a %s start without replay after the dialog expires",
    async (phase) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      useWizardTimeouts(750, 450);
      const pending = new GatewayPendingRequests({ createRequestId: () => "start" });
      const send = vi.fn();
      const client = createTestGatewayClient((method, params, options) =>
        method === "wizard.cancel"
          ? { status: "running" }
          : pending.request({ send }, method, params, options, phase === "queued"),
      );
      const runner = createRunner({ getClient: () => client });
      const start = runner.start("provider");
      await vi.advanceTimersByTimeAsync(749);
      expect(runner.state.phase).toBe("starting");
      await vi.advanceTimersByTimeAsync(1);
      expect(runner.state).toEqual({ phase: "error", message: "not responding" });
      await start;
      pending.releaseHeldRequests(() => true);
      expect(send).toHaveBeenCalledTimes(phase === "queued" ? 0 : 1);
      await vi.advanceTimersByTimeAsync(449);
      expect(pending.hasPending).toBe(phase === "sent");
      await vi.advanceTimersByTimeAsync(1);
      expect(pending.hasPending).toBe(false);
    },
  );

  it("clears an expired session and abort without cancelling or replaying the answer", async () => {
    let nextCount = 0;
    let answerSignal: AbortSignal | undefined;
    const request = vi.fn(
      (method: string, _params?: unknown, options?: { signal?: AbortSignal }) => {
        if (method === "openclaw.setup.auth.start") {
          return Promise.resolve({ sessionId: "session-expired", done: false, status: "running" });
        }
        if (method === "wizard.next" && nextCount++ === 0) {
          return Promise.resolve({
            done: false,
            status: "running",
            step: { id: "api-key", type: "text", message: "API key", sensitive: true },
          });
        }
        if (method === "wizard.next") {
          answerSignal = options?.signal;
          return Promise.reject(
            new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "wizard not found",
              details: { code: "WIZARD_NOT_FOUND" },
            }),
          );
        }
        return Promise.resolve({ ok: true });
      },
    );
    const client = { request } as unknown as GatewayBrowserClient;
    const runner = createRunner({
      getClient: () => client,
      sessionExpiredMessage: () => "Setup expired. Close and restart setup.",
    });

    await runner.start("api-key");
    await runner.answer("secret-key");

    expect(runner.state).toEqual({
      phase: "error",
      message: "Setup expired. Close and restart setup.",
    });
    expect(answerSignal?.aborted).toBe(true);
    await runner.cancel();
    expect(
      request.mock.calls.filter(([method]) => method === "openclaw.setup.auth.start"),
    ).toHaveLength(1);
    expect(request.mock.calls.filter(([method]) => method === "wizard.next")).toHaveLength(2);
    expect(request.mock.calls.filter(([method]) => method === "wizard.cancel")).toEqual([]);
  });
});
