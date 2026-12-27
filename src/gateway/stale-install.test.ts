import { spawn } from "node:child_process";
import { once } from "node:events";
import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH,
  PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH,
} from "../../scripts/lib/package-lifecycle-marker.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import type * as GatewayTrial from "../update/gateway-trial.js";
import { createPreparedReadinessFixture } from "./server/readiness.test-support.js";

const fixture = vi.hoisted(() => ({ root: "", buildId: "build-before" as string | null }));
const trial = vi.hoisted(() => ({
  residentReady: vi.fn<typeof import("../update/gateway-trial.js").announceReady>(),
  ready: vi.fn<typeof import("../update/gateway-trial.js").observeLegacyTrialReadiness>(),
  plugins: vi.fn<typeof GatewayTrial.schedulePluginMaintenance>(),
}));
vi.mock("../update/gateway-trial.js", async (original) => ({
  ...(await original<typeof import("../update/gateway-trial.js")>()),
  announceReady: trial.residentReady,
  observeLegacyTrialReadiness: trial.ready,
  schedulePluginMaintenance: trial.plugins,
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRootSync: () => fixture.root,
}));
vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  VERSION: "2026.9.4",
  resolveRuntimeServiceBuildId: () => fixture.buildId,
}));

const directories = useAutoCleanupTempDirTracker(afterEach);
let owner: typeof import("./stale-install.js");
let dispose: (() => void) | undefined;

async function writeIdentity(version = "2026.9.5", buildId = "build-after"): Promise<void> {
  await fs.writeFile(
    path.join(fixture.root, "dist", "build-info.json"),
    JSON.stringify({ version, buildId }),
  );
}

const settleObservation = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });

async function writeManifest(): Promise<void> {
  await fs.writeFile(path.join(fixture.root, "package.json"), JSON.stringify({ name: "openclaw" }));
}

async function countSyncFsCalls(run: () => unknown): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const restore: Array<() => void> = [];
  try {
    for (const key of Object.keys(syncFs).filter(
      (name) => name.endsWith("Sync") && typeof Reflect.get(syncFs, name) === "function",
    )) {
      const descriptor = Object.getOwnPropertyDescriptor(syncFs, key)!;
      Object.defineProperty(syncFs, key, {
        ...descriptor,
        value: new Proxy(descriptor.value, {
          apply(fn, receiver, args) {
            counts[key] = (counts[key] ?? 0) + 1;
            return Reflect.apply(fn, receiver, args);
          },
        }),
      });
      restore.push(() => Object.defineProperty(syncFs, key, descriptor));
    }
    await run();
  } finally {
    restore.toReversed().forEach((undo) => undo());
  }
  return counts;
}

function registerReplacement() {
  const handoff = vi.fn();
  dispose = owner.registerGatewayInstallationReplacementHandler(handoff);
  return handoff;
}

function expectPending(handoff: ReturnType<typeof vi.fn>) {
  expect(handoff).not.toHaveBeenCalled();
  expect(owner.getGatewayInstallationReplacement()).toBeUndefined();
}

function missingChunk(relative: string, code = "ENOENT") {
  const missingPath = path.join(fixture.root, relative);
  return Object.assign(new Error("chunk unavailable"), {
    code,
    ...(code === "ENOENT" ? { path: missingPath } : { url: pathToFileURL(missingPath).href }),
  });
}

async function registerRunHandoff(
  accept: () => void,
  waitForUpdates: () => Promise<void> | undefined = () => undefined,
) {
  const { registerGatewayRunInstallationReplacement } =
    await import("../cli/gateway-cli/run-loop-request.js");
  dispose = registerGatewayRunInstallationReplacement({
    waitForUpdates,
    accept,
    logger: { warn: vi.fn(), error: vi.fn() },
    supervised: true,
  });
}

beforeEach(async () => {
  resetGatewayWorkAdmission();
  fixture.root = directories.make("openclaw-replaced-install-");
  fixture.buildId = "build-before";
  trial.ready.mockReset().mockResolvedValue(undefined);
  trial.residentReady.mockReset().mockResolvedValue(undefined);
  trial.plugins.mockReset();
  await fs.mkdir(path.join(fixture.root, "dist"));
  vi.resetModules();
  owner = await import("./stale-install.js");
  await import("../update/gateway-trial.js");
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  resetGatewayWorkAdmission();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("launcher stop before readiness", () => {
  it("names the open startup phases and failing readiness, then stops", async () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `const stale = await import(${JSON.stringify(new URL("./stale-install.ts", import.meta.url).href)});
         const { withDiagnosticPhase } = await import(${JSON.stringify(new URL("../logging/diagnostic-phase.ts", import.meta.url).href)});
         stale.registerGatewayInstallationReplacementHandler(() => {});
         const read = () => ({ ready: false, coreReady: false, failing: ["startup-sidecars"], uptimeMs: 1 });
         await stale.captureGatewayInstallationTrial(Object.assign(read, { prepare: async () => ({ publish: read }) }));
         void withDiagnosticPhase("gateway.request-runtime", () =>
           withDiagnosticPhase("sessions.materialize", () => new Promise(() => setInterval(() => {}, 1000))),
         );
         process.send("waiting");`,
      ],
      {
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
          ),
          NODE_OPTIONS: "",
          OPENCLAW_LAUNCHER_IPC: "1",
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exited = once(child, "exit");
    try {
      expect((await once(child, "message"))[0]).toBe("waiting");
      child.send({ type: "openclaw.stop" });
      expect(await exited, stderr).toEqual([null, "SIGTERM"]);
      expect(stderr).toMatch(
        /\[gateway\] startup phase: sessions\.materialize starting total=[\d.]+ms; stopped before ready; failing: startup-sidecars; open phases: gateway\.request-runtime > sessions\.materialize/,
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 15_000);
});

describe("running installation replacement", () => {
  it("detects replacement while a history write is pending and retries after rejection", async () => {
    const handoff = registerReplacement();
    const release = createDeferredCore();
    let recovered = false;
    trial.ready.mockResolvedValueOnce(
      vi
        .fn()
        .mockImplementationOnce(async () => {
          await release.promise;
          throw new Error("history write failed");
        })
        .mockImplementation(async () => {
          recovered = true;
          return true;
        }),
    );
    await owner.announceGatewayInstallationReady(createPreparedReadinessFixture());
    try {
      await writeIdentity();
      await owner.checkGatewayInstallationReplacement();
      expect(owner.getGatewayInstallationReplacement()).toMatchObject({
        running: { version: "2026.9.4", buildId: "build-before" },
        onDisk: { version: "2026.9.5", buildId: "build-after" },
      });
      expect(handoff).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
    }
    await expect
      .poll(async () => {
        await owner.checkGatewayInstallationReplacement();
        return recovered;
      })
      .toBe(true);
  });
  it("rechecks core admission after an early startup observation was not ready", async () => {
    registerReplacement();
    const { createReadinessChecker } = await import("./server/readiness.js");
    const { logGatewayReady } = await import("./server-startup-readiness.js");
    let pending = true;
    const readiness = createReadinessChecker({
      startedAt: Date.now(),
      getStartupPending: () => pending,
      channelManager: {
        getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
        getAutostartSuppression: () => null,
        isAmbientAutostartSuppressed: () => false,
      },
    });
    await logGatewayReady({ getReadiness: readiness, log: { info: vi.fn() } });
    await owner.checkGatewayInstallationReplacement();
    expect(trial.residentReady).not.toHaveBeenCalled();
    expect(trial.ready).not.toHaveBeenCalled();
    pending = false;
    await owner.checkGatewayInstallationReplacement();
    expect(trial.ready).toHaveBeenCalledExactlyOnceWith("build-before", fixture.root, undefined);
    expect(trial.residentReady).toHaveBeenCalledExactlyOnceWith("build-before");
  });

  it("defers the first database open until legacy readiness removes the trial", async () => {
    const { pendingReleaseTrial, assertReleaseTrialSettledForMigration } =
      await import("../infra/update-release-trial-migration.js");
    const state = directories.make("legacy-first-boot-");
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", undefined);
    const releases = path.join(state, "git-install", "releases");
    await fs.mkdir(releases, { recursive: true });
    const file = path.join(releases, ".trial");
    await fs.writeFile(
      file,
      JSON.stringify({
        target: "releases/candidate/openclaw",
        previous: "previous",
        version: "2026.9.4",
        buildId: "build-before",
        attempts: 1,
        createdAt: 1,
      }),
    );
    registerReplacement();
    const stop = new AbortController();
    const closing = await pendingReleaseTrial(stop.signal);
    const opening = await pendingReleaseTrial(new AbortController().signal);
    expect(opening).toBeDefined();
    expect(() => assertReleaseTrialSettledForMigration(state)).toThrow(/not settled/);
    stop.abort();
    await expect(closing?.committed).rejects.toThrow();
    const opened = vi.fn();
    const read = opening?.committed.then(opened);
    trial.ready.mockImplementationOnce(async () => {
      expect(opened).not.toHaveBeenCalled();
      await fs.unlink(file);
      return async () => true;
    });
    await owner.announceGatewayInstallationReady(createPreparedReadinessFixture());
    await read;
    expect(opened).toHaveBeenCalledOnce();
    expect(() => assertReleaseTrialSettledForMigration(state)).not.toThrow();
  });

  it("keeps periodic installation observations free of synchronous filesystem calls", async () => {
    const handoff = registerReplacement();
    await writeIdentity("2026.9.4", "build-before");
    expect(
      await countSyncFsCalls(async () => {
        await owner.checkGatewayInstallationReplacement();
        await owner.checkGatewayInstallationReplacement();
      }),
    ).toEqual({});
    expectPending(handoff);
  });

  it.each(["rebuild", "package swap", "source-only"] as const)(
    "observes %s metadata",
    async (kind) => {
      fixture.buildId = kind === "source-only" ? null : "build-before";
      const version = kind === "rebuild" ? "2026.9.4" : "2026.9.5";
      const handoff = registerReplacement();
      if (kind === "package swap") {
        for (const metadata of [undefined, '{"version":', '{"version":"2026.9.5","buildId":""}']) {
          if (metadata !== undefined) {
            await fs.writeFile(path.join(fixture.root, "dist", "build-info.json"), metadata);
          }
          await owner.checkGatewayInstallationReplacement();
        }
      } else if (kind === "rebuild") {
        await writeIdentity(version, "build-before");
        await owner.checkGatewayInstallationReplacement();
      }
      expectPending(handoff);
      await writeIdentity(version, "build-after");
      await Promise.all([
        owner.checkGatewayInstallationReplacement(),
        owner.checkGatewayInstallationReplacement(),
      ]);
      if (kind === "source-only") {
        expect(handoff).not.toHaveBeenCalled();
        return;
      }
      expect(handoff).toHaveBeenCalledOnce();
      expect(owner.getGatewayInstallationReplacement()).toMatchObject({
        running: { version: "2026.9.4", buildId: "build-before" },
        onDisk: { version, buildId: "build-after" },
      });
      await owner.checkGatewayInstallationReplacement();
      expect(handoff).toHaveBeenCalledOnce();
    },
  );

  it("ignores oversized, linked and non-file metadata until a complete regular file appears", async () => {
    const handoff = registerReplacement();
    const metadata = path.join(fixture.root, "dist", "build-info.json");
    await fs.writeFile(
      metadata,
      JSON.stringify({
        version: "2026.9.5",
        buildId: "build-after",
        padding: " ".repeat(16 * 1024),
      }),
    );
    await owner.checkGatewayInstallationReplacement();
    expectPending(handoff);
    await fs.unlink(metadata);
    await fs.mkdir(metadata);
    await owner.checkGatewayInstallationReplacement();
    expectPending(handoff);
    await fs.rmdir(metadata);
    const target = path.join(fixture.root, "identity.json");
    await fs.writeFile(target, JSON.stringify({ version: "2026.9.5", buildId: "build-after" }));
    await fs.symlink(target, metadata);
    await owner.checkGatewayInstallationReplacement();
    expectPending(handoff);
    await fs.unlink(metadata);
    await writeIdentity();
    await owner.checkGatewayInstallationReplacement();
    expect(handoff).toHaveBeenCalledOnce();
  });

  it("follows a replaced stable pnpm link after the running version directory is removed", async () => {
    const globalRoot = fixture.root;
    const stableRoot = path.join(globalRoot, "node_modules", "openclaw");
    const packageRoot = (version: string) =>
      path.join(globalRoot, `node_modules/.pnpm/openclaw@${version}/node_modules/openclaw`);
    fixture.root = packageRoot("2026.9.4");
    await fs.mkdir(path.join(fixture.root, "dist"), { recursive: true });
    await fs.symlink(fixture.root, stableRoot, "junction");
    await writeIdentity("2026.9.4", "build-before");
    vi.resetModules();
    owner = await import("./stale-install.js");
    const handoff = registerReplacement();
    await owner.checkGatewayInstallationReplacement();
    expect(handoff).not.toHaveBeenCalled();
    const oldRoot = fixture.root;
    fixture.root = packageRoot("2026.9.5");
    await fs.mkdir(path.join(fixture.root, "dist"), { recursive: true });
    await writeIdentity();
    await fs.unlink(stableRoot);
    await fs.symlink(fixture.root, stableRoot, "junction");
    await fs.rm(oldRoot, { recursive: true });
    await owner.checkGatewayInstallationReplacement();
    expect(handoff).toHaveBeenCalledOnce();
    expect(owner.getGatewayInstallationReplacement()?.onDisk?.buildId).toBe("build-after");
  });

  it("keeps the registered Gateway root authoritative across duplicate SDK module copies", async () => {
    const handoff = registerReplacement();
    await writeIdentity();
    fixture.root = directories.make("openclaw-copied-sdk-");
    vi.resetModules();
    const copiedModule = await import("./stale-install.js");
    await copiedModule.checkGatewayInstallationReplacement();
    expect(handoff).toHaveBeenCalledOnce();
    expect(copiedModule.getGatewayInstallationReplacement()?.onDisk?.buildId).toBe("build-after");
  });

  it("leaves a replaced installation to the update run that holds it", async () => {
    vi.stubEnv("TMPDIR", directories.make("openclaw-update-lease-"));
    const [{ createManagedHandoffLeaseStore }, { resolveUpdateInstallRoot }] = await Promise.all([
      import("../infra/update-managed-service-handoff-lease.js"),
      import("../infra/update-install-root.js"),
    ]);
    const store = createManagedHandoffLeaseStore();
    const run = store.acquire(resolveUpdateInstallRoot(fixture.root), "run", { kind: "update" });
    if (run.kind !== "acquired") {
      throw new Error("fixture acquisition failed");
    }
    const handoff = registerReplacement();
    await writeIdentity();
    expect(await owner.checkGatewayInstallationReplacement()).toBe(true);
    expectPending(handoff);
    expect(store.release(run.lease)).toBe(true);
    await owner.checkGatewayInstallationReplacement();
    expect(handoff).toHaveBeenCalledOnce();
  });

  it("leaves installation handoff with the suspension owner from preparation until rollback", async () => {
    const restart = vi.fn();
    await registerRunHandoff(restart);
    const suspension = tryBeginGatewaySuspendAdmission(vi.fn());
    expect(suspension).not.toBeNull();
    await writeIdentity();
    await owner.checkGatewayInstallationReplacement();
    expectPending(restart);
    expect(suspension?.rollback()).toBe(true);
    await owner.checkGatewayInstallationReplacement();
    expect(restart).toHaveBeenCalledOnce();
  });

  it.each(["replacement", "rollback"] as const)(
    "rechecks %s after a suspended helper settles",
    async (outcome) => {
      const helper = createDeferredCore();
      const accepted = createDeferredCore();
      const restart = vi.fn(() => accepted.resolve());
      await registerRunHandoff(restart, vi.fn().mockReturnValueOnce(helper.promise));
      await writeIdentity();
      await owner.checkGatewayInstallationReplacement();
      const suspension = tryBeginGatewaySuspendAdmission(vi.fn());
      expect(suspension?.drain()).toBe(true);
      if (outcome === "rollback") {
        await writeIdentity("2026.9.4", "build-before");
      }
      helper.resolve();
      await helper.promise;
      expect(restart).not.toHaveBeenCalled();
      expect(suspension?.release()).toBe(true);
      await owner.checkGatewayInstallationReplacement();
      if (outcome === "replacement") {
        await accepted.promise;
        expect(restart).toHaveBeenCalledOnce();
      } else {
        expectPending(restart);
      }
    },
  );

  it("coalesces reads and discards observations after registration changes", async () => {
    await writeIdentity();
    const metadata = await fs.lstat(path.join(fixture.root, "dist", "build-info.json"));
    const pending = createDeferredCore<typeof metadata>();
    const read = vi.spyOn(fs, "lstat").mockImplementationOnce(() => pending.promise);
    const restart = registerReplacement();
    const checking = Promise.all([
      owner.checkGatewayInstallationReplacement(),
      owner.checkGatewayInstallationReplacement(),
    ]);
    expect(read).toHaveBeenCalledOnce();
    try {
      dispose?.();
      const currentHandoff = registerReplacement();
      pending.resolve(metadata);
      await checking;
      expectPending(restart);
      expectPending(currentHandoff);
    } finally {
      pending.resolve(metadata);
      await checking;
    }
  });

  it.each([PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH, LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH])(
    "keeps the running Gateway until the package lifecycle marker %s is gone",
    async (relative) => {
      const handoff = registerReplacement();
      const marker = path.join(fixture.root, relative);
      await fs.writeFile(marker, "");
      await writeIdentity();
      await owner.checkGatewayInstallationReplacement();
      await owner.checkGatewayInstallationReplacement();
      expectPending(handoff);
      await fs.rm(marker);
      await owner.checkGatewayInstallationReplacement();
      expect(handoff).toHaveBeenCalledOnce();
      expect(owner.getGatewayInstallationReplacement()).toMatchObject({
        onDisk: { version: "2026.9.5", buildId: "build-after" },
      });
    },
  );

  it("answers a missing chunk during an unfinished install without restarting the Gateway", async () => {
    const handoff = registerReplacement();
    const marker = path.join(fixture.root, PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH);
    await fs.writeFile(marker, "");
    await writeManifest();
    await writeIdentity();
    const missing = missingChunk("dist/runtime.js");
    expect(owner.classifyGatewayStaleInstall(missing)?.error.details).toMatchObject({
      code: "STALE_INSTALL",
    });
    await settleObservation();
    expectPending(handoff);
    await fs.rm(marker);
    expect(owner.classifyGatewayStaleInstall(missing)).not.toBeNull();
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
    expect(owner.getGatewayInstallationReplacement()).toMatchObject({
      onDisk: { version: "2026.9.5", buildId: "build-after" },
    });
  });

  it("answers a missing chunk without restarting while the replaced package has no manifest yet", async () => {
    const handoff = registerReplacement();
    const missing = missingChunk("dist/runtime.js");
    expect(owner.classifyGatewayStaleInstall(missing)).not.toBeNull();
    await settleObservation();
    expectPending(handoff);
    await writeManifest();
    expect(owner.classifyGatewayStaleInstall(missing)).not.toBeNull();
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
  });

  it("does not read the installation filesystem synchronously for a missing chunk", async () => {
    const handoff = registerReplacement();
    await writeManifest();
    expect(
      await countSyncFsCalls(() => {
        expect(owner.classifyGatewayStaleInstall(missingChunk("dist/runtime.js"))).not.toBeNull();
      }),
    ).toEqual({});
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
  });

  it("reports missing runtime chunks without taking over a held suspension", async () => {
    const restart = registerReplacement();
    await writeManifest();
    const suspension = tryBeginGatewaySuspendAdmission(vi.fn());
    expect(suspension?.drain()).toBe(true);
    const missing = missingChunk("dist/runtime.js");
    expect(owner.classifyGatewayStaleInstall(missing)?.error.details).toMatchObject({
      code: "STALE_INSTALL",
    });
    await settleObservation();
    expectPending(restart);
    expect(suspension?.release()).toBe(true);
    expect(owner.classifyGatewayStaleInstall(missing)).not.toBeNull();
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
  });

  it.each(["ENOENT", "ERR_MODULE_NOT_FOUND"])(
    "uses the same handoff for a missing own chunk (%s), excluding dependencies and data",
    async (code) => {
      const handoff = registerReplacement();
      await writeManifest();
      const missing = (relative: string) => missingChunk(relative, code);
      expect(owner.classifyGatewayStaleInstall(missing("dist/data.json"))).toBeNull();
      expect(owner.classifyGatewayStaleInstall(missing("node_modules/other/index.js"))).toBeNull();
      expect(handoff).not.toHaveBeenCalled();
      expect(
        owner.classifyGatewayStaleInstall(
          new Error("Runtime load failed", { cause: missing("dist/durable-delivery-old.js") }),
        ),
      ).not.toBeNull();
      owner.classifyGatewayStaleInstall(missing("dist/cron-old.js"));
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
    },
  );

  it("attributes an export mismatch only after a replacement is recorded, and names both builds", async () => {
    // Node reports this one as a bare SyntaxError with no code, url, or path: an
    // already-loaded chunk linking against a package whose exports moved.
    const exportMismatch = () =>
      new SyntaxError(
        "The requested module '@openclaw/fs-safe/advanced' does not provide an export named 'copyFileDescriptorSync'",
      );
    const handoff = vi.fn();
    dispose = owner.registerGatewayInstallationReplacementHandler(handoff);
    // Indistinguishable from a source bug while the installation still matches.
    expect(owner.classifyGatewayStaleInstall(exportMismatch())).toBeNull();

    await writeIdentity("2026.9.5", "build-after");
    await owner.checkGatewayInstallationReplacement();
    expect(handoff).toHaveBeenCalledOnce();

    const classified = owner.classifyGatewayStaleInstall(
      new Error("Runtime load failed", { cause: exportMismatch() }),
    );
    expect(classified?.error.details).toMatchObject({
      code: "STALE_INSTALL",
      runningBuildId: "build-before",
      onDiskBuildId: "build-after",
    });
    expect(classified?.error.message).toContain(
      "running 2026.9.4 build build-before; on-disk 2026.9.5 build build-after",
    );
    expect(classified?.error.message).toContain(classified?.restartCommand ?? "");
  });

  it("annotates a missing chunk with the running build even when the on-disk identity is unreadable", async () => {
    const handoff = registerReplacement();
    const classified = owner.classifyGatewayStaleInstall(
      missingChunk("dist/subagent-registry-old.mjs"),
    );
    expect(classified?.error.details).toMatchObject({
      code: "STALE_INSTALL",
      runningBuildId: "build-before",
      onDiskBuildId: null,
    });
    expect(classified?.error.message).toContain(
      "Running 2026.9.4 build build-before; on-disk runtime chunks unavailable",
    );
    expect(classified?.error.message).not.toContain("Installation replaced");
    await settleObservation();
    expectPending(handoff);
  });
});
