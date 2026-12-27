import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  isCompactPluginSourceBuildPath,
  isLegacyPluginSourceCaptureName,
  mkdtempPluginCaptureSync,
  PLUGIN_SOURCE_BUILD_JSX_PATH,
  PLUGIN_SOURCE_CAPTURE_PREFIX,
  pluginSourceBuildDirectoryPrefix,
} from "./plugin-source-capture-path.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it("keeps the installed SDK image within the Windows launch limit under a nested temp namespace", () => {
  const operatorTemp = path.win32.join("C:\\", "x".repeat(52));
  const captureParent = path.win32.join(
    operatorTemp,
    "oc-vt-aBc123",
    "ocpc-" + "f".repeat(32) + "-dEf456",
    "captures",
    "p-gHi789",
  );
  const sdkImage = (prefix: string) =>
    path.win32.join(
      captureParent,
      prefix + "jKl012",
      "package-0",
      "node_modules",
      "@openclaw",
      "mxc-sandbox",
      "node_modules",
      "@microsoft",
      "mxc-sdk",
      "bin",
      "arm64",
      "wxc-exec.exe",
    );
  expect(sdkImage(pluginSourceBuildDirectoryPrefix(undefined, "win32"))).toHaveLength(260);
  expect(sdkImage(pluginSourceBuildDirectoryPrefix("module-preparation", "win32"))).toHaveLength(
    242,
  );
  expect(pluginSourceBuildDirectoryPrefix("module-preparation", "linux")).toBe(
    PLUGIN_SOURCE_CAPTURE_PREFIX,
  );
  const compact = path.win32.join(captureParent, "ocb-jKl012");
  expect(isCompactPluginSourceBuildPath(compact)).toBe(true);
  expect(isLegacyPluginSourceCaptureName(path.win32.basename(compact))).toBe(false);
  for (const sep of ["/", "\\"]) {
    const jsx = compact.replaceAll("\\", sep) + sep + "entry.tsx";
    expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test(jsx)).toBe(true);
    expect(isCompactPluginSourceBuildPath(jsx)).toBe(true);
    const unrelated = ["other", "p-gHi789", "ocb-jKl012", "entry.tsx"].join(sep);
    expect(PLUGIN_SOURCE_BUILD_JSX_PATH.test(unrelated)).toBe(false);
    expect(isCompactPluginSourceBuildPath(unrelated)).toBe(false);
  }
  expect(
    PLUGIN_SOURCE_BUILD_JSX_PATH.test(
      path.win32.join(captureParent, PLUGIN_SOURCE_CAPTURE_PREFIX + "old", "entry.jsx"),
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
