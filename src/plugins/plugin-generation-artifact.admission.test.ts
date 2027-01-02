import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi, type MockInstance } from "vitest";
import { captureRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import {
  createPluginCache,
  invalidatePluginCacheMetadata,
  retirePluginCache,
  withPluginCache,
} from "./plugin-cache.js";
import { createFixture, nativeSize } from "./plugin-generation-artifact.admission.test-support.js";
import { capturePluginGenerationArtifact } from "./plugin-generation-artifact.js";
import {
  captureResources,
  createSdkHost,
  observeFileIo,
  expectBytes,
  readText,
  type Artifact,
  type Cache,
} from "./plugin-generation-capture.test-support.js";
import { preparationOwnerFor } from "./plugin-generation-preparation-pool.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { preparePluginGenerationArtifact } from "./plugin-generation-worker.js";
import { withPluginLifecycleLease } from "./plugin-lifecycle-lease.js";
import {
  inheritPluginNativeAdmissions,
  nativeAdmissionStateFor,
  preparePluginNativeAdmissions,
  settlePluginNativeAdmissionPublications,
  settlePluginNativeAdmissions,
  settlePluginNativeAdmissionState,
} from "./plugin-native-admission-state.js";
import {
  auditOpenClawPeerDependenciesInManagedNpmRoot,
  relinkOpenClawPeerDependenciesInManagedNpmRoot,
} from "./plugin-peer-link.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import { createPluginSourceAdmissionPublisher } from "./plugin-source-admission-store.js";
import type { PluginSourceAdmissionReceipt } from "./plugin-source-admission.types.js";
import { writeArtifacts as writeTree } from "./public-surface.test-support.js";

vi.mock("@openclaw/fs-safe/advanced", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/advanced")>()),
}));

type NativeIo = ReturnType<ReturnType<typeof observeFileIo>["measure"]>["io"];

function expectNoNativeIo(io: NativeIo) {
  expect(io).toEqual({
    originalBytes: 0,
    capturedBytes: 0,
    wholeFileReads: 0,
    largestBuffer: 0,
    copies: 0,
  });
}

function expectNativeCopy(io: NativeIo, exact = true) {
  expect(io).toMatchObject({ capturedBytes: nativeSize, wholeFileReads: 0 });
  if (exact) {
    expect(io.copies).toBe(1);
  } else {
    expect(io.copies).toBeLessThanOrEqual(1);
  }
  expect(io.largestBuffer).toBeLessThanOrEqual(1024 * 1024);
}

function readIndex(cache: Cache, stateDir: string) {
  return withPluginCache(cache, () => readPersistedInstalledPluginIndex({ stateDir }));
}

function onlyReceipt(index: Awaited<ReturnType<typeof readIndex>>) {
  const receipts = Object.values(index?.plugins[0]?.sourceAdmissions ?? {});
  expect(receipts).toHaveLength(1);
  return receipts[0]!;
}

function expectAdmissionCount(index: Awaited<ReturnType<typeof readIndex>>, count: number) {
  expect(index?.plugins).toHaveLength(1);
  expect(Object.keys(index!.plugins[0]!.sourceAdmissions ?? {})).toHaveLength(count);
}

function fixtureConfig(root: string) {
  return {
    plugins: {
      allow: ["fixture"],
      load: { paths: [root] },
      entries: { fixture: { enabled: true } },
      slots: { memory: "none" },
    },
  };
}

it("shares first native admission across private inspections and publishes after install settlement", async () => {
  await withOpenClawTestState({ label: "native-inspection-admission" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("installed"), true);
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    const parent = resources.cache();
    const reader = resources.cache();
    preparePluginNativeAdmissions(fixture.index, parent);
    const { acquirePluginRegistryForInspection } = await import("./loader.js");
    const publish = createPluginSourceAdmissionPublisher({ stateDir: state.stateDir });
    const receipts: PluginSourceAdmissionReceipt[] = [];
    let firstReceipt: PluginSourceAdmissionReceipt | undefined;

    await withPluginSourceAdmissionPublisher(
      async (publication) => {
        receipts.push(structuredClone(publication.receipt));
        return (await publish?.(publication)) ?? false;
      },
      () =>
        withPluginLifecycleLease({ env: state.env }, async () => {
          for (const admission of ["first", "second"]) {
            const inspection = await withPluginCache(parent, () =>
              acquirePluginRegistryForInspection({
                config: fixtureConfig(fixture.root),
                installRecords: fixture.index.installRecords,
                onlyPluginIds: ["fixture"],
              }),
            );
            try {
              expect(inspection.registry.plugins).toContainEqual(
                expect.objectContaining({ id: "fixture", status: "loaded" }),
              );
              if (admission === "first") {
                expect(receipts.length).toBeGreaterThan(0);
                firstReceipt = receipts.at(-1)!;
              } else {
                const firstNative = firstReceipt!.nativeArtifacts[fixture.filename]!;
                expect(receipts.at(-1)?.nativeArtifacts[fixture.filename]).toMatchObject({
                  capturedPath: firstNative.capturedPath,
                  namespace: firstNative.namespace,
                  contentHash: firstNative.contentHash,
                  sizeBytes: firstNative.sizeBytes,
                });
                expect(Object.keys(receipts.at(-1)!.nativeNamespaces)).toEqual(
                  Object.keys(firstReceipt!.nativeNamespaces),
                );
              }
              const native = receipts.at(-1)!.nativeArtifacts[fixture.filename]!;
              expectBytes(native.capturedPath, fixture.bytes);
            } finally {
              await inspection.release();
            }
          }
        }),
    );
    await settlePluginNativeAdmissions(parent);
    await retirePluginCache(parent);
    const receipt = onlyReceipt(await readIndex(reader, state.stateDir));
    const native = receipt.nativeArtifacts[fixture.filename];
    expect(native?.contentHash).toBe(createHash("sha256").update(fixture.bytes).digest("hex"));
    expectBytes(native!.capturedPath, fixture.bytes);
  });
});

it.each([false, true])(
  "requires a writable admission before publishing inspected native bytes (writable=%s)",
  async (writable) => {
    await withOpenClawTestState({ label: "native-readonly-admission" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true);
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const cache = resources.cache();
      try {
        await withArtifactPreservingStateReads(async () => {
          preparePluginNativeAdmissions(fixture.index, cache);
          const artifact = resources.capture(cache, fixture.root);
          try {
            expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
            await settlePluginNativeAdmissions(cache);
          } finally {
            await artifact.disposeAsync();
          }
        });
        if (writable) {
          preparePluginNativeAdmissions(fixture.index, cache);
          const artifact = resources.capture(cache, fixture.root);
          await artifact.disposeAsync();
        }
      } finally {
        await retirePluginCache(cache);
      }
      await using reader = resources.cache();
      const persisted = await readIndex(reader, state.stateDir);
      expectAdmissionCount(persisted, writable ? 1 : 0);
    });
  },
);

it("keeps deferred native admission publication with its original state directory", async () => {
  await withOpenClawTestState({ label: "native-publication-origin" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("installed"), true);
    const replacementState = state.path("replacement-state");
    for (const stateDir of [state.stateDir, replacementState]) {
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir });
    }
    const cache = resources.cache();
    preparePluginNativeAdmissions(fixture.index, cache);
    try {
      await withPluginLifecycleLease({ env: state.env }, async () => {
        const artifact = resources.capture(cache, fixture.root);
        try {
          await settlePluginNativeAdmissions(cache);
        } finally {
          await artifact.disposeAsync();
        }
      });
      await withEnvAsync({ OPENCLAW_STATE_DIR: replacementState }, () => retirePluginCache(cache));
      for (const stateDir of [state.stateDir, replacementState]) {
        await using reader = resources.cache();
        const persisted = await readIndex(reader, stateDir);
        expectAdmissionCount(persisted, stateDir === state.stateDir ? 1 : 0);
      }
    } finally {
      await retirePluginCache(cache);
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ ...state.env, OPENCLAW_STATE_DIR: replacementState }),
      );
    }
  });
});

it("publishes a replacement while the previous receipt directory is retiring", async () => {
  await withOpenClawTestState({ label: "native-publication-retirement" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("installed"), false);
    const cache = resources.cache();
    preparePluginNativeAdmissions(fixture.index, cache);
    const view = nativeAdmissionStateFor(cache);
    const writes: string[] = [];
    const resume = Promise.withResolvers<void>();
    await withPluginSourceAdmissionPublisher(
      async ({ receipt }) => {
        writes.push(receipt.nativeArtifacts[fixture.filename]!.namespace);
        return writes.length > 1;
      },
      async () => {
        resources.capture(cache, fixture.root).dispose();
        const old = [...view.roots][0]!;
        const dispose = old.disposeAsync.bind(old);
        old.disposeAsync = async () => {
          await resume.promise;
          await dispose();
        };
        fs.writeFileSync(fixture.filename, "replacement bytes");
        const replacement = resources.capture(cache, fixture.root);
        const published = vi.fn();
        const settled = vi.fn();
        const publication = settlePluginNativeAdmissionPublications(view).then(published);
        const settlement = settlePluginNativeAdmissions(cache).then(settled);
        try {
          await setImmediate();
          expect(fs.existsSync(old.directory)).toBe(true);
          expect(settled).not.toHaveBeenCalled();
          expect(published).toHaveBeenCalledOnce();
          expect(writes).toHaveLength(2);
          expect(readText(replacement.resolve(fixture.filename))).toBe("replacement bytes");
        } finally {
          resume.resolve();
          await Promise.all([publication, settlement]);
        }
        expect(fs.existsSync(old.directory)).toBe(false);
      },
    );
  });
});

it.each(["pending", "deferred", "unindexed"] as const)(
  "loads the replacement when %s native receipt cleanup fails",
  async (timing) => {
    await withOpenClawTestState({ label: "native-publication-cleanup" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), false);
      const cache = resources.cache();
      if (timing !== "unindexed") {
        preparePluginNativeAdmissions(fixture.index, cache);
      }
      const view = nativeAdmissionStateFor(cache);
      const writes: string[] = [];
      using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});

      await withPluginSourceAdmissionPublisher(
        async ({ receipt }) => {
          writes.push(receipt.nativeArtifacts[fixture.filename]!.namespace);
          return writes.length > 1;
        },
        async () => {
          resources.capture(cache, fixture.root).dispose();
          if (timing === "deferred") {
            await Promise.all(view.pending);
          }
          const old = [...view.roots][0]!;
          const dispose = old.dispose.bind(old);
          old.dispose = () => {
            dispose();
            throw new Error("old capture cleanup failed");
          };
          old.disposeAsync = async () => {
            await setImmediate();
            old.dispose();
          };
          fs.writeFileSync(fixture.filename, "updated native bytes");
          const replacement = resources.capture(cache, fixture.root);
          expect(readText(replacement.resolve(fixture.filename))).toBe("updated native bytes");
          resources.keep(replacement.captureRecoverySource());
          replacement.dispose();
        },
      );

      invalidatePluginCacheMetadata(cache);
      await Promise.all([settlePluginNativeAdmissions(cache), retirePluginCache(cache)]);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("old capture cleanup failed"));
      if (timing === "unindexed") {
        expect(writes).toHaveLength(0);
      } else {
        expect(writes).toHaveLength(2);
        expect(writes[1]).not.toBe(writes[0]);
      }
      expect(view.publications.size).toBe(0);
    });
  },
);

it("pins a custody fork's publisher before deferred native materialization", async () => {
  await withOpenClawTestState({ label: "native-custody-publisher" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("installed"), true);
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    const cache = resources.cache();
    preparePluginNativeAdmissions(fixture.index, cache);
    const publish = createPluginSourceAdmissionPublisher({ stateDir: state.stateDir });
    const original = vi.fn(
      async (publication: Parameters<NonNullable<typeof publish>>[0]) =>
        (await publish?.(publication)) ?? false,
    );
    const replacement = vi.fn(async () => false);
    await withPluginCache(cache, () =>
      withPluginGenerationSourceCustody(async () => {
        const artifact = resources.keep(
          (
            await withPluginSourceAdmissionPublisher(original, () =>
              preparePluginGenerationArtifact({
                rootDir: fixture.root,
                source: fixture.entry,
                standalone: true,
              }),
            )
          ).artifact,
        );
        expect(original).not.toHaveBeenCalled();
        await withPluginSourceAdmissionPublisher(replacement, async () => {
          const captured = artifact.captureResolvedModule(fixture.filename);
          expect(captured).toBeDefined();
          expectBytes(captured!, fixture.bytes);
          await settlePluginNativeAdmissions(cache);
        });
        expect(original).toHaveBeenCalledTimes(1);
        expect(replacement).not.toHaveBeenCalled();
      }),
    );
    onlyReceipt(await readIndex(resources.cache(), state.stateDir));
  });
});

it.each(["retained", "partial"] as const)(
  "rejects missing bytes in retained or partially present native namespaces (%s)",
  async (missing) => {
    await withOpenClawTestState({ label: "native-missing-admission" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true);
      writeTree(fixture.root, { "README.md": "native companion" });
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const firstCache = resources.cache();
      preparePluginNativeAdmissions(fixture.index, firstCache);
      const first = resources.capture(firstCache, fixture.root);

      await settlePluginNativeAdmissions(firstCache);
      if (missing !== "retained") {
        await first.disposeAsync();
        await retirePluginCache(firstCache);
      }
      await using cache = resources.cache();
      const persisted = await readIndex(cache, state.stateDir);
      expect(persisted).not.toBeNull();
      const receipt = onlyReceipt(persisted);
      for (const namespace of Object.values(receipt.nativeNamespaces)) {
        fs.rmSync(
          missing === "partial"
            ? path.join(namespace.capturedRoot, "content", "README.md")
            : namespace.capturedRoot,
          { recursive: true },
        );
      }
      preparePluginNativeAdmissions(persisted!, cache);
      const capture = () => resources.capture(cache, fixture.root);
      expect(capture).toThrow("Cannot capture plugin source");
    });
  },
);

it.each(["npm", "clawhub"] as const)(
  "admits %s native bytes once across captures and a fresh cache reading persisted receipts",
  async (source) => {
    await withOpenClawTestState({ label: "native-admission-managed" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true, source);
      const dependencyRoot = path.join(fixture.installRoot, "node_modules", "native-addon");
      const dependencyManifest = path.join(dependencyRoot, "package.json");
      const dependencyNative = path.join(dependencyRoot, "addon.node");
      writeTree(dependencyRoot, {
        "package.json": { name: "native-addon", version: "1.0.0", main: "addon.node" },
        "addon.node": "native dependency fixture",
      });
      const packageFile = path.join(fixture.root, "package.json");
      fs.writeFileSync(
        packageFile,
        JSON.stringify({
          ...JSON.parse(readText(packageFile)),
          dependencies: { "native-addon": "1.0.0" },
        }),
      );
      writeTree(fixture.root, {
        "child.cjs": "module.exports = require('openclaw/plugin-sdk/identity');\n",
        "sidecar.txt": "native companion",
      });
      const hosts = ["first", "second"].map((id) => createSdkHost(state.path(`host-${id}`), id));
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const firstCache = resources.cache();
      const observer = observeFileIo(fixture.filename);
      const capture = (cache: Cache, host = hosts[0]!) =>
        observer.measure(() => {
          const artifact = resources.capture(cache, fixture.root);
          artifact.linkHost(host);
          return artifact;
        });
      const expectLinkedIo = (io: NativeIo) =>
        expect(io).toMatchObject({
          originalBytes: nativeSize,
          capturedBytes: 0,
          copies: 0,
          wholeFileReads: 0,
        });
      const assertDependencyCapture = async (artifact: Artifact) => {
        const capturedDependency = artifact.sourceAliases[fs.realpathSync(dependencyRoot)];
        expect(capturedDependency).toBeDefined();
        const retainedNative = fs.realpathSync(path.join(capturedDependency!, "addon.node"));
        const retainedManifest = path.join(path.dirname(retainedNative), "package.json");
        const installed = fs.statSync(dependencyManifest);
        const retained = fs.statSync(retainedManifest);
        expect([installed.nlink, retained.nlink]).toEqual([1, 1]);
        expect([retained.dev, retained.ino]).not.toEqual([installed.dev, installed.ino]);
        expect(readText(retainedManifest)).toBe(readText(dependencyManifest));
        const native = fs.statSync(dependencyNative);
        expect(fs.statSync(retainedNative)).toMatchObject({ dev: native.dev, ino: native.ino });
        const onPackageReadError = vi.fn();
        await auditOpenClawPeerDependenciesInManagedNpmRoot({
          npmRoot: fixture.installRoot,
          onPackageReadError,
        });
        await relinkOpenClawPeerDependenciesInManagedNpmRoot({
          npmRoot: fixture.installRoot,
          logger: {},
          onPackageReadError,
        });
        expect(onPackageReadError).not.toHaveBeenCalled();
      };
      try {
        preparePluginNativeAdmissions(fixture.index, firstCache);
        const first = capture(firstCache);
        const retainedNativePath = fs.realpathSync(first.value.resolve(fixture.filename));
        expectLinkedIo(first.io);
        expect(first.io.largestBuffer).toBeLessThanOrEqual(1024 * 1024);
        await assertDependencyCapture(first.value);
        for (let registration = 0; registration < 2; registration++) {
          const next = capture(firstCache);
          expectNoNativeIo(next.io);
          expect(next.value.sourceDigest).toBe(first.value.sourceDigest);
          expect(fs.realpathSync(next.value.resolve(fixture.filename))).toBe(retainedNativePath);
        }
        await resources.releaseArtifacts();
        await retirePluginCache(firstCache);

        const freshCache = resources.cache();
        const persisted = await readIndex(freshCache, state.stateDir);
        if (!persisted) {
          throw new Error("Native admission did not persist its installed index");
        }
        const receipt = onlyReceipt(persisted);
        expect(receipt.nativeArtifacts[fixture.filename]?.contentHash).toBe(
          createHash("sha256").update(fixture.bytes).digest("hex"),
        );
        preparePluginNativeAdmissions(persisted, freshCache);
        const warm = capture(freshCache);
        expectNoNativeIo(warm.io);
        await assertDependencyCapture(warm.value);
        expect(warm.value.sourceDigest).toBe(first.value.sourceDigest);
        expect(fs.realpathSync(warm.value.resolve(fixture.filename))).toBe(retainedNativePath);
        expectBytes(warm.value.resolve(fixture.filename), fixture.bytes);
        const readChildSdk = (artifact: Artifact) => {
          const native = fs.realpathSync(artifact.resolve(fixture.filename));
          return createRequire(native)(path.join(path.dirname(native), "child.cjs"));
        };
        expect(readChildSdk(warm.value)).toBe("first");
        for (const companion of ["child.cjs", "sidecar.txt"]) {
          const installedPath = path.join(fixture.root, companion);
          const retainedPath = path.join(
            path.dirname(fs.realpathSync(warm.value.resolve(fixture.filename))),
            companion,
          );
          const installed = fs.statSync(installedPath);
          const retained = fs.statSync(retainedPath);
          if (companion === "child.cjs") {
            expect(installed.nlink).toBe(1);
            expect([retained.dev, retained.ino]).not.toEqual([installed.dev, installed.ino]);
          } else {
            expect(retained).toMatchObject({ dev: installed.dev, ino: installed.ino });
          }
          expect(readText(retainedPath)).toBe(readText(installedPath));
        }
        const { loadPluginRegistryHandle } = await import("./loader.js");
        const { resolvePluginMetadataSnapshotAsync } =
          await import("./plugin-metadata-snapshot.js");
        const config = fixtureConfig(fixture.root);
        const successor = capture(freshCache, hosts[1]);
        expectLinkedIo(successor.io);
        expect(successor.value.sourceDigest).toBe(warm.value.sourceDigest);
        await assertDependencyCapture(successor.value);
        expect(readChildSdk(successor.value)).toBe("second");
        expect(readChildSdk(warm.value)).toBe("first");
        const native = receipt.nativeArtifacts[fixture.filename]!;
        const namespace = receipt.nativeNamespaces[native.namespace]!;
        expect(fs.realpathSync(path.join(namespace.capturedRoot, "node_modules/openclaw"))).toBe(
          fs.realpathSync(hosts[0]!),
        );

        const loaded = withPluginCache(freshCache, () =>
          loadPluginRegistryHandle({
            config,
            installRecords: persisted.installRecords,
            onlyPluginIds: ["fixture"],
          }),
        );
        const loadedPlugin = expect.objectContaining({
          id: "fixture",
          status: "loaded",
          source: fixture.entry,
        });
        expect(loaded.plugins).toContainEqual(loadedPlugin);
        await resources.releaseArtifacts();
        await retirePluginCache(freshCache);
        const runtimeCache = resources.cache();
        const runtime = await observer.measureAsync(() =>
          withPluginCache(runtimeCache, async () => {
            const snapshot = await resolvePluginMetadataSnapshotAsync({
              config,
              env: state.env,
              stateDir: state.stateDir,
            });
            return loadPluginRegistryHandle({
              config,
              manifestRegistry: snapshot.manifestRegistry,
              installRecords: snapshot.index.installRecords,
              onlyPluginIds: ["fixture"],
            });
          }),
        );
        expect(runtime.value.plugins).toContainEqual(loadedPlugin);
        expectNoNativeIo(runtime.io);
      } finally {
        observer.restore();
      }
    });
  },
);

it("keeps a correct capture host junction and repairs a missing or redirected one", async () => {
  await withOpenClawTestState({ label: "capture-host-link" }, async (state) => {
    await using resources = captureResources();
    const host = createSdkHost(state.path("host"), "expected");
    const otherHost = createSdkHost(state.path("other-host"), "unexpected");
    const plugin = state.path("source");
    writeTree(plugin, { "index.cjs": "module.exports = 'fixture';" });
    const artifact = resources.capture(resources.cache(), plugin);
    const modules = path.join(artifact.boundaryRoot, "node_modules");
    const link = path.join(modules, "openclaw");
    const symlink = vi.spyOn(fs, "symlinkSync");
    try {
      artifact.linkHost(host);
      expect(symlink).toHaveBeenCalledExactlyOnceWith(fs.realpathSync(host), link, "junction");
      if (process.platform !== "win32") {
        expect(fs.statSync(modules).mode & 0o777).toBe(0o700);
      }
      artifact.linkHost(host);
      expect(symlink).toHaveBeenCalledTimes(1);
      fs.unlinkSync(link);
      artifact.linkHost(host);
      expect(fs.realpathSync(link)).toBe(fs.realpathSync(host));
      fs.unlinkSync(link);
      fs.symlinkSync(otherHost, link, "junction");
      artifact.linkHost(host);
      expect(fs.realpathSync(link)).toBe(fs.realpathSync(host));
      expect(fs.statSync(otherHost).isDirectory()).toBe(true);
    } finally {
      symlink.mockRestore();
    }
  });
});

it("readmits a retained native capture after a package swap strands its host link", async () => {
  await withOpenClawTestState({ label: "native-host-package-swap" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("installed"), true);
    const firstHost = createSdkHost(state.path(".pnpm/openclaw@1/node_modules/openclaw"), "first");
    const nextHost = createSdkHost(state.path(".pnpm/openclaw@2/node_modules/openclaw"), "next");
    const logicalHost = state.path("node_modules/openclaw");
    fs.mkdirSync(path.dirname(logicalHost), { recursive: true });
    fs.symlinkSync(firstHost, logicalHost, "junction");

    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    const firstCache = resources.cache();
    preparePluginNativeAdmissions(fixture.index, firstCache);
    const original = resources.capture(firstCache, fixture.root);
    original.linkHost(logicalHost);
    const originalNative = fs.realpathSync(original.resolve(fixture.filename));
    await settlePluginNativeAdmissions(firstCache);

    const nextCache = resources.cache();
    const persisted = (await readIndex(nextCache, state.stateDir))!;
    const originalReceipt = onlyReceipt(persisted);
    const originalHostLink = path.join(
      originalReceipt.nativeArtifacts[fixture.filename]!.namespace,
      "node_modules/openclaw",
    );
    expect(fs.realpathSync(originalHostLink)).toBe(fs.realpathSync(firstHost));
    const heldHost = state.path("package-rollback");
    fs.renameSync(firstHost, heldHost);
    fs.unlinkSync(logicalHost);
    fs.symlinkSync(nextHost, logicalHost, "junction");
    expect(() => fs.statSync(originalHostLink)).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );

    preparePluginNativeAdmissions(persisted, nextCache);
    const successor = resources.capture(nextCache, fixture.root);
    successor.linkHost(logicalHost);
    const nextNative = fs.realpathSync(successor.resolve(fixture.filename));
    expect(nextNative).not.toBe(originalNative);
    expectBytes(nextNative, fixture.bytes);
    await settlePluginNativeAdmissions(nextCache);
    const nextReceipt = onlyReceipt(await readIndex(resources.cache(), state.stateDir));
    expect(nextReceipt.nativeArtifacts[fixture.filename]!.capturedPath).toBe(nextNative);
    const nextHostLink = path.join(
      nextReceipt.nativeArtifacts[fixture.filename]!.namespace,
      "node_modules/openclaw",
    );
    expect(fs.realpathSync(nextHostLink)).toBe(fs.realpathSync(nextHost));

    fs.unlinkSync(logicalHost);
    fs.symlinkSync(firstHost, logicalHost, "junction");
    fs.renameSync(heldHost, firstHost);
    expect(fs.realpathSync(originalHostLink)).toBe(fs.realpathSync(firstHost));
    expect(fs.realpathSync(original.resolve(fixture.filename))).toBe(originalNative);
    expectBytes(originalNative, fixture.bytes);
  });
});

it.each([false, true])(
  "admits native source with an unavailable persisted capture (unrelated=%s)",
  async (unrelated) => {
    await withOpenClawTestState({ label: "native-admission-missing-capture" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true);
      const companion = path.join(fixture.root, "README.md");
      fs.writeFileSync(companion, "unchanged native companion");
      const modifiedAt = new Date(1_000);
      fs.utimesSync(companion, modifiedAt, modifiedAt);
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const caches = [resources.cache(), resources.cache()];
      const statSync = fs.statSync;
      const lstatSync = fs.lstatSync;
      let fault: MockInstance<typeof fs.statSync> | undefined;
      let rootFault: MockInstance<typeof fs.lstatSync> | undefined;
      try {
        preparePluginNativeAdmissions(fixture.index, caches[0]!);
        const first = resources.capture(caches[0]!, fixture.root);
        await settlePluginNativeAdmissions(caches[0]!);
        await first.disposeAsync();
        await retirePluginCache(caches[0]!);
        const persisted = await readPersistedInstalledPluginIndex({ stateDir: state.stateDir });
        const namespaces = Object.values(onlyReceipt(persisted).nativeNamespaces);
        const candidate = unrelated ? createFixture(state.path("unrelated"), false) : fixture;
        const candidateCompanion = path.join(candidate.root, "README.md");
        if (unrelated) {
          fs.writeFileSync(candidateCompanion, "unchanged native companion");
          fs.utimesSync(candidateCompanion, modifiedAt, modifiedAt);
          const inaccessible = Object.assign(new Error("Unrelated capture is inaccessible"), {
            code: "EACCES",
          });
          fault = vi.spyOn(fs, "statSync").mockImplementation((...args) => {
            if (
              namespaces.some(
                (namespace) => args[0] === path.join(namespace.capturedRoot, "content"),
              )
            ) {
              throw inaccessible;
            }
            return Reflect.apply(statSync, fs, args);
          });
          rootFault = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (namespaces.some((namespace) => args[0] === namespace.capturedRoot)) {
              throw inaccessible;
            }
            return Reflect.apply(lstatSync, fs, args);
          });
        } else {
          for (const namespace of namespaces) {
            fs.rmSync(namespace.capturedRoot, { recursive: true });
          }
        }

        preparePluginNativeAdmissions(persisted!, caches[1]!);
        const replacement = resources.capture(caches[1]!, candidate.root);
        expectBytes(replacement.resolve(candidate.filename), candidate.bytes);
        expect(readText(replacement.resolve(candidateCompanion))).toBe(
          "unchanged native companion",
        );
      } finally {
        rootFault?.mockRestore();
        fault?.mockRestore();
      }
    });
  },
);

it.each(["direct", "transitive"] as const)(
  "keeps %s native companions current across independent cache admissions",
  async (ownership) => {
    await withOpenClawTestState({ label: `native-admission-${ownership}` }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true);
      const transitive = ownership === "transitive";
      if (transitive) {
        fs.unlinkSync(fixture.filename);
        const manifestPath = path.join(fixture.root, "package.json");
        const manifest = JSON.parse(readText(manifestPath));
        const dependencies = { "native-a": "1.0.0", "native-b": "1.0.0" };
        fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, dependencies }));
        for (const name of [...Object.keys(dependencies), "common"]) {
          const dependencyRoot = path.join(fixture.root, "node_modules", name);
          writeTree(dependencyRoot, {
            "package.json": {
              name,
              version: "1.0.0",
              ...(name === "common" ? {} : { dependencies: { common: "1.0.0" } }),
            },
            ...(name === "common" ? {} : { "fixture.bin": "native fixture" }),
          });
        }
      }
      const companion = path.join(
        fixture.root,
        transitive ? "node_modules/common/a-companion.txt" : "lib/companion.cjs",
      );
      const original = transitive ? "unchanged native companion" : "module.exports = 'original';\n";
      const modifiedAt = new Date(1_000);
      fs.mkdirSync(path.dirname(companion), { recursive: true });
      fs.writeFileSync(companion, original);
      if (transitive) {
        fs.utimesSync(companion, modifiedAt, modifiedAt);
      }
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const caches = [resources.cache(), resources.cache()];
      const capture = (cache: Cache) => {
        preparePluginNativeAdmissions(fixture.index, cache);
        return resources.capture(cache, fixture.root);
      };

      const first = capture(caches[0]!);
      if (!transitive) {
        expect(readText(first.resolve(companion))).toBe(original);
      }
      const second = capture(caches[1]!);
      if (!transitive) {
        for (const artifact of [first, second]) {
          expect(readText(artifact.resolve(companion))).toBe(original);
          expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
        }
      }
      const capturedCompanion = transitive
        ? createRequire(
            createRequire(first.resolve(fixture.entry)).resolve("native-a/package.json"),
          ).resolve("common/a-companion.txt")
        : undefined;
      fs.writeFileSync(
        companion,
        transitive ? "different native companion" : "module.exports = 'modified';\n",
      );
      if (transitive) {
        fs.utimesSync(companion, modifiedAt, modifiedAt);
      }
      expect(readText(capturedCompanion ?? first.resolve(companion))).toBe(original);
    });
  },
);

it.each([false, true])(
  "captures managed native packages that share a companion dependency (copied=%s)",
  async (copied) => {
    await withOpenClawTestState({ label: "native-shared-companion" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true);
      fs.rmSync(fixture.filename);
      writeTree(fixture.root, {
        "package.json": {
          dependencies: { "a-library": "1.0.0", "b-addon": "1.0.0" },
        },
      });
      if (copied) {
        const manifest =
          '{"id":"fixture","configSchema":{"type":"object"},"providerCatalogEntry":"node_modules/a-library/lib/library.so"}';
        fs.writeFileSync(fixture.index.plugins[0]!.manifestPath, manifest);
        fixture.index.plugins[0]!.manifestHash = createHash("sha256")
          .update(manifest)
          .digest("hex");
      }
      writeTree(path.join(fixture.root, "node_modules"), {
        "a-library/package.json": '{"name":"a-library","version":"1.0.0","main":"lib/helper.cjs"}',
        "a-library/lib/library.so": "native library bytes",
        "a-library/lib/helper.cjs": "module.exports = 'companion';",
        "b-addon/package.json":
          '{"name":"b-addon","main":"lib/addon.node","dependencies":{"a-library":"1.0.0"}}',
        "b-addon/lib/addon.node": "native addon bytes",
        "c-addon/package.json": '{"name":"c-addon","dependencies":{"a-library":"1.0.0"}}',
        "c-addon/lib/addon.node": "another native addon",
      });
      const cache = resources.cache();
      preparePluginNativeAdmissions(fixture.index, cache);
      const library = path.join(fixture.root, "node_modules/a-library/lib/library.so");
      const timestamp = new Date("2020-01-01T00:00:00Z");
      fs.utimesSync(library, timestamp, timestamp);
      const artifact = resources.capture(cache, fixture.root);
      const require = createRequire(path.join(artifact.rootDir, "index.js"));
      expect(require("a-library")).toBe("companion");
      expect(readText(require.resolve("a-library/lib/library.so"))).toBe("native library bytes");
      const retained = fs.statSync(require.resolve("a-library/lib/library.so"), { bigint: true });
      const installed = fs.statSync(library, { bigint: true });
      expect(retained.dev === installed.dev && retained.ino === installed.ino).toBe(!copied);
      fs.writeFileSync(library, "edited library bytes");
      fs.utimesSync(library, timestamp, timestamp);
      expect(fs.statSync(library, { bigint: true })).toMatchObject({
        dev: installed.dev,
        ino: installed.ino,
        size: installed.size,
        mtimeNs: installed.mtimeNs,
      });
      expect(() =>
        resources.capture(cache, path.join(fixture.root, "node_modules/c-addon")),
      ).toThrow("Native plugin companion changed during admission");
    });
  },
);

it("snapshots a mutable native edit once while retained generations keep their previous bytes", async () => {
  await withOpenClawTestState({ label: "native-admission-mutable" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("source"), false);
    const helper = path.join(fixture.root, "helper.cjs");
    fs.writeFileSync(helper, "module.exports = 'original helper';");
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    const cache = resources.cache();
    preparePluginNativeAdmissions(fixture.index, cache);
    const observer = observeFileIo(fixture.filename);
    const capture = () => observer.measure(() => resources.capture(cache, fixture.root));
    try {
      const first = capture();
      expectNativeCopy(first.io);
      const readHelper = (artifact: Artifact) =>
        readText(
          path.join(
            path.dirname(fs.realpathSync(artifact.resolve(fixture.filename))),
            "helper.cjs",
          ),
        );
      expect(readHelper(first.value)).toBe("module.exports = 'original helper';");

      const before = fs.statSync(fixture.filename);
      const changedBytes = Buffer.alloc(nativeSize, "B");
      fs.writeFileSync(fixture.filename, changedBytes);
      fs.writeFileSync(helper, "module.exports = 'replacement helper';");
      fs.utimesSync(fixture.filename, before.atime, new Date(before.mtimeMs + 1000));
      expect(fs.statSync(fixture.filename).ino).toBe(before.ino);
      const changed = capture();
      expectNativeCopy(changed.io);
      expect(changed.value.sourceDigest).not.toBe(first.value.sourceDigest);

      const unchanged = capture();
      expectNoNativeIo(unchanged.io);
      expect(unchanged.value.sourceDigest).toBe(changed.value.sourceDigest);
      expectBytes(first.value.resolve(fixture.filename), fixture.bytes);
      expectBytes(changed.value.resolve(fixture.filename), changedBytes);
      expect(readHelper(first.value)).toBe("module.exports = 'original helper';");
      expect(readHelper(changed.value)).toBe("module.exports = 'replacement helper';");

      fs.writeFileSync(helper, "module.exports = 'helper-only edit';");
      const helperChanged = capture();
      expectNativeCopy(helperChanged.io, false);
      expect(readHelper(helperChanged.value)).toBe("module.exports = 'helper-only edit';");
      expect(readHelper(changed.value)).toBe("module.exports = 'replacement helper';");
      expectBytes(helperChanged.value.resolve(fixture.filename), changedBytes);
      expectNoNativeIo(capture().io);
    } finally {
      observer.restore();
    }
  });
});

it.each(["companion", "source-path"] as const)(
  "keeps only the current namespace after a %s edit releases retired generations",
  async (change) => {
    await withOpenClawTestState({ label: "native-admission-retention" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("source"), false);
      const helper = path.join(fixture.root, "helper.cjs");
      fs.writeFileSync(helper, "module.exports = 0;");
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const cache = resources.cache();
      preparePluginNativeAdmissions(fixture.index, cache);
      let filename = fixture.filename;
      for (let edit = 1; edit <= 4; edit += 1) {
        const generation = resources.capture(cache, fixture.root);
        await generation.disposeAsync();
        if (change === "source-path") {
          const next = path.join(fixture.root, `native-${edit}.so`);
          fs.renameSync(filename, next);
          filename = next;
        }
        fs.writeFileSync(helper, `module.exports = ${edit};`);
      }
      const current = resources.capture(cache, fixture.root);
      expect(nativeAdmissionStateFor(cache).namespaces.size).toBe(1);
      expect([...nativeAdmissionStateFor(cache).files.keys()]).toEqual([filename]);
      expectBytes(current.resolve(filename), fixture.bytes);
    });
  },
);

it("bounds unindexed admission state across distinct plugin roots while preserving a live sibling", async () => {
  await withOpenClawTestState({ label: "native-admission-changed-roots" }, async (state) => {
    await using resources = captureResources();
    const cache = resources.cache();
    const siblingFixture = createFixture(state.path("sibling"), false);
    const sibling = resources.capture(cache, siblingFixture.admission);

    let lastFilename = "";
    for (let release = 1; release <= 4; release += 1) {
      const next = createFixture(state.path(`release-${release}`), false);
      const generation = resources.capture(cache, next.admission);
      await generation.disposeAsync();
      lastFilename = next.filename;
    }
    await settlePluginNativeAdmissions(cache);

    const whileLive = nativeAdmissionStateFor(cache);
    expectBytes(sibling.resolve(siblingFixture.filename), siblingFixture.bytes);
    expect(whileLive.receipts.size).toBe(2);
    expect(whileLive.files.size).toBe(2);
    expect(whileLive.namespaces.size).toBe(2);
    expect(whileLive.roots.size).toBe(2);
    expect(whileLive.pins.size).toBe(4);

    await sibling.disposeAsync();
    await settlePluginNativeAdmissions(cache);

    const afterDispose = nativeAdmissionStateFor(cache);
    expect(afterDispose.receipts.size).toBe(1);
    expect([...afterDispose.files.keys()]).toEqual([lastFilename]);
    expect(afterDispose.namespaces.size).toBe(1);
    expect(afterDispose.roots.size).toBe(1);
    expect(afterDispose.pins.size).toBe(2);
  });
});

it.each(["async", "sync"])(
  "waits for a detached native directory when invalidation races %s eviction",
  async (kind) => {
    await withOpenClawTestState({ label: "native-eviction-in-flight" }, async (state) => {
      await using resources = captureResources();
      const cache = resources.cache();
      const previous = resources.capture(
        cache,
        createFixture(state.path("first"), false).admission,
      );
      const view = nativeAdmissionStateFor(cache);
      const [root] = view.roots;
      if (!root) {
        throw new Error("Expected a live native capture");
      }
      await resources
        .capture(cache, createFixture(state.path("second"), false).admission)
        .disposeAsync();

      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const dispose = root.disposeAsync.bind(root);
      root.disposeAsync = async () => {
        started.resolve();
        await resume.promise;
        await dispose();
      };

      if (kind === "sync") {
        root.dispose = (track) => {
          const pending = root.disposeAsync();
          track?.(pending);
        };
      }
      const releasing = kind === "sync" ? previous.dispose() : previous.disposeAsync();
      await started.promise;
      const viewSettled = vi.fn();
      const settlingView = settlePluginNativeAdmissionState(view).then(viewSettled);
      await setImmediate();
      invalidatePluginCacheMetadata(cache);
      const settled = vi.fn();
      const retired = vi.fn();
      const settlement = settlePluginNativeAdmissions(cache).then(settled);
      const retirement = retirePluginCache(cache).then(retired);
      try {
        await setImmediate();
        expect(fs.existsSync(root.directory)).toBe(true);
        expect(viewSettled).not.toHaveBeenCalled();
        expect(settled).not.toHaveBeenCalled();
        expect(retired).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        await Promise.all([releasing, settlingView, settlement, retirement]);
      }
      expect(fs.existsSync(root.directory)).toBe(false);
      expect(view.retiring.size).toBe(0);
    });
  },
);

it("settles detached directories in an invalidated view without waiting for a live reader", async () => {
  await withOpenClawTestState({ label: "native-held-retirement" }, async (state) => {
    await using resources = captureResources();
    const cache = resources.cache();
    const first = resources.capture(cache, createFixture(state.path("first"), false).admission);
    const view = nativeAdmissionStateFor(cache);
    const old = [...view.roots][0]!;
    await resources
      .capture(cache, createFixture(state.path("second"), false).admission)
      .disposeAsync();
    const fixture = createFixture(state.path("live"), false);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const dispose = old.disposeAsync.bind(old);
    old.disposeAsync = async () => {
      started.resolve();
      await resume.promise;
      await dispose();
    };
    const release = first.disposeAsync();
    await started.promise;
    const live = resources.capture(cache, fixture.admission);
    const borrower = resources.cache();
    inheritPluginNativeAdmissions(cache, borrower);
    const released = vi.fn();
    const close = retirePluginCache(borrower).then(released);
    try {
      await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
      expect(view.borrowers.size).toBe(1);
      expect(fs.existsSync(old.directory)).toBe(true);
    } catch (error) {
      resume.resolve();
      await Promise.all([release, close]);
      throw error;
    }
    invalidatePluginCacheMetadata(cache);
    const settled = vi.fn();
    const settlement = settlePluginNativeAdmissions(cache).then(settled);
    try {
      await setImmediate();
      expect(cache.sourceAdmissions?.held.has(view)).toBe(true);
      expect(view.retiring.size).toBe(1);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      await Promise.all([release, settlement]);
    }
    expect(fs.existsSync(old.directory)).toBe(false);
    expectBytes(live.resolve(fixture.entry), fs.readFileSync(fixture.entry));
  });
});

it("unregisters the last preparation client when native eviction rejects", async () => {
  await withOpenClawTestState({ label: "native-eviction-error" }, async (state) => {
    await using resources = captureResources();
    const cache = resources.cache();
    await resources
      .capture(cache, createFixture(state.path("first"), false).admission)
      .disposeAsync();
    const old = [...nativeAdmissionStateFor(cache).roots][0]!;
    const fixture = createFixture(state.path("second"), false);
    await withPluginCache(cache, async () => {
      const owner = preparationOwnerFor(
        captureRetainedNativeWorkerSource({ runtimeGeneration: undefined }),
      );
      let shared: typeof owner.pool;
      const failure = new Error("native eviction failed");
      await expect(
        withPluginGenerationSourceCustody(async () => {
          const { artifact } = await preparePluginGenerationArtifact({
            ...fixture.admission,
            source: fixture.entry,
          });
          expectBytes(artifact.resolve(fixture.filename), fs.readFileSync(fixture.filename));
          shared = owner.pool!;
          expect(shared.clients.size).toBe(2);
          const dispose = old.disposeAsync.bind(old);
          old.disposeAsync = async () => {
            await dispose();
            throw failure;
          };
          await artifact.disposeAsync();
          expect(shared.clients.size).toBe(1);
        }),
      ).rejects.toMatchObject({ errors: [failure] });
      expect(shared?.clients.size).toBe(0);
      expect(shared?.retired).toBe(true);
      expect(owner.clients.size).toBe(0);
      expect(owner.pool).toBeUndefined();
    });
  });
});

it("prepares another plugin while a detached native directory is retiring", async () => {
  await withOpenClawTestState({ label: "native-preparation-in-flight" }, async (state) => {
    await using resources = captureResources();
    const cache = resources.cache();
    const previous = resources.capture(cache, createFixture(state.path("first"), false).admission);
    const view = nativeAdmissionStateFor(cache);
    const [root] = view.roots;
    if (!root) {
      throw new Error("Expected a live native capture");
    }
    await resources
      .capture(cache, createFixture(state.path("second"), false).admission)
      .disposeAsync();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const dispose = root.disposeAsync.bind(root);
    root.disposeAsync = async () => {
      started.resolve();
      await resume.promise;
      await dispose();
    };
    const releasing = previous.disposeAsync();
    await started.promise;
    const next = createFixture(state.path("independent"), false);
    const preparation = withPluginCache(cache, () =>
      withPluginGenerationSourceCustody(async () => {
        const { artifact } = await preparePluginGenerationArtifact({
          ...next.admission,
          source: next.entry,
          standalone: true,
        });
        resources.keep(artifact);
        expectBytes(artifact.resolve(next.entry), fs.readFileSync(next.entry));
      }),
    );
    const timeout = AbortSignal.timeout(10_000);
    const stalled = new Promise<never>((_, reject) => {
      timeout.addEventListener(
        "abort",
        () => reject(new Error("Independent plugin waited for native cleanup")),
        { once: true },
      );
    });
    try {
      await Promise.race([preparation, stalled]);
      expect(fs.existsSync(root.directory)).toBe(true);
    } finally {
      resume.resolve();
      await Promise.all([releasing, preparation]);
    }
  });
}, 30_000);

it("evicts edited dependency captures while a sibling still reads the original", async () => {
  await withOpenClawTestState({ label: "native-shared-dependency" }, async (state) => {
    await using resources = captureResources();
    const cache = resources.cache();
    const dependency = createFixture(state.path("shared"), false);
    const capture = (name: string) => {
      const { admission } = createFixture(state.path(name), false);
      return resources.keep(
        withPluginCache(cache, () =>
          capturePluginGenerationArtifact(admission, undefined, (run) => run()),
        ),
      );
    };
    const sibling = capture("sibling");
    const original = sibling.captureResolvedModule(dependency.filename)!;
    const view = nativeAdmissionStateFor(cache);
    for (const version of ["second", "third"]) {
      fs.writeFileSync(dependency.filename, version);
      const edited = capture(version);
      expect(readText(edited.captureResolvedModule(dependency.filename)!)).toBe(version);
      await edited.disposeAsync();
      await capture("unrelated").disposeAsync();
      expectBytes(original, dependency.bytes);
      expect(view.roots.size).toBe(3);
      expect(view.pins.size).toBe(6);
    }
  });
});

it("retires invalidated admission views once their live consumers and borrowers release", async () => {
  await withOpenClawTestState({ label: "native-admission-invalidated-views" }, async (state) => {
    await using resources = captureResources();
    const cache = resources.cache();
    const peerCache = resources.cache();
    const first = createFixture(state.path("first"), false);
    const firstArtifact = resources.capture(cache, first.root);
    const firstView = nativeAdmissionStateFor(cache);

    invalidatePluginCacheMetadata(cache);
    expect(firstView.borrowers.size).toBe(1);
    expect(firstView.roots.size).toBe(1);
    expectBytes(firstArtifact.resolve(first.filename), first.bytes);

    await firstArtifact.disposeAsync();
    await settlePluginNativeAdmissions(cache);
    expect(firstView.borrowers.size).toBe(0);
    expect(firstView.receipts.size).toBe(0);
    expect(firstView.files.size).toBe(0);
    expect(firstView.namespaces.size).toBe(0);
    expect(firstView.roots.size).toBe(0);
    expect(firstView.pins.size).toBe(0);

    const second = createFixture(state.path("second"), false);
    const secondArtifact = resources.capture(cache, second.root);
    const sharedView = nativeAdmissionStateFor(cache);
    inheritPluginNativeAdmissions(cache, peerCache);
    invalidatePluginCacheMetadata(cache);
    await secondArtifact.disposeAsync();
    await settlePluginNativeAdmissions(cache);
    expect(sharedView.borrowers.size).toBe(1);
    expect(sharedView.roots.size).toBe(1);

    await retirePluginCache(peerCache);
    expect(sharedView.borrowers.size).toBe(0);
    expect(sharedView.receipts.size).toBe(0);
    expect(sharedView.namespaces.size).toBe(0);
    expect(sharedView.roots.size).toBe(0);
    expect(sharedView.pins.size).toBe(0);
  });
});

it("releases a borrowed view even when an earlier inspection fails to retire", async () => {
  const retiring = createPluginCache();
  await using inventory = createPluginCache();
  const first = withArtifactPreservingStateReads(() => nativeAdmissionStateFor(retiring));
  const failure = new Error("inspection disposal failed");
  first.inspectionNativeEsm = {
    workspaces: new Set(),
    sources: new Map(),
    dispose: () => Promise.reject(failure),
  };
  inheritPluginNativeAdmissions(inventory, retiring);
  const shared = nativeAdmissionStateFor(inventory);

  await expect(retirePluginCache(retiring)).rejects.toBe(failure);
  expect(shared.borrowers.size).toBe(1);
  invalidatePluginCacheMetadata(inventory);
  await settlePluginNativeAdmissions(inventory);
  expect(shared.borrowers.size).toBe(0);
});

it.each(["dispose", "disposeAsync"] as const)(
  "retires the invalidated view when eviction fails during %s",
  async (release) => {
    await withOpenClawTestState({ label: "native-admission-eviction" }, async (state) => {
      await using resources = captureResources();
      const cache = resources.cache();
      const old = createFixture(state.path("old"), false);
      const dependency = createFixture(state.path("dependency"), false);
      const previous = resources.keep(
        withPluginCache(cache, () =>
          capturePluginGenerationArtifact(old.admission, undefined, (run) => run()),
        ),
      );
      expectBytes(previous.captureResolvedModule(dependency.filename)!, dependency.bytes);
      await previous.disposeAsync();
      const view = nativeAdmissionStateFor(cache);
      const [root, sibling] = [...view.roots];
      if (!root || !sibling) {
        throw new Error("Expected native captures for both packages");
      }
      expect(fs.existsSync(sibling.directory)).toBe(true);
      const current = resources.capture(
        cache,
        createFixture(state.path("current"), false).admission,
      );
      invalidatePluginCacheMetadata(cache);

      const failure = new Error("eviction failed");
      const dispose = root.dispose.bind(root);
      root.dispose = () => {
        dispose();
        throw failure;
      };
      root.disposeAsync = async () => root.dispose();

      await expect(async () => current[release]()).rejects.toBe(failure);
      expect(fs.existsSync(sibling.directory)).toBe(false);
      await settlePluginNativeAdmissions(cache);
      expect(view.borrowers.size).toBe(0);
      expect(view.roots.size).toBe(0);
      expect(view.pins.size).toBe(0);
    });
  },
);
