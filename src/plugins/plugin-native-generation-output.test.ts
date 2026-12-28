import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import {
  capturePluginSourceSnapshot,
  createPluginGenerationArtifact,
} from "./plugin-generation-capture.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import {
  nativeAdmissionStateFor,
  preparePluginNativeAdmissions,
  settlePluginNativeAdmissions,
} from "./plugin-native-admission-state.js";
import { createPluginNativeAdmission } from "./plugin-native-admission.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import { SourceAdmissionReceiptSchema } from "./plugin-source-admission.types.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { retainPluginSourceCaptureInstance } from "./plugin-source-capture-directory.js";

function denyCanonicalCaptureParent(configured: string) {
  const original = fs.realpathSync.native;
  return vi.spyOn(fs.realpathSync, "native").mockImplementation((...args) => {
    if (args[0] === configured) {
      throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    }
    return Reflect.apply(original, fs.realpathSync, args);
  });
}

it.each([
  "verified",
  "verified parent with denied path",
  "selective sibling",
  "older receipt",
  "older receipt with denied path",
  "replaced directory",
  "replaced token",
  "redirected parent",
  "redirected parent with denied path",
  "unknown parent with denied path",
  "mismatched binding",
  "unreadable token",
  "declared source",
])("checks a prior redirected generation during cold admission: %s", async (mode) => {
  await withOpenClawTestState({ label: "redirected-ordinary-generations" }, async (fixture) => {
    let root = fixture.path("package");
    const vendor = path.join(root, "vendor-data");
    fs.mkdirSync(vendor, { recursive: true });
    fs.mkdirSync(path.join(fixture.stateDir, "tmp"), { recursive: true });
    fs.symlinkSync(vendor, path.join(fixture.stateDir, "tmp", "plugin-captures"), "junction");
    const notice = path.join(vendor, "notice.txt");
    fs.writeFileSync(notice, "operator-supplied companion");
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"native-fixture"}');
    fs.writeFileSync(path.join(root, "index.js"), "export default {};\n");
    const firstFile = path.join(root, "first.node");
    fs.writeFileSync(firstFile, "first synthetic native member");
    const { index } = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "fixture", rootDir: root }],
    });
    const record = index.plugins[0]!;
    const capture = async (
      source: string,
      declared?: string,
      capturePlacement: "state" | "temporary" = "state",
    ) => {
      await using resources = new AsyncDisposableStack();
      const instance = retainPluginSourceCaptureInstance(fixture.stateDir, capturePlacement);
      resources.defer(() => instance.releaseAsync());
      const directory = instance.createDirectory("probe-");
      const cache = createPluginCache();
      resources.use(cache);
      return await withPluginSourceCaptureStorage(
        { stateDir: fixture.stateDir, placement: capturePlacement },
        () =>
          withPluginCache(cache, async () => {
            preparePluginNativeAdmissions(index, cache);
            let acknowledged = false;
            const namespace = await withPluginSourceAdmissionPublisher(
              async (publication) => {
                record.sourceAdmissions = {
                  ...record.sourceAdmissions,
                  [publication.key]: SourceAdmissionReceiptSchema.parse(publication.receipt),
                };
                acknowledged = true;
                return true;
              },
              async () => {
                const admission = createPluginNativeAdmission(
                  root,
                  directory,
                  declared ? [declared] : undefined,
                  undefined,
                  instance.managedRoot,
                );
                const target = path.join(directory, path.basename(source));
                const bytes = fs.readFileSync(source);
                const digest = createHash("sha256").update(bytes).digest("hex");
                const materialized = admission.materialize(
                  source,
                  root,
                  target,
                  fs.statSync(source, { bigint: true }),
                )!;
                materialized.record({ contentHash: digest, sizeBytes: bytes.length });
                admission.finish({ sourceDigest: digest, signature: digest });
                await settlePluginNativeAdmissions(cache);
                const fact = nativeAdmissionStateFor(cache).namespaces.get(
                  materialized.fact.namespace,
                )!;
                expect(fact).toBeDefined();
                return fact;
              },
            );
            expect(acknowledged).toBe(true);
            return namespace;
          }),
      );
    };
    const first = await capture(firstFile);
    const previousGeneration = path.dirname(path.dirname(first.capturedRoot));
    expect(path.dirname(previousGeneration)).toBe(fs.realpathSync.native(vendor));
    const priorToken = path.join(previousGeneration, "owner.sqlite");
    expect(fs.lstatSync(priorToken).isFile()).toBe(true);
    const firstArtifact = Object.values(record.sourceAdmissions!)[0]!.nativeArtifacts[firstFile]!;
    expect(fs.readFileSync(firstArtifact.capturedPath, "utf8")).toBe(
      "first synthetic native member",
    );
    const nextFile = path.join(root, "second.node");
    fs.writeFileSync(nextFile, "second synthetic native member");
    const prior = Object.values(record.sourceAdmissions!)[0]!;
    const persisted = prior.nativeNamespaces[first.capturedRoot]!;
    expect(persisted.redirectedGeneration?.root).toBe(previousGeneration);
    if (mode === "selective sibling") {
      const selected = path.join(root, "setup.js");
      fs.writeFileSync(selected, "export const setup = true;\n");
      const original = fs.lstatSync;
      const blocked = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
        if (args[0] === priorToken) {
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }
        return Reflect.apply(original, fs, args);
      });
      try {
        await using resources = new AsyncDisposableStack();
        const cache = resources.use(createPluginCache());
        const artifact = withPluginSourceCaptureStorage(
          { stateDir: fixture.stateDir, placement: "state" },
          () =>
            withPluginCache(cache, () => {
              preparePluginNativeAdmissions(index, cache);
              return createPluginGenerationArtifact(root, selected);
            }),
        );
        resources.defer(() => artifact.disposeAsync());
        expect(fs.readFileSync(artifact.resolve(selected), "utf8")).toContain("export const setup");
        expect(blocked.mock.calls.some(([file]) => file === priorToken)).toBe(false);
      } finally {
        blocked.mockRestore();
      }
      return;
    }
    using observations = new DisposableStack();
    let declared: string | undefined;
    const deniedParent = mode.endsWith("with denied path");
    const configured = path.join(fixture.stateDir, "tmp", "plugin-captures");
    if (deniedParent) {
      const lookup = denyCanonicalCaptureParent(configured);
      observations.defer(() => lookup.mockRestore());
    }
    switch (mode) {
      case "older receipt":
      case "older receipt with denied path":
        delete persisted.redirectedGeneration;
        break;
      case "replaced directory": {
        const saved = fixture.path("prior-generation");
        fs.renameSync(previousGeneration, saved);
        fs.cpSync(saved, previousGeneration, { recursive: true });
        break;
      }
      case "replaced token":
        fs.renameSync(priorToken, fixture.path("prior-token"));
        fs.copyFileSync(fixture.path("prior-token"), priorToken);
        break;
      case "redirected parent":
      case "redirected parent with denied path": {
        const other = fixture.path("another-capture-volume");
        fs.mkdirSync(other);
        fs.unlinkSync(configured);
        fs.symlinkSync(other, configured, "junction");
        break;
      }
      case "unknown parent with denied path": {
        const original = fs.statSync;
        const observe = vi.spyOn(fs, "statSync").mockImplementation((...args) => {
          if (args[0] === configured) {
            throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
          }
          return Reflect.apply(original, fs, args);
        });
        observations.defer(() => observe.mockRestore());
        break;
      }
      case "mismatched binding":
        persisted.redirectedGeneration!.root = vendor;
        break;
      case "unreadable token": {
        const original = fs.lstatSync;
        const observe = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
          if (args[0] === priorToken) {
            throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
          }
          return Reflect.apply(original, fs, args);
        });
        observations.defer(() => observe.mockRestore());
        break;
      }
      case "declared source":
        declared = firstArtifact.capturedPath;
        break;
    }
    const nextCapture = capture(nextFile, declared, deniedParent ? "temporary" : "state");
    if (mode !== "verified" && mode !== "verified parent with denied path") {
      await expect(nextCapture).rejects.toThrow(
        mode === "unknown parent with denied path"
          ? "could not compare the configured capture storage"
          : "Reinstall the plugin from a clean source directory",
      );
      expect(fs.readFileSync(notice, "utf8")).toBe("operator-supplied companion");
      expect(fs.readFileSync(firstArtifact.capturedPath, "utf8")).toBe(
        "first synthetic native member",
      );
      if (mode !== "older receipt") {
        return;
      }
      const oldRoot = root;
      root = fixture.path("clean-package");
      fs.mkdirSync(path.join(root, "vendor-data"), { recursive: true });
      for (const file of ["index.js", "package.json", "second.node", "vendor-data/notice.txt"]) {
        fs.copyFileSync(path.join(oldRoot, file), path.join(root, file));
      }
      record.rootDir = root;
      record.source = path.join(root, "index.js");
      delete record.sourceAdmissions;
      const relocated = await capture(path.join(root, "second.node"));
      expect(
        Object.values(relocated.members).some(
          (member) => member.source === path.join(root, "vendor-data", "notice.txt"),
        ),
      ).toBe(true);
      expect(fs.readFileSync(firstArtifact.capturedPath, "utf8")).toBe(
        "first synthetic native member",
      );
      return;
    }
    const next = await nextCapture;
    expect(path.dirname(path.dirname(next.capturedRoot))).not.toBe(previousGeneration);
    const tokenMember = Object.values(next.members).some((m) => m.source === priorToken);
    const priorMember = Object.values(next.members).some(
      (m) => m.source === firstArtifact.capturedPath,
    );
    const neighbor = Object.entries(next.members).find(
      ([, m]) => m.source === fs.realpathSync.native(notice),
    );
    expect(fs.readFileSync(notice, "utf8")).toBe("operator-supplied companion");
    expect(neighbor).toBeDefined();
    expect(fs.readFileSync(path.join(next.capturedRoot, "content", neighbor![0]), "utf8")).toBe(
      "operator-supplied companion",
    );
    expect(tokenMember).toBe(false);
    expect(priorMember).toBe(false);
    if (deniedParent) {
      expect(fs.readFileSync(firstArtifact.capturedPath, "utf8")).toBe(
        "first synthetic native member",
      );
      return;
    }
    const thirdFile = path.join(root, "third.node");
    fs.writeFileSync(thirdFile, "third synthetic native member");
    const third = await capture(thirdFile);
    const receiptKey = root + "\0";
    const thirdReceipt = record.sourceAdmissions![receiptKey]!;
    expect(Object.keys(thirdReceipt.nativeNamespaces)).toEqual([third.capturedRoot]);
    expect(Object.keys(thirdReceipt.nativeArtifacts)).toEqual([thirdFile]);
    expect(thirdReceipt.priorGenerationOutputs).toEqual({
      [first.capturedRoot]: first.redirectedGeneration,
      [next.capturedRoot]: next.redirectedGeneration,
    });
    const members = Object.values(third.members).map((member) => member.source);
    for (const generation of [previousGeneration, next.redirectedGeneration!.root]) {
      expect(members.some((file) => file.startsWith(generation + path.sep))).toBe(false);
    }
    expect(members).toContain(fs.realpathSync.native(notice));
    expect(fs.readFileSync(firstArtifact.capturedPath, "utf8")).toBe(
      "first synthetic native member",
    );
    fs.renameSync(previousGeneration, fixture.path("retired-generation"));
    const fourthFile = path.join(root, "fourth.node");
    fs.writeFileSync(fourthFile, "fourth synthetic native member");
    await capture(fourthFile);
    expect(
      Object.keys(record.sourceAdmissions![receiptKey]!.priorGenerationOutputs!).toSorted(),
    ).toEqual([next.capturedRoot, third.capturedRoot].toSorted());
  });
});

it.each([
  ["source", "state", "full"],
  ["source", "temporary", "full"],
  ["native", "temporary", "full"],
  ["source", "temporary", "direct"],
  ["source", "temporary", "native dependency"],
  ["source", "temporary", "sibling"],
] as const)(
  "handles unpublished %s capture from a %s %s walk",
  async (kind, placement, selection) => {
    await withOpenClawTestState({ label: "unpublished-generation" }, async (fixture) => {
      await using resources = new AsyncDisposableStack();
      const root = fixture.path("package");
      const dependency =
        selection === "native dependency" ? fixture.path("external-dependency") : undefined;
      const vendor = path.join(dependency ?? root, "vendor-data");
      fs.mkdirSync(vendor, { recursive: true });
      const earlierState = fixture.path("earlier-state");
      for (const stateDir of [earlierState, fixture.stateDir]) {
        fs.mkdirSync(path.join(stateDir, "tmp"), { recursive: true });
        fs.symlinkSync(vendor, path.join(stateDir, "tmp", "plugin-captures"), "junction");
      }
      const selected = path.join(root, "index.js");
      if (dependency) {
        fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
        fs.symlinkSync(dependency, path.join(root, "node_modules", "fixture-dep"), "junction");
        fs.writeFileSync(
          path.join(dependency, "package.json"),
          '{"name":"fixture-dep","version":"1.0.0","main":"index.js"}',
        );
        fs.writeFileSync(path.join(dependency, "index.js"), "export default {};\n");
      }
      fs.writeFileSync(selected, "export const plugin = true;\n");
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "fixture-plugin",
          ...(dependency ? { dependencies: { "fixture-dep": "1.0.0" } } : {}),
        }),
      );
      const notice = path.join(vendor, "notice.txt");
      fs.writeFileSync(notice, "operator companion");
      const earlier = retainPluginSourceCaptureInstance(earlierState, "state");
      resources.defer(() => earlier.releaseAsync());
      const output =
        kind === "source"
          ? earlier.createDirectory("partial-")
          : earlier.createNativeDirectory().directory;
      const token = path.join(earlier.managedRoot!, "owner.sqlite");
      const member = path.join(output, "previous.js");
      fs.writeFileSync(member, "export const old = true;\n");
      expect(fs.lstatSync(token).isFile()).toBe(true);
      const cache = resources.use(createPluginCache());
      const read = () => {
        const artifact = withPluginSourceCaptureStorage(
          { stateDir: fixture.stateDir, placement },
          () =>
            withPluginCache(cache, () =>
              selection === "full"
                ? capturePluginSourceSnapshot(root)
                : createPluginGenerationArtifact(root, selection === "direct" ? member : selected),
            ),
        );
        resources.defer(() => artifact.disposeAsync());
        return artifact;
      };
      if (dependency) {
        const addon = path.join(root, "addon.node");
        const target = fixture.path("native-capture");
        fs.mkdirSync(target);
        fs.writeFileSync(addon, "synthetic native source");
        expect(() =>
          withPluginSourceCaptureStorage({ stateDir: fixture.stateDir, placement }, () =>
            withPluginCache(cache, () =>
              createPluginNativeAdmission(root, target).materialize(
                addon,
                root,
                path.join(target, "addon.node"),
                fs.statSync(addon, { bigint: true }),
              ),
            ),
          ),
        ).toThrow("Reinstall the plugin from a clean source directory");
      } else if (selection === "sibling") {
        const original = fs.realpathSync.native;
        const observe = vi
          .spyOn(fs.realpathSync, "native")
          .mockImplementation((...args) => Reflect.apply(original, fs.realpathSync, args));
        try {
          const artifact = read();
          expect(fs.readFileSync(artifact.resolve(selected), "utf8")).toContain(
            "export const plugin",
          );
          expect(
            observe.mock.calls.some(
              ([file]) => file === path.join(fixture.stateDir, "tmp", "plugin-captures"),
            ),
          ).toBe(false);
        } finally {
          observe.mockRestore();
        }
      } else {
        expect(read).toThrow("Reinstall the plugin from a clean source directory");
      }
      expect(fs.readFileSync(notice, "utf8")).toBe("operator companion");
      expect(fs.readFileSync(member, "utf8")).toContain("export const old");
      expect(fs.lstatSync(token).isFile()).toBe(true);
    });
  },
);

it("checks cold source and native walks between token acquisition and payload creation", async () => {
  await withOpenClawTestState({ label: "capture-before-payload" }, async (fixture) => {
    await using resources = new AsyncDisposableStack();
    const root = fixture.path("package");
    const vendor = path.join(root, "data");
    const earlierState = fixture.path("earlier-state");
    fs.mkdirSync(vendor, { recursive: true });
    for (const stateDir of [fixture.stateDir, earlierState]) {
      fs.mkdirSync(path.join(stateDir, "tmp"), { recursive: true });
      fs.symlinkSync(vendor, path.join(stateDir, "tmp", "plugin-captures"), "junction");
    }
    const index = path.join(root, "index.js");
    const addon = path.join(root, "addon.node");
    const notice = path.join(vendor, "notice.txt");
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"fixture-plugin"}');
    fs.writeFileSync(index, "export default {};\n");
    fs.writeFileSync(addon, "synthetic native member");
    fs.writeFileSync(notice, "operator companion");
    const target = fixture.path("materialized");
    fs.mkdirSync(target);
    const earlier = retainPluginSourceCaptureInstance(earlierState, "state");
    resources.defer(() => earlier.releaseAsync());
    const physical = fs.realpathSync.native(vendor);
    let observed = false;
    let observationFailure: Error | undefined;
    const original = fs.mkdirSync;
    const observe = vi.spyOn(fs, "mkdirSync").mockImplementation((...args) => {
      const [payload] = args;
      if (
        typeof payload === "string" &&
        path.dirname(path.dirname(payload)) === physical &&
        path.basename(payload) === "captures" &&
        !observed
      ) {
        observed = true;
        try {
          const generation = path.dirname(payload);
          const token = path.join(generation, "owner.sqlite");
          expect(fs.lstatSync(token).isFile()).toBe(true);
          expect(fs.existsSync(payload)).toBe(false);
          expect(fs.existsSync(path.join(generation, "native"))).toBe(false);
          const cold = <T>(read: () => T) =>
            withPluginSourceCaptureStorage(
              { stateDir: fixture.stateDir, placement: "temporary" },
              () => withPluginCache(resources.use(createPluginCache()), read),
            );
          const sibling = cold(() => createPluginGenerationArtifact(root, index));
          resources.defer(() => sibling.disposeAsync());
          expect(fs.readFileSync(sibling.resolve(index), "utf8")).toContain("export default");
          const recovery = "Reinstall the plugin from a clean source directory";
          expect(() => cold(() => createPluginGenerationArtifact(root, token))).toThrow(recovery);
          expect(() => cold(() => capturePluginSourceSnapshot(root))).toThrow(recovery);
          const denied = denyCanonicalCaptureParent(
            path.join(fixture.stateDir, "tmp", "plugin-captures"),
          );
          try {
            expect(() => cold(() => capturePluginSourceSnapshot(root))).toThrow(recovery);
          } finally {
            denied.mockRestore();
          }
          expect(() =>
            cold(() =>
              createPluginNativeAdmission(root, target).materialize(
                addon,
                root,
                path.join(target, "addon.node"),
                fs.statSync(addon, { bigint: true }),
              ),
            ),
          ).toThrow(recovery);
          expect(fs.readFileSync(notice, "utf8")).toBe("operator companion");
          expect(fs.lstatSync(token).isFile()).toBe(true);
        } catch (error) {
          observationFailure =
            error instanceof Error
              ? error
              : new Error("Capture observation failed", { cause: error });
        }
      }
      return Reflect.apply(original, fs, args);
    });
    try {
      earlier.createDirectory("first-");
    } finally {
      observe.mockRestore();
    }
    if (observationFailure) {
      throw observationFailure;
    }
    expect(observed).toBe(true);
  });
});

it.each([
  ["outside", "captures", "readable", true],
  ["outside", "captures", "missing", true],
  ["inside", undefined, "readable", true],
  ["outside", undefined, "denied path", true],
  ["outside", undefined, "denied path", false],
  ["outside", "native", "denied path", false],
  ["outside", "captures", "denied path", false],
  ["inside", "native", "denied path", false],
  ["outside", "native", "denied metadata", false],
  ["outside", "captures", "zero inode", false],
  ["inside", "native", "zero device", false],
] as const)(
  "checks operator data %s capture storage with %s payload, %s lookup and notice=%s",
  async (location, payload, lookupMode, hasNote) => {
    await withOpenClawTestState({ label: "operator-uuid-data" }, async (fixture) => {
      await using resources = new AsyncDisposableStack();
      const root = fixture.path("package");
      const parent = path.join(root, "data");
      const ordinary = path.join(parent, "37c7ca9f-1e39-4a14-ab73-9c354bc4fd4a");
      fs.mkdirSync(ordinary, { recursive: true });
      const configured = path.join(fixture.stateDir, "tmp", "plugin-captures");
      fs.mkdirSync(path.dirname(configured), { recursive: true });
      if (location === "inside") {
        fs.symlinkSync(parent, configured, "junction");
      } else if (lookupMode !== "missing") {
        fs.mkdirSync(configured);
      }
      const companion = payload && path.join(ordinary, payload, "companion.txt");
      if (companion) {
        fs.mkdirSync(path.dirname(companion));
        fs.writeFileSync(companion, "ordinary package payload");
      }
      const note = path.join(ordinary, "notice.txt");
      if (hasNote) {
        fs.writeFileSync(note, "durable companion");
      }
      fs.writeFileSync(path.join(root, "package.json"), '{"name":"fixture-plugin"}');
      fs.writeFileSync(path.join(root, "index.js"), "export default {};\n");
      const member = path.join(ordinary, "owner.sqlite");
      const database = new DatabaseSync(member);
      try {
        database.exec(
          "CREATE TABLE package_data (value TEXT); INSERT INTO package_data VALUES ('operator fixture data')",
        );
      } finally {
        database.close();
      }
      const bytes = fs.readFileSync(member);
      const denied =
        lookupMode === "readable" || lookupMode === "missing"
          ? undefined
          : denyCanonicalCaptureParent(configured);
      if (denied) {
        resources.defer(() => denied.mockRestore());
      }
      const unknownParent =
        lookupMode === "denied metadata" ||
        lookupMode === "zero inode" ||
        lookupMode === "zero device";
      if (unknownParent) {
        const original = fs.statSync;
        const lookup = vi.spyOn(fs, "statSync").mockImplementation((...args) => {
          if (args[0] === configured) {
            if (lookupMode === "denied metadata") {
              throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
            }
            const actual = Reflect.apply(original, fs, args);
            if (typeof actual?.ino === "bigint") {
              Object.defineProperty(actual, lookupMode === "zero inode" ? "ino" : "dev", {
                value: 0n,
              });
            }
            return actual;
          }
          return Reflect.apply(original, fs, args);
        });
        resources.defer(() => lookup.mockRestore());
      }
      const cache = resources.use(createPluginCache());
      const capture = () =>
        withPluginSourceCaptureStorage({ stateDir: fixture.stateDir, placement: "temporary" }, () =>
          withPluginCache(cache, () => capturePluginSourceSnapshot(root)),
        );
      if (unknownParent) {
        expect(capture).toThrow("could not compare the configured capture storage");
      } else if (location === "inside" && payload) {
        expect(capture).toThrow("Reinstall the plugin from a clean source directory");
      } else {
        const artifact = capture();
        resources.defer(() => artifact.disposeAsync());
        expect(fs.readFileSync(artifact.resolve(member))).toEqual(bytes);
        if (hasNote) {
          expect(fs.readFileSync(artifact.resolve(note), "utf8")).toBe("durable companion");
        }
        if (companion) {
          expect(fs.readFileSync(artifact.resolve(companion), "utf8")).toBe(
            "ordinary package payload",
          );
        }
      }
      expect(fs.readFileSync(member)).toEqual(bytes);
      if (companion) {
        expect(fs.readFileSync(companion, "utf8")).toBe("ordinary package payload");
      }
      if (denied) {
        expect(denied.mock.calls.some(([file]) => file === configured)).toBe(true);
      }
    });
  },
);
