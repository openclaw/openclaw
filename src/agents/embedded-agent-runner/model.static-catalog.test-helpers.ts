import type { Mock } from "vitest";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";

export function setManifestPlugins(
  mocks: { loadBundledPluginManifestRegistry: Mock },
  plugins: Array<{ id: string; origin?: string }>,
) {
  mocks.loadBundledPluginManifestRegistry.mockReturnValue({ plugins });
}

export function createManifestRecord(
  id: string,
  overrides: Partial<PluginManifestRecord>,
): PluginManifestRecord {
  const rootDir = `/fixtures/${id}`;
  return {
    id,
    origin: "bundled",
    channels: [],
    providers: [],
    cliBackends: [],
    skills: [],
    hooks: [],
    rootDir,
    source: `${rootDir}/index.ts`,
    manifestPath: `${rootDir}/openclaw.plugin.json`,
    ...overrides,
  };
}
