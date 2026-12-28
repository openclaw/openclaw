import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  compactPluginGenerationId,
  isCompactPluginSourceBuildPath,
  isLegacyPluginSourceCaptureName,
  mkdtempPluginCaptureSync,
  PLUGIN_SOURCE_BUILD_JSX_PATH,
  PLUGIN_SOURCE_CAPTURE_PREFIX,
  pluginSourceBuildDirectoryPrefix,
} from "./plugin-source-capture-path.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it("preserves the logical UUID and fits the installed SDK beneath the state owner", () => {
  const state = path.win32.join("C:\\", "s".repeat(94));
  const nestedTemp = path.win32.join("C:\\", "t".repeat(52), "oc-vt-aBc123");
  expect(state).toHaveLength(97);
  expect(nestedTemp).toHaveLength(68);
  const uuid = "c8106fcc-d152-474b-84a7-c7061c1e9611";
  const id = compactPluginGenerationId(uuid);
  expect(id).toHaveLength(25);
  let decoded = 0n;
  for (const digit of id) {
    decoded = decoded * 36n + BigInt(Number.parseInt(digit, 36));
  }
  expect(decoded.toString(16).padStart(32, "0")).toBe(uuid.replaceAll("-", ""));
  const suffix = [
    "node_modules",
    "@openclaw",
    "mxc-sandbox",
    "node_modules",
    "@microsoft",
    "mxc-sdk",
    "bin",
    "arm64",
    "wxc-exec.exe",
  ];
  const stateBefore = path.win32.join(
    state,
    "tmp",
    "plugin-captures",
    uuid,
    "captures",
    "plugin-preparation-gHi789",
    PLUGIN_SOURCE_CAPTURE_PREFIX + "jKl012",
    "package-0",
    ...suffix,
  );
  expect(stateBefore).toHaveLength(318);
  const temporaryQualification = path.win32.join(
    nestedTemp,
    "ocpc-" + "f".repeat(32) + "-dEf456",
    "captures",
    "p-gHi789",
    PLUGIN_SOURCE_CAPTURE_PREFIX + "jKl012",
    "package-0",
    ...suffix,
  );
  expect(temporaryQualification).toHaveLength(260);
  const preparation = path.win32.join(state, "tmp", "plugin-captures", id, "c", "pgHi789");
  const compact = path.win32.join(
    preparation,
    pluginSourceBuildDirectoryPrefix(preparation, "module-preparation", "win32") + "jKl012",
  );
  expect(path.win32.join(compact, "0", ...suffix)).toHaveLength(253);
  expect(pluginSourceBuildDirectoryPrefix(preparation, undefined, "win32")).toBe(
    PLUGIN_SOURCE_CAPTURE_PREFIX,
  );
  expect(pluginSourceBuildDirectoryPrefix(stateBefore, "module-preparation", "win32")).toBe(
    PLUGIN_SOURCE_CAPTURE_PREFIX,
  );
  expect(pluginSourceBuildDirectoryPrefix(preparation, "module-preparation", "linux")).toBe(
    PLUGIN_SOURCE_CAPTURE_PREFIX,
  );
  expect(isCompactPluginSourceBuildPath(compact)).toBe(true);
  expect(isLegacyPluginSourceCaptureName(path.win32.basename(compact))).toBe(false);
  for (const sep of ["/", "\\"]) {
    const jsx = compact.replaceAll("\\", sep) + sep + "entry.tsx";
    expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test(jsx)).toBe(true);
    expect(isCompactPluginSourceBuildPath(jsx)).toBe(true);
    const mixedCase = jsx.replace(
      ["tmp", "plugin-captures"].join(sep),
      ["TMP", "Plugin-Captures"].join(sep),
    );
    expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test(mixedCase)).toBe(true);
    expect(isCompactPluginSourceBuildPath(mixedCase)).toBe(true);
    const unrelated = ["other", "captures", "pgHi789", "bjKl012", "entry.tsx"].join(sep);
    expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test(unrelated)).toBe(false);
    expect(isCompactPluginSourceBuildPath(unrelated)).toBe(false);
  }
  expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test("/shared/OPENCLAW-PLUGIN-BUILD-input/entry.jsx")).toBe(
    false,
  );
  expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test("/shared/openclaw-plugin-build-input/entry.JSX")).toBe(
    false,
  );
  expect(
    PLUGIN_SOURCE_BUILD_JSX_PATH.test(
      path.win32.join(state, PLUGIN_SOURCE_CAPTURE_PREFIX + "old", "entry.jsx"),
    ),
  ).toBe(true);
});

it("allocates captures beneath roots deeper than the Windows directory limit", () => {
  let parent = temp.make("plugin-capture-depth-");
  while (parent.length < 240) {
    parent = path.join(parent, "rehearsal-root");
  }
  fs.mkdirSync(parent, { recursive: true });

  const capture = mkdtempPluginCaptureSync(path.join(parent, PLUGIN_SOURCE_CAPTURE_PREFIX));
  fs.writeFileSync(path.join(capture, "index.js"), "export {};\n");

  expect(path.dirname(capture)).toBe(parent);
  expect(capture.startsWith("\\\\?\\")).toBe(false);
  expect(fs.readFileSync(path.join(capture, "index.js"), "utf8")).toBe("export {};\n");
});
