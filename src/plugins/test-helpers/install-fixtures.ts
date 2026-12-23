import fs from "node:fs";
import path from "node:path";
import { withTempDir } from "../../test-utils/temp-dir.js";
import type { PluginInstallArtifactConsentHandler } from "../install-types.js";
import { writeArtifacts as writeFixtureFiles } from "../public-surface.test-support.js";
import { createColdPluginFixture } from "./cold-plugin-fixtures.js";

type BundleFixtureFormat = "agent" | "codex" | "claude" | "cursor";
type BundleFixtureParams = { bundleFormat: BundleFixtureFormat; name: string };

const skillSource = "---\ndescription: fixture\n---\n";

type InstallMockParams = {
  onBeforePluginArtifactCommit?: PluginInstallArtifactConsentHandler;
  mode?: "install" | "update";
  dryRun?: boolean;
  expectedPluginId?: string;
};

export async function invokePluginArtifactInstallMock<
  TResult extends { ok: boolean; pluginId?: string; version?: string },
>(
  mock: unknown,
  params: InstallMockParams,
  fixture?: { manifest?: Record<string, unknown> },
): Promise<TResult> {
  const result = await (mock as (params: InstallMockParams) => Promise<TResult>)(params);
  const reviewArtifact = params.onBeforePluginArtifactCommit;
  const { pluginId, version } = result;
  if (
    !result.ok ||
    !pluginId ||
    !reviewArtifact ||
    params.dryRun ||
    (params.expectedPluginId && params.expectedPluginId !== pluginId)
  ) {
    return result;
  }
  return await withTempDir("openclaw-plugin-staged-", async (dir) => {
    const rootDir = fs.realpathSync(dir);
    const { manifest } = fixture ?? {};
    createColdPluginFixture({ rootDir, pluginId, packageVersion: version || undefined, manifest });
    await reviewArtifact({ pluginId, stagedArtifactDir: rootDir, mode: params.mode ?? "install" });
    return result;
  });
}

export function createBundleInstallFixtureFactory(makeTempDir: () => string) {
  return ({ bundleFormat: format, name }: BundleFixtureParams) => {
    const caseDir = makeTempDir();
    const stateDir = path.join(caseDir, "state");
    const pluginDir = path.join(caseDir, "plugin-src");
    fs.mkdirSync(stateDir, { recursive: true });
    writeFixtureFiles(pluginDir, {
      [format === "agent" ? "plugin.json" : `.${format}-plugin/plugin.json`]: {
        $schema:
          format === "agent"
            ? "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
            : undefined,
        name,
        description: `${format} bundle fixture`,
        skills: format === "codex" ? "skills" : undefined,
      },
      ...(format === "cursor" ? { ".cursor/commands/review.md": skillSource } : {}),
      [format === "agent" ? "skills/fixture/SKILL.md" : "skills/SKILL.md"]: skillSource,
    });
    return { pluginDir, extensionsDir: path.join(stateDir, "extensions") };
  };
}

export function createInstalledPackageDirFactory(makeTempDir: () => string) {
  return (
    name: string | undefined,
    version: string,
    params: {
      peerDependencies?: Record<string, string>;
      runnable?: boolean;
      installPath?: string;
    } = {},
  ): string => {
    const dir = params.installPath ?? makeTempDir();
    if (params.installPath) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify(
        {
          name: name ?? "test-plugin",
          version,
          ...(params.peerDependencies ? { peerDependencies: params.peerDependencies } : {}),
          ...(params.runnable ? { openclaw: { extensions: ["./index.js"] } } : {}),
        },
        null,
        2,
      ),
    );
    if (params.runnable) {
      fs.writeFileSync(path.join(dir, "index.js"), "export default function register() {}\n");
    }
    return dir;
  };
}

export function createCapabilityConsentPackageFactory(
  createInstalledPackageDir: ReturnType<typeof createInstalledPackageDirFactory>,
) {
  return (params: {
    pluginId: string;
    version: string;
    childProviders: string[];
    installPath?: string;
  }): string => {
    const packageName = `@acme/${params.pluginId}`;
    const rootDir = createInstalledPackageDir(packageName, params.version, {
      installPath: params.installPath,
    });
    writeFixtureFiles(rootDir, {
      "package.json": {
        name: packageName,
        version: params.version,
        openclaw: { extensions: ["./index.js", "./children/addon/addon.js"] },
      },
      "index.js": "export default () => {};\n",
      "children/addon/addon.js": "export default () => {};\n",
      "openclaw.plugin.json": {
        id: params.pluginId,
        name: "Consent fixture",
        version: params.version,
        providers: ["root-provider"],
        configSchema: { type: "object" },
      },
      "children/addon/openclaw.plugin.json": {
        id: `${params.pluginId}-addon`,
        providers: params.childProviders,
        configSchema: { type: "object" },
      },
    });
    return rootDir;
  };
}
