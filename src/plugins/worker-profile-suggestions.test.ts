import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";

const loadManifestMetadataSnapshot = vi.hoisted(() => vi.fn());
vi.mock("./manifest-contract-eligibility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./manifest-contract-eligibility.js")>()),
  loadManifestMetadataSnapshot,
}));

import { resolveSuggestedWorkerProfiles } from "./worker-profile-suggestions.js";

const LEGACY_ARTIFACT =
  'export async function discoverWorkerProfile({ refresh }) { return { id: "cloud", profile: { provider: "fixture", settings: { refreshed: refresh === true } } }; }\n';
const LIST_ARTIFACT =
  "export async function discoverWorkerProfiles({ refresh, profiles }) { return [" +
  '{ id: "aws", profile: { provider: "fixture", settings: { refreshed: refresh === true, configured: Object.keys(profiles) } } },' +
  '{ id: "taken", profile: { provider: "fixture" } },' +
  '{ id: "aws", profile: { provider: "fixture", settings: { duplicate: true } } }' +
  "]; }\n";

describe.each([
  ["legacy single", LEGACY_ARTIFACT],
  ["list", LIST_ARTIFACT],
])("worker profile discovery public artifact (%s)", (kind, artifact) => {
  let root: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-worker-profile-discovery-"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(root, "index.js"), 'throw new Error("runtime must stay lazy");\n');
    fs.writeFileSync(path.join(root, "worker-profile-api.js"), artifact);
    loadManifestMetadataSnapshot.mockReturnValue(
      createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "fixture",
            rootDir: root,
            source: path.join(root, "index.js"),
            origin: "bundled",
            activation: { onStartup: false },
            contracts: { workerProviders: ["fixture"], workerProfileSuggestions: ["fixture"] },
          },
        ],
      }),
    );
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("loads only the declared discovery artifact and forwards refresh", async () => {
    for (const refresh of [false, true]) {
      const suggestions = await resolveSuggestedWorkerProfiles({ config: {}, refresh });
      expect(suggestions[0]).toEqual(
        kind === "list"
          ? {
              id: "aws",
              profile: { provider: "fixture", settings: { refreshed: refresh, configured: [] } },
            }
          : { id: "cloud", profile: { provider: "fixture", settings: { refreshed: refresh } } },
      );
    }
  });

  it("keeps legacy suppression and drops duplicate or configured ids from lists", async () => {
    const suggestions = await resolveSuggestedWorkerProfiles({
      config: { cloudWorkers: { profiles: { taken: { provider: "fixture" } } } },
    });
    expect(suggestions).toEqual(
      kind === "list"
        ? [
            {
              id: "aws",
              profile: {
                provider: "fixture",
                settings: { refreshed: false, configured: ["taken"] },
              },
            },
          ]
        : [],
    );
  });

  it.each([
    { plugins: { enabled: false } },
    { plugins: { entries: { fixture: { enabled: false } } } },
    { plugins: { deny: ["fixture"] } },
    { plugins: { allow: ["other"] } },
  ] satisfies OpenClawConfig[])("respects disabled discovery owners: %j", async (config) => {
    expect(await resolveSuggestedWorkerProfiles({ config })).toEqual([]);
  });
});
