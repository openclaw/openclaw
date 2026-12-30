import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareLocalAgentAvatar } from "../agents/identity-avatar-file-runtime.js";
import { loadAgentIdentityFromFile } from "../agents/identity-file.js";
import * as workerCpu from "../infra/worker-cpu.js";
import { getWorkerComputeCapacity } from "../infra/worker-task-capacity.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import {
  getActiveGatewayRootWorkCount,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";

const controlUiAssetsMocks = vi.hoisted(() => ({
  ensureControlUiAssetsBuilt: vi.fn(),
  isPackageProvenControlUiRootSync: vi.fn(),
  inspectControlUiRootAssets: vi.fn(),
  resolveControlUiRootOverrideSync: vi.fn(),
  resolveControlUiRootSync: vi.fn(),
}));

vi.mock("../infra/control-ui-assets.js", () => controlUiAssetsMocks);
vi.mock("../version.js", () => ({ resolveRuntimeServiceBuildId: () => "gateway-build" }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => 4,
}));

import { waitForGate } from "../agents/entered-gate.test-support.js";
import type { ControlUiFileRead, ControlUiFileSnapshot } from "./control-ui-file.js";
import {
  createGatewayControlUiRootLifecycle,
  readControlUiRootAsset,
} from "./server-control-ui-root.js";

function readyAssets(root = "/repo/dist/control-ui", publicAssetBuildId?: string) {
  return { kind: "ready", indexPath: `${root}/index.html`, publicAssetBuildId };
}

const builtAssets = () => ({ ok: true as const, assets: readyAssets() });
const expectBody = async (read: ReturnType<typeof readControlUiRootAsset>, body: string) =>
  expect(await read).toMatchObject({ file: { body: Buffer.from(body) } });
const enable = async (lifecycle: ReturnType<typeof createGatewayControlUiRootLifecycle>) => {
  lifecycle.setEnabled(true);
  await lifecycle.start();
};
const iconSnapshot = (body?: string, mtimeMs = 1): ControlUiFileSnapshot => ({
  path: "/repo/dist/control-ui/icon.png",
  size: body?.length ?? 0,
  mtimeMs,
  ...(body && { body: Buffer.from(body) }),
});

describe("createGatewayControlUiRootLifecycle", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(fs, "realpathSync").mockImplementation((rootPath) => String(rootPath));
    controlUiAssetsMocks.ensureControlUiAssetsBuilt.mockResolvedValue(builtAssets());
    controlUiAssetsMocks.isPackageProvenControlUiRootSync.mockReturnValue(false);
    controlUiAssetsMocks.inspectControlUiRootAssets.mockImplementation((root) => readyAssets(root));
    controlUiAssetsMocks.resolveControlUiRootOverrideSync.mockReturnValue(null);
    controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue(null);
  });

  afterEach(() => vi.restoreAllMocks());

  function createLifecycle(options?: { enabled?: boolean; override?: string }) {
    const warn = vi.fn<(message: string) => void>();
    const lifecycle = createGatewayControlUiRootLifecycle({
      ...(options?.override ? { controlUiRootOverride: options.override } : {}),
      controlUiEnabled: options?.enabled ?? true,
      gatewayRuntime: { log: vi.fn() } as never,
      log: { warn },
    });
    onTestFinished(() => lifecycle.stop());
    return { lifecycle, warn };
  }

  function preparedLifecycle(kind: "resolved" | "bundled") {
    controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue("/repo/dist/control-ui");
    controlUiAssetsMocks.isPackageProvenControlUiRootSync.mockReturnValue(kind === "bundled");
    const { lifecycle } = createLifecycle();
    const root = lifecycle.state;
    if (root.kind !== "resolved" && root.kind !== "bundled") {
      throw new Error(`Expected a ${kind} root`);
    }
    expect(root.kind).toBe(kind);
    return { lifecycle, root };
  }

  test("does not admit a first file read after its root has stopped", async () => {
    const { lifecycle, root } = preparedLifecycle("bundled");
    const read = vi.spyOn(WorkerTaskPool.prototype, "run").mockResolvedValue(null);
    const list = vi.spyOn(fs.promises, "readdir");
    await lifecycle.stop();
    expect(() =>
      readControlUiRootAsset(root, "assets/app-AbCd1234.js", true, ["gzip", "identity"]),
    ).toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  test("drops disabled bundled assets without disturbing another root's cache", async () => {
    const rootPath = await fs.promises.realpath(tempDirs.make("control-ui-cache-disable-"));
    fs.mkdirSync(path.join(rootPath, "assets"));
    const fileRel = "assets/app-AbCd1234.js";
    const writeAssets = (body: string) => fs.writeFileSync(path.join(rootPath, fileRel), body);
    controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue(rootPath);
    controlUiAssetsMocks.isPackageProvenControlUiRootSync.mockReturnValue(true);
    const { lifecycle } = createLifecycle();
    const sibling = createLifecycle().lifecycle;
    const root = lifecycle.state;
    const siblingRoot = sibling.state;
    if (root.kind !== "bundled" || siblingRoot.kind !== "bundled") {
      throw new Error("Expected bundled roots");
    }
    try {
      const list = vi.spyOn(fs.promises, "readdir");
      const encodings = ["gzip", "identity"] as const;
      writeAssets("original");
      const original = await readControlUiRootAsset(root, fileRel, true, encodings);
      await readControlUiRootAsset(siblingRoot, fileRel, true, encodings);
      expect(list).toHaveBeenCalledTimes(2);
      writeAssets("changed");
      lifecycle.setEnabled(false);
      await expectBody(readControlUiRootAsset(root, fileRel, true, encodings), "changed");
      expect(list).toHaveBeenCalledTimes(2);
      writeAssets("reenabled");
      fs.writeFileSync(path.join(rootPath, `${fileRel}.gz`), "new variant");
      await enable(lifecycle);
      const refreshed = await readControlUiRootAsset(root, fileRel, true, encodings);
      expect(refreshed?.gzip).toMatchObject({ body: Buffer.from("new variant") });
      expect(list).toHaveBeenCalledTimes(3);
      expect(await readControlUiRootAsset(root, fileRel, false, encodings)).toBe(refreshed);
      expect(await readControlUiRootAsset(siblingRoot, fileRel, true, encodings)).toEqual(original);
    } finally {
      await Promise.all([lifecycle.stop(), sibling.stop()]);
      await drainGlobalSingletonLifecycleState();
    }
  });

  test.each([
    { encoding: "br", list: "brotli.list" },
    { encoding: "gzip", list: "gzip.list" },
  ] as const)("rereads $list after the Control UI is re-enabled", async ({ encoding, list }) => {
    const rootPath = await fs.promises.realpath(tempDirs.make("control-ui-asset-list-"));
    fs.mkdirSync(path.join(rootPath, "assets"));
    const fileRel = "assets/app-AbCd1234.js";
    fs.writeFileSync(path.join(rootPath, fileRel), "source ".repeat(1_000));
    const listPath = path.join(rootPath, "assets", list);
    fs.writeFileSync(listPath, "");
    controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue(rootPath);
    controlUiAssetsMocks.isPackageProvenControlUiRootSync.mockReturnValue(true);
    const { lifecycle } = createLifecycle();
    const root = lifecycle.state;
    if (root.kind !== "bundled") {
      throw new Error("Expected a bundled root");
    }
    const read = () => readControlUiRootAsset(root, fileRel, true, [encoding, "identity"]);
    try {
      expect((await read())?.[encoding]).toBeNull();
      fs.writeFileSync(listPath, fileRel);
      lifecycle.setEnabled(false);
      await enable(lifecycle);
      expect((await read())?.[encoding]).toMatchObject({ body: expect.any(Buffer) });
    } finally {
      await lifecycle.stop();
      await drainGlobalSingletonLifecycleState();
    }
  });

  test("shares sidecar discovery across files and falls back when discovery fails", async () => {
    const rootPath = await fs.promises.realpath(tempDirs.make("control-ui-sidecar-discovery-"));
    fs.mkdirSync(path.join(rootPath, "assets"));
    const files = ["first-AbCd1234.js", "second-AbCd1234.js", "third-AbCd1234.js"];
    for (const file of files) {
      fs.writeFileSync(path.join(rootPath, "assets", file), "source");
    }
    controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue(rootPath);
    controlUiAssetsMocks.isPackageProvenControlUiRootSync.mockReturnValue(true);
    const { lifecycle } = createLifecycle();
    const root = lifecycle.state;
    if (root.kind !== "bundled") {
      throw new Error("Expected a bundled root");
    }
    const read = (file: string) =>
      readControlUiRootAsset(root, `assets/${file}`, true, ["gzip", "identity"]);
    const list = vi.spyOn(fs.promises, "readdir");
    try {
      fs.writeFileSync(path.join(rootPath, "assets", `${files[0]}.gz`), "mixed-case variant");
      const [compressed, identity] = await Promise.all(files.slice(0, 2).map(read));
      expect(compressed?.gzip).toMatchObject({ body: Buffer.from("mixed-case variant") });
      expect(identity?.file.body).toEqual(Buffer.from("source"));
      expect(list).toHaveBeenCalledExactlyOnceWith(path.join(rootPath, "assets"), {
        withFileTypes: true,
      });
      lifecycle.setEnabled(false);
      await enable(lifecycle);
      fs.writeFileSync(path.join(rootPath, "assets", `${files[0]}.gz`), "discovered variant");
      list.mockRejectedValueOnce(new Error("EACCES: synthetic directory listing failure"));
      expect((await read(files[0]!))?.gzip).toMatchObject({
        body: Buffer.from("discovered variant"),
      });
      await expectBody(read(files[2]!), "source");
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      await lifecycle.stop();
      await drainGlobalSingletonLifecycleState();
    }
  });

  test("starts fresh caching after a read completes while disabled", async () => {
    const { lifecycle, root } = preparedLifecycle("bundled");
    const oldFile = createDeferred<ControlUiFileSnapshot | null>();
    const newFile = createDeferred<ControlUiFileSnapshot | null>();
    vi.spyOn(WorkerTaskPool.prototype, "run")
      .mockReturnValueOnce(oldFile.promise)
      .mockReturnValueOnce(newFile.promise);
    const oldRead = readControlUiRootAsset(root, "icon.png", true);
    lifecycle.setEnabled(false);
    oldFile.resolve(iconSnapshot("old"));
    await expectBody(oldRead, "old");
    await enable(lifecycle);
    const newRead = readControlUiRootAsset(root, "icon.png", true);
    expect(newRead).not.toBe(oldRead);
    expect(readControlUiRootAsset(root, "icon.png", false)).toBe(newRead);
    newFile.resolve(iconSnapshot("new", 2));
    const refreshed = await newRead;
    await expectBody(Promise.resolve(refreshed), "new");
    expect(await readControlUiRootAsset(root, "icon.png", true)).toBe(refreshed);
  });

  test("shares in-flight reads across toggles of the same root while a sibling reads independently", async () => {
    const { lifecycle, root } = preparedLifecycle("bundled");
    const sibling = preparedLifecycle("bundled").root;
    const blocked = createDeferred<ControlUiFileSnapshot | null>();
    let attempts = 0;
    const file = "assets/toggle.js";
    const snapshot = (body: string) => ({
      path: path.join(root.path, file + ".br"),
      size: body.length,
      mtimeMs: 1,
      body: Buffer.from(body),
    });
    vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(async (input) => {
      const { filePath } = input as ControlUiFileRead;
      if (filePath.endsWith(".br")) {
        return ++attempts === 1 ? blocked.promise : snapshot("sibling");
      }
      return { path: filePath, size: 2, mtimeMs: 1 };
    });
    const get = (target: typeof root) =>
      readControlUiRootAsset(target, file, true, ["br", "gzip", "identity"]);
    const initial = get(root);
    try {
      await vi.waitFor(() => expect(attempts).toBe(1));
      lifecycle.setEnabled(false);
      await enable(lifecycle);
      expect(get(root)).toBe(initial);
      const mixed = readControlUiRootAsset(root, file, true, ["br", "identity"]);
      const independent = await get(sibling);
      expect(independent?.br).toMatchObject({ body: Buffer.from("sibling") });
      blocked.resolve(snapshot("original"));
      const admitted = await initial;
      expect((await mixed)?.br).toBe(admitted?.br);
      expect(await get(root)).toBe(admitted);
      expect(await get(sibling)).toBe(independent);
      expect(attempts).toBe(2);
    } finally {
      blocked.resolve(snapshot("original"));
      await initial;
    }
  });

  test.each(["resolved", "bundled"] as const)(
    "admits a GET while a %s root's HEAD is pending",
    async (kind) => {
      const { root } = preparedLifecycle(kind);
      const metadata = createDeferred<ControlUiFileSnapshot | null>();
      const read = vi
        .spyOn(WorkerTaskPool.prototype, "run")
        .mockImplementation((input) =>
          (input as ControlUiFileRead).readBody
            ? Promise.resolve(iconSnapshot("body"))
            : metadata.promise,
        );
      const head = readControlUiRootAsset(root, "icon.png", false);
      const body = readControlUiRootAsset(root, "icon.png", true);
      try {
        await vi.waitFor(() =>
          expect(read.mock.calls.map(([input]) => (input as ControlUiFileRead).readBody)).toEqual([
            false,
            true,
          ]),
        );
        await expectBody(body, "body");
      } finally {
        metadata.resolve({ ...iconSnapshot("body"), body: undefined });
        await Promise.all([head, body]);
      }
    },
  );

  test("admits gzip while the same bundled file's Brotli read is pending", async () => {
    const { root } = preparedLifecycle("bundled");
    const brotli = createDeferred<ControlUiFileSnapshot | null>();
    const read = vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(async (input) => {
      const { filePath, readBody } = input as ControlUiFileRead;
      if (filePath.endsWith(".br")) {
        return brotli.promise;
      }
      return {
        path: filePath,
        size: 4,
        mtimeMs: 1,
        ...(readBody && { body: Buffer.from("gzip") }),
      };
    });
    const file = "assets/parallel.js";
    const saw = (suffix: string) =>
      read.mock.calls.some(([input]) => (input as ControlUiFileRead).filePath.endsWith(suffix));
    const first = readControlUiRootAsset(root, file, true, ["br", "identity"]);
    try {
      await vi.waitFor(() => expect(saw(".br")).toBe(true));
      const second = readControlUiRootAsset(root, file, true, ["gzip", "identity"]);
      await vi.waitFor(() => expect(saw(".gz")).toBe(true));
      expect((await second)?.gzip).toMatchObject({ body: Buffer.from("gzip") });
    } finally {
      brotli.resolve({
        path: path.join(root.path, file + ".br"),
        size: 2,
        mtimeMs: 1,
        body: Buffer.from("br"),
      });
      await first;
    }
  });

  test("retries a preferred sidecar after its admitted read fails", async () => {
    const { root } = preparedLifecycle("bundled");
    const failure = new Error("first sidecar read failed");
    let attempts = 0;
    vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(async (input) => {
      const { filePath, readBody } = input as ControlUiFileRead;
      if (filePath.endsWith(".br") && ++attempts === 1) {
        throw failure;
      }
      return { path: filePath, size: 2, mtimeMs: 1, ...(readBody && { body: Buffer.from("br") }) };
    });
    const get = () => readControlUiRootAsset(root, "assets/retry.js", true, ["br", "identity"]);
    expect((await get())?.br).toBe(failure);
    expect((await get())?.br).toMatchObject({ body: Buffer.from("br") });
    expect(attempts).toBe(2);
  });

  test.each(["file", "inventory"] as const)(
    "joins outstanding %s reads across enablement changes during stop",
    async (mode) => {
      const { lifecycle, root } = preparedLifecycle(mode === "file" ? "resolved" : "bundled");
      const file = createDeferred<ControlUiFileSnapshot | null>();
      const inventory = createDeferred();
      const listingStarted = createDeferred();
      vi.spyOn(WorkerTaskPool.prototype, "run").mockReturnValueOnce(file.promise);
      if (mode === "inventory") {
        vi.spyOn(fs.promises, "readdir").mockImplementationOnce(async () => {
          listingStarted.resolve();
          await inventory.promise;
          return [];
        });
      }
      const read =
        mode === "file"
          ? readControlUiRootAsset(root, "icon.png", true)
          : readControlUiRootAsset(root, "assets/app-AbCd1234.js", false, ["gzip", "identity"]);
      const rejected = expect(read).rejects.toThrow();
      if (mode === "inventory") {
        file.resolve({ ...iconSnapshot(), path: "/repo/dist/control-ui/assets/app-AbCd1234.js" });
        await listingStarted.promise;
      }
      lifecycle.setEnabled(false);
      await enable(lifecycle);
      let stopped = false;
      const stop = lifecycle.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      if (mode === "file") {
        file.resolve(iconSnapshot());
      } else {
        inventory.resolve();
      }
      await rejected;
      await stop;
      expect(stopped).toBe(true);
    },
  );

  test.for(["control-ui-file", "identity-file", "identity-avatar-file"])(
    "reads cold, unchanged, and changed %s files while the shared compute budget is occupied",
    async (script, { signal }) => {
      await drainGlobalSingletonLifecycleState();
      const created = vi.spyOn(workerCpu, "createCpuTrackedWorker");
      const root = tempDirs.make("control-ui-compute-contention-");
      const name = script === "identity-file" ? "IDENTITY.md" : "avatar.png";
      const file = path.join(root, name);
      const write = (body: string) =>
        fs.writeFileSync(file, script === "identity-file" ? `- Name: ${body}\n` : body);
      const read = async () => {
        if (script === "identity-file") {
          return (await loadAgentIdentityFromFile(file))?.name;
        }
        if (script === "identity-avatar-file") {
          const result = await prepareLocalAgentAvatar({
            workspaceDir: root,
            source: name,
            readBody: true,
          });
          return result.ok ? result.file.body?.toString() : undefined;
        }
        return (
          await readControlUiRootAsset({ kind: "resolved", path: root }, name, true)
        )?.file.body?.toString();
      };
      const capacity = getWorkerComputeCapacity();
      const contention = createDeferred();
      const permits = [];
      const reads: Promise<unknown>[] = [];
      const readBeforeContention = () => {
        const pending = read();
        reads.push(pending);
        return waitForGate(
          pending,
          contention.promise,
          "File reader waited for shared compute admission",
          signal,
        );
      };
      try {
        for (let index = 0; index < capacity.getSnapshot().limit; index++) {
          const permit = capacity.acquire(
            () => {},
            () => {
              contention.resolve();
              return false;
            },
          );
          if (!permit) {
            throw new Error("Expected an unused compute budget");
          }
          permits.push(permit);
        }
        write("original");
        expect(await readBeforeContention()).toBe("original");
        expect(await readBeforeContention()).toBe("original");
        write("changed file");
        expect(await readBeforeContention()).toBe("changed file");
        expect(capacity.getSnapshot().active).toBe(permits.length);
        const index = created.mock.calls.findIndex(([url]) =>
          new RegExp(`${script}\\.worker\\.[cm]?[jt]s$`).test(String(url)),
        );
        expect(index).toBeGreaterThanOrEqual(0);
        expect(created.mock.calls[index]?.[1]?.resourceLimits).toMatchObject({
          maxOldGenerationSizeMb: 512,
          ...(script === "control-ui-file" ? { maxYoungGenerationSizeMb: 16 } : {}),
        });
      } finally {
        for (const permit of permits) {
          capacity.release(permit);
        }
        await drainGlobalSingletonLifecycleState();
        await Promise.allSettled(reads);
      }
    },
  );

  test.each(["control-ui-file", "identity-avatar-file"])(
    "reuses both %s workers across sparse reads, then releases them after inactivity",
    async (script) => {
      const root = tempDirs.make("sparse-file-reads-");
      const files = ["first.png", "second.png"];
      const source = { kind: "resolved" as const, path: root };
      const starts = () =>
        workerCpu
          .getTrackedWorkerLifecycleSnapshot()
          .workerLifecycle.find((entry) => entry.script.includes(`${script}.worker`))?.started ?? 0;
      const read = async (file: string) => {
        if (script === "control-ui-file") {
          return (await readControlUiRootAsset(source, file, true))?.file.body;
        }
        const result = await prepareLocalAgentAvatar({
          workspaceDir: root,
          source: file,
          readBody: true,
        });
        return result.ok ? result.file.body : undefined;
      };
      const readPair = () => Promise.all(files.map(read));
      const writePair = (body: string) => {
        for (const file of files) {
          fs.writeFileSync(path.join(root, file), body);
        }
        return files.map(() => Buffer.from(body));
      };
      await drainGlobalSingletonLifecycleState();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const before = starts();
        const first = writePair("first");
        expect(await readPair()).toEqual(first);
        expect(starts() - before).toBe(2);
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        const changed = writePair("second image");
        expect(await readPair()).toEqual(changed);
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
        expect(await readPair()).toEqual(changed);
        expect(starts() - before).toBe(2);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(await readPair()).toEqual(changed);
        expect(starts() - before).toBe(script === "identity-avatar-file" ? 2 : 4);
        const afterIdle = writePair("third image");
        expect(await readPair()).toEqual(afterIdle);
        expect(starts() - before).toBe(4);
      } finally {
        await drainGlobalSingletonLifecycleState();
        vi.useRealTimers();
      }
    },
  );

  test("cancels builds during Gateway drain while retaining its cleanup root across generations", async () => {
    const { lifecycle, warn } = createLifecycle();
    const rootReference = lifecycle.state;
    try {
      for (let generation = 0; generation < 2; generation++) {
        resetGatewayWorkAdmission();
        const cleanup = createDeferred();
        const started = createDeferred<AbortSignal>();
        controlUiAssetsMocks.ensureControlUiAssetsBuilt.mockImplementationOnce(
          async (_runtime, options) => {
            started.resolve(options.signal);
            await cleanup.promise;
            options.signal.throwIfAborted();
            return builtAssets();
          },
        );
        const work = runWithGatewayIndependentRootWorkAdmission(
          lifecycle.start,
          "startup:sidecars.control-ui-assets",
        );
        try {
          const preparationSignal = await started.promise;
          expect(preparationSignal.aborted).toBe(false);
          expect(getActiveGatewayRootWorkCount()).toBe(1);
          markGatewayRestartDraining();
          expect(preparationSignal.aborted).toBe(true);
          expect(getActiveGatewayRootWorkCount()).toBe(1);
        } finally {
          cleanup.resolve();
          await work;
        }
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        expect(lifecycle.state).toBe(rootReference);
        expect(lifecycle.state.kind).toBe("preparing");
        expect(warn).not.toHaveBeenCalled();
      }
    } finally {
      await lifecycle.stop();
      resetGatewayWorkAdmission();
    }
  });

  test.each([false, true])("keeps invalid configured roots terminal (vanished: %s)", (vanished) => {
    const configuredRoot = path.resolve(vanished ? "/custom/ui" : "/custom/missing");
    if (vanished) {
      controlUiAssetsMocks.resolveControlUiRootOverrideSync.mockReturnValue(configuredRoot);
      vi.mocked(fs.realpathSync).mockImplementationOnce(() => {
        throw new Error("ENOENT: root vanished");
      });
    }
    const { lifecycle, warn } = createLifecycle({ override: configuredRoot });
    expect(lifecycle.state).toEqual({ kind: "invalid", path: configuredRoot });
    expect(warn).toHaveBeenCalledWith(
      vanished
        ? `gateway: Control UI assets are unavailable at ${configuredRoot}: ENOENT: root vanished`
        : `gateway: controlUi.root not found at ${configuredRoot}`,
    );
    expect(controlUiAssetsMocks.ensureControlUiAssetsBuilt).not.toHaveBeenCalled();
  });

  test("prepares initially disabled assets when enabled and keeps the serving root stable", async () => {
    const { lifecycle } = createLifecycle({ enabled: false });
    const rootReference = lifecycle.state;

    await lifecycle.start();
    expect(controlUiAssetsMocks.resolveControlUiRootSync).not.toHaveBeenCalled();
    expect(controlUiAssetsMocks.ensureControlUiAssetsBuilt).not.toHaveBeenCalled();

    controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue("/repo/dist/control-ui");
    await enable(lifecycle);
    expect(lifecycle.state).toBe(rootReference);
    expect(lifecycle.state).toMatchObject({ kind: "resolved", path: "/repo/dist/control-ui" });
    expect(controlUiAssetsMocks.ensureControlUiAssetsBuilt).not.toHaveBeenCalled();
  });

  test.each(["shutdown", "re-enable"])(
    "retires an interrupted build before %s without publishing its late result",
    async (action) => {
      const shutdown = action === "shutdown";
      if (shutdown) {
        controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue("/repo/dist/control-ui");
        vi.mocked(fs.realpathSync).mockImplementationOnce(() => {
          throw new Error("root unavailable");
        });
      }
      const { lifecycle, warn } = createLifecycle();
      if (shutdown) {
        expect(lifecycle.state).toEqual({ kind: "failed" });
        controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue(null);
        lifecycle.setEnabled(false);
        warn.mockClear();
      }
      const result = createDeferred<ReturnType<typeof builtAssets>>();
      controlUiAssetsMocks.ensureControlUiAssetsBuilt.mockReturnValueOnce(result.promise);
      lifecycle.setEnabled(true);
      const first = lifecycle.start();
      await vi.waitFor(() =>
        expect(controlUiAssetsMocks.ensureControlUiAssetsBuilt).toHaveBeenCalledOnce(),
      );
      const signal = controlUiAssetsMocks.ensureControlUiAssetsBuilt.mock.calls[0]?.[1].signal;
      let second: Promise<void>;
      if (shutdown) {
        second = lifecycle.stop();
      } else {
        lifecycle.setEnabled(false);
        second = enable(lifecycle);
        controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue("/repo/dist/control-ui");
      }
      expect(signal.aborted).toBe(true);
      expect(lifecycle.state).toEqual({ kind: "preparing" });
      result.resolve(builtAssets());
      await Promise.all([first, second]);
      expect(lifecycle.state).toMatchObject(
        shutdown ? { kind: "preparing" } : { kind: "resolved", path: "/repo/dist/control-ui" },
      );
      expect(warn).not.toHaveBeenCalled();
      expect(controlUiAssetsMocks.ensureControlUiAssetsBuilt).toHaveBeenCalledOnce();
      await lifecycle.stop();
      lifecycle.setEnabled(false);
      await enable(lifecycle);
      expect(controlUiAssetsMocks.ensureControlUiAssetsBuilt).toHaveBeenCalledOnce();
    },
  );

  test.each([false, true])(
    "reports a failed build and retries on re-enable (throws: %s)",
    async (throws) => {
      const build = controlUiAssetsMocks.ensureControlUiAssetsBuilt;
      if (throws) {
        build.mockRejectedValueOnce(new Error("spawn failed"));
      } else {
        build.mockResolvedValueOnce({ ok: false, message: "build failed" });
      }
      const { lifecycle, warn } = createLifecycle();
      const rootReference = lifecycle.state;
      await lifecycle.start();
      expect(rootReference).toEqual({ kind: "failed" });
      expect(warn).toHaveBeenCalledWith(
        throws ? "gateway: Control UI assets build failed: spawn failed" : "gateway: build failed",
      );

      lifecycle.setEnabled(false);
      controlUiAssetsMocks.resolveControlUiRootSync.mockReturnValue("/repo/dist/control-ui");
      await enable(lifecycle);
      expect(lifecycle.state).toBe(rootReference);
      expect(rootReference).toMatchObject({ kind: "resolved", path: "/repo/dist/control-ui" });
    },
  );
});
