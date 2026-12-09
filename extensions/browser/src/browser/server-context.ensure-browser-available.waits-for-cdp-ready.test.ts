import { setImmediate } from "node:timers/promises";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./server-context.chrome-test-harness.js";
import { withTimeout } from "../sdk-node-runtime.js";
import { PROFILE_ATTACH_RETRY_TIMEOUT_MS } from "./cdp-timeouts.js";
import * as cdp from "./cdp.helpers.js";
import * as cdpActions from "./cdp.js";
import type { ChromeCdpDiagnostic } from "./chrome.diagnostics.js";
import type { RunningChrome } from "./chrome.js";
import * as chromeModule from "./chrome.js";
import { BROWSER_STARTUP_TIMEOUT_MS } from "./constants.js";
import { BROWSER_ERROR_REASONS, BrowserProfileUnavailableError } from "./errors.js";
import { withBrowserRequestScope } from "./request-scope.js";
import { createBrowserRouteDispatcher } from "./routes/dispatcher.js";
import { createProfileAvailability } from "./server-context.availability.js";
import { createBrowserRouteContext } from "./server-context.js";
import { beginProfileTransition, getProfileLifecycle } from "./server-context.lifecycle.js";
import {
  makeBrowserProfile,
  makeBrowserServerState,
  mockLaunchedChrome,
} from "./server-context.test-harness.js";
import type { ProfileRuntimeState } from "./server-context.types.js";

const chrome = {
  launch: vi.mocked(chromeModule.launchOpenClawChrome),
  stop: vi.mocked(chromeModule.stopOpenClawChrome),
  reachable: vi.mocked(chromeModule.isChromeReachable),
  ownsCdp: vi.mocked(chromeModule.isChromeCdpOwnedByPid),
  ready: vi.mocked(chromeModule.isChromeCdpReady),
  inspectMode: vi.mocked(chromeModule.inspectLocalChromeHeadlessMode),
};

const deadlineLog = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({
      ...actual.createSubsystemLogger(name),
      warn: deadlineLog,
    }),
  };
});

function fakeRunning(pid: number): RunningChrome {
  return mockLaunchedChrome(vi.fn(), pid);
}

function launchWithLifetime(pid: number) {
  const running = fakeRunning(pid);
  chrome.launch.mockImplementation(async (_config, _profile, options) => {
    options?.onSpawn?.(running);
    return running;
  });
  return running;
}

function asAgent<T>(id: string, run: () => Promise<T>) {
  return withBrowserRequestScope(
    { foregroundWork: true, caller: { agentId: id, sessionKey: `agent:${id}:main` } },
    run,
  );
}

const previewPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function blankPage(id: string) {
  return {
    id,
    type: "page",
    url: "about:blank",
    webSocketDebuggerUrl: `ws://127.0.0.1:18800/devtools/page/${id}`,
  };
}

function deferResult<T>(mock: { mockImplementationOnce: (fn: () => Promise<T>) => unknown }) {
  const entered = Promise.withResolvers<void>();
  const result = Promise.withResolvers<T>();
  mock.mockImplementationOnce(async () => {
    entered.resolve();
    return await result.promise;
  });
  return { entered, result };
}

function setupEnsureBrowserAvailableHarness(params?: Parameters<typeof makeBrowserServerState>[0]) {
  const state = makeBrowserServerState(params);
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile();
  const runtime = state.profiles.get(state.resolved.defaultProfile);
  if (!runtime) {
    throw new Error("expected profile runtime");
  }
  const freshProfile = () => createBrowserRouteContext({ getState: () => state }).forProfile();
  return { ctx, profile, state, runtime, freshProfile };
}

function createAttachOnlyLoopbackProfile(cdpUrl: string) {
  return setupEnsureBrowserAvailableHarness({
    profile: makeBrowserProfile({ name: "manual-cdp", cdpUrl, cdpPort: 9222, attachOnly: true }),
    resolvedOverrides: { ssrfPolicy: {} },
  });
}

function expectNoProcessChanges() {
  expect(chrome.launch).not.toHaveBeenCalled();
  expect(chrome.stop).not.toHaveBeenCalled();
}

function diagnosticReady(cdpUrl: string, instance: string) {
  return async (...args: Parameters<typeof chromeModule.isChromeCdpReady>) => {
    await args[4]?.onDiagnostic?.({
      ok: true,
      cdpUrl,
      wsUrl: `${cdpUrl.replace("http", "ws")}/devtools/browser/${instance}`,
      elapsedMs: 1,
    });
    return true;
  };
}

function cdpReadyAfter(delayMs: number) {
  const startedAt = performance.now();
  chrome.ready.mockImplementation(async () => performance.now() - startedAt >= delayMs);
}

type CdpFailure = Extract<ChromeCdpDiagnostic, { ok: false }>;

function cdpFailsWith(cdpUrl: string, failure: Partial<CdpFailure>) {
  chrome.ready.mockImplementation(async (...args) => {
    await args[4]?.onDiagnostic?.({
      ok: false,
      code: "http_unreachable",
      cdpUrl,
      message: "probe failed",
      elapsedMs: 1,
      ...failure,
    });
    return false;
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("browser server-context ensureBrowserAvailable", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    chrome.reachable.mockResolvedValue(false);
    chrome.ownsCdp.mockResolvedValue(true);
    chrome.ready.mockResolvedValue(true);
  });

  it("holds the transition until the exact pre-adoption child finishes stopping", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness({
      resolvedOverrides: { hardTimeoutSeconds: 1 },
    });
    const child = fakeRunning(1203);
    const stop = Promise.withResolvers<void>();
    chrome.stop.mockImplementationOnce(async () => {
      await stop.promise;
      Object.assign(child.proc, { signalCode: "SIGKILL" });
    });
    const spawned = Promise.withResolvers<void>();
    chrome.launch.mockImplementation(async (_config, _profile, options) => {
      options?.onSpawn?.(child);
      spawned.resolve();
      return await new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => reject(toErrorObject(options.signal?.reason, "Browser launch aborted")),
          {
            once: true,
          },
        );
      });
    });
    const start = expect(profile.ensureBrowserAvailable()).rejects.toThrow("hard-timeout");
    await spawned.promise;
    const actor = getProfileLifecycle(runtime);
    expect(actor.handles.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    await start;
    const settled = vi.fn();
    const tail = actor.tail.then(settled);
    await setImmediate();
    try {
      expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(child);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      stop.resolve();
    }
    await tail;
    expect(settled).toHaveBeenCalledOnce();
    expect(deadlineLog).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "hard-timeout", pid: 1203 }),
    );
  });

  it.each(["exited", "failed"] as const)(
    "retains no deadline after a child %s during startup",
    async (mode) => {
      const { profile, runtime } = setupEnsureBrowserAvailableHarness({
        resolvedOverrides: { idleTimeoutSeconds: 1, hardTimeoutSeconds: 2 },
      });
      const child = fakeRunning(9010);
      chrome.launch.mockImplementation(async (_config, _profile, options) => {
        if (mode === "exited") {
          Object.assign(child.proc, { exitCode: 1 });
        }
        options?.onSpawn?.(child);
        if (mode === "failed") {
          throw new Error("fixture launch failure");
        }
        expect(getProfileLifecycle(runtime).lifetime).toBeUndefined();
        return child;
      });
      await expect(profile.ensureBrowserAvailable()).rejects.toThrow(
        mode === "exited" ? "exited before adoption" : "fixture launch failure",
      );
      expect(getProfileLifecycle(runtime).lifetime).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5000);
      expect(deadlineLog).not.toHaveBeenCalled();
      expect(chrome.stop).not.toHaveBeenCalled();
    },
  );

  it("cannot adopt a child whose hard deadline expires during the final ownership check", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness({
      resolvedOverrides: { hardTimeoutSeconds: 1 },
    });
    const child = launchWithLifetime(1203);
    const { entered, result } = deferResult(chrome.ownsCdp);
    const start = expect(profile.ensureBrowserAvailable()).rejects.toThrow("hard-timeout");
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(getProfileLifecycle(runtime).transitionReason).toBe("hard-timeout");
    result.resolve(true);
    await start;
    await getProfileLifecycle(runtime).tail;
    expect(chrome.stop).toHaveBeenCalledWith(child);
    expect(runtime.running).toBeNull();
    expect(getProfileLifecycle(runtime).lifetime).toBeUndefined();
  });

  it("protects B's active work from idle expiry but interrupts shared Chrome at the hard cap", async () => {
    const { ctx, runtime } = setupEnsureBrowserAvailableHarness({
      resolvedOverrides: { idleTimeoutSeconds: 2, hardTimeoutSeconds: 5 },
    });
    const { dispatch } = createBrowserRouteDispatcher(ctx);
    const running = launchWithLifetime(1203);
    chrome.reachable.mockImplementation(async () => runtime.running === running);
    await expect(
      asAgent("a", () => dispatch({ method: "POST", path: "/start" })),
    ).resolves.toMatchObject({ status: 200 });
    await vi.advanceTimersByTimeAsync(1500);
    const { entered, result } = deferResult(chrome.ready);
    const b = asAgent("b", () => dispatch({ method: "POST", path: "/start" }));
    await entered.promise;
    await vi.advanceTimersByTimeAsync(3499);
    expect(chrome.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
    expect(deadlineLog).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        reason: "hard-timeout",
        agentIds: ["a", "b"],
        sessionKeys: ["agent:a:main", "agent:b:main"],
      }),
    );
    result.resolve(true);
    expect(await b).not.toMatchObject({ status: 200 });
    await getProfileLifecycle(runtime).tail;
  });

  it("keeps unbound proxy work alive with operatorInput=false, without attributing a caller", async () => {
    const { ctx, runtime } = setupEnsureBrowserAvailableHarness({
      resolvedOverrides: { idleTimeoutSeconds: 1 },
    });
    const { dispatch } = createBrowserRouteDispatcher(ctx);
    const running = launchWithLifetime(9001);
    chrome.reachable.mockImplementation(async () => runtime.running === running);
    await dispatch({ method: "POST", path: "/start" });
    await vi.advanceTimersByTimeAsync(500);
    const { entered, result } = deferResult(chrome.ready);
    const work = withBrowserRequestScope({ foregroundWork: true }, () =>
      dispatch({ method: "POST", path: "/start", query: { operatorInput: false } }),
    );
    await entered.promise;
    await vi.advanceTimersByTimeAsync(2000);
    expect(deadlineLog).not.toHaveBeenCalled();
    result.resolve(true);
    await expect(work).resolves.toMatchObject({ status: 200 });
    await vi.advanceTimersByTimeAsync(1000);
    await getProfileLifecycle(runtime).tail;
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
    expect(deadlineLog).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "idle-timeout", agentIds: [], sessionKeys: [] }),
    );
  });

  it.each(["idle", "disabled", "attached", "pre-existing"] as const)(
    "only expires idle, owned Chrome (%s)",
    async (mode) => {
      const { ctx, runtime } = setupEnsureBrowserAvailableHarness({
        profile: makeBrowserProfile({ attachOnly: mode === "attached" }),
        resolvedOverrides:
          mode === "disabled" ? {} : { idleTimeoutSeconds: 2, hardTimeoutSeconds: 5 },
      });
      const { dispatch } = createBrowserRouteDispatcher(ctx);
      const running = launchWithLifetime(1203);
      chrome.reachable.mockImplementation(
        async () => mode === "attached" || mode === "pre-existing" || runtime.running === running,
      );
      const start = () => dispatch({ method: "POST", path: "/start" });
      await expect(start()).resolves.toMatchObject({ status: 200 });
      await vi.advanceTimersByTimeAsync(1500);
      await expect(start()).resolves.toMatchObject({ status: 200 });
      await vi.advanceTimersByTimeAsync(1500);
      expect(chrome.stop).not.toHaveBeenCalled();
      if (mode === "idle") {
        vi.spyOn(cdp, "fetchJson").mockResolvedValue([blankPage("preview")]);
        vi.spyOn(cdpActions, "getCurrentHistoryUrlViaCdp").mockResolvedValue("about:blank");
        vi.spyOn(cdpActions, "captureScreenshot").mockResolvedValue(previewPng);
        await expect(
          withBrowserRequestScope({ foregroundWork: false }, start),
        ).resolves.toMatchObject({ status: 200 });
        for (const path of ["/tabs", "/", "/control", "/doctor"]) {
          await expect(
            asAgent("poller", () => dispatch({ method: "GET", path })),
          ).resolves.toMatchObject({ status: 200 });
        }
        await expect(
          asAgent("dashboard", () =>
            dispatch({
              method: "POST",
              path: "/screenshot",
              query: { operatorInput: "false" },
              body: { targetId: "preview" },
            }),
          ),
        ).resolves.toMatchObject({ status: 200 });
        await vi.advanceTimersByTimeAsync(500);
        await getProfileLifecycle(runtime).tail;
        expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
        expect(chromeModule.stopOwnedOpenClawChrome).not.toHaveBeenCalled();
        expect(deadlineLog).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ reason: "idle-timeout", agentIds: [], sessionKeys: [] }),
        );
        const replacement = launchWithLifetime(1204);
        await expect(start()).resolves.toMatchObject({ status: 200 });
        await vi.advanceTimersByTimeAsync(1500);
        expect(runtime.running).toBe(replacement);
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(chrome.stop).not.toHaveBeenCalled();
        if (mode !== "disabled") {
          expectNoProcessChanges();
        }
        expect(chromeModule.stopOwnedOpenClawChrome).not.toHaveBeenCalled();
      }
    },
  );

  it.each([false, true])(
    "expires only an unclaimed address warmup (claimed=%s)",
    async (claimed) => {
      const { profile, runtime, freshProfile } = setupEnsureBrowserAvailableHarness();
      const { entered, result } = deferResult(chrome.launch);
      const running = fakeRunning(1203);
      vi.spyOn(cdp, "fetchJson").mockResolvedValue([{ type: "page", url: "about:blank" }]);
      const warm = profile.ensureBrowserAvailable({ prewarm: true });
      await entered.promise;
      const foreground = claimed ? freshProfile().ensureBrowserAvailable() : undefined;
      result.resolve(running);
      await Promise.all([warm, foreground]);
      expect(runtime.running).toBe(running);
      expect(chrome.launch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(runtime.running).toBe(claimed ? running : null);
      expect(chrome.stop).toHaveBeenCalledTimes(claimed ? 0 : 1);
    },
  );

  it("retires an unused warmup even when the panel previews its blank tab", async () => {
    const { ctx, profile, runtime } = setupEnsureBrowserAvailableHarness();
    const { dispatch } = createBrowserRouteDispatcher(ctx);
    const running = mockLaunchedChrome(chrome.launch, 1203);
    chrome.reachable.mockImplementation(async () => runtime.running === running);
    const readPages = vi.spyOn(cdp, "fetchJson").mockResolvedValue([blankPage("warmup-tab")]);
    vi.spyOn(cdpActions, "getCurrentHistoryUrlViaCdp").mockResolvedValue("about:blank");

    await expect(dispatch({ method: "POST", path: "/prewarm" })).resolves.toMatchObject({
      status: 200,
    });
    await expect(dispatch({ method: "GET", path: "/tabs" })).resolves.toMatchObject({
      status: 200,
      body: { running: false, tabs: [] },
    });
    await expect(
      dispatch({ method: "POST", path: "/screencast", body: { targetId: "warmup-tab" } }),
    ).resolves.toMatchObject({ status: 200, body: { url: "about:blank" } });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
    mockLaunchedChrome(chrome.launch, 1204);
    readPages.mockResolvedValue([blankPage("next-tab")]);
    await expect(profile.ensureTabAvailable()).resolves.toMatchObject({ targetId: "next-tab" });
  });

  it("keeps Chrome running for an explicit screenshot of a warmup tab", async () => {
    const { ctx, profile, runtime } = setupEnsureBrowserAvailableHarness();
    const { dispatch } = createBrowserRouteDispatcher(ctx);
    const running = mockLaunchedChrome(chrome.launch, 1203);
    chrome.reachable.mockImplementation(async () => runtime.running === running);
    vi.spyOn(cdp, "fetchJson").mockResolvedValue([blankPage("warmup-tab")]);
    vi.spyOn(cdpActions, "getCurrentHistoryUrlViaCdp").mockResolvedValue("about:blank");
    const { entered, result } = deferResult(vi.spyOn(cdpActions, "captureScreenshot"));
    await profile.ensureBrowserAvailable({ prewarm: true });

    const screenshot = dispatch({
      method: "POST",
      path: "/screenshot",
      body: { targetId: "warmup-tab" },
    });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    result.resolve(previewPng);
    await expect(screenshot).resolves.toMatchObject({ status: 200 });
    expect(runtime.running).toBe(running);
  });

  it("honors an explicit headless start queued behind a headed warmup", async () => {
    const { ctx, runtime } = setupEnsureBrowserAvailableHarness({
      resolvedOverrides: { headless: false },
    });
    const { dispatch } = createBrowserRouteDispatcher(ctx);
    const { entered, result } = deferResult(chrome.launch);
    const headed = { ...fakeRunning(1203), headless: false };
    chrome.reachable.mockImplementation(async () => Boolean(runtime.running));
    chrome.launch.mockImplementationOnce(async (_config, _profile, options) => ({
      ...fakeRunning(1204),
      headless: options?.headlessOverride ?? false,
    }));

    const warm = dispatch({ method: "POST", path: "/prewarm" });
    await entered.promise;
    const start = dispatch({ method: "POST", path: "/start", query: { headless: "true" } });
    const foreground = dispatch({ method: "POST", path: "/start" });
    result.resolve(headed);
    await expect(start).resolves.toMatchObject({ status: 200 });
    await expect(foreground).resolves.toMatchObject({ status: 200 });
    await warm;

    expect(runtime.running?.headless).toBe(true);
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(headed);
  });

  it("retires an unused warmup after a transient failure reading Chrome's tabs", async () => {
    const { profile } = setupEnsureBrowserAvailableHarness();
    const running = mockLaunchedChrome(chrome.launch, 1203);
    vi.spyOn(cdp, "fetchJson")
      .mockRejectedValueOnce(new Error("CDP connection reset"))
      .mockResolvedValue([{ type: "page", url: "about:blank" }]);

    await profile.ensureBrowserAvailable({ prewarm: true });
    await vi.advanceTimersByTimeAsync(31_000);

    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
  });

  it("keeps a shared launch running when one caller cancels its wait", async () => {
    const { profile, runtime, freshProfile } = setupEnsureBrowserAvailableHarness();
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const { entered, result: launch } = deferResult(chrome.launch);
    const running = fakeRunning(1200);

    const first = profile.ensureBrowserAvailable({ signal: controller.signal });
    const second = freshProfile().ensureBrowserAvailable();
    await entered.promise;
    const cancelled = expect(first).rejects.toBe(reason);
    controller.abort(reason);
    await cancelled;
    launch.resolve(running);
    await expect(second).resolves.toBeUndefined();

    expect(runtime.running).toBe(running);
    expect(chrome.launch).toHaveBeenCalledOnce();
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it.each(["stop", "config change"])(
    "cleans a deferred launch on %s without counting a failure and allows restart",
    async (reason) => {
      const { profile, state, runtime } = setupEnsureBrowserAvailableHarness();
      const previousFailure =
        reason === "stop"
          ? undefined
          : { consecutiveFailures: 2, lastError: "earlier launch failure" };
      runtime.managedLaunchFailure = previousFailure;
      const { entered: launchEntered, result: deferredLaunch } = deferResult(chrome.launch);
      const late = fakeRunning(1201);
      const replacement = fakeRunning(1202);
      chrome.launch.mockResolvedValueOnce(replacement);

      const start = profile.ensureBrowserAvailable();
      await launchEntered.promise;
      expect(chrome.launch).toHaveBeenCalledTimes(1);
      const canceling =
        reason === "stop"
          ? profile.stopRunningBrowser()
          : beginProfileTransition({ state, runtime, reason: "profile config changed" });
      deferredLaunch.resolve(late);

      await expect(start).rejects.toThrow(/lifecycle changed|superseded/i);
      await expect(canceling).resolves.toEqual({ stopped: true });
      expect(runtime.managedLaunchFailure).toBe(previousFailure);
      expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(late);
      expect(runtime.running).toBeNull();
      expect(getProfileLifecycle(runtime).handles.size).toBe(0);
      await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();
      expect(chrome.launch).toHaveBeenCalledTimes(2);
      expect(chrome.stop).toHaveBeenCalledTimes(1);
      expect(runtime.running).toBe(replacement);
      expect(runtime.managedLaunchFailure).toBeUndefined();
    },
  );

  it("reuses managed Chrome when a later readiness response takes 750ms", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness();
    const launched = mockLaunchedChrome(chrome.launch, 124);
    await profile.ensureBrowserAvailable();

    chrome.ready.mockImplementation(
      async (_url, timeoutMs = 0) =>
        await new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(timeoutMs >= 750), Math.min(750, timeoutMs));
        }),
    );
    chrome.reachable.mockImplementation(async () => Boolean(runtime.running));
    const reused = expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(750);
    await reused;

    expect(chrome.launch).toHaveBeenCalledTimes(1);
    expect(runtime.running).toBe(launched);
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it("preserves the launch owner's readiness failure for the caller and retry cooldown", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness();
    const failure = new Error(
      "Chrome process exited before CDP became ready (code null, signal SIGABRT). " +
        "GPU process isn't usable. Goodbye. Check browser.extraArgs before retrying.",
    );
    chrome.launch.mockRejectedValueOnce(failure);

    await expect(profile.ensureBrowserAvailable()).rejects.toBe(failure);

    expect(chrome.launch).toHaveBeenCalledTimes(1);
    expect(chrome.stop).not.toHaveBeenCalled();
    expect(runtime.running).toBeNull();
    expect(runtime.managedLaunchFailure).toMatchObject({
      consecutiveFailures: 1,
      lastError: failure.message,
    });
  });

  it("rejects a foreign listener that wins the managed CDP port after spawn", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness();
    const launched = fakeRunning(1234);
    chrome.launch.mockResolvedValue(launched);
    chrome.ownsCdp.mockResolvedValue(false);

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow("did not own its CDP endpoint");

    expect(chrome.ownsCdp).toHaveBeenCalledWith(
      "http://127.0.0.1:18800",
      launched.pid,
      expect.any(Number),
      { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      expect.any(AbortSignal),
    );
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(launched);
    expect(runtime.running).toBeNull();
  });

  it("does not adopt a managed child that exits during the ownership probe", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness();
    const launched = fakeRunning(1235);
    const { entered: ownershipEntered, result: ownership } = deferResult(chrome.ownsCdp);
    chrome.launch.mockResolvedValue(launched);

    const start = profile.ensureBrowserAvailable();
    await ownershipEntered.promise;
    launched.proc.emit("exit", 0, null);
    ownership.resolve(true);

    await expect(start).rejects.toThrow("exited before adoption");
    expect(runtime.running).toBeNull();
    expect(getProfileLifecycle(runtime).handles.size).toBe(0);
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(launched);
  });

  it("passes request-local headless override to the owned restart path", async () => {
    const { profile, runtime } = setupEnsureBrowserAvailableHarness();
    runtime.running = fakeRunning(111);
    chrome.reachable.mockImplementation(async () => Boolean(runtime.running));
    chrome.ready.mockResolvedValueOnce(false);
    mockLaunchedChrome(chrome.launch, 987);

    await expect(profile.ensureBrowserAvailable({ headless: true })).resolves.toBeUndefined();

    expect(chrome.stop).toHaveBeenCalledTimes(1);
    expect(chrome.launch).toHaveBeenCalledTimes(1);
    expect(chrome.launch.mock.calls[0]?.[2]).toMatchObject({
      headlessOverride: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("clears the concurrent lazy-start guard after launch failure", async () => {
    const { profile } = setupEnsureBrowserAvailableHarness();
    chrome.launch.mockRejectedValueOnce(
      new Error("PortInUseError: listen EADDRINUSE 127.0.0.1:18800"),
    );

    const first = profile.ensureBrowserAvailable();
    const second = profile.ensureBrowserAvailable();
    await expect(Promise.all([first, second])).rejects.toThrow("PortInUseError");

    mockLaunchedChrome(chrome.launch, 789);
    const retry = profile.ensureBrowserAvailable();
    await vi.advanceTimersByTimeAsync(100);
    await expect(retry).resolves.toBeUndefined();

    expect(chrome.launch).toHaveBeenCalledTimes(2);
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it("cools down managed Chrome launch failures across contexts and clock jumps", async () => {
    const { freshProfile } = setupEnsureBrowserAvailableHarness();
    chrome.launch.mockRejectedValue(new Error("Failed to start Chrome CDP"));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(freshProfile().ensureBrowserAvailable()).rejects.toThrow(
        "Failed to start Chrome CDP",
      );
    }

    const cooledDown = freshProfile();
    await expect(cooledDown.ensureBrowserAvailable()).rejects.toThrow(
      'Browser launch for profile "openclaw" is cooling down after 3 consecutive managed Chrome launch failures.',
    );
    vi.setSystemTime(Date.now() + 3_600_000);
    await expect(cooledDown.ensureBrowserAvailable()).rejects.toThrow(
      "set browser.enabled=false if the browser tool is not needed",
    );
    expect(chrome.launch).toHaveBeenCalledTimes(3);
    expect(chrome.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(cooledDown.ensureBrowserAvailable()).rejects.toThrow("Failed to start Chrome CDP");
    expect(chrome.launch).toHaveBeenCalledTimes(4);
  });

  it("does not let no-display preflight failures block explicit headless recovery", async () => {
    const { runtime, freshProfile } = setupEnsureBrowserAvailableHarness();
    chrome.launch.mockRejectedValue(
      new BrowserProfileUnavailableError("display required", {
        metadata: {
          reason: BROWSER_ERROR_REASONS.noDisplayForHeadedProfile,
          details: {
            profile: "openclaw",
            requestedHeadless: false,
            headlessSource: "config",
            displayPresent: false,
          },
        },
      }),
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(freshProfile().ensureBrowserAvailable()).rejects.toThrow("display required");
    }

    mockLaunchedChrome(chrome.launch, 987);
    const recovery = freshProfile().ensureBrowserAvailable({ headless: true });
    await vi.advanceTimersByTimeAsync(100);
    await expect(recovery).resolves.toBeUndefined();

    expect(chrome.launch).toHaveBeenCalledTimes(4);
    expect(chrome.launch.mock.calls.at(-1)?.[2]).toMatchObject({
      headlessOverride: true,
      signal: expect.any(AbortSignal),
    });
    expect(runtime.managedLaunchFailure).toBeUndefined();
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it("reuses a pre-existing loopback browser after an initial short probe miss", async () => {
    const { profile, state } = setupEnsureBrowserAvailableHarness();
    state.resolved.ssrfPolicy = {};

    chrome.reachable.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    chrome.ready.mockResolvedValueOnce(true);

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    expect(chrome.reachable.mock.calls).toEqual(
      [300, PROFILE_ATTACH_RETRY_TIMEOUT_MS].map((timeout) => [
        "http://127.0.0.1:18800",
        timeout,
        { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
        expect.any(AbortSignal),
      ]),
    );
    expectNoProcessChanges();
  });

  it("explains attachOnly for externally managed loopback CDP services", async () => {
    const { profile } = setupEnsureBrowserAvailableHarness();

    chrome.reachable.mockResolvedValue(true);
    chrome.ready.mockResolvedValue(false);

    const promise = profile.ensureBrowserAvailable();
    await expect(promise).rejects.toThrow(
      'Port 18800 is in use for profile "openclaw" but not by openclaw.',
    );
    await expect(promise).rejects.toThrow(
      "set browser.profiles.openclaw.attachOnly=true so OpenClaw attaches without trying to manage the local process",
    );
    await expect(promise).rejects.toThrow(
      "For Browserless Docker, set EXTERNAL to the same WebSocket endpoint OpenClaw can reach via browser.profiles.<name>.cdpUrl.",
    );

    expectNoProcessChanges();
  });

  it("retries remote CDP websocket reachability once before failing", async () => {
    const { state, profile } = setupEnsureBrowserAvailableHarness({
      resolvedOverrides: {
        profiles: { openclaw: { cdpUrl: "ws://browserless:3001", color: "#00AA00" } },
      },
    });
    chrome.reachable.mockResolvedValueOnce(true);
    chrome.ready.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    expect(chrome.reachable).toHaveBeenCalledTimes(1);
    const probeArgs = [
      "ws://browserless:3001",
      state.resolved.remoteCdpTimeoutMs,
      state.resolved.remoteCdpHandshakeTimeoutMs,
      { allowPrivateNetwork: true, allowedHostnames: ["browserless"] },
      { signal: expect.any(AbortSignal) },
    ];
    expect(chrome.ready.mock.calls).toEqual([probeArgs, probeArgs]);
    expectNoProcessChanges();
  });

  it("resolves for attachOnly loopback profile with a bare ws:// cdpUrl when CDP is reachable (#68027)", async () => {
    const { profile, state } = createAttachOnlyLoopbackProfile("ws://127.0.0.1:9222");

    chrome.reachable.mockResolvedValueOnce(true);
    chrome.ready.mockResolvedValueOnce(true);

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    expect(chrome.reachable).toHaveBeenCalledWith(
      "ws://127.0.0.1:9222",
      state.resolved.remoteCdpTimeoutMs,
      { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      expect.any(AbortSignal),
    );
    expect(chrome.ready).toHaveBeenCalledWith(
      "ws://127.0.0.1:9222",
      state.resolved.remoteCdpTimeoutMs,
      state.resolved.remoteCdpHandshakeTimeoutMs,
      { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      { signal: expect.any(AbortSignal), onDiagnostic: expect.any(Function) },
    );
    expectNoProcessChanges();
  });

  it("caches external browser mode per observed browser instance", async () => {
    const { profile, state, runtime } = createAttachOnlyLoopbackProfile("http://127.0.0.1:9222");
    chrome.reachable.mockResolvedValue(true);
    chrome.ready
      .mockImplementationOnce(diagnosticReady("http://127.0.0.1:9222", "A"))
      .mockImplementationOnce(diagnosticReady("http://127.0.0.1:9222", "A"))
      .mockImplementationOnce(diagnosticReady("http://127.0.0.1:9222", "B"));
    chrome.inspectMode.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await profile.ensureBrowserAvailable();
    await expect(runtime.externalBrowserMode?.headless).resolves.toBe(false);

    await profile.ensureBrowserAvailable();
    expect(chrome.inspectMode).toHaveBeenCalledTimes(1);

    await profile.ensureBrowserAvailable();
    await expect(runtime.externalBrowserMode?.headless).resolves.toBe(true);
    expect(chrome.inspectMode).toHaveBeenCalledTimes(2);

    await beginProfileTransition({ state, runtime, reason: "test browser mode cache reset" });
    expect(runtime.externalBrowserMode).toBeUndefined();
  });

  it("redacts credentials in remote CDP availability errors", async () => {
    const { profile } = setupEnsureBrowserAvailableHarness({
      profile: makeBrowserProfile({
        name: "remote",
        cdpUrl: "https://user:pass@browserless.example.com?token=supersecret123",
        cdpHost: "browserless.example.com",
        cdpIsLoopback: false,
        cdpPort: 443,
      }),
      resolvedOverrides: { ssrfPolicy: {} },
    });
    chrome.reachable.mockResolvedValue(false);

    const promise = profile.ensureBrowserAvailable();
    await expect(promise).rejects.toThrow(BrowserProfileUnavailableError);
    await expect(promise).rejects.toThrow(
      'Remote CDP for profile "remote" is not reachable at https://browserless.example.com/?token=***.',
    );

    expectNoProcessChanges();
  });
});

function createAvailability() {
  const profile = makeBrowserProfile({ attachOnly: true });
  const state = makeBrowserServerState({ profile });
  const runtime: ProfileRuntimeState = { profile, running: null };
  state.profiles.set(profile.name, runtime);
  const availability = createProfileAvailability({
    opts: { getState: () => state },
    profile,
    state: () => state,
    runtime,
  });
  chrome.ready.mockImplementation(diagnosticReady(profile.cdpUrl, "synthetic"));
  return { availability, runtime, state };
}

describe("attachOnly CDP cold start", () => {
  const cdpUrl = "http://127.0.0.1:9222";

  beforeEach(() => {
    vi.useFakeTimers();
    chrome.reachable.mockResolvedValue(false);
  });

  it.each([
    ["CDP discovery", false],
    ["the WebSocket", true],
  ])("waits past a short request budget for %s to answer after 4.5s", async (_, discovered) => {
    const { profile } = createAttachOnlyLoopbackProfile(cdpUrl);
    chrome.reachable.mockResolvedValue(discovered);
    cdpReadyAfter(4500);

    const result = withTimeout(() => profile.ensureBrowserAvailable(), 3000);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(result).resolves.toBeUndefined();
    expectNoProcessChanges();
  });

  it.each<[string, Partial<CdpFailure>]>([
    ["nothing listens on the endpoint", { connectionRefused: true }],
    ["policy blocks the endpoint", { code: "ssrf_blocked" }],
  ])("fails without waiting when %s", async (_, failure) => {
    const { profile } = createAttachOnlyLoopbackProfile(cdpUrl);
    cdpFailsWith(cdpUrl, failure);

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Browser attachOnly is enabled and profile "manual-cdp" is not running.',
    );

    expect(chrome.ready).toHaveBeenCalledOnce();
    expectNoProcessChanges();
  });

  it("gives up at the deadline when a listener never becomes ready", async () => {
    const { profile, state } = createAttachOnlyLoopbackProfile(cdpUrl);
    chrome.ready.mockResolvedValue(false);
    const settled = vi.fn();

    const result = profile.ensureBrowserAvailable();
    result.catch(settled);
    await vi.advanceTimersByTimeAsync(state.resolved.localCdpReadyTimeoutMs - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).rejects.toThrow(BrowserProfileUnavailableError);
    expectNoProcessChanges();
  });

  it("bounds an attach hook that never settles", async () => {
    const state = makeBrowserServerState({
      profile: makeBrowserProfile({ name: "manual-cdp", cdpUrl, cdpPort: 9222, attachOnly: true }),
      resolvedOverrides: { ssrfPolicy: {} },
    });
    const ctx = createBrowserRouteContext({
      getState: () => state,
      onEnsureAttachTarget: () => new Promise<void>(() => {}),
    });

    const rejected = expect(ctx.forProfile().ensureBrowserAvailable()).rejects.toThrow(
      "did not finish",
    );
    await vi.advanceTimersByTimeAsync(BROWSER_STARTUP_TIMEOUT_MS);

    await rejected;
    expectNoProcessChanges();
  });

  it("releases a cancelled caller and stops polling on a profile transition", async () => {
    const { profile, state, runtime } = createAttachOnlyLoopbackProfile(cdpUrl);
    chrome.ready.mockResolvedValue(false);
    const controller = new AbortController();
    const reason = new Error("caller cancelled");

    const result = profile.ensureBrowserAvailable({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    const cancelled = expect(result).rejects.toBe(reason);
    controller.abort(reason);
    await cancelled;

    await beginProfileTransition({ state, runtime, reason: "test stop" });
    const probes = chrome.ready.mock.calls.length;
    await vi.advanceTimersByTimeAsync(state.resolved.localCdpReadyTimeoutMs);

    expect(chrome.ready).toHaveBeenCalledTimes(probes);
    expectNoProcessChanges();
  });
});

describe("external browser mode availability", () => {
  it("observes the mode again on the next request after an inconclusive inspection", async () => {
    const { availability, runtime } = createAvailability();
    chrome.inspectMode.mockResolvedValueOnce(undefined).mockResolvedValueOnce(false);

    await expect(availability.isReachable()).resolves.toBe(true);
    await expect(availability.isReachable()).resolves.toBe(true);
    await expect(runtime.externalBrowserMode?.headless).resolves.toBe(false);
    expect(chrome.inspectMode).toHaveBeenCalledTimes(2);
  });

  it("keeps a shared observation alive when its first caller cancels", async () => {
    const { availability, runtime } = createAvailability();
    const observation = Promise.withResolvers<boolean>();
    const observing = Promise.withResolvers<AbortSignal | undefined>();
    chrome.inspectMode.mockImplementation(({ signal }) => {
      observing.resolve(signal);
      return observation.promise;
    });
    const caller = new AbortController();
    const first = availability.isReachable(undefined, { signal: caller.signal });
    const rejected = expect(first).rejects.toThrow("cancel first caller");
    const ownerSignal = await observing.promise;
    const secondReady = vi.fn();
    const second = availability.isReachable().then(secondReady);
    await setImmediate();
    expect(secondReady).not.toHaveBeenCalled();
    caller.abort(new Error("cancel first caller"));
    await rejected;
    expect(ownerSignal?.aborted).toBe(false);

    observation.resolve(false);
    await second;
    expect(secondReady).toHaveBeenCalledWith(true);
    await expect(runtime.externalBrowserMode?.headless).resolves.toBe(false);
    expect(chrome.inspectMode).toHaveBeenCalledTimes(1);
  });

  it("aborts the observation and clears its cache on a profile transition", async () => {
    const { availability, runtime, state } = createAvailability();
    const observing = Promise.withResolvers<void>();
    chrome.inspectMode.mockImplementation(({ signal }) => {
      observing.resolve();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new Error("mode observation aborted", { cause: signal.reason })),
          { once: true },
        );
      });
    });
    const pending = availability.isReachable();
    const rejected = expect(pending).rejects.toThrow("mode observation aborted");
    await observing.promise;
    await beginProfileTransition({
      state,
      runtime,
      reason: "test transition",
      closeSharedAdapters: false,
    });
    await rejected;
    expect(runtime.externalBrowserMode).toBeUndefined();
  });
});
