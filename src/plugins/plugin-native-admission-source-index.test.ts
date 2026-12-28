import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "./plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import {
  nativeAdmissionStateFor,
  overlayPluginNativeAdmissions,
} from "./plugin-native-admission-state.js";
import { createPluginNativeAdmission } from "./plugin-native-admission.js";
import { pluginNativeNamespaceIsCurrent } from "./plugin-native-namespace.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { retainPluginSourceCaptureInstance } from "./plugin-source-capture-directory.js";

it.each(["inside", "outside"] as const)(
  "checks source beside a redirected ordinary capture directory %s the package",
  async (placement) => {
    await withOpenClawTestState({ label: "native-capture-placement" }, async (fixture) => {
      const root = fixture.path("plugin");
      const stateDir = path.join(root, ".state");
      fs.mkdirSync(path.join(stateDir, "tmp"), { recursive: true });
      const capture = fixture.path("capture");
      const sibling =
        placement === "inside" ? path.join(root, "vendor-data") : fixture.path("outside");
      fs.mkdirSync(capture);
      fs.mkdirSync(sibling);
      fs.symlinkSync(sibling, path.join(stateDir, "tmp", "plugin-captures"), "junction");
      await using captures = new AsyncDisposableStack();
      const source = retainPluginSourceCaptureInstance(stateDir, "state", "compact-generation");
      captures.defer(() => source.releaseAsync());
      source.createDirectory("p");
      const compact = source.managedRoot!;
      expect(path.dirname(compact)).toBe(fs.realpathSync.native(sibling));
      fs.writeFileSync(path.join(root, "package.json"), '{"name":"fixture-native-placement"}');
      const companion = path.join(sibling, "notice.txt");
      const addon = path.join(root, "addon.node");
      fs.writeFileSync(companion, "package notice");
      fs.writeFileSync(addon, "fixture native member");
      await using cache = createPluginCache();
      withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
        withPluginCache(cache, () => {
          const admission = createPluginNativeAdmission(
            root,
            capture,
            undefined,
            undefined,
            compact,
          );
          const isOutput = admission.outputFilter(root);
          const materialize = () =>
            admission.materialize(
              addon,
              root,
              path.join(capture, "addon.node"),
              fs.statSync(addon, { bigint: true }),
            );
          if (placement === "outside") {
            expect(materialize).toThrow("leaves its package");
            return;
          }
          materialize();
          const state = nativeAdmissionStateFor();
          const generation = [...state.roots][0]?.generationRoot;
          expect(generation).toBeDefined();
          expect(isOutput(generation!)).toBe(true);
          expect(isOutput(companion)).toBe(false);
          const prepared = admission.resolvePreparedSource(companion);
          expect(fs.readFileSync(prepared!.path, "utf8")).toBe("package notice");
          const namespace = [...state.namespaces.values()][0]!;
          expect(pluginNativeNamespaceIsCurrent(namespace, root, [compact, generation!])).toBe(
            true,
          );
          fs.writeFileSync(companion, "changed notice");
          expect(pluginNativeNamespaceIsCurrent(namespace, root, [compact, generation!])).toBe(
            false,
          );
        }),
      );
    });
  },
);

it("admits an external JS source without opening unrelated capture storage", async () => {
  await withOpenClawTestState({ label: "js-capture-placement" }, async (fixture) => {
    const root = fixture.path("plugin");
    const stateDir = fixture.path("unrelated-state");
    const capture = fixture.path("prepared");
    fs.mkdirSync(root);
    fs.mkdirSync(capture);
    const entry = path.join(root, "index.js");
    fs.writeFileSync(entry, "export default 1;");
    await using cache = createPluginCache();
    const reserved = path.join(stateDir, "tmp", "plugin-captures");
    const stat = vi.spyOn(fs, "lstatSync");
    try {
      withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
        withPluginCache(cache, () => {
          const admission = createPluginNativeAdmission(root, capture, [entry]);
          expect(admission.outputFilter(root)(entry)).toBe(false);
          expect(fs.readFileSync(entry, "utf8")).toBe("export default 1;");
        }),
      );
      expect(stat.mock.calls.map(([file]) => String(file))).not.toContain(reserved);
    } finally {
      stat.mockRestore();
    }
  });
});

it("bounds native source reads across capture misses and preserves canonical companion paths", async () => {
  await withOpenClawTestState({ label: "native-source-index" }, async (state) => {
    const root = state.path("plugin");
    const capture = state.path("capture");
    fs.mkdirSync(root);
    fs.mkdirSync(capture);
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"native-source-index"}');
    const native = path.join(root, "addon.so");
    const companion = path.join(root, "companion.txt");
    fs.writeFileSync(native, "native fixture");
    fs.writeFileSync(companion, "companion fixture");
    fs.symlinkSync(companion, path.join(root, "a-companion.txt"));
    const cache = createPluginCache();
    try {
      const admission = withPluginCache(cache, () => {
        const value = createPluginNativeAdmission(root, capture);
        value.materialize(
          native,
          root,
          path.join(capture, "addon.so"),
          fs.statSync(native, { bigint: true }),
        );
        return value;
      });
      const namespace = withPluginCache(
        cache,
        () => [...nativeAdmissionStateFor().namespaces.values()][0]!,
      );
      expect(admission.resolvePreparedSource(companion)?.path).toBe(
        path.join(namespace.capturedRoot, "content", "companion.txt"),
      );

      let sourceReads = 0;
      const members = Object.values(namespace.members);
      for (const member of members) {
        const source = member.source;
        Object.defineProperty(member, "source", {
          get() {
            sourceReads++;
            return source;
          },
        });
      }
      for (let index = 0; index < 3; index++) {
        expect(admission.resolvePreparedSource(state.path(`other-${index}.js`))).toBeUndefined();
      }
      expect(sourceReads).toBeLessThanOrEqual(members.length);
      expect(admission.resolvePreparedSource(companion)?.path).toBe(
        path.join(namespace.capturedRoot, "content", "companion.txt"),
      );
    } finally {
      await retirePluginCache(cache);
    }
  });
});

it("joins native receipts to exact roots in one pass per overlay", async () => {
  const cache = createPluginCache();
  try {
    const root = path.resolve("plugin");
    const { index } = createPluginMetadataSnapshotFixture({
      plugins: [
        { id: "one", rootDir: root },
        { id: "alias", rootDir: `${root}${path.sep}.` },
        { id: "other", rootDir: `${root}-extra` },
      ],
    });
    const overlay = () => overlayPluginNativeAdmissions(index, cache);
    expect(overlay()).toBe(index);
    const { receipts } = nativeAdmissionStateFor(cache);
    expect(overlay()).toBe(index);
    const receipt = {
      signature: "published",
      sourceDigest: "a".repeat(64),
      nativeArtifacts: {},
      nativeNamespaces: {},
    };
    const current = { ...receipt, signature: "current" };
    const pinned = `${root}\0first\0nested`;
    const empty = `${root}\0`;
    const record = index.plugins[0]!;
    record.sourceAdmissions = { [pinned]: receipt };
    receipts.set(`${root}-unknown\0suffix`, current);
    receipts.set(`${root}x`, current);
    const unmatched = overlay();
    expect(unmatched).not.toBe(index);
    expect(unmatched.plugins).not.toBe(index.plugins);
    expect(unmatched.plugins[0]).toBe(record);
    receipts.set(empty, receipt);
    receipts.set(pinned, current);
    const scans = vi.spyOn(receipts, Symbol.iterator);
    const [first, alias, other] = overlay().plugins;
    expect(scans).toHaveBeenCalledTimes(1);
    expect(Object.keys(first!.sourceAdmissions!)).toEqual([pinned, empty]);
    expect(Object.keys(alias!.sourceAdmissions!)).toEqual([empty, pinned]);
    expect(first!.sourceAdmissions![pinned]).toBe(current);
    expect(alias!.sourceAdmissions![empty]).toBe(receipt);
    expect(first!.sourceAdmissions).not.toBe(alias!.sourceAdmissions);
    expect(record.sourceAdmissions[pinned]).toBe(receipt);
    expect(other).toBe(index.plugins[2]);
    receipts.delete(pinned);
    expect(overlay().plugins[0]!.sourceAdmissions![pinned]).toBe(receipt);
    record.rootDir = `${root}-moved`;
    expect(overlay().plugins[0]).toBe(record);
  } finally {
    await retirePluginCache(cache);
  }
});

it("skips namespace sorting and containment scans for non-native misses while preserving longest-alias match", async () => {
  await withOpenClawTestState({ label: "native-namespace-scan" }, async (state) => {
    const root = state.path("plugin");
    const nested = path.join(root, "sub");
    const sibling = state.path("plugin-extra");
    const capture = state.path("capture");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.mkdirSync(capture, { recursive: true });
    const rootAddon = path.join(root, "root.so");
    const nestedAddon = path.join(nested, "nested.so");
    const nestedUnlisted = path.join(nested, "later.txt");
    const siblingFile = path.join(sibling, "plain.js");
    const unrelatedFile = state.path("other.js");
    for (const file of [rootAddon, nestedAddon, siblingFile, unrelatedFile]) {
      fs.writeFileSync(file, "fixture");
    }
    const cache = createPluginCache();
    try {
      const admission = withPluginCache(cache, () => {
        const value = createPluginNativeAdmission(root, capture);
        value.materialize(
          nestedAddon,
          nested,
          path.join(capture, "sub-nested.so"),
          fs.statSync(nestedAddon, { bigint: true }),
          nestedAddon,
        );
        value.materialize(
          rootAddon,
          root,
          path.join(capture, "root.so"),
          fs.statSync(rootAddon, { bigint: true }),
          rootAddon,
        );
        return value;
      });
      const namespaces = withPluginCache(cache, () => [
        ...nativeAdmissionStateFor().namespaces.values(),
      ]);
      const rootNs = namespaces.find((ns) => Object.keys(ns.members).includes("root.so"))!;
      const nestedNs = namespaces.find((ns) => Object.keys(ns.members).includes("nested.so"))!;
      expect(nestedNs).not.toBe(rootNs);

      const sortSpy = vi.spyOn(Array.prototype, "toSorted");
      const relSpy = vi.spyOn(path, "relative");
      try {
        expect(admission.resolvePreparedSource(unrelatedFile)).toBeUndefined();
        expect(sortSpy).not.toHaveBeenCalled();
        if (process.platform !== "win32") {
          expect(relSpy.mock.calls.length).toBeLessThanOrEqual(namespaces.length);
        }
        relSpy.mockClear();
        expect(
          admission.materialize(
            unrelatedFile,
            path.dirname(unrelatedFile),
            path.join(capture, "other.js"),
            fs.statSync(unrelatedFile, { bigint: true }),
            unrelatedFile,
          ),
        ).toBeUndefined();
        expect(relSpy).not.toHaveBeenCalled();
        expect(admission.resolvePreparedSource(siblingFile)).toBeUndefined();
        expect(admission.resolvePreparedSource(nestedUnlisted)?.path).toBe(
          path.join(nestedNs.capturedRoot, "content", "later.txt"),
        );
        expect(sortSpy).not.toHaveBeenCalled();
      } finally {
        sortSpy.mockRestore();
        relSpy.mockRestore();
      }
    } finally {
      await retirePluginCache(cache);
    }
  });
});
