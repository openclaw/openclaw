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
import { hashPluginSourceFile } from "./plugin-source-file.js";

it("shares native hashes with aliases before finish without scanning every file per result", async () => {
  await withOpenClawTestState({ label: "native-hash-aliases" }, async (state) => {
    const root = state.path("plugin");
    const capture = state.path("capture");
    fs.mkdirSync(root);
    fs.mkdirSync(capture);
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"hash-aliases"}');
    const names = Array.from({ length: 32 }, (_, i) => `${i}.bin`);
    for (const [index, name] of names.entries()) {
      fs.writeFileSync(path.join(root, name), Buffer.of(index));
    }
    const aliases = names.map((name) => `alias-${name}`);
    for (const alias of aliases) {
      fs.symlinkSync(path.join(root, "0.bin"), path.join(root, alias));
    }
    const cache = createPluginCache();
    try {
      withPluginCache(cache, () => {
        const admission = createPluginNativeAdmission(root, capture);
        const files = [...names, ...aliases].map((name) => {
          const source = path.join(root, name);
          return admission.materialize(
            source,
            root,
            path.join(capture, name),
            fs.statSync(source, { bigint: true }),
          )!;
        });
        const namespace = [...nativeAdmissionStateFor().namespaces.values()][0]!;
        const members = namespace.members;
        let scans = 0;
        let reads = 0;
        namespace.members = new Proxy(members, {
          get(target, key, receiver) {
            reads++;
            return Reflect.get(target, key, receiver);
          },
          ownKeys(target) {
            scans++;
            return Reflect.ownKeys(target);
          },
        });
        try {
          for (const file of files) {
            file.record(hashPluginSourceFile(file.path, file.boundary));
            if (file === files[0]) {
              for (const alias of aliases) {
                expect(members[alias]!.contentHash).toBe(file.fact.contentHash);
              }
              expect(members["1.bin"]!.contentHash).toBeUndefined();
            }
          }
          expect(new Set(files.map((file) => file.fact.contentHash)).size).toBe(names.length);
          expect(scans).toBeLessThanOrEqual(1);
          // Each name can appear under its canonical source and its captured inode.
          // Revisiting all resolved aliases for each result grows quadratically.
          expect(reads).toBeLessThanOrEqual(8 * files.length);
        } finally {
          namespace.members = members;
        }
      });
    } finally {
      await retirePluginCache(cache);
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
