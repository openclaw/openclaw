import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import * as client from "../infra/clawhub-client.js";
import { recordInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import {
  clearManagedPluginCatalogCache,
  prepareInstalledClawHubRelease,
  resolvePluginIconSources,
} from "./management-catalog.js";
import * as catalog from "./official-external-plugin-catalog.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { reconcileRetainedClawHubRecord } from "./update-unchanged.js";

const pluginId = "maps";
const packageName = "@example/maps";
const version = "1.0.0";
const baseUrl = "https://registry.example.test";
const iconUrl = "https://registry.example.test/exact.png";
const release = { packageName, version, iconUrl };
const receipt: PluginInstallRecord = {
  source: "clawhub",
  clawhubUrl: baseUrl,
  clawhubPackage: packageName,
  clawhubFamily: "bundle-plugin",
  version,
  clawhubReleasePresentation: release,
};
const file = {
  kind: "file",
  rootPath: "/tmp/maps",
  path: "/tmp/maps/icon.png",
  rejectHardlinks: true,
};

function sources(
  installRecord: PluginInstallRecord = receipt,
  options: { format?: "openclaw" | "bundle"; file?: boolean; version?: string } = {},
) {
  const format = options.format ?? "bundle";
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: pluginId,
        origin: "global",
        format,
        packageName,
        version: options.version ?? version,
        rootDir: file.rootPath,
        iconPath: options.file === false ? undefined : file.path,
      },
    ],
  });
  const index = {
    ...metadata.index,
    installRecords: { [pluginId]: installRecord },
    plugins: metadata.index.plugins.map((record) =>
      recordInstalledPluginIndexInstallOwner({ ...record, format }, pluginId),
    ),
  };
  return resolvePluginIconSources({ metadata: { ...metadata, index }, pluginId, env: {} });
}

beforeEach(() => {
  clearManagedPluginCatalogCache();
  vi.spyOn(catalog, "loadConfiguredHostedOfficialExternalPluginCatalogEntries").mockResolvedValue({
    source: "bundled-fallback",
    entries: [],
    error: "offline",
  });
});

afterEach(() => vi.restoreAllMocks());

it("uses the owned exact release URL with the installed file as fallback without consulting the hosted catalog", async () => {
  const [first] = await sources();
  expect(first).toMatchObject({ kind: "clawhub-release", iconUrl, file });
  expect(await sources(receipt, { file: false })).toEqual([
    { kind: "clawhub-release", installRecordHash: expect.any(String), iconUrl, file: undefined },
    { kind: "clawhub", baseUrl, packageName, verifiedVersion: version },
  ]);
  const [next] = await sources(
    { ...receipt, version: "2.0.0", clawhubReleasePresentation: { ...release, version: "2.0.0" } },
    { version: "2.0.0" },
  );
  expect(next).toMatchObject({ kind: "clawhub-release", iconUrl, file });
  expect(next).not.toEqual(first);
  expect(catalog.loadConfiguredHostedOfficialExternalPluginCatalogEntries).not.toHaveBeenCalled();
});

it("uses the recorded bundle version for package art without a presentation or history scan", async () => {
  const fresh = {
    ...receipt,
    integrity: "a".repeat(64),
    clawhubReleasePresentation: undefined,
    clawhubBundleManifestVersion: version,
  };
  expect(await sources(fresh, { file: false })).toEqual([
    { kind: "clawhub", baseUrl, packageName, verifiedVersion: version },
  ]);
  expect(await sources(fresh, { file: false, version: "2.0.0" })).toEqual([]);
  expect(
    await sources({ ...fresh, spec: `clawhub:${packageName}@2.0.0` }, { file: false }),
  ).toEqual([]);
});

it("retains the installed file and offers only the recorded release for a legacy receipt", async () => {
  const integrity = "a".repeat(64);
  const legacy = { ...receipt, integrity, clawhubReleasePresentation: undefined };
  const remote = {
    kind: "clawhub",
    baseUrl,
    packageName,
    legacyRelease: { baseUrl, packageName, version, integrity, pinned: false },
  };
  expect(await sources(legacy)).toEqual([{ ...remote, file }]);
  expect(await sources(legacy, { file: false })).toEqual([remote]);
  expect(await sources(legacy, { file: false, version: "2.0.0" })).toEqual([]);
  expect(
    await sources(
      { ...legacy, integrity: undefined, spec: "clawhub:@example/maps@2.0.0" },
      { file: false },
    ),
  ).toEqual([{ kind: "clawhub", baseUrl, packageName, publisherOnly: true }]);
  expect(
    await sources({ ...legacy, spec: "clawhub:@example/maps@2.0.0" }, { file: false }),
  ).toEqual([
    { ...remote, legacyRelease: { ...remote.legacyRelease, version: "2.0.0", pinned: true } },
  ]);
  expect(catalog.loadConfiguredHostedOfficialExternalPluginCatalogEntries).not.toHaveBeenCalled();
});

it.each([
  { ...release, version: "2.0.0" },
  { ...release, packageName: "@other/maps" },
])(
  "uses only local files for a mismatched release presentation (%j)",
  async (clawhubReleasePresentation) => {
    const installRecord = { ...receipt, clawhubReleasePresentation };
    expect(await sources(installRecord)).toEqual([
      { kind: "clawhub-release", installRecordHash: expect.any(String), iconUrl: undefined, file },
    ]);
    expect(await sources(installRecord, { file: false })).toEqual([]);
    expect(catalog.loadConfiguredHostedOfficialExternalPluginCatalogEntries).not.toHaveBeenCalled();
  },
);

it("preserves native package lookup and does not apply ClawHub branding to a path-installed bundle", async () => {
  expect(
    await sources({ ...receipt, clawhubFamily: "code-plugin" }, { format: "openclaw" }),
  ).toEqual([file, { kind: "clawhub", baseUrl, packageName }]);
  expect(await sources({ ...receipt, source: "path" })).toEqual([file]);
});

it("preserves current package artwork after an unchanged update saves a name alone", async () => {
  const legacy = {
    ...receipt,
    source: "clawhub" as const,
    integrity: "a".repeat(64),
    clawhubReleasePresentation: undefined,
  };
  const updated = reconcileRetainedClawHubRecord(
    { plugins: { installs: { [pluginId]: legacy } } },
    pluginId,
    legacy,
    undefined,
    { packageName, version, displayName: "Maps" },
  );
  const saved = updated.plugins?.installs?.[pluginId];
  if (!saved) {
    throw new Error("Missing retained installation");
  }
  expect(saved.clawhubReleasePresentation).toEqual({ packageName, version, displayName: "Maps" });
  clearManagedPluginCatalogCache();
  expect(await sources(saved, { file: false })).toEqual([
    { kind: "clawhub", baseUrl, packageName, verifiedVersion: version },
  ]);
});

it("keeps version-checked package and publisher art last if saved and installed artwork cannot load", async () => {
  const result = await sources(receipt);
  expect(result).toEqual([
    { kind: "clawhub-release", installRecordHash: expect.any(String), iconUrl, file },
    { kind: "clawhub", baseUrl, packageName, verifiedVersion: version },
  ]);
});

it.each([false, true])(
  "uses the installed file without repeating an already prepared iconless lookup (pinned: %s)",
  async (pinned) => {
    const integrity = "a".repeat(64);
    const legacy = {
      ...receipt,
      spec: pinned ? `clawhub:${packageName}@${version}` : undefined,
      integrity,
      clawhubReleasePresentation: undefined,
    };
    const [cold] = await sources(legacy);
    if (cold?.kind !== "clawhub" || !cold.legacyRelease) {
      throw new Error("Missing legacy lookup");
    }
    const fetch = vi.spyOn(client, "fetchClawHubJson").mockImplementation(async ({ path }) => {
      if (path?.endsWith("/versions")) {
        return { items: [{ version }], nextCursor: null };
      }
      if (!path?.includes("/versions/")) {
        return { package: { name: packageName, stats: { versions: 1 } } };
      }
      return {
        package: { name: packageName, family: "bundle-plugin" },
        version: { version, sha256hash: integrity },
      };
    });
    await prepareInstalledClawHubRelease(cold.legacyRelease);
    const prepared = { kind: "clawhub", baseUrl, packageName, verifiedVersion: version };
    expect(await sources(legacy)).toEqual([
      { kind: "clawhub-release", installRecordHash: expect.any(String), iconUrl: undefined, file },
      prepared,
    ]);
    expect(await sources(legacy, { file: false })).toEqual([prepared]);
    const saved = {
      ...legacy,
      clawhubReleasePresentation: { packageName, version, displayName: "Maps" },
    };
    clearManagedPluginCatalogCache();
    expect(await sources(saved, { file: false })).toEqual([prepared]);
    expect(fetch).toHaveBeenCalledTimes(pinned ? 1 : 3);
  },
);

it("keeps publisher-only fallback for a legacy receipt without a digest", async () => {
  const legacy = { ...receipt, clawhubReleasePresentation: undefined };
  expect(await sources(legacy, { file: false })).toEqual([
    { kind: "clawhub", baseUrl, packageName, publisherOnly: true },
  ]);
});

it("uses the canonical package for publisher art after an aliased install", async () => {
  const alias = {
    ...receipt,
    spec: "clawhub:@example/maps",
    clawhubPackage: "maps",
    clawhubReleasePresentation: undefined,
  };
  expect(await sources(alias, { file: false })).toEqual([
    { kind: "clawhub", baseUrl, packageName: "maps", publisherOnly: true },
  ]);
});
