import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import {
  commandSuccess,
  gogSchemaSuccess,
  gogServeSchema,
  commandGate,
  createGmailConfig,
  WatcherChild,
} from "./gmail.test-support.js";

let allChildren: WatcherChild[];

const mocks = vi.hoisted(() => ({
  hasBinary: vi.fn(() => true),
  resolveExecutable: vi.fn((name: string) => name),
  runCommandWithTimeout: vi.fn(),
  runUtf8CommandWithTimeout: vi.fn(),
  spawn: vi.fn(),
  signalProcessTree: vi.fn(),
  log: { debug: vi.fn(), trace: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../process/owned-stdio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/owned-stdio.js")>()),
  createCoreOwnedStdioProcess: mocks.spawn,
}));

// mock-isolation: taskkill must never reach a host process that reuses a synthetic PID.
vi.mock("../process/kill-tree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/kill-tree.js")>()),
  signalProcessTree: mocks.signalProcessTree,
}));

// mock-isolation: binary availability belongs to the controlled watcher fixture.
vi.mock("../skills/loading/config.js", () => ({ hasBinary: mocks.hasBinary }));

// mock-isolation: resolve synthetic executables without inspecting host installations.
vi.mock("../infra/executable-path.js", () => ({
  resolveExecutable: mocks.resolveExecutable,
  resolveExecutablePath: mocks.resolveExecutable,
}));

// mock-isolation: command completion is driven by the fixture, not real tools.
vi.mock("../process/exec.js", () => ({
  runCommandWithTimeout: mocks.runCommandWithTimeout,
  runUtf8CommandWithTimeout: mocks.runUtf8CommandWithTimeout,
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logging/subsystem.js")>()),
  createSubsystemLogger: () => mocks.log,
}));

const { startGmailWatcher, stopGmailWatcher } = await import("./gmail-watcher.js");

let nextMockPid = 1234;

async function createMockWatcherChild() {
  const child = new WatcherChild(nextMockPid++);
  allChildren.push(child);
  return child;
}

function startWatcher(
  config = createGmailConfig(),
  options: Partial<Parameters<typeof startGmailWatcher>[1]> = {},
) {
  return startGmailWatcher(config, {
    ...options,
    scheduler: options.scheduler ?? createTestGatewayScheduler(),
  });
}

async function startMockWatcher(
  config = createGmailConfig(),
  options: Partial<Parameters<typeof startGmailWatcher>[1]> = {},
) {
  mocks.runCommandWithTimeout.mockResolvedValue(commandSuccess);
  await startWatcher(config, options);
  return allChildren;
}

const childAt = (children: WatcherChild[], index = 0) =>
  expectDefined(children[index], "watcher child");

beforeEach(async () => {
  await stopGmailWatcher();
  vi.useFakeTimers();
  allChildren = [];
  mocks.runCommandWithTimeout.mockReset();
  mocks.runUtf8CommandWithTimeout.mockReset().mockResolvedValue(gogSchemaSuccess);
  Object.values(mocks.log).forEach((fn) => fn.mockClear());
  mocks.resolveExecutable.mockReset().mockImplementation((name: string) => name);
  mocks.spawn.mockReset().mockImplementation(createMockWatcherChild);
  mocks.signalProcessTree
    .mockReset()
    .mockImplementation((pid: number, signal: NodeJS.Signals) =>
      allChildren.find((child) => child.pid === pid)?.kill(signal),
    );
});

afterEach(async () => {
  try {
    await stopGmailWatcher();
  } finally {
    vi.useRealTimers();
  }
});

it("does not let a stale cancelled startup clear newer watcher config", async () => {
  const oldController = new AbortController();
  const oldWatchStart = createDeferred<typeof commandSuccess>();
  const spawnedChildren = allChildren;
  mocks.runCommandWithTimeout
    .mockReturnValueOnce(oldWatchStart.promise)
    .mockResolvedValue(commandSuccess);

  const staleStart = startWatcher(createGmailConfig(), { signal: oldController.signal });
  await vi.advanceTimersByTimeAsync(0);

  await expect(startWatcher(createGmailConfig("newer@example.com"))).resolves.toEqual({
    started: true,
  });

  oldController.abort();
  oldWatchStart.resolve(commandSuccess);
  await expect(staleStart).resolves.toEqual({ started: false, reason: "startup cancelled" });

  childAt(spawnedChildren).exit();
  await vi.advanceTimersByTimeAsync(5000);

  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  expect(mocks.spawn.mock.calls[1]?.[0].argv).toContain("newer@example.com");
});

it("renews once after multiple starts and coalesces missed renewals after sleep", async () => {
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  mocks.runCommandWithTimeout.mockResolvedValue(commandSuccess);
  await startWatcher(createGmailConfig(), { scheduler });
  await startWatcher(createGmailConfig(), { scheduler });
  expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(2);

  await clock.advanceBy(720 * 60_000);
  expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(3);
  await clock.advanceBy(3 * 720 * 60_000);
  expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(4);
  await stopGmailWatcher();
  await clock.advanceBy(720 * 60_000);
  expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(4);
});

it.each(["watcher", "scheduler"])(
  "retires a stalled renewal on %s stop before replacement",
  async (stopOwner) => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const stalled = commandGate(1);
    mocks.runCommandWithTimeout
      .mockResolvedValueOnce(commandSuccess)
      .mockImplementationOnce((_args, options: { signal?: AbortSignal }) => stalled.run(options))
      .mockResolvedValue(commandSuccess);

    await startWatcher(createGmailConfig("old@example.com", 1), { scheduler });
    const tick = clock.advanceBy(60_000);
    expect(stalled.signal?.aborted).toBe(false);

    if (stopOwner === "scheduler") {
      await scheduler.stop();
    }
    await stopGmailWatcher();
    await tick;
    expect(stalled.signal?.aborted).toBe(true);

    await startWatcher(createGmailConfig("new@example.com", 1), {
      scheduler: createTestGatewayScheduler(clock.clock),
    });
    await clock.advanceBy(60_000);

    expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(4);
    expect(mocks.runCommandWithTimeout.mock.calls[3]?.[0]).toContain("new@example.com");
  },
);

it("cancels stale respawn timeout when re-entry happens during 5s window", async () => {
  const spawnedChildren = await startMockWatcher();
  expect(spawnedChildren).toHaveLength(1);

  childAt(spawnedChildren).exit();
  await vi.advanceTimersByTimeAsync(0);

  await startWatcher();
  expect(spawnedChildren).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(6000);
  expect(spawnedChildren).toHaveLength(2);
});

it("replaces a child whose cleanup was not confirmed and ignores its late exit", async () => {
  const children = await startMockWatcher();
  const retired = childAt(children);
  retired.kill.mockImplementation((signal) => {
    if (signal === "SIGKILL") {
      retired.loseCleanup(new Error("descendant still running"));
    }
  });
  const restarting = startWatcher(createGmailConfig("new@example.com"));
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(restarting).resolves.toEqual({ started: true });
  expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining("descendant still running"));

  retired.exitRoot();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(children).toHaveLength(2);
  expect(mocks.spawn.mock.calls[1]?.[0].argv).toContain("new@example.com");
});

it.each(["stop", "unexpected exit"])(
  "gives descendants the shutdown grace period after the watcher exits on %s",
  async (cause) => {
    const children = await startMockWatcher();
    const child = childAt(children);
    child.kill.mockImplementation((signal) => {
      if (signal === "SIGKILL") {
        child.exit(0);
      } else {
        child.exitRoot(0);
      }
    });

    let stopping: Promise<void> | undefined;
    if (cause === "stop") {
      stopping = stopGmailWatcher();
    } else {
      child.exitRoot();
    }
    await vi.advanceTimersByTimeAsync(2_999);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;

    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(child.dispose).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children).toHaveLength(cause === "stop" ? 1 : 2);
  },
);

it("asks a running Windows watcher to close before its Job is terminated", async () => {
  await withMockedWindowsPlatform(async () => {
    const child = childAt(await startMockWatcher());
    mocks.signalProcessTree.mockImplementation(() => {});

    const stopping = stopGmailWatcher();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(mocks.signalProcessTree.mock.calls).toEqual([[child.pid, "SIGTERM"]]);
    expect(child.alive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(child.alive).toBe(false);
  });
});

it("runs a Windows batch shim itself instead of the program it wraps", async () => {
  await withMockedWindowsPlatform(async () => {
    const shim = "C:\\Program Files\\gog\\gog.cmd";
    mocks.resolveExecutable.mockReturnValue(shim);
    const child = childAt(await startMockWatcher());
    expect(mocks.spawn.mock.calls[0]?.[0]).toMatchObject({
      argv: [
        expect.stringMatching(/\\cmd\.exe$/i),
        "/d",
        "/s",
        "/c",
        expect.stringContaining(`""${shim}" "gmail" "watch" "serve"`),
      ],
      windowsVerbatimArguments: true,
    });
    child.exit();
  });
});

it.each(["stop", "unexpected exit"])(
  "warns on %s when Windows cannot confirm that the watcher tree ended",
  async (cause) => {
    const child = childAt(await startMockWatcher());
    const cleanup = { status: "uncertain", reason: "job-unavailable" } as const;
    child.kill.mockImplementation((signal) => child.exit(null, signal, cleanup));
    if (cause === "stop") {
      await stopGmailWatcher();
    } else {
      child.exitRoot();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(mocks.log.warn).toHaveBeenCalledWith(
      "gog process cleanup could not be confirmed: job-unavailable. " +
        "If port 8788 stays in use, stop the leftover gog process and restart the Gmail watcher.",
    );
  },
);

it("never signals the PID of a Windows watcher that already exited", async () => {
  await withMockedWindowsPlatform(async () => {
    const children = await startMockWatcher();
    childAt(children).exitRoot();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.signalProcessTree).not.toHaveBeenCalled();
    expect(children).toHaveLength(2);
    childAt(children, 1).exit();
  });
});

it("ties every launch to the Gateway, including one running from source", async () => {
  const children = await startMockWatcher();
  childAt(children).exit();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  for (const [options] of mocks.spawn.mock.calls) {
    expect(options).toMatchObject({ terminateOnHostLoss: true, allowProcessGroupFallback: true });
  }
});

it("reports a failed first launch to the caller without retrying", async () => {
  mocks.runCommandWithTimeout.mockResolvedValue(commandSuccess);
  mocks.spawn.mockRejectedValue(new Error("spawn gog ENOENT"));
  await expect(startWatcher()).rejects.toThrow("spawn gog ENOENT");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
});

it("logs a failed relaunch without retrying", async () => {
  const children = await startMockWatcher();
  mocks.spawn.mockRejectedValue(new Error("spawn gog ENOENT"));
  childAt(children).exit();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  expect(mocks.log.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("spawn gog ENOENT"),
  );
});

it.each(["stop", "replacement", "startup signal"])(
  "cancels a pending launch on %s",
  async (canceller) => {
    const controller = new AbortController();
    mocks.runCommandWithTimeout.mockResolvedValue(commandSuccess);
    mocks.spawn.mockImplementationOnce(
      ({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener("abort", () => reject(new Error("launch aborted")));
        }),
    );
    const starting = startWatcher(createGmailConfig(), { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    if (canceller === "stop") {
      await stopGmailWatcher();
    } else if (canceller === "replacement") {
      await expect(startWatcher(createGmailConfig("new@example.com"))).resolves.toEqual({
        started: true,
      });
    } else {
      controller.abort();
    }

    await expect(starting).resolves.toEqual({ started: false, reason: "startup cancelled" });
    expect(mocks.log.error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(allChildren.filter((child) => child.alive)).toHaveLength(
      canceller === "replacement" ? 1 : 0,
    );
  },
);

it("stops a child whose launch finishes after startup was cancelled", async () => {
  const controller = new AbortController();
  mocks.runCommandWithTimeout.mockResolvedValue(commandSuccess);
  mocks.spawn.mockImplementationOnce(() => {
    controller.abort();
    return createMockWatcherChild();
  });
  await expect(
    startWatcher(createGmailConfig(undefined, 1), {
      signal: controller.signal,
      scheduler: createTestGatewayScheduler("fake-timers"),
    }),
  ).resolves.toEqual({ started: false, reason: "startup cancelled" });
  expect(allChildren.map((child) => child.alive)).toEqual([false]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(1);
});

it("logs stream errors from a running child and still restarts it", async () => {
  const children = await startMockWatcher();
  const child = childAt(children);
  child.fail(new Error("read failed"), "stdout");
  child.fail(new Error("read failed"), "stderr");
  child.fail(new Error("write EPIPE"), "stdin");
  expect(mocks.log.error.mock.calls).toEqual([
    ["gog stdout error: Error: read failed"],
    ["gog stderr error: Error: read failed"],
  ]);
  child.exit();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(children).toHaveLength(2);
});

it("stops retrying a bind conflict when the watcher is stopped", async () => {
  const children = await startMockWatcher();
  childAt(children).writeStderr("listen: EADDRINUSE");
  childAt(children).exit();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(children).toHaveLength(2);
  childAt(children, 1).writeStderr("listen: EADDRINUSE");
  childAt(children, 1).exit();
  await stopGmailWatcher();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(children).toHaveLength(2);
});

it("does not relaunch while stop waits for an in-flight renewal", async () => {
  const clock = createGatewaySchedulerClock();
  const stalled = commandGate();
  mocks.runCommandWithTimeout
    .mockResolvedValueOnce(commandSuccess)
    .mockImplementationOnce((_args, options: { signal?: AbortSignal }) => stalled.run(options));
  await startWatcher(createGmailConfig(undefined, 1), {
    scheduler: createTestGatewayScheduler(clock.clock),
  });
  const tick = clock.advanceBy(60_000);
  childAt(allChildren).exit();
  await vi.advanceTimersByTimeAsync(0);

  const stopping = stopGmailWatcher();
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stalled.signal?.aborted).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  } finally {
    stalled.resolve({ code: 1, stdout: "", stderr: "aborted" });
    await Promise.all([stopping, tick]);
  }
});

it("bounds bind retries despite late oversized stderr and keeps renewing after exhaustion", async () => {
  const children = await startMockWatcher(createGmailConfig(undefined, 1), {
    scheduler: createTestGatewayScheduler("fake-timers"),
  });
  children[0]!.exit();
  await vi.advanceTimersByTimeAsync(5_000);
  for (const delayMs of [5_000, 10_000, 20_000, 60_000]) {
    const child = childAt(children, children.length - 1);
    child.writeStderr("address alre");
    child.exitRoot();
    child.writeStderr(`ady in use ${"x".repeat(800)}`);
    child.exit();
    await vi.advanceTimersByTimeAsync(delayMs);
  }
  expect(children).toHaveLength(5);
  expect(children.filter((child) => child.alive)).toHaveLength(0);
  expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(2);
});

it.each(["unsupported", "indeterminate"])(
  "keeps existing Gmail running with one actionable %s warning across respawns",
  async (support) => {
    mocks.runUtf8CommandWithTimeout.mockResolvedValue({
      ...commandSuccess,
      stdout: support === "unsupported" ? JSON.stringify(gogServeSchema([])) : "not json",
    });
    const children = await startMockWatcher();
    expect(children).toHaveLength(1);
    for (let index = 0; index < 2; index++) {
      childAt(children, index).exit(1);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(children).toHaveLength(3);
    for (const [{ argv }] of mocks.spawn.mock.calls) {
      expect(argv).toEqual(
        expect.arrayContaining(["--token", "push-token", "--hook-token", "hook-token"]),
      );
    }
    const warnings = mocks.log.warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("legacy Gog token arguments"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("doctor --repair");
    expect(warnings[0]).toContain(support === "unsupported" ? "lacks" : "Could not verify");
  },
);

it("keeps secure child-only credentials across serve failures without downgrade", async () => {
  vi.stubEnv("OPENCLAW_GOG_WATCH_PUSH_TOKEN", "inherited-push");
  vi.stubEnv("OPENCLAW_GOG_WATCH_HOOK_TOKEN", "inherited-hook");
  try {
    const children = await startMockWatcher();
    childAt(children).exit(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children).toHaveLength(2);
    for (const [{ argv, env }] of mocks.spawn.mock.calls) {
      expect(argv).toEqual(expect.arrayContaining(["--token-env", "--hook-token-env"]));
      expect(argv).not.toContain("push-token");
      expect(argv).not.toContain("hook-token");
      expect(env).toMatchObject({
        OPENCLAW_GOG_WATCH_PUSH_TOKEN: "push-token",
        OPENCLAW_GOG_WATCH_HOOK_TOKEN: "hook-token",
      });
    }
    expect(process.env.OPENCLAW_GOG_WATCH_PUSH_TOKEN).toBe("inherited-push");
    expect(process.env.OPENCLAW_GOG_WATCH_HOOK_TOKEN).toBe("inherited-hook");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["probe", "upgrade"])("cancels pending %s before registration or serve", async (phase) => {
  const held = createDeferred<typeof gogSchemaSuccess>();
  const prepared = createDeferred<{ executable: string; support: "supported" }>();
  const controller = new AbortController();
  mocks.runUtf8CommandWithTimeout.mockReturnValueOnce(held.promise);
  const starting = startWatcher(createGmailConfig(), {
    signal: controller.signal,
    prepareGog: () => prepared.promise,
  });
  if (phase === "upgrade") {
    held.resolve({ ...commandSuccess, stdout: JSON.stringify(gogServeSchema([])) });
    await vi.advanceTimersByTimeAsync(0);
  }
  controller.abort();
  held.resolve(gogSchemaSuccess);
  prepared.resolve({ executable: "gog", support: "supported" });
  expect(await starting).toEqual({ started: false, reason: "startup cancelled" });
  expect(mocks.runCommandWithTimeout).not.toHaveBeenCalled();
  expect(mocks.spawn).not.toHaveBeenCalled();
});
