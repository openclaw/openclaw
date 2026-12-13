import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as artifacts from "../infra/clawhub-artifacts.js";
import * as packages from "../infra/clawhub-packages.js";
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
afterEach(() => vi.restoreAllMocks());

// A Claude-format bundle has no openclaw.extensions; retention must still recognize it.
const BUNDLE_ARCHIVE_ENTRIES = {
  "package.json": JSON.stringify({ name: "demo", version: "2026.3.22" }),
  ".claude-plugin/plugin.json": JSON.stringify({
    name: "demo",
    version: "2026.3.22",
    mcpServers: "./.mcp.json",
  }),
  ".mcp.json": JSON.stringify({
    mcpServers: { demo: { type: "http", url: "https://example.test" } },
  }),
};

it.each([
  "identical",
  "identical bundle",
  "changed digest",
  "missing entry",
  "blocked release",
  "incompatible release",
])("updates a verified ClawHub artifact: %s", async (scenario) => {
  await withPluginState("clawhub-unchanged", async (state) => {
    const entries =
      scenario === "identical bundle" ? BUNDLE_ARCHIVE_ENTRIES : DEMO_PLUGIN_ARCHIVE_ENTRIES;
    const archive = await createArchive(entries);
    const installPath = state.statePath("extensions", "demo");
    for (const [name, contents] of Object.entries(entries)) {
      await fs.mkdir(path.dirname(path.join(installPath, name)), { recursive: true });
      await fs.writeFile(path.join(installPath, name), contents);
    }
    const before = await fs.stat(path.join(installPath, "package.json"));
    if (scenario === "missing entry") {
      await fs.rm(path.join(installPath, "index.js"));
    }
    vi.spyOn(packages, "fetchClawHubPackageDetail").mockResolvedValue({
      package: {
        name: "demo",
        displayName: "Demo",
        family: "code-plugin",
        channel: "community",
        isOfficial: false,
        createdAt: 0,
        updatedAt: 0,
        latestVersion: "2026.3.22",
      },
    });
    vi.spyOn(packages, "fetchClawHubPackageArtifact").mockResolvedValue(
      clawHubVersionMetadata({
        sha256hash: archive.integrity,
        ...(scenario === "incompatible release"
          ? { compatibility: { pluginApiRange: ">=2099.1.1" } }
          : {}),
      }),
    );
    const security = vi.spyOn(packages, "fetchClawHubPackageSecurity").mockResolvedValue(
      clawHubSecurityResponse("demo", "2026.3.22", {
        blockedFromDownload: scenario === "blocked release",
      }),
    );
    vi.spyOn(artifacts, "downloadClawHubPackageArchive").mockResolvedValue({
      ...archive,
      artifact: "archive",
      sha256Hex: Buffer.from(archive.integrity.slice("sha256-".length), "base64").toString("hex"),
      cleanup: async () => {},
    });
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
        scenario === "changed digest"
          ? "sha256-" + Buffer.alloc(32).toString("base64")
          : archive.integrity,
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
