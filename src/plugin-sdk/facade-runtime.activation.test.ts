import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as autoEnableDetection from "../config/plugin-auto-enable.detect.js";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../config/plugin-auto-enable.test-helpers.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { getActivePluginRegistry, resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import * as activationRuntime from "./facade-activation-check.runtime.js";
import {
  listImportedBundledPluginFacadeIds,
  loadActivatedBundledPluginPublicSurfaceModule,
  loadActivatedBundledPluginPublicSurfaceModuleSync,
  resetFacadeRuntimeStateForTest,
  testing,
} from "./facade-runtime.js";
import { writeFacadeFiles } from "./facade-runtime.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
it("prepares published source activation once before a runtime registry exists", () => {
  resetPluginRuntimeStateForTest();
  const manifestRegistry = makeRegistry([{ id: "fixture", channels: [], providers: [] }]);
  const source: OpenClawConfig = {
    plugins: {
      allow: ["fixture"],
      load: { paths: [manifestRegistry.plugins[0]!.rootDir] },
      entries: { fixture: { enabled: true } },
    },
  };
  const detect = vi.spyOn(autoEnableDetection, "detectPluginAutoEnableCandidatesWithRegistry");
  try {
    for (const enabled of [true, false, true]) {
      source.plugins!.entries!.fixture!.enabled = enabled;
      const runtime: OpenClawConfig = { ...structuredClone(source), gateway: { mode: "local" } };
      setRuntimeConfigSnapshot(runtime, source);
      setGatewayPluginMetadataSnapshot(
        createPluginMetadataSnapshot({ config: source, manifestRegistry }),
        { config: source, compatibleConfigs: [runtime], env: process.env },
      );
      expect(getActivePluginRegistry()).toBeNull();
      detect.mockClear();
      for (let index = 0; index < 4; index++) {
        expect(
          activationRuntime.resolveBundledPluginPublicSurfaceAccess({
            dirName: "fixture",
            artifactBasename: "api.js",
            location: null,
            sourceExtensionsRoot: "",
          }).allowed,
        ).toBe(enabled);
      }
      expect(detect).toHaveBeenCalledTimes(1);
    }
  } finally {
    detect.mockRestore();
    clearRuntimeConfigSnapshot();
    clearPluginMetadataLifecycleCaches();
    resetPluginRuntimeStateForTest();
  }
});

it.each(["sync", "async"])(
  "%s activation preserves policy errors, cached exports, and artifact failures",
  async (kind) => {
    const load =
      kind === "sync"
        ? loadActivatedBundledPluginPublicSurfaceModuleSync
        : loadActivatedBundledPluginPublicSurfaceModule;
    const manifest =
      kind === "sync"
        ? {
            id: "fixture",
            enabledByDefaultOnPlatforms: [` ${process.platform} `, "not-a-platform"],
          }
        : { id: " fixture ", enabledByDefault: true };
    const bundledRoot = path.resolve("dist-runtime", "extensions");
    fs.mkdirSync(bundledRoot, { recursive: true });
    const root = fs.realpathSync(tempDirs.make(".activation-", bundledRoot));
    for (const id of ["fixture", "broken", "other-platform"]) {
      writeFacadeFiles(path.join(root, id), {
        "package.json": { type: "commonjs" },
        "openclaw.plugin.json": {
          id,
          ...(id === "other-platform"
            ? { enabledByDefaultOnPlatforms: [process.platform === "darwin" ? "linux" : "darwin"] }
            : id === "broken"
              ? { enabledByDefault: true }
              : manifest),
        },
        "api.js":
          id === "fixture"
            ? 'exports.marker = "activated";\n'
            : `throw new Error(${JSON.stringify(id === "broken" ? "plugin load failure" : "wrong platform artifact evaluated")});\n`,
      });
    }
    resetFacadeRuntimeStateForTest();
    testing.setFacadeActivationCheckRuntimeForTest(activationRuntime);
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", root);
    const invoke = (dirName = "fixture") =>
      Promise.resolve().then(() => load({ dirName, artifactBasename: "api.js" }));
    try {
      setRuntimeConfigSnapshot({});
      await expect(invoke("missing-fixture")).rejects.toEqual(
        new Error(
          'Bundled plugin public surface access blocked for "missing-fixture" via missing-fixture/api.js: no bundled plugin manifest found for missing-fixture',
        ),
      );
      await expect(invoke("other-platform")).rejects.toThrow(
        /Bundled plugin public surface access blocked.*disabled by default/,
      );
      await expect(invoke("broken")).rejects.toThrow("plugin load failure");
      expect(listImportedBundledPluginFacadeIds()).toEqual([]);
      const loaded = await invoke();
      expect(loaded).toEqual({ marker: "activated" });
      expect(await invoke()).toBe(loaded);
      expect(listImportedBundledPluginFacadeIds()).toEqual(["fixture"]);

      setRuntimeConfigSnapshot({ plugins: { entries: { fixture: { enabled: false } } } });
      await expect(invoke()).rejects.toEqual(
        new Error(
          'Bundled plugin public surface access blocked for "fixture" via fixture/api.js: disabled in config',
        ),
      );
      setRuntimeConfigSnapshot({});
      expect(await invoke()).toBe(loaded);
    } finally {
      clearRuntimeConfigSnapshot();
      resetFacadeRuntimeStateForTest();
      vi.unstubAllEnvs();
    }
  },
);
