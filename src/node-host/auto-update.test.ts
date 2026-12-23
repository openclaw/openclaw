import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeUpdateStatus } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import type { PreparedNodeRuntimeUpdate } from "./auto-update-install.js";
import { pruneNodeRuntimeReleases, startNodeHostAutoUpdate } from "./auto-update.js";
import { useNodeUpdateRuntime } from "./auto-update.test-support.js";

const mocks = vi.hoisted(() => ({
  config: {} as OpenClawConfig,
  readConfig: vi.fn(),
  lstat: vi.fn(),
  packageRoot: vi.fn(),
  installKind: vi.fn(),
  discover: vi.fn<typeof import("../infra/update-check.js").resolveNpmChannelTag>(),
  published: vi.fn<typeof import("../infra/update-check.js").fetchNpmTagVersion>(),
  prepare: vi.fn<typeof import("./auto-update-install.js").prepareNodeRuntimeUpdate>(),
  compatible:
    vi.fn<typeof import("./auto-update-compatibility.js").assertNodeRuntimeUpdateCompatible>(),
  launcherChild: vi.fn(() => true),
  restart: vi.fn<typeof import("./launcher-client.js").requestNodeHostLauncherRestart>(),
  exec: vi.fn<typeof import("../process/exec.js").runCommandWithTimeout>(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, default: { ...actual, lstat: mocks.lstat } };
});
vi.mock("../config/io.js", () => ({
  createConfigIO: () => ({ readConfigFileSnapshot: mocks.readConfig }),
}));
vi.mock("../config/paths.js", () => ({ resolveStateDir: () => "/synthetic-node-state" }));
vi.mock("../infra/openclaw-root.js", () => ({
  resolveOpenClawPackageRoot: mocks.packageRoot,
}));
vi.mock("../infra/update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-check.js")>()),
  resolveNpmChannelTag: mocks.discover,
  fetchNpmTagVersion: mocks.published,
  resolveUpdateInstallKind: mocks.installKind,
}));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runCommandWithTimeout: mocks.exec,
}));
vi.mock("../version.js", () => ({ VERSION: "2026.9.17" }));
vi.mock("./auto-update-install.js", () => ({ prepareNodeRuntimeUpdate: mocks.prepare }));
vi.mock("./auto-update-compatibility.js", () => ({
  assertNodeRuntimeUpdateCompatible: mocks.compatible,
}));
vi.mock("./launcher-client.js", () => ({
  isNodeHostLauncherChild: mocks.launcherChild,
  requestNodeHostLauncherRestart: mocks.restart,
}));

const HOUR = 60 * 60_000;
const candidate: PreparedNodeRuntimeUpdate = {
  version: "2026.9.18",
  runtimeRoot: "/synthetic-node-state/node-runtime/releases/2026.9.18-integrity",
  packageRoot:
    "/synthetic-node-state/node-runtime/releases/2026.9.18-integrity/lib/node_modules/openclaw",
  integrity: "sha512-synthetic-fixture",
};
const controllers: Array<ReturnType<typeof startNodeHostAutoUpdate>> = [];
const releases: Array<() => void> = [];

function hold<T>(value: T) {
  const deferred = createDeferred<T>();
  releases.push(() => deferred.resolve(value));
  return deferred;
}

function start(busy = false) {
  const runtime = {
    tryPauseForUpdate: vi.fn(async () => !busy),
    localAgentSessionConfig: () => undefined,
    resumeAfterUpdate: vi.fn(),
  };
  const onRestartAccepted = vi.fn();
  const log = vi.fn();
  const sendStatus = vi.fn(async (_status: NodeUpdateStatus) => ({}));
  const controller = startNodeHostAutoUpdate({
    runtime,
    sendStatus,
    onRestartAccepted,
    log,
    signal: new AbortController().signal,
  });
  controllers.push(controller);
  const { discover, prepare, compatible, restart } = mocks;
  const { tryPauseForUpdate: pause, resumeAfterUpdate: resume } = runtime;
  const calls = {
    discover,
    prepare,
    compatible,
    restart,
    pause,
    resume,
    accepted: onRestartAccepted,
  };
  return {
    runtime,
    log,
    controller,
    statuses: () => sendStatus.mock.calls.map(([status]) => status),
    async advance(ms: number, expected: Partial<Record<keyof typeof calls, number>>) {
      await vi.advanceTimersByTimeAsync(ms);
      expect(
        Object.fromEntries(
          Object.entries(calls).map(([name, mock]) => [name, mock.mock.calls.length]),
        ),
      ).toMatchObject(expected);
    },
  };
}

function holdStage(stage: "download" | "preflight" | "idle", host: ReturnType<typeof start>) {
  const pending = hold<void>(undefined);
  if (stage === "download") {
    mocks.prepare.mockImplementationOnce(() => pending.promise.then(() => candidate));
  } else if (stage === "preflight") {
    mocks.compatible.mockImplementationOnce(() => pending.promise);
  } else {
    host.runtime.tryPauseForUpdate.mockImplementationOnce(() => pending.promise.then(() => true));
  }
  return pending;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-18T12:00:00Z"));
  vi.stubEnv("OPENCLAW_NO_AUTO_UPDATE", "");
  vi.stubEnv("OPENCLAW_NO_RESPAWN", "");
  vi.resetAllMocks();
  mocks.config = {};
  mocks.readConfig.mockImplementation(async () => ({
    valid: true,
    config: mocks.config,
  }));
  mocks.launcherChild.mockReturnValue(true);
  mocks.packageRoot.mockResolvedValue("/synthetic-installed-openclaw");
  mocks.installKind.mockResolvedValue("package");
  mocks.discover.mockResolvedValue({ tag: "latest", version: candidate.version });
  mocks.lstat.mockRejectedValue(
    Object.assign(new Error("no active runtime yet"), { code: "ENOENT" }),
  );
  mocks.published.mockResolvedValue({ tag: "missing", version: null });
  mocks.prepare.mockResolvedValue(candidate);
  mocks.compatible.mockResolvedValue(undefined);
  mocks.restart.mockResolvedValue(undefined);
});

afterEach(async () => {
  const stopping = controllers.splice(0).map((controller) => controller.stop());
  for (const release of releases.splice(0)) {
    release();
  }
  await Promise.all(stopping);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("node auto-update controller", () => {
  it("checks immediately and hourly without repeatedly staging the installed release", async () => {
    mocks.discover.mockResolvedValue({ tag: "latest", version: "2026.9.17" });
    const host = start();
    await host.advance(0, { discover: 1 });
    await host.advance(HOUR - 1, { discover: 1 });
    await host.advance(1, { discover: 2 });
    await host.advance(HOUR, { discover: 3, prepare: 0, restart: 0 });
  });

  it("checks when woken between checks and ignores wakes during a check", async () => {
    const installed = { tag: "latest", version: "2026.9.17" };
    mocks.discover.mockResolvedValue(installed);
    const host = start();
    await host.advance(0, { discover: 1 });
    const discovery = hold(installed);
    mocks.discover.mockImplementationOnce(() => discovery.promise);
    host.controller.wake();
    await host.advance(0, { discover: 2 });
    host.controller.wake();
    discovery.resolve(installed);
    await host.advance(0, { discover: 2 });
    mocks.discover.mockResolvedValue({ tag: "latest", version: candidate.version });
    host.controller.wake();
    await host.advance(0, { discover: 3, prepare: 1, accepted: 1 });
  });

  it.each([
    ["unmanaged process", false, "package", {}],
    ["source checkout", true, "git", {}],
    ["node setting", true, "package", { nodeHost: { autoUpdate: { enabled: false } } }],
    ["startup check setting", true, "package", { update: { checkOnStart: false } }],
    ["dev channel", true, "package", { update: { channel: "dev" } }],
    ["extended-stable channel", true, "package", { update: { channel: "extended-stable" } }],
  ] satisfies [string, boolean, string, OpenClawConfig][])(
    "does not schedule updates for %s",
    async (_label, launcher, kind, config) => {
      mocks.launcherChild.mockReturnValue(launcher);
      mocks.installKind.mockResolvedValue(kind);
      mocks.config = config;
      await start().advance(24 * HOUR, { discover: 0, prepare: 0 });
    },
  );

  it("uses the committed runtime pointer time and allows activation at exactly twelve hours", async () => {
    mocks.lstat.mockResolvedValue({ mtimeMs: Date.now() - 11 * HOUR });
    const host = start();
    await host.advance(0, { prepare: 0 });
    expect(mocks.lstat).toHaveBeenCalledWith(
      path.join("/synthetic-node-state", "node-runtime", "current"),
    );
    await host.advance(HOUR - 1, { prepare: 0 });
    await host.advance(1, { prepare: 1, accepted: 1 });
    expect(mocks.restart).toHaveBeenCalledWith({
      runtimeRoot: candidate.runtimeRoot,
      version: candidate.version,
    });
  });

  it("stages once while busy and waits for the parent acknowledgment before requesting shutdown", async () => {
    const acknowledgment = hold<void>(undefined);
    mocks.restart.mockImplementation(async () => await acknowledgment.promise);
    const host = start(true);
    await host.advance(0, { prepare: 1, compatible: 0, restart: 0 });
    await host.advance(30_000, { pause: 2, prepare: 1, discover: 1 });
    host.runtime.tryPauseForUpdate.mockResolvedValue(true);
    await host.advance(30_000, { restart: 1, accepted: 0, resume: 0 });
    acknowledgment.resolve();
    await host.advance(0, { accepted: 1 });
    await host.controller.stop();
    expect(host.runtime.resumeAfterUpdate).not.toHaveBeenCalled();
  });

  it.each(["disabled", "channel", "interval"] as const)(
    "rechecks %s changed during preflight before activation",
    async (change) => {
      const host = start();
      const pending = holdStage("preflight", host);
      await host.advance(0, { compatible: 1 });
      if (change === "interval") {
        mocks.lstat.mockResolvedValue({ mtimeMs: Date.now() });
      } else {
        mocks.config =
          change === "disabled"
            ? { nodeHost: { autoUpdate: { enabled: false } } }
            : { update: { channel: "beta" } };
      }
      pending.resolve();
      await host.advance(0, { restart: 0, accepted: 0, resume: 1 });
    },
  );

  it.each(["download", "preflight", "idle"] as const)(
    "cancels and joins pending $stage cleanup before stop resolves",
    async (stage) => {
      const host = start();
      const pending = holdStage(stage, host);
      await vi.advanceTimersByTimeAsync(0);
      const invocation =
        stage === "download" ? mocks.prepare.mock.calls[0] : mocks.compatible.mock.calls[0];
      if (stage === "idle") {
        expect(host.runtime.tryPauseForUpdate).toHaveBeenCalledOnce();
      } else {
        expect(invocation?.[0].signal?.aborted).toBe(false);
      }
      const stopped = vi.fn();
      const stopping = host.controller.stop().then(stopped);
      if (stage !== "idle") {
        expect(invocation?.[0].signal?.aborted).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).not.toHaveBeenCalled();
      pending.resolve();
      await stopping;
      if (stage === "idle") {
        expect(mocks.compatible).not.toHaveBeenCalled();
      }
      await host.advance(0, { restart: 0, accepted: 0, resume: stage === "download" ? 0 : 1 });
    },
  );

  it.each(["download", "preflight", "restart"] as const)(
    "keeps the running node available after a $stage failure and retries hourly",
    async (stage) => {
      const error = new Error(`${stage} fixture failure`);
      const failing = {
        download: mocks.prepare,
        preflight: mocks.compatible,
        restart: mocks.restart,
      };
      failing[stage].mockRejectedValueOnce(error);
      const host = start();
      await host.advance(0, { accepted: 0, resume: stage === "download" ? 0 : 1 });
      expect(host.log).toHaveBeenCalledWith(expect.stringContaining(error.message));
      await host.advance(HOUR - 1, { prepare: 1 });
      await host.advance(1, { prepare: 2, accepted: 1 });
    },
  );
});

describe("requested node update", () => {
  const recentActivation = () =>
    mocks.lstat.mockResolvedValue({ mtimeMs: Date.now() } as Awaited<ReturnType<typeof fs.lstat>>);

  it("skips the check and restart intervals but waits for idle", async () => {
    recentActivation();
    const host = start(true);
    await host.advance(0, { discover: 1, prepare: 0 });
    const requestId = host.controller.request();
    await host.advance(0, { prepare: 1, pause: 1, restart: 0 });
    await host.advance(30_000, { pause: 2, restart: 0 });
    expect(host.statuses().at(-1)).toMatchObject({
      requestId,
      phase: "waiting",
      targetVersion: candidate.version,
      reason: expect.stringContaining("active work"),
    });
    host.runtime.tryPauseForUpdate.mockResolvedValue(true);
    await host.advance(30_000, { prepare: 1, restart: 1, accepted: 1 });
    expect(mocks.restart).toHaveBeenCalledWith({
      runtimeRoot: candidate.runtimeRoot,
      version: candidate.version,
      requestId,
    });
    expect(host.statuses().at(-1)).toMatchObject({ phase: "restarting" });
  });

  it("prefers the Gateway version only when it is published, newer, and on the node's channel", async () => {
    mocks.discover.mockResolvedValue({ tag: "latest", version: "2026.9.17" });
    const host = start(true);
    await host.advance(0, { discover: 1 });
    for (const targetVersion of ["2026.9.16", "2026.9.19-beta.1", "2026.9.19"]) {
      const requestId = host.controller.request(targetVersion);
      await host.advance(0, { prepare: 0 });
      expect(host.statuses().at(-1)).toEqual({
        requestId,
        phase: "done",
        targetVersion: "2026.9.17",
        reason: "Already on the newest usable version (2026.9.17).",
      });
    }
    mocks.published.mockResolvedValue({ tag: "2026.9.19", version: "2026.9.19" });
    host.controller.request("2026.9.19");
    await host.advance(0, { prepare: 1 });
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ targetVersion: "2026.9.19" }),
    );
  });

  it.each([
    ["finds a newer version", { version: "2026.9.20" }],
    ["finds nothing", { version: "2026.9.17" }],
    ["fails", { version: null, error: "offline" }],
  ])("uses the Gateway version when requested during a lookup that %s", async (_, found) => {
    const manual = { ...candidate, version: "2026.9.19" };
    const lookup = hold({ tag: "latest", ...found });
    mocks.discover.mockImplementationOnce(() => lookup.promise);
    mocks.published.mockResolvedValue({ tag: manual.version, version: manual.version });
    mocks.prepare.mockResolvedValue(manual);
    const host = start();
    await host.advance(0, { discover: 1, prepare: 0 });
    const requestId = host.controller.request(manual.version);
    lookup.resolve({ tag: "latest", ...found });
    await host.advance(0, { prepare: 1, restart: 1, accepted: 1 });
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ targetVersion: manual.version }),
    );
    expect(mocks.restart).toHaveBeenCalledWith({
      runtimeRoot: manual.runtimeRoot,
      version: manual.version,
      requestId,
    });
    expect(host.statuses().map(({ phase }) => phase)).toEqual(["preparing", "restarting"]);
  });

  it.each(["download", "wait"] as const)(
    "adopts an automatic update when requested during its %s",
    async (stage) => {
      const download = hold(candidate);
      if (stage === "download") {
        mocks.prepare.mockImplementationOnce(() => download.promise);
      }
      const host = start(true);
      await host.advance(0, { prepare: 1, pause: stage === "wait" ? 1 : 0 });
      const requestId = host.controller.request("2026.9.19");
      download.resolve(candidate);
      await host.advance(0, { prepare: 1, restart: 0 });
      expect(host.statuses().at(-1)).toMatchObject({ requestId, phase: "waiting" });
      recentActivation();
      host.runtime.tryPauseForUpdate.mockResolvedValue(true);
      await host.advance(30_000, { prepare: 1, restart: 1, accepted: 1 });
      expect(mocks.restart).toHaveBeenCalledWith({
        runtimeRoot: candidate.runtimeRoot,
        version: candidate.version,
        requestId,
      });
    },
  );

  it.each(["download", "wait"] as const)(
    "names the adopted version when its %s fails after a request joined",
    async (stage) => {
      const failure = new Error(`${stage} fixture failure`);
      const download = hold<void>(undefined);
      if (stage === "download") {
        mocks.prepare.mockImplementationOnce(() =>
          download.promise.then(() => {
            throw failure;
          }),
        );
      } else {
        mocks.compatible.mockRejectedValueOnce(failure);
      }
      const host = start(true);
      await host.advance(0, { prepare: 1 });
      host.runtime.tryPauseForUpdate.mockResolvedValue(true);
      const requestId = host.controller.request("2026.9.19");
      download.resolve();
      await host.advance(0, { prepare: 1, restart: 0 });
      expect(host.statuses().at(-1)).toEqual({
        requestId,
        phase: "failed",
        targetVersion: candidate.version,
        reason: failure.message,
      });
    },
  );

  it("joins a running request and sends its status again", async () => {
    const host = start(true);
    await host.advance(0, { prepare: 1 });
    const requestId = host.controller.request();
    await host.advance(0, { pause: 2 });
    const waiting = host.statuses().at(-1);
    expect(waiting).toMatchObject({ requestId, phase: "waiting" });
    const sent = host.statuses().length;
    expect(host.controller.request()).toBe(requestId);
    await host.advance(0, { prepare: 1, pause: 2 });
    expect(host.statuses().slice(sent)).toEqual([waiting]);
  });

  it("reports a refused state schema and local policy as failures", async () => {
    recentActivation();
    const host = start();
    await host.advance(0, { discover: 1 });
    mocks.prepare.mockRejectedValueOnce(new Error("state schema 9 is not supported"));
    const refused = host.controller.request("2026.9.19");
    await host.advance(0, { prepare: 1, restart: 0 });
    expect(host.statuses().at(-1)).toMatchObject({
      requestId: refused,
      phase: "failed",
      targetVersion: candidate.version,
      reason: "state schema 9 is not supported",
    });
    mocks.config = { nodeHost: { autoUpdate: { enabled: false } } };
    const disabled = host.controller.request();
    await host.advance(0, { prepare: 1, restart: 0 });
    expect(host.statuses().at(-1)).toMatchObject({
      requestId: disabled,
      phase: "failed",
      reason: expect.stringContaining("nodeHost.autoUpdate.enabled"),
    });
  });
});

describe("node auto-update discovery runtime", () => {
  const useRuntime = useNodeUpdateRuntime();

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("../infra/update-check.js")>(
      "../infra/update-check.js",
    );
    mocks.discover.mockImplementation(actual.resolveNpmChannelTag);
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stages the candidate discovered by npm", async () => {
    useRuntime("node");
    mocks.exec.mockResolvedValue(
      createCommandResult({ stdout: JSON.stringify({ version: candidate.version }) }),
    );
    await start().advance(0, { prepare: 1 });
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ targetVersion: candidate.version }),
    );
  });

  it("cancels an in-flight Bun registry read when the node stops", async () => {
    useRuntime("bun");
    mocks.fetch.mockImplementation(
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("registry aborted")), {
            once: true,
          });
        }),
    );
    const host = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fetch).toHaveBeenCalledOnce();
    await host.controller.stop();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});

describe("node runtime release retention", () => {
  const temporary = useAutoCleanupTempDirTracker(afterEach);
  const hash = "a".repeat(64);
  const byName = (left: string, right: string) => left.localeCompare(right);

  it("keeps the running, selected, newer and rollback releases and removes the rest", async () => {
    const stateDir = temporary.make("node-runtime-releases-");
    const releaseDir = path.join(stateDir, "node-runtime", "releases");
    const names = [
      "2026.7.1",
      "2026.8.1",
      "2026.9.1",
      "2026.9.2",
      "2026.9.2-x",
      "2026.9.17",
      "2026.9.18",
      "2026.10.1",
    ].map((name) =>
      name.endsWith("-x") ? `${name.slice(0, -2)}-${hash}-${randomUUID()}` : `${name}-${hash}`,
    );
    for (const name of names) {
      await fs.mkdir(path.join(releaseDir, name, "lib", "node_modules", "openclaw"), {
        recursive: true,
      });
    }
    await fs.mkdir(path.join(releaseDir, "operator-notes"));
    await fs.mkdir(path.join(releaseDir, ".collecting-2026.6.1-interrupted"));
    const link = (name: string, selector: string) =>
      fs.symlink(path.join(releaseDir, name), path.join(stateDir, "node-runtime", selector), "dir");
    await link(`2026.9.18-${hash}`, "current");
    await link(`2026.8.1-${hash}`, "current.previous");

    const running = path.join(releaseDir, `2026.9.17-${hash}`, "lib", "node_modules", "openclaw");
    expect((await pruneNodeRuntimeReleases(stateDir, running)).toSorted(byName)).toEqual(
      names.filter((_, index) => [0, 2, 3, 4].includes(index)).toSorted(byName),
    );
    expect((await fs.readdir(releaseDir)).toSorted(byName)).toEqual(
      [
        `2026.10.1-${hash}`,
        `2026.8.1-${hash}`,
        `2026.9.17-${hash}`,
        `2026.9.18-${hash}`,
        "operator-notes",
      ].toSorted(byName),
    );
  });
});
