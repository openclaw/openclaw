import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  parsePluginInstallRecordMap,
  serializePluginInstallRecordMap,
} from "../config/plugin-install-record-map.js";
import * as artifacts from "../infra/clawhub-artifacts.js";
import * as packages from "../infra/clawhub-packages.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readInstalledClawHubPresentation } from "./clawhub-release-presentation.js";
import { clawHubSecurityResponse, clawHubVersionMetadata } from "./clawhub.test-fixtures.js";
import {
  createClawHubArchiveFactory,
  DEMO_PLUGIN_ARCHIVE_ENTRIES,
} from "./clawhub.test-support.js";
import * as installer from "./install.js";
import { artifactKey } from "./installs.js";
import {
  acceptCapabilities,
  singleInstallConfig,
  withPluginState,
} from "./update-authority.test-support.js";
import { updateNpmInstalledPlugins } from "./update-installed.js";

const createArchive = createClawHubArchiveFactory(afterEach);
afterEach(() => vi.restoreAllMocks());

const bundleManifest = ".cursor-plugin/plugin.json";

function bundleEntries(version: string) {
  return {
    [bundleManifest]: JSON.stringify({ name: "demo", version, skills: ["./skills"] }),
    ".claude-plugin/plugin.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
    "skills/demo/SKILL.md": "---\nname: demo\ndescription: Demo skill\n---\n",
  };
}

async function writeInstalledFiles(state: OpenClawTestState, entries: Record<string, string>) {
  for (const [name, contents] of Object.entries(entries)) {
    await state.writeText(path.join("extensions", "demo", name), contents);
  }
  return state.statePath("extensions", "demo");
}

async function mockRelease(
  entries: Record<string, string>,
  version: string,
  options: { officialBundle?: boolean; incompatible?: boolean; blocked?: boolean } = {},
) {
  const archive = await createArchive(entries);
  const family = options.officialBundle ? "bundle-plugin" : "code-plugin";
  vi.spyOn(packages, "fetchClawHubPackageDetail").mockResolvedValue({
    package: {
      name: "demo",
      displayName: "Demo",
      family,
      channel: options.officialBundle ? "official" : "community",
      isOfficial: Boolean(options.officialBundle),
      createdAt: 0,
      updatedAt: 0,
      latestVersion: version,
    },
  });
  vi.spyOn(packages, "fetchClawHubPackageArtifact").mockResolvedValue(
    clawHubVersionMetadata({
      version,
      sha256hash: archive.integrity,
      ...(options.incompatible ? { compatibility: { pluginApiRange: ">=2099.1.1" } } : {}),
    }),
  );
  vi.spyOn(packages, "fetchClawHubPackageVersion").mockResolvedValue({
    package: { name: "demo", displayName: "Demo", family },
    version: { version, createdAt: 0, changelog: "" },
  });
  const trust = clawHubSecurityResponse("demo", version, {
    blockedFromDownload: options.blocked ?? false,
  });
  const security = vi.spyOn(packages, "fetchClawHubPackageSecurity").mockResolvedValue({
    ...trust,
    package: { ...trust.package, family },
  });
  vi.spyOn(artifacts, "downloadClawHubPackageArchive").mockResolvedValue({
    ...archive,
    artifact: "archive",
    sha256Hex: Buffer.from(archive.integrity.slice("sha256-".length), "base64").toString("hex"),
    cleanup: async () => {},
  });
  return { integrity: archive.integrity, security };
}

async function prepareBundle(state: OpenClawTestState, latestVersion = "1.2.4") {
  const entries = bundleEntries("1.2.4");
  const installPath = await writeInstalledFiles(state, entries);
  const release = await mockRelease(bundleEntries(latestVersion), latestVersion, {
    officialBundle: true,
  });
  const config = singleInstallConfig("demo", {
    source: "clawhub",
    spec: "clawhub:demo",
    version: "1.2.4",
    installPath,
    clawhubUrl: "https://clawhub.ai",
    clawhubPackage: "demo",
    clawhubFamily: "bundle-plugin",
    clawhubChannel: "official",
    artifactKind: "legacy-zip",
    artifactFormat: "zip",
    integrity:
      latestVersion === "1.2.4" ? release.integrity : (await createArchive(entries)).integrity,
    installedAt: "2026-03-22T01:00:00.000Z",
    resolvedAt: "2026-03-22T00:59:00.000Z",
  });
  return { config, installPath, entries, release };
}

it.each([undefined, "0.9.0"])(
  "preserves the root package version for a legacy receipt with bundle version %s",
  async (bundleVersion) => {
    await withPluginState("clawhub-legacy-root", async (state) => {
      const { config, installPath } = await prepareBundle(state, "1.2.5");
      const entries = {
        "package.json": JSON.stringify({ name: "demo", version: "1.2.4" }),
        [bundleManifest]: JSON.stringify({
          name: "demo",
          version: bundleVersion,
          skills: ["./skills"],
        }),
      };
      await writeInstalledFiles(state, entries);
      const receipt = structuredClone(config.plugins?.installs?.demo);
      const file = path.join(installPath, bundleManifest);
      const before = await fs.stat(file);
      const clawhub = await import("./clawhub.js");
      vi.spyOn(clawhub, "installPluginFromClawHub").mockResolvedValueOnce({
        ok: false,
        code: "clawhub_security_unavailable",
        error: "release trust unavailable",
      });
      const skipped = await updateNpmInstalledPlugins({ config, dryRun: true });
      expect(skipped.outcomes).toMatchObject([{ status: "skipped", currentVersion: "1.2.4" }]);
      expect(skipped.changed).toBe(false);
      expect(skipped.config.plugins?.installs?.demo).toEqual(receipt);
      expect((await fs.stat(file)).ino).toBe(before.ino);
      const result = await updateNpmInstalledPlugins({
        config,
        onCapabilityConsent: acceptCapabilities,
      });
      expect(result.outcomes).toMatchObject([
        { status: "updated", currentVersion: "1.2.4", nextVersion: "1.2.5" },
      ]);
    });
  },
);

it("retains a verified bundle without a package.json on repeated updates", async () => {
  await withPluginState("clawhub-retain-bundle", async (state) => {
    const bundle = await prepareBundle(state);
    const install = vi.spyOn(installer, "installPluginFromArchive");
    const receipt = structuredClone(bundle.config.plugins?.installs?.demo);
    const snapshot = () =>
      Promise.all(
        Object.keys(bundle.entries).map(async (name) => {
          const file = path.join(bundle.installPath, name);
          return [(await fs.stat(file)).ino, await fs.readFile(file)];
        }),
      );
    const before = await snapshot();
    let config = bundle.config;
    for (const dryRun of [false, false, true]) {
      const result = await updateNpmInstalledPlugins({
        config,
        dryRun,
      });
      expect(result.outcomes).toMatchObject([
        {
          status: "unchanged",
          currentVersion: "1.2.4",
          nextVersion: "1.2.4",
          message: dryRun ? "demo is up to date (1.2.4)." : "demo already at 1.2.4.",
        },
      ]);
      expect(result.changed).toBe(false);
      expect(result.config.plugins?.installs?.demo).toEqual(receipt);
      expect(await snapshot()).toEqual(before);
      if (!dryRun) {
        expect(install).not.toHaveBeenCalled();
      }
      config = result.config;
    }
  });
});

it("populates a retained bundle receipt once without treating presentation as a new artifact", async () => {
  await withPluginState("clawhub-retain-display", async (state) => {
    const { config } = await prepareBundle(state);
    const old = config.plugins?.installs?.demo;
    vi.mocked(packages.fetchClawHubPackageVersion).mockResolvedValue({
      package: { name: "demo", displayName: "Latest", family: "bundle-plugin" },
      version: {
        version: "1.2.4",
        createdAt: 0,
        changelog: "",
        pluginManifestSummary: { presentation: { displayName: "Release name" } },
      },
    });
    const updated = await updateNpmInstalledPlugins({ config });
    const saved = updated.config.plugins?.installs?.demo;
    expect(updated.changed).toBe(true);
    expect(saved?.clawhubReleasePresentation?.displayName).toBe("Release name");
    expect(artifactKey(saved)).toEqual(artifactKey(old));
    expect((await updateNpmInstalledPlugins({ config: updated.config })).changed).toBe(false);
    vi.mocked(packages.fetchClawHubPackageVersion).mockRejectedValue(new Error("offline"));
    const offline = await updateNpmInstalledPlugins({ config: updated.config });
    expect(offline.changed).toBe(false);
    expect(offline.config.plugins?.installs?.demo).toEqual(saved);
  });
});

it.each([undefined, "0.9.0"])(
  "keeps the registry version and presentation for a versionless bundle with package version %s",
  async (packageVersion) => {
    await withPluginState("clawhub-upgrade-unversioned", async (state) => {
      const { config, installPath } = await prepareBundle(state);
      const version = "1.2.5";
      const entries = {
        ...(packageVersion
          ? { "package.json": JSON.stringify({ name: "demo", version: packageVersion }) }
          : {}),
        [bundleManifest]: JSON.stringify({ name: "demo", skills: ["./skills"] }),
        "skills/demo/SKILL.md": "---\nname: demo\ndescription: New skill\n---\n",
      };
      const { integrity } = await mockRelease(entries, version, { officialBundle: true });
      vi.mocked(packages.fetchClawHubPackageVersion).mockResolvedValue({
        package: { name: "demo", displayName: "Latest", family: "bundle-plugin" },
        version: {
          version,
          createdAt: 0,
          changelog: "",
          pluginManifestSummary: { presentation: { displayName: "Versionless release" } },
        },
      });
      const result = await updateNpmInstalledPlugins({
        config,
        onCapabilityConsent: acceptCapabilities,
      });
      expect(result.config.plugins?.installs?.demo).toMatchObject({
        version,
        integrity,
        clawhubReleasePresentation: {
          packageName: "demo",
          version,
          displayName: "Versionless release",
        },
      });
      expect(result.outcomes[0]).toMatchObject({ status: "updated", nextVersion: version });
      const before = await fs.stat(path.join(installPath, bundleManifest));
      for (const dryRun of [true, false]) {
        const repeat = await updateNpmInstalledPlugins({ config: result.config, dryRun });
        expect(repeat.outcomes).toMatchObject([
          { status: "unchanged", currentVersion: version, nextVersion: version },
        ]);
        expect(repeat.changed).toBe(false);
        expect((await fs.stat(path.join(installPath, bundleManifest))).ino).toBe(before.ino);
      }
    });
  },
);

it("binds a release to the registry version even when its bundle declares an older version", async () => {
  await withPluginState("clawhub-override-display", async (state) => {
    const { config, installPath } = await prepareBundle(state);
    const version = "1.2.5";
    const manifestVersion = "1.2.3";
    const entries = bundleEntries(manifestVersion);
    const { integrity } = await mockRelease(entries, version, { officialBundle: true });
    vi.mocked(packages.fetchClawHubPackageVersion).mockResolvedValue({
      package: { name: "demo", displayName: "Latest", family: "bundle-plugin" },
      version: {
        version,
        createdAt: 0,
        changelog: "",
        pluginManifestSummary: {
          presentation: { displayName: "Pinned override" },
          recommendedPrompts: ["Find places."],
        },
      },
    });
    const result = await updateNpmInstalledPlugins({
      config,
      onCapabilityConsent: acceptCapabilities,
    });
    const saved = parsePluginInstallRecordMap(
      JSON.parse(serializePluginInstallRecordMap(result.config.plugins?.installs ?? {})),
    )?.demo;
    expect(saved).toMatchObject({ version, integrity });
    expect(await fs.readFile(path.join(installPath, bundleManifest), "utf8")).toBe(
      entries[bundleManifest],
    );
    const read = (local: string, packageVersion = local) =>
      readInstalledClawHubPresentation({
        record: { origin: "global", format: "bundle", packageVersion },
        manifest: { version: local },
        installRecord: saved,
      });
    expect(read(manifestVersion)).toMatchObject({
      version,
      displayName: "Pinned override",
      recommendedPrompts: ["Find places."],
    });
    expect(read(manifestVersion, version)?.displayName).toBe("Pinned override");
    expect(read(manifestVersion, "1.2.2")).toBeUndefined();
    expect(read(version)).toBeUndefined();
    expect(read("1.2.2")).toBeUndefined();
    const install = vi.spyOn(installer, "installPluginFromArchive");
    const before = await fs.stat(path.join(installPath, bundleManifest));
    const consent = vi.fn(acceptCapabilities);
    const repeat = await updateNpmInstalledPlugins({
      config: result.config,
      onCapabilityConsent: consent,
    });
    expect(install).not.toHaveBeenCalled();
    expect(consent).not.toHaveBeenCalled();
    expect(repeat.changed).toBe(false);
    expect(repeat.config.plugins?.installs?.demo).toEqual(saved);
    expect((await fs.stat(path.join(installPath, bundleManifest))).ino).toBe(before.ino);
    const check = await updateNpmInstalledPlugins({ config: result.config, dryRun: true });
    expect(check.outcomes).toMatchObject([
      { status: "unchanged", currentVersion: version, nextVersion: version },
    ]);
  });
});

it.each(["missing", "offline"])(
  "keeps a published override current when presentation is %s",
  async (scenario) => {
    await withPluginState("clawhub-override-no-display", async (state) => {
      const { config } = await prepareBundle(state);
      const version = "1.2.5";
      await mockRelease(bundleEntries("1.2.3"), version, { officialBundle: true });
      if (scenario === "offline") {
        vi.mocked(packages.fetchClawHubPackageVersion).mockRejectedValue(new Error("offline"));
      }
      const updated = await updateNpmInstalledPlugins({
        config,
        onCapabilityConsent: acceptCapabilities,
      });
      const installs = parsePluginInstallRecordMap(
        JSON.parse(serializePluginInstallRecordMap(updated.config.plugins?.installs ?? {})),
      );
      if (!installs) {
        throw new Error("Expected the saved ClawHub install receipt to parse");
      }
      expect(installs.demo?.version).toBe(version);
      expect(installs.demo?.clawhubReleasePresentation).toBeUndefined();
      for (let i = 0; i < 2; i++) {
        const check = await updateNpmInstalledPlugins({
          config: { plugins: { installs } },
          dryRun: true,
        });
        expect(check.outcomes).toMatchObject([
          { status: "unchanged", currentVersion: version, nextVersion: version },
        ]);
      }
    });
  },
);

it("upgrades a manifest-only bundle from its selected local version", async () => {
  await withPluginState("clawhub-upgrade-bundle", async (state) => {
    const { config, installPath, release } = await prepareBundle(state, "1.2.5");
    const result = await updateNpmInstalledPlugins({
      config,
      onCapabilityConsent: acceptCapabilities,
    });
    expect(result.outcomes).toMatchObject([
      {
        status: "updated",
        currentVersion: "1.2.4",
        nextVersion: "1.2.5",
        message: "Updated demo: 1.2.4 -> 1.2.5.",
      },
    ]);
    expect(result.changed).toBe(true);
    expect(result.config.plugins?.installs?.demo).toMatchObject({
      version: "1.2.5",
      integrity: release.integrity,
    });
    expect(await fs.readFile(path.join(installPath, bundleManifest), "utf8")).toBe(
      bundleEntries("1.2.5")[bundleManifest],
    );
  });
});

it.each(["missing", "invalid"])(
  "repairs a bundle with %s local manifest despite its matching receipt",
  async (damage) => {
    await withPluginState("clawhub-repair-bundle", async (state) => {
      const { config, installPath, entries } = await prepareBundle(state);
      const file = path.join(installPath, bundleManifest);
      if (damage === "missing") {
        await fs.rm(file);
        await fs.rm(path.join(installPath, ".claude-plugin/plugin.json"));
      } else {
        await fs.writeFile(file, "{invalid");
      }
      const result = await updateNpmInstalledPlugins({
        config,
        onCapabilityConsent: acceptCapabilities,
      });
      expect(result.outcomes[0]?.status).toBe("updated");
      expect(await fs.readFile(file, "utf8")).toBe(entries[bundleManifest]);
    });
  },
);

it.each([
  "identical",
  "identical bundle with package.json",
  "changed digest",
  "missing entry",
  "blocked release",
  "incompatible release",
])("updates a verified ClawHub artifact: %s", async (scenario) => {
  await withPluginState("clawhub-unchanged", async (state) => {
    const entries =
      scenario === "identical bundle with package.json"
        ? {
            "package.json": JSON.stringify({ name: "demo", version: "2026.3.22" }),
            ...bundleEntries("2026.3.22"),
          }
        : DEMO_PLUGIN_ARCHIVE_ENTRIES;
    const installPath = await writeInstalledFiles(state, entries);
    const { integrity, security } = await mockRelease(entries, "2026.3.22", {
      incompatible: scenario === "incompatible release",
      blocked: scenario === "blocked release",
    });
    const before = await fs.stat(path.join(installPath, "package.json"));
    if (scenario === "missing entry") {
      await fs.rm(path.join(installPath, "index.js"));
    }
    const install = vi.spyOn(installer, "installPluginFromArchive");
    const config = singleInstallConfig("demo", {
      source: "clawhub",
      spec: "clawhub:demo@2026.3.22",
      version: "2026.3.22",
      installPath,
      clawhubUrl: "https://clawhub.ai",
      clawhubPackage: "demo",
      clawhubFamily: "code-plugin",
      artifactKind: "legacy-zip",
      integrity:
        scenario === "changed digest" ? "sha256-" + Buffer.alloc(32).toString("base64") : integrity,
    });
    const result = await updateNpmInstalledPlugins({
      config,
      onCapabilityConsent: acceptCapabilities,
    });
    const rejected = scenario === "blocked release" || scenario === "incompatible release";
    const replaced = scenario === "changed digest" || scenario === "missing entry";
    expect(result.outcomes[0]?.status).toBe(rejected ? "error" : "unchanged");
    expect(result.changed).toBe(replaced);
    expect(install).toHaveBeenCalledTimes(replaced ? 1 : 0);
    if (scenario !== "incompatible release") {
      expect(security).toHaveBeenCalledOnce();
    }
    if (!replaced) {
      expect(result.config).toBe(config);
      expect((await fs.stat(path.join(installPath, "package.json"))).ino).toBe(before.ino);
    } else {
      expect(await fs.readFile(path.join(installPath, "index.js"), "utf8")).toBe(
        DEMO_PLUGIN_ARCHIVE_ENTRIES["index.js"],
      );
    }
  });
});
