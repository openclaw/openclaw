import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { syncPluginVersions } from "../../scripts/sync-plugin-versions.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { shouldSkipIncompatiblePackagePluginApi } from "../plugins/discovery-availability.js";
import { PLUGIN_INSTALL_ERROR_CODE } from "../plugins/install-types.js";
import type { PluginDiagnostic } from "../plugins/manifest-types.js";
import { validateOpenClawPackageInstallCompatibility } from "../plugins/package-compat.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function readJson(relativePath: string) {
  return JSON.parse(fs.readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8"));
}

// The plugin worker needs the core foundryLocalInference runtime-process entry, which no published
// host has. There is no independent minHostVersion floor: release alignment of compat.pluginApi
// to the first host cut that contains the entry is the only gate, so it is asserted here.
it("admits the source host and release-gates hosts without the Foundry Local worker entry", () => {
  const original = readJson("extensions/foundry-local/package.json");
  const sourceHostVersion: string = readJson("package.json").version;
  expect(
    validateOpenClawPackageInstallCompatibility({
      currentHostVersion: sourceHostVersion,
      pluginId: "foundry-local",
      packageMetadata: original.openclaw,
    }),
  ).toBeNull();

  const root = tempDirs.make("foundry-local-release-compat-");
  const packageDir = path.join(root, "extensions/foundry-local");
  fs.mkdirSync(packageDir, { recursive: true });
  // Synthetic versions exercise release ordering, not a promised publication version.
  const releaseVersion = "9999.1.2";
  const olderHostVersion = "9999.1.1";
  const packagePath = path.join(packageDir, "package.json");
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "openclaw", version: releaseVersion }),
  );
  fs.writeFileSync(packagePath, JSON.stringify(original));
  expect(syncPluginVersions(root).updated).toContain("@openclaw/foundry-local");
  const aligned = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  expect(aligned.openclaw.compat.pluginApi).toBe(`>=${releaseVersion}`);
  // Release sync never moves minHostVersion, so any floor would keep admitting hosts without the entry.
  expect(aligned.openclaw.install?.minHostVersion).toBeUndefined();

  expect(
    validateOpenClawPackageInstallCompatibility({
      currentHostVersion: olderHostVersion,
      pluginId: "foundry-local",
      packageMetadata: aligned.openclaw,
    }),
  ).toMatchObject({ ok: false, code: PLUGIN_INSTALL_ERROR_CODE.INCOMPATIBLE_PLUGIN_API });
  expect(
    validateOpenClawPackageInstallCompatibility({
      currentHostVersion: releaseVersion,
      pluginId: "foundry-local",
      packageMetadata: aligned.openclaw,
    }),
  ).toBeNull();

  const diagnostics: PluginDiagnostic[] = [];
  expect(
    shouldSkipIncompatiblePackagePluginApi({
      origin: "global",
      packageManifest: aligned.openclaw,
      pluginId: "foundry-local",
      packageDir,
      env: { OPENCLAW_COMPATIBILITY_HOST_VERSION: olderHostVersion },
      diagnostics,
    }),
  ).toBe(true);
  expect(diagnostics).toEqual([
    expect.objectContaining({ pluginId: "foundry-local", configDisposition: "preserve" }),
  ]);
});
