import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createPluginCache,
  retainPluginCache,
  retirePluginCache,
  withPluginCache,
} from "./plugin-cache.js";
import { captureResources } from "./plugin-generation-capture.test-support.js";
import { createPluginGenerationNativeRoots } from "./plugin-generation-native-roots.js";
import { PluginInventoryRetiredError } from "./plugin-instance-error.js";
import {
  adoptPluginNativeAdmissions,
  nativeAdmissionStateFor,
} from "./plugin-native-admission-state.js";
import type { PluginSourceAdmissionPublication } from "./plugin-source-admission.types.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { createPluginNativeCaptureRoot } from "./plugin-source-capture-directory.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["fresh", "accepted"],
  ["reused", "accepted"],
  ["fresh", "declined"],
  ["reused", "declined"],
  ["fresh", "failed"],
  ["reused", "failed"],
] as const)(
  "holds %s native bytes until a %s publication settles after preparation closes",
  (mode, outcome) =>
    withOpenClawTestState({ label: "native-publication-custody" }, async (state) => {
      await using resources = captureResources();
      const cache = resources.cache();
      const storage = { stateDir: state.stateDir, placement: "temporary" as const };
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
      await withPluginCache(cache, () =>
        withPluginSourceCaptureStorage(storage, async () => {
          const admission = nativeAdmissionStateFor();
          const original = createPluginGenerationNativeRoots();
          const reference = original.allocate(
            createPluginNativeCaptureRoot(storage.stateDir, storage.placement),
          );
          const filename = path.join(reference.directory, "addon.node");
          fs.writeFileSync(filename, "native bytes");
          const publication: PluginSourceAdmissionPublication = {
            pluginId: "fixture",
            rootDir: state.path("installed"),
            key: "fixture",
            receipt: {
              signature: "fixture",
              sourceDigest: "a".repeat(64),
              nativeArtifacts: {},
              nativeNamespaces: {
                [reference.directory]: {
                  sourceDirectory: state.path("installed"),
                  capturedRoot: reference.directory,
                  managed: false,
                  members: {},
                },
              },
            },
          };
          if (mode === "reused") {
            adoptPluginNativeAdmissions(admission, {
              receipts: new Map(),
              publications: [],
              roots: [original.retain(reference.id)],
            });
            await original.close();
          }
          const preparing = mode === "fresh" ? original : createPluginGenerationNativeRoots();
          const gate = createDeferredCore<boolean>();
          adoptPluginNativeAdmissions(
            admission,
            {
              receipts: new Map([[publication.key, publication.receipt]]),
              roots: mode === "fresh" ? [original.retain(reference.id)] : [],
              publications: [publication],
            },
            () => gate.promise,
          );
          await preparing.close();
          let retired = false;
          const retiring = retirePluginCache(cache).then(() => {
            retired = true;
          });
          try {
            await Promise.resolve();
            expect(retired).toBe(false);
            expect(fs.readFileSync(filename, "utf8")).toBe("native bytes");
            if (outcome === "failed") {
              gate.reject(new Error("receipt write failed"));
            } else {
              gate.resolve(outcome === "accepted");
            }
          } finally {
            gate.resolve(false);
            await retiring;
          }
          expect(fs.existsSync(filename)).toBe(outcome === "accepted");
          expect(warning.mock.calls.length > 0).toBe(outcome === "failed");
        }),
      );
    }),
);

it("retires a capture shared by separately evaluated loaders after its last borrower closes", () =>
  withOpenClawTestState({ label: "native-admission-module-owners" }, async ({ stateDir }) => {
    const moduleUrl = new URL("./plugin-native-admission-state.ts", import.meta.url);
    type AdmissionModule = typeof import("./plugin-native-admission-state.js");
    const first = (await import(`${moduleUrl.href}?registration`)) as AdmissionModule;
    const second = (await import(`${moduleUrl.href}?tool-resolution`)) as AdmissionModule;
    expect(first.nativeAdmissionStateFor).not.toBe(second.nativeAdmissionStateFor);

    await using registration = createPluginCache();
    await using invocation = createPluginCache();
    await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, async () => {
      const admitted = first.nativeAdmissionStateFor(registration);
      const registryOwner = registration.sourceAdmissions;
      const root = admitted.createRoot();
      second.adoptPluginNativeAdmissions(admitted, {
        roots: [root],
        receipts: new Map(),
        publications: [],
      });
      const journal = path.join(path.dirname(path.dirname(root.directory)), "owner.sqlite-journal");
      first.retainNativePath(admitted, path.join(root.directory, "companion"));
      expect(fs.statSync(journal).isFile()).toBe(true);
      expect(second.nativeAdmissionStateFor(registration)).toBe(admitted);
      expect(registration.sourceAdmissions).toBe(registryOwner);

      second.inheritPluginNativeAdmissions(registration, invocation);
      expect(admitted.borrowers.size).toBe(2);
      const release = retainPluginCache(registration);
      const retiring = retirePluginCache(registration);
      try {
        expect(second.nativeAdmissionStateFor(registration)).toBe(admitted);
      } finally {
        release();
      }
      expect((await retiring).failures).toEqual([]);
      expect(admitted.borrowers.size).toBe(1);
      expect(admitted.pins.size).toBe(1);
      expect(admitted.roots.has(root)).toBe(true);
      expect(fs.statSync(journal).isFile()).toBe(true);

      expect(() => first.nativeAdmissionStateFor(registration)).toThrow(
        PluginInventoryRetiredError,
      );
      expect(second.nativeAdmissionStateFor(invocation)).toBe(admitted);
      const closing = createDeferredCore<void>();
      const finish = createDeferredCore<void>();
      admitted.inspectionNativeEsm = {
        workspaces: new Set(),
        sources: new Map(),
        async dispose() {
          closing.resolve();
          await finish.promise;
        },
      };
      await using newCaller = createPluginCache();
      const invocationClosed = retirePluginCache(invocation);
      try {
        await closing.promise;
        expect(() => first.inheritPluginNativeAdmissions(invocation, newCaller)).toThrow(
          PluginInventoryRetiredError,
        );
        expect(newCaller.sourceAdmissions).toBeUndefined();
      } finally {
        finish.resolve();
      }
      expect((await invocationClosed).failures).toEqual([]);
      expect(admitted.borrowers.size).toBe(0);
      expect(admitted.pins.size).toBe(0);
      expect(admitted.roots.size).toBe(0);
      await expect(fs.promises.lstat(journal)).rejects.toMatchObject({ code: "ENOENT" });
      expect(() => first.nativeAdmissionStateFor(invocation)).toThrow(PluginInventoryRetiredError);
    });
  }));
