import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { clearBundledDiscoveryModeMemo } from "./bundled-discovery-state.js";
import { resolvePluginDocumentExtractors } from "./document-extractors.runtime.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";
import { writeArtifacts } from "./public-surface.test-support.js";
import { resolvePluginWebContentExtractors } from "./web-content-extractors.runtime.js";
import {
  resolvePluginWebFetchProviders,
  resolvePluginWebFetchProvidersAsync,
  resolveRuntimeWebFetchProviders,
} from "./web-fetch-providers.runtime.js";
import { resolveBundledWebSearchProvidersFromPublicArtifacts } from "./web-provider-public-artifacts.js";
import {
  resolvePluginWebSearchProviders,
  resolveRuntimeWebSearchProviders,
} from "./web-search-providers.runtime.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearBundledDiscoveryModeMemo();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

const PLUGIN_ID = "fixture-public-provider";
const artifacts = [
  ["web-search-contract-api.js", "WebSearchProvider"],
  ["web-fetch-contract-api.js", "WebFetchProvider"],
  ["web-fetch-provider.js", "WebFetchProvider"],
  ["document-extractor.js", "DocumentExtractor"],
  ["web-content-extractor.js", "WebContentExtractor"],
] as const;

function environment(marker: string) {
  const root = dirs.make("openclaw-public-artifact-env-");
  const bundledDir = path.join(root, "bundled");
  const pluginDir = path.join(bundledDir, PLUGIN_ID);
  const workspaceDir = path.join(root, "workspace");
  const evaluationsPath = path.join(root, "evaluations.log");
  fs.mkdirSync(workspaceDir);
  fs.writeFileSync(evaluationsPath, "");
  const manifest = {
    id: PLUGIN_ID,
    enabledByDefault: true,
    configSchema: { type: "object", additionalProperties: false },
    contracts: {
      webSearchProviders: [PLUGIN_ID],
      webFetchProviders: [PLUGIN_ID],
      documentExtractors: [PLUGIN_ID],
      webContentExtractors: [PLUGIN_ID],
    },
  };
  writeArtifacts(pluginDir, {
    "openclaw.plugin.json": manifest,
    "package.json": { type: "commonjs", openclaw: { extensions: ["./index.js"] } },
    "index.js":
      "throw new Error('Public artifact resolution must not activate the runtime entry');\n",
  });
  for (const [basename, suffix] of artifacts) {
    fs.writeFileSync(
      path.join(pluginDir, basename),
      `require('node:fs').appendFileSync(${JSON.stringify(evaluationsPath)}, ${JSON.stringify(`${basename}\n`)});
module.exports.createFixture${suffix} = () => ({
  id: ${JSON.stringify(PLUGIN_ID)}, label: ${JSON.stringify(marker)}, hint: '',
  envVars: [], placeholder: '', signupUrl: '', credentialPath: 'apiKey',
  getCredentialValue() {}, setCredentialValue() {}, createTool() { return null; },
  mimeTypes: ['application/pdf'], extract: async () => ({ text: ${JSON.stringify(marker)} }),
});\n`,
    );
  }
  return {
    env: {
      VITEST: "true",
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_BUNDLED_PLUGINS_DIR: bundledDir,
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
    },
    workspaceDir,
    manifestRecords: [createPluginManifestRecordFixture({ ...manifest, rootDir: pluginDir })],
    evaluations: () => fs.readFileSync(evaluationsPath, "utf8").split("\n").filter(Boolean),
  };
}

function useProcessEnvironment(fixture: Pick<Resolution, "env">) {
  for (const [key, value] of Object.entries(fixture.env)) {
    vi.stubEnv(key, value);
  }
}

function resolution(fixture: ReturnType<typeof environment>, allow = [PLUGIN_ID]) {
  return {
    env: fixture.env,
    workspaceDir: fixture.workspaceDir,
    manifestRecords: fixture.manifestRecords,
    onlyPluginIds: [PLUGIN_ID],
    config: { plugins: { allow, entries: { [PLUGIN_ID]: { enabled: true } } } },
  };
}

type Resolution = ReturnType<typeof resolution>;
const setupResolvers = [
  ["web-search-contract-api.js", resolvePluginWebSearchProviders],
  ["web-fetch-contract-api.js", resolvePluginWebFetchProviders],
] as const;
type Providers = { label: string }[];
type Resolver = (params: Resolution) => Providers | Promise<Providers>;
const fromProcess =
  (resolve: Resolver): Resolver =>
  (params) => {
    useProcessEnvironment(params);
    return resolve(params);
  };
const resolvers: ReadonlyArray<readonly [string, Resolver]> = [
  ...setupResolvers.map(
    ([artifact, resolve]) =>
      [artifact, (params: Resolution) => resolve({ ...params, mode: "setup" })] as const,
  ),
  ["web-search-contract-api.js", resolveRuntimeWebSearchProviders],
  ["web-fetch-provider.js", resolveRuntimeWebFetchProviders],
  ["web-fetch-provider.js", resolvePluginWebFetchProvidersAsync],
  ["document-extractor.js", fromProcess(resolvePluginDocumentExtractors)],
  ["web-content-extractor.js", fromProcess(resolvePluginWebContentExtractors)],
];

describe("public artifact environment ownership", () => {
  it.each(["missing", "nonbundled"] as const)(
    "does not substitute a stock provider for a %s prepared owner",
    async (kind) => {
      const fixture = environment("stock");
      useProcessEnvironment(fixture);
      await using cache = createPluginCache();
      withPluginCache(cache, () => {
        expect(
          resolveBundledWebSearchProvidersFromPublicArtifacts({
            ...resolution(fixture),
            manifestRecords:
              kind === "missing"
                ? []
                : fixture.manifestRecords.map((record) => ({
                    ...record,
                    origin: "global" as const,
                  })),
          }),
        ).toBeNull();
      });
      expect(fixture.evaluations()).toEqual([]);
    },
  );

  it.each(resolvers)("reuses caller-owned %s artifacts (%#)", async (artifact, resolve) => {
    const ambient = environment("ambient");
    const caller = environment("caller");
    useProcessEnvironment(ambient);
    await using cache = createPluginCache();
    await withPluginCache(cache, async () => {
      for (const [fixture, expected] of [
        [caller, "caller"],
        [ambient, "ambient"],
        [caller, "caller"],
      ] as const) {
        const providers = await resolve(resolution(fixture));
        expect(providers.map((provider) => provider.label)).toEqual([expected]);
      }
    });
    expect(ambient.evaluations()).toEqual([artifact]);
    expect(caller.evaluations()).toEqual([artifact]);
  });

  describe.each(setupResolvers)("%s compatibility", (_artifact, resolve) => {
    it.each(["compat", "allowlist"] as const)(
      "uses the caller's %s policy instead of the opposite process policy",
      async (mode) => {
        const ambient = environment("ambient");
        const caller = environment("caller");
        useProcessEnvironment(ambient);
        writeConfigMachineState(
          "plugins.bundledDiscovery",
          mode === "compat" ? "allowlist" : "compat",
          { env: ambient.env },
        );
        writeConfigMachineState("plugins.bundledDiscovery", mode, { env: caller.env });
        clearBundledDiscoveryModeMemo();
        await using cache = createPluginCache();
        withPluginCache(cache, () => {
          expect(
            resolve({ ...resolution(caller, ["another-plugin"]), mode: "setup" }).map(
              (entry) => entry.label,
            ),
          ).toEqual(mode === "compat" ? ["caller"] : []);
        });
      },
    );
  });
});
