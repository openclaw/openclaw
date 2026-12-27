import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as artifacts from "../infra/clawhub-artifacts.js";
import { ClawHubRequestError } from "../infra/clawhub-client.js";
import * as packages from "../infra/clawhub-packages.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { clawHubSecurityResponse, clawHubVersionMetadata } from "./clawhub.test-fixtures.js";
import {
  createClawHubArchiveFactory,
  DEMO_PLUGIN_ARCHIVE_ENTRIES,
} from "./clawhub.test-support.js";
import * as installer from "./install.js";
import {
  acceptCapabilities,
  singleInstallConfig,
  withPluginState,
} from "./update-authority.test-support.js";
import { updateNpmInstalledPlugins } from "./update-installed.js";

const createArchive = createClawHubArchiveFactory(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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
  options: {
    officialBundle?: boolean;
    incompatible?: boolean;
    blocked?: boolean;
    tags?: Record<string, string>;
    name?: string;
  } = {},
) {
  const archive = await createArchive(entries);
  const family = options.officialBundle ? "bundle-plugin" : "code-plugin";
  vi.spyOn(packages, "fetchClawHubPackageDetail").mockResolvedValue({
    package: {
      name: options.name ?? "demo",
      displayName: "Demo",
      family,
      channel: options.officialBundle ? "official" : "community",
      isOfficial: Boolean(options.officialBundle),
      createdAt: 0,
      updatedAt: 0,
      latestVersion: version,
      ...(options.tags ? { tags: options.tags } : {}),
    },
  });
  vi.spyOn(packages, "fetchClawHubPackageArtifact").mockResolvedValue(
    clawHubVersionMetadata({
      version,
      sha256hash: archive.integrity,
      ...(options.incompatible ? { compatibility: { pluginApiRange: ">=2099.1.1" } } : {}),
    }),
  );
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
  return { ...archive, security };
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

const nativeEntries = (version?: string) => ({
  ...DEMO_PLUGIN_ARCHIVE_ENTRIES,
  "package.json": JSON.stringify({
    name: "demo",
    version,
    openclaw: { extensions: ["./index.js"] },
  }),
});
const auxiliaryBundleEntries = {
  ...bundleEntries("2026.12.13"),
  "package.json": JSON.stringify({ name: "demo", version: "2026.12.12" }),
};

async function mockVersionedReleases(params: {
  tags: { latest: string; beta?: string };
  versions: string[];
  entries?: (version: string) => Record<string, string>;
  isBundle?: boolean;
  name?: string;
}) {
  const { tags, isBundle = false, entries = nativeEntries } = params;
  await mockRelease(entries(tags.latest), tags.latest, {
    officialBundle: isBundle,
    name: params.name,
    ...(tags.beta ? { tags } : {}),
  });
  const releases = new Map(
    await Promise.all(
      params.versions.map(async (version) => {
        const archive = await createArchive(entries(version));
        const sha256Hex = Buffer.from(archive.integrity.slice("sha256-".length), "base64").toString(
          "hex",
        );
        return [version, { ...archive, sha256Hex }] as const;
      }),
    ),
  );
  const release = (version?: string) => {
    const found = version ? releases.get(version) : undefined;
    if (!found) {
      throw new Error(`unexpected ClawHub release ${version}`);
    }
    return found;
  };
  vi.spyOn(packages, "fetchClawHubPackageArtifact").mockImplementation(async (request) => {
    const tagged = request.version === "beta" ? tags.beta : undefined;
    const version = request.version === "latest" ? tags.latest : (tagged ?? request.version);
    const { integrity, sha256Hex } = release(version);
    return clawHubVersionMetadata({
      version,
      ...(isBundle
        ? { sha256hash: integrity }
        : { artifact: { kind: "npm-pack", format: "tgz", sha256: sha256Hex } }),
      compatibility: { pluginApiRange: `>=${version}` },
    });
  });
  const download = vi
    .spyOn(artifacts, "downloadClawHubPackageArchive")
    .mockImplementation(async (request) => {
      const { archivePath, integrity, sha256Hex } = release(request.version);
      return isBundle
        ? { archivePath, integrity, artifact: "archive", sha256Hex, cleanup: async () => {} }
        : {
            archivePath,
            integrity,
            artifact: "clawpack",
            sha256Hex,
            clawpackHeaderSha256: sha256Hex,
            cleanup: async () => {},
          };
    });
  vi.spyOn(packages, "fetchClawHubPackageSecurity").mockImplementation(async ({ name, version }) =>
    clawHubSecurityResponse(name, version),
  );
  vi.spyOn(packages, "listClawHubPackageVersions").mockResolvedValue({
    items: params.versions.map((version) => ({ version })),
    nextCursor: null,
  });
  return { release, download };
}

it.each<{
  name: string;
  spec?: string;
  installed: Record<string, string>;
  recorded?: string;
  release?: Record<string, string>;
  refused?: string;
  status?: "updated" | "unchanged";
}>([
  {
    name: "refuses a ClawPack whose package.json names an older version",
    installed: nativeEntries("2026.12.12"),
    recorded: "2026.12.12",
    release: nativeEntries("2026.12.11"),
    refused: "2026.12.11",
  },
  {
    name: "refuses a ClawPack that contains a bundle",
    installed: nativeEntries("2026.12.12"),
    recorded: "2026.12.12",
    release: {
      ...bundleEntries("2026.12.11"),
      "package.json": JSON.stringify({ name: "demo", version: "2026.12.13" }),
    },
    refused: "no native plugin",
  },
  {
    name: "keeps a newer beta for a bare spec",
    installed: nativeEntries("2026.12.14-beta.1"),
    recorded: "2026.12.14-beta.1",
  },
  {
    name: "keeps a newer beta for @latest",
    spec: "clawhub:demo@latest",
    installed: nativeEntries("2026.12.14-beta.1"),
    recorded: "2026.12.14-beta.1",
  },
  {
    name: "updates an older code plugin",
    installed: nativeEntries("2026.12.12"),
    recorded: "2026.12.12",
    status: "updated",
  },
  {
    name: "keeps the newest compatible code plugin as current",
    installed: nativeEntries("2026.12.13"),
    recorded: "2026.12.13",
    status: "unchanged",
  },
  { name: "keeps a code plugin without a version", installed: nativeEntries() },
  {
    name: "keeps a code plugin whose files and record disagree",
    installed: nativeEntries("2026.12.12"),
    recorded: "2026.12.14-beta.1",
  },
  {
    name: "keeps a bundle whose ClawHub candidate carries an older manifest version",
    installed: bundleEntries("2026.12.12"),
    recorded: "2026.12.12",
    release: bundleEntries("2026.12.11"),
  },
  {
    name: "keeps a bundle with an older auxiliary package.json",
    installed: auxiliaryBundleEntries,
    recorded: "2026.12.13",
    release: auxiliaryBundleEntries,
  },
])("compatible ClawHub update fallback $name", async (scenario) => {
  await withPluginState("clawhub-compatible-update", async (state) => {
    vi.stubEnv("OPENCLAW_COMPATIBILITY_HOST_VERSION", "2026.12.14");
    const { spec = "clawhub:demo", installed, recorded, status = "error" } = scenario;
    const isBundle = bundleManifest in installed;
    const installPath = await writeInstalledFiles(state, installed);
    const { release } = await mockVersionedReleases({
      tags: { latest: "2026.12.15" },
      versions: ["2026.12.15", "2026.12.14-beta.1", "2026.12.13", "2026.12.12"],
      entries: (version) =>
        version === "2026.12.13" && scenario.release ? scenario.release : nativeEntries(version),
      isBundle,
    });
    const { integrity } = release("2026.12.13");
    const config = singleInstallConfig("demo", {
      source: "clawhub",
      spec,
      version: recorded,
      installPath,
      clawhubUrl: "https://clawhub.ai",
      clawhubPackage: "demo",
      clawhubFamily: isBundle ? "bundle-plugin" : "code-plugin",
      artifactKind: isBundle ? "legacy-zip" : "npm-pack",
      integrity,
    });
    const versionFile = isBundle ? bundleManifest : "package.json";
    const warn = vi.fn();
    const update = (dryRun: boolean) =>
      updateNpmInstalledPlugins({
        config,
        dryRun,
        updateChannel: "beta",
        onCapabilityConsent: acceptCapabilities,
        logger: { warn },
      });
    const preview = await update(true);
    expect(preview.outcomes).toMatchObject([{ status }]);
    expect(await fs.readFile(path.join(installPath, versionFile), "utf8")).toBe(
      installed[versionFile],
    );
    const result = await update(false);
    const updated = status === "updated";
    if (scenario.refused) {
      const refusal = `Keeping the installed plugin: ClawHub release demo@2026.12.13 does not contain native plugin version 2026.12.13 (found ${scenario.refused}).`;
      expect(warn.mock.calls.filter(([message]) => message === refusal)).toHaveLength(2);
    }
    expect(await fs.readFile(path.join(installPath, versionFile), "utf8")).toBe(
      updated ? nativeEntries("2026.12.13")["package.json"] : installed[versionFile],
    );
    expect(result.config.plugins?.installs?.demo).toMatchObject({
      spec,
      version: updated ? "2026.12.13" : recorded,
    });
    expect(result.outcomes).toMatchObject([
      status === "error"
        ? {
            status,
            message: expect.stringContaining(
              "requires plugin API >=2026.12.15, but this OpenClaw runtime exposes 2026.12.14",
            ),
          }
        : { status, nextVersion: "2026.12.13" },
    ]);
    expect(result.changed).toBe(updated);
  });
});

it("applies the stable channel floor before it selects a compatible ClawHub release", async () => {
  await withPluginState("clawhub-stable-floor", async (state) => {
    vi.stubEnv("OPENCLAW_COMPATIBILITY_HOST_VERSION", "2026.12.14");
    const name = "@openclaw/firecrawl-plugin";
    const manifest = JSON.stringify({
      name,
      version: "2026.12.12",
      openclaw: { extensions: ["./index.js"] },
    });
    await state.writeText("extensions/firecrawl/package.json", manifest);
    vi.spyOn(packages, "fetchClawHubPackageDetail").mockResolvedValue({
      package: {
        name,
        displayName: "Firecrawl",
        family: "code-plugin",
        channel: "official",
        isOfficial: true,
        createdAt: 0,
        updatedAt: 0,
        latestVersion: "2026.12.15",
      },
    });
    vi.spyOn(packages, "fetchClawHubPackageArtifact").mockImplementation(async (request) => {
      const version = request.version === "latest" ? "2026.12.15" : request.version;
      if (version === "2026.12.14") {
        throw new ClawHubRequestError({ path: "/versions/2026.12.14", status: 404, body: "" });
      }
      return clawHubVersionMetadata({
        version,
        artifact: { kind: "npm-pack", format: "tgz", sha256: "a".repeat(64) },
        compatibility: { pluginApiRange: `>=${version}` },
      });
    });
    vi.spyOn(packages, "listClawHubPackageVersions").mockResolvedValue({
      items: [{ version: "2026.12.15" }, { version: "2026.12.13" }],
      nextCursor: null,
    });
    const download = vi
      .spyOn(artifacts, "downloadClawHubPackageArchive")
      .mockRejectedValue(new Error("unexpected download"));
    const warn = vi.fn();
    const result = await updateNpmInstalledPlugins({
      config: singleInstallConfig("firecrawl", {
        source: "clawhub",
        spec: `clawhub:${name}@latest`,
        version: "2026.12.12",
        installPath: state.statePath("extensions", "firecrawl"),
        clawhubUrl: "https://clawhub.ai",
        clawhubPackage: name,
        clawhubFamily: "code-plugin",
        clawhubChannel: "official",
      }),
      updateChannel: "stable",
      coreVersion: "2026.12.14",
      onCapabilityConsent: acceptCapabilities,
      logger: { warn },
    });
    expect(result.outcomes).toMatchObject([
      {
        status: "error",
        message: expect.stringContaining(
          "requires plugin API >=2026.12.15, but this OpenClaw runtime exposes 2026.12.14",
        ),
      },
    ]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("using newest compatible"));
    expect(download).not.toHaveBeenCalled();
    expect(result.changed).toBe(false);
    expect(await fs.readFile(state.statePath("extensions/firecrawl/package.json"), "utf8")).toBe(
      manifest,
    );
  });
});

const betaRefusal = "requires plugin API >=2026.12.15-beta.1, but this OpenClaw runtime exposes";

it.each<{
  name: string;
  host?: string;
  installed: string;
  spec?: string;
  versions?: string[];
  release?: Record<string, string>;
  next?: string;
}>([
  {
    name: "updates to the newest compatible beta",
    installed: "2026.12.12",
    next: "2026.12.14-beta.1",
  },
  {
    name: "keeps the installed compatible beta",
    installed: "2026.12.14-beta.1",
    next: "2026.12.14-beta.1",
  },
  {
    name: "counts a beta with build metadata",
    installed: "2026.12.12",
    versions: ["2026.12.15-beta.1", "2026.12.14-beta+build.1", "2026.12.13", "2026.12.12"],
    next: "2026.12.14-beta+build.1",
  },
  {
    name: "updates to latest when no beta fits",
    host: "2026.12.13",
    installed: "2026.12.12",
    next: "2026.12.13",
  },
  {
    name: "keeps latest when it is installed",
    host: "2026.12.13",
    installed: "2026.12.13",
    next: "2026.12.13",
  },
  { name: "keeps a saved @beta strict", spec: "clawhub:demo@beta", installed: "2026.12.12" },
  {
    name: "never goes below the installed version",
    installed: "2026.12.14-beta.1",
    versions: ["2026.12.15-beta.1", "2026.12.13", "2026.12.12"],
  },
  {
    name: "refuses a fallback whose package.json names another version",
    installed: "2026.12.12",
    release: nativeEntries("2026.12.11"),
  },
])("beta channel ClawHub fallback $name", async (scenario) => {
  await withPluginState("clawhub-beta-compatible", async (state) => {
    const { host = "2026.12.14", installed, next, spec = "clawhub:demo" } = scenario;
    vi.stubEnv("OPENCLAW_COMPATIBILITY_HOST_VERSION", host);
    const installPath = await writeInstalledFiles(state, nativeEntries(installed));
    const { release, download } = await mockVersionedReleases({
      tags: { latest: "2026.12.13", beta: "2026.12.15-beta.1" },
      versions: scenario.versions ?? [
        "2026.12.15-beta.1",
        "2026.12.14-beta.1",
        "2026.12.13",
        "2026.12.12",
      ],
      entries: (version) =>
        version === "2026.12.14-beta.1" && scenario.release
          ? scenario.release
          : nativeEntries(version),
    });
    const config = singleInstallConfig("demo", {
      source: "clawhub",
      spec,
      version: installed,
      installPath,
      clawhubUrl: "https://clawhub.ai",
      clawhubPackage: "demo",
      clawhubFamily: "code-plugin",
      artifactKind: "npm-pack",
      integrity: installed === next ? release(installed).integrity : undefined,
    });
    const warn = vi.fn();
    const update = (dryRun: boolean) =>
      updateNpmInstalledPlugins({
        config,
        dryRun,
        updateChannel: "beta",
        onCapabilityConsent: acceptCapabilities,
        logger: { warn },
      });
    const status = !next ? "error" : installed === next ? "unchanged" : "updated";
    expect((await update(true)).outcomes).toMatchObject([{ status }]);
    const result = await update(false);
    expect(result.outcomes).toMatchObject([
      next
        ? { status, nextVersion: next }
        : { status, message: expect.stringContaining(betaRefusal) },
    ]);
    const downloaded = download.mock.calls.map(([request]) => request.version);
    expect(downloaded).toEqual(
      scenario.release ? ["2026.12.14-beta.1", "2026.12.14-beta.1"] : next ? [next, next] : [],
    );
    if (scenario.release) {
      expect(warn).toHaveBeenCalledWith(
        "Keeping the installed plugin: ClawHub release demo@2026.12.14-beta.1 does not contain native plugin version 2026.12.14-beta.1 (found 2026.12.11).",
      );
    }
    expect(result.changed).toBe(status === "updated");
    expect(result.config.plugins?.installs?.demo).toMatchObject({
      spec,
      version: next ?? installed,
    });
    expect(await fs.readFile(path.join(installPath, "package.json"), "utf8")).toBe(
      nativeEntries(next ?? installed)["package.json"],
    );
  });
});

it("keeps an official beta-channel ClawHub install on ClawHub when the fallback download is unavailable", async () => {
  await withPluginState("clawhub-beta-official", async (state) => {
    vi.stubEnv("OPENCLAW_COMPATIBILITY_HOST_VERSION", "2026.12.14");
    const name = "@openclaw/exa-plugin";
    const installPath = await writeInstalledFiles(state, nativeEntries("2026.12.12"));
    const { download } = await mockVersionedReleases({
      name,
      tags: { latest: "2026.12.13", beta: "2026.12.15-beta.1" },
      versions: ["2026.12.15-beta.1", "2026.12.14-beta.1", "2026.12.13", "2026.12.12"],
    });
    download.mockRejectedValue(
      new ClawHubRequestError({
        path: `/api/v1/packages/${name}/versions/2026.12.14-beta.1/artifact/download`,
        status: 404,
        body: "",
      }),
    );
    const npmInstall = vi
      .spyOn(installer, "installPluginFromNpmSpec")
      .mockRejectedValue(new Error("unexpected npm install"));
    const result = await updateNpmInstalledPlugins({
      config: singleInstallConfig("exa", {
        source: "clawhub",
        spec: `clawhub:${name}`,
        version: "2026.12.12",
        installPath,
        clawhubUrl: "https://clawhub.ai",
        clawhubPackage: name,
        clawhubFamily: "code-plugin",
        clawhubChannel: "official",
        artifactKind: "npm-pack",
      }),
      updateChannel: "beta",
      onCapabilityConsent: acceptCapabilities,
    });
    expect(result.outcomes).toMatchObject([
      { status: "error", message: expect.stringContaining(betaRefusal) },
    ]);
    expect(npmInstall).not.toHaveBeenCalled();
    expect(result.changed).toBe(false);
    expect(result.config.plugins?.installs?.exa).toMatchObject({
      source: "clawhub",
      spec: `clawhub:${name}`,
      version: "2026.12.12",
    });
  });
});
