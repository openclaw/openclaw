import type * as ChildProcessModule from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type * as TimerPromises from "node:timers/promises";
import type * as SecurityRuntime from "openclaw/plugin-sdk/security-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as CdpHelpers from "./cdp.helpers.js";
import type * as ChromeDiagnostics from "./chrome.diagnostics.js";
import type { ResolvedBrowserProfile } from "./config.js";
import { resolveBrowserConfig } from "./config.js";

const { spawnMock, readVersionMock, diagnoseMock, logInfo, logError, logWarn } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  readVersionMock: vi.fn(),
  diagnoseMock: vi.fn(),
  logInfo: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>()),
  createSubsystemLogger: () => ({
    warn: logWarn,
    child: () => ({ info: logInfo, error: logError, warn: vi.fn(), debug: vi.fn() }),
  }),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  spawn: spawnMock,
}));
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof TimerPromises>()),
  // Promise-based polling must share the fake clock installed before each test.
  setTimeout: (delayMs = 0, value?: unknown, options?: { signal?: AbortSignal }) => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const signal = options?.signal;
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(value);
    }, delayMs);
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener("abort", abort, { once: true });
    }
    return promise;
  },
}));
vi.mock("openclaw/plugin-sdk/security-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof SecurityRuntime>()),
  ensurePortAvailable: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./chrome.diagnostics.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ChromeDiagnostics>()),
  readChromeVersionWithCredentialFallback: readVersionMock,
  diagnoseChromeCdp: diagnoseMock,
}));
vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CdpHelpers>()),
  assertCdpEndpointAllowed: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./cdp-proxy-bypass.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp-proxy-bypass.js")>()),
  assertManagedProxyAllowsCdpUrl: vi.fn(),
}));
vi.mock("./chrome.executables.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chrome.executables.js")>()),
  assertBrowserExecutableSupportsLaunch: vi.fn(),
  processCommandUsesHeadlessChrome: () => false,
  resolveBrowserExecutableForPlatform: () => ({ kind: "custom", path: "/synthetic/chrome" }),
}));
vi.mock("../../profile-filesystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../profile-filesystem.js")>()),
  prepareProfileFilesystem: vi.fn(async () => ({})),
}));
// Keep process-discovery timing independent of cross-process profile-lock I/O.
vi.mock("./chrome.profile-lifecycle-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chrome.profile-lifecycle-lock.js")>()),
  withChromeProfileLifecycleLock: <T>(_profile: string, run: () => Promise<T>) => run(),
}));

import { prepareProfileFilesystem } from "../../profile-filesystem.js";
import { launchOpenClawChrome, ManagedChromeCleanupError } from "./chrome.js";
import { createBrowserRouteContext } from "./server-context.js";
import { getProfileLifecycle } from "./server-context.lifecycle.js";
import { makeBrowserServerState } from "./server-context.test-harness.js";

function makeProc() {
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stderr: new EventEmitter(),
    kill: vi.fn((signal: NodeJS.Signals = "SIGTERM") => {
      proc.signalCode = signal;
      proc.emit("exit", null, signal);
      return true;
    }),
  });
  return proc;
}

let proc: ReturnType<typeof makeProc>;
const resolved = {
  ...resolveBrowserConfig({ headless: true, noSandbox: true, extraArgs: [] }),
  localLaunchTimeoutMs: 15_000,
};
const profile: ResolvedBrowserProfile = {
  name: "synthetic-early-exit",
  cdpPort: 51114,
  cdpUrl: "http://127.0.0.1:51114",
  cdpHost: "127.0.0.1",
  cdpIsLoopback: true,
  driver: "openclaw",
  attachOnly: false,
  headless: true,
  color: "#FF4500",
};
const readyVersion = { webSocketDebuggerUrl: "ws://127.0.0.1:51114/devtools/browser/fixture" };

const launchFailure = (signal?: AbortSignal) =>
  launchOpenClawChrome(resolved, profile, { signal }).catch((error: unknown) => error);

async function settleLaunch(signal?: AbortSignal) {
  const outcome = launchFailure(signal);
  await vi.runAllTimersAsync();
  return outcome;
}

function expectDetached(child: ReturnType<typeof makeProc>, events = ["data"]) {
  expect(events.map((event) => child.stderr.listenerCount(event))).toEqual(events.map(() => 0));
}

beforeEach(() => {
  vi.useFakeTimers();
  proc = makeProc();
  spawnMock.mockReturnValue(proc);
  vi.spyOn(fs, "existsSync").mockReturnValue(true);
  vi.spyOn(fsp, "mkdir").mockResolvedValue(undefined);
  vi.spyOn(fsp, "access").mockResolvedValue(undefined);
  vi.spyOn(fsp, "readlink").mockImplementation(async () => {
    throw Object.assign(new Error("synthetic missing profile lock"), { code: "ENOENT" });
  });
  readVersionMock.mockRejectedValue(new Error("synthetic unavailable CDP"));
  diagnoseMock.mockResolvedValue({
    ok: false,
    code: "http_unreachable",
    cdpUrl: profile.cdpUrl,
    elapsedMs: 0,
    message: "synthetic unavailable CDP",
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("managed Chrome early child exit", () => {
  it.each([null, "SIGABRT"] as const)(
    "retains stderr until close and reports only abnormal exit (%s)",
    async (exitSignal) => {
      readVersionMock.mockResolvedValue(readyVersion);
      diagnoseMock.mockResolvedValue({ ok: true, cdpUrl: profile.cdpUrl, elapsedMs: 0 });
      expect(await settleLaunch()).toMatchObject({ proc });
      expect(logInfo).toHaveBeenCalledOnce();
      proc.emit("exit", exitSignal ? null : 0, exitSignal);
      proc.stderr.emit(
        "data",
        "FATAL: synthetic GPU failure after readiness token=synthetic-private-value",
      );
      proc.emit("close", exitSignal ? null : 0, exitSignal);
      if (exitSignal) {
        expect(logError).toHaveBeenCalledWith(
          expect.stringMatching(/SIGABRT[\s\S]*token=synthetic-private-value/),
        );
      } else {
        expect(logError).not.toHaveBeenCalled();
      }
      expectDetached(proc);
    },
  );

  it("kills the exact child and preserves hard-timeout through a real aborted CDP wait during launch", async () => {
    const state = makeBrowserServerState({
      profile,
      resolvedOverrides: {
        ...resolved,
        defaultProfile: profile.name,
        profiles: { [profile.name]: profile },
        hardTimeoutSeconds: 1,
      },
    });
    const ctx = createBrowserRouteContext({ getState: () => state }).forProfile();
    const runtime = state.profiles.get(profile.name)!;
    const waiting = Promise.withResolvers<void>();
    const timers = await vi.importActual<typeof TimerPromises>("node:timers/promises");
    readVersionMock.mockImplementation(async (_url, _timeout, _policy, signal: AbortSignal) => {
      if (!spawnMock.mock.calls.length) {
        throw new Error("not running");
      }
      waiting.resolve();
      await timers.setTimeout(60_000, undefined, { signal });
    });
    const start = expect(ctx.ensureBrowserAvailable()).rejects.toThrow("hard-timeout");
    await waiting.promise;
    await vi.advanceTimersByTimeAsync(1000);
    await start;
    await getProfileLifecycle(runtime).tail;
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    expect(logWarn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "hard-timeout", pid: proc.pid }),
    );
    expect(runtime.running).toBeNull();
    expect(getProfileLifecycle(runtime).lifetime).toBeUndefined();
  });

  it("waits for a slow CDP command before logging success", async () => {
    readVersionMock.mockResolvedValue(readyVersion);
    diagnoseMock.mockImplementation(async (_url, _httpTimeoutMs, wsTimeoutMs: number) => {
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(750, wsTimeoutMs));
      });
      return { ok: wsTimeoutMs >= 750, cdpUrl: profile.cdpUrl, elapsedMs: 750 };
    });
    const outcome = launchFailure();
    await vi.waitFor(() => expect(diagnoseMock).toHaveBeenCalledOnce());
    expect(logInfo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(750);
    expect(await outcome).toMatchObject({ proc });
    expect(logInfo).toHaveBeenCalledOnce();
    proc.emit("close", 0, null);
    expectDetached(proc);
  });

  it("retries command readiness after late HTTP discovery", async () => {
    const startedAt = performance.now();
    diagnoseMock.mockImplementation(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 800);
      });
      return performance.now() - startedAt >= resolved.localLaunchTimeoutMs + 1_000
        ? { ok: true, cdpUrl: profile.cdpUrl, ...readyVersion, elapsedMs: 800 }
        : {
            ok: false,
            code: "websocket_health_command_timeout",
            cdpUrl: profile.cdpUrl,
            wsUrl: readyVersion.webSocketDebuggerUrl,
            elapsedMs: 800,
            message: "synthetic command channel still starting",
          };
    });
    expect(await settleLaunch()).toMatchObject({ proc });
    expect(diagnoseMock).toHaveBeenCalledTimes(2);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledOnce();
    proc.emit("close", 0, null);
  });

  it("reports a GPU abort after HTTP discovery instead of announcing a started browser", async () => {
    const fatal =
      "FATAL:content/browser/gpu/gpu_data_manager_impl_private.cc:417] GPU process isn't usable. Goodbye.";
    const rawFatal = `${fatal} token=synthetic-private-value`;
    readVersionMock.mockResolvedValue(readyVersion);
    diagnoseMock.mockImplementation(async () => {
      proc.stderr.emit("data", `${rawFatal}\n${"#0 synthetic stack frame\n".repeat(200)}`);
      proc.signalCode = "SIGABRT";
      proc.emit("exit", null, "SIGABRT");
      return { ok: true, cdpUrl: profile.cdpUrl, elapsedMs: 0 };
    });
    const error = await settleLaunch();
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("SIGABRT");
    expect(String(error)).toContain(fatal);
    expect(String(error)).toContain("retry");
    expect(logInfo).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining(rawFatal));
    expect(String(error)).not.toContain("synthetic-private-value");
    expectDetached(proc);
  });

  it("does not spawn after cancellation while preparing the profile", async () => {
    const preparation = Promise.withResolvers<void>();
    vi.mocked(prepareProfileFilesystem).mockImplementation(async (command) => {
      if (command.type === "decorate") {
        await preparation.promise;
      }
      return {};
    });
    const controller = new AbortController();
    const reason = new Error("synthetic profile preparation cancellation");
    const outcome = launchFailure(controller.signal);
    await vi.waitFor(() =>
      expect(prepareProfileFilesystem).toHaveBeenCalledWith(
        expect.objectContaining({ type: "decorate" }),
      ),
    );
    controller.abort(reason);
    preparation.resolve();
    expect(await outcome).toBe(reason);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("cancels the bounded stderr drain without retaining listeners", async () => {
    proc.exitCode = 23;
    const controller = new AbortController();
    const reason = new Error("synthetic drain cancellation");
    spawnMock.mockImplementation(() => {
      setTimeout(() => controller.abort(reason), 25);
      return proc;
    });
    const outcome = launchFailure(controller.signal);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    await vi.runAllTimersAsync();
    expect(await outcome).toBe(reason);
    expectDetached(proc, ["data", "close", "error"]);
  });

  it("keeps stderr buffered until shortly after the child exit", async () => {
    proc.exitCode = 23;
    spawnMock.mockImplementation(() => {
      setTimeout(() => {
        proc.stderr.emit("data", "synthetic delayed newest stderr");
        proc.stderr.emit("close");
      }, 25);
      return proc;
    });
    expect(String(await settleLaunch())).toContain("synthetic delayed newest stderr");
    expectDetached(proc, ["data", "close"]);
  });

  it.each([
    { exitCode: 0, signalCode: null },
    { exitCode: 23, signalCode: null },
    { exitCode: null, signalCode: "SIGTERM" as const },
  ])("stops discovery for exit $exitCode / $signalCode", async (exit) => {
    Object.assign(proc, exit);
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => proc.stderr.emit("data", "synthetic newest stderr"));
      return proc;
    });
    let settled = false;
    const outcome = launchFailure();
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(1_000);
    const settledPromptly = settled;
    await vi.runAllTimersAsync();
    const error = await outcome;
    expect(settledPromptly).toBe(true);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("exited before CDP became ready");
    expect(String(error)).toContain("synthetic newest stderr");
    expect(readVersionMock).not.toHaveBeenCalled();
    expect(diagnoseMock).not.toHaveBeenCalled();
    expectDetached(proc);
  });

  it.each([false, true])("rejects an exit while readiness returns %s", async (reachable) => {
    readVersionMock.mockImplementation(async () => {
      proc.exitCode = 23;
      proc.emit("exit", 23, null);
      if (!reachable) {
        throw new Error("synthetic unavailable CDP");
      }
      return readyVersion;
    });
    expect(String(await settleLaunch())).toContain("exited before CDP became ready");
    expect(diagnoseMock).not.toHaveBeenCalled();
    expectDetached(proc);
  });

  it("rejects a child that exits while the final diagnostic succeeds", async () => {
    // Expire discovery before polling so this case owns only the final diagnostic race.
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => {
      now += 15_000;
      return now;
    });
    diagnoseMock.mockImplementation(async () => {
      proc.exitCode = 0;
      proc.emit("exit", 0, null);
      return { ok: true, cdpUrl: profile.cdpUrl, elapsedMs: 0 };
    });
    expect(String(await settleLaunch())).toContain("code 0");
    expect(readVersionMock).not.toHaveBeenCalled();
    expect(diagnoseMock).toHaveBeenCalledTimes(1);
  });

  it("preserves cancellation when the child also exits during a probe", async () => {
    const controller = new AbortController();
    const reason = new Error("synthetic lifecycle cancellation");
    readVersionMock.mockImplementation(async () => {
      proc.exitCode = 23;
      controller.abort(reason);
      return readyVersion;
    });
    expect(await settleLaunch(controller.signal)).toBe(reason);
    expectDetached(proc);
  });

  it("retains the exact child when cancellation cleanup does not finish", async () => {
    proc.kill.mockReturnValue(false);
    const controller = new AbortController();
    readVersionMock.mockImplementation(async () => {
      controller.abort(new Error("synthetic cancellation"));
      return readyVersion;
    });
    const error = await settleLaunch(controller.signal);
    expect(error).toBeInstanceOf(ManagedChromeCleanupError);
    expect(error).toMatchObject({ running: { proc } });
    expectDetached(proc);
  });
});
