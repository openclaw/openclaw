import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import {
  captureSkillsDiscoveryEnvironment,
  type SkillsDiscoveryInput,
  type SkillsDiscoveryOutput,
} from "./discovery-worker-contract.js";

const worker = vi.hoisted(() => ({
  evaluateManifestBundle: vi.fn(),
  evaluateProtocolSchemas: vi.fn(),
  read: undefined as
    | ((input: SkillsDiscoveryInput) => SkillsDiscoveryOutput | Promise<SkillsDiscoveryOutput>)
    | undefined,
}));
vi.mock("../../infra/worker-task-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/worker-task-server.js")>()),
  serveWorkerTasks: (read: NonNullable<typeof worker.read>) => {
    worker.read = read;
  },
}));
// mock-isolation: File discovery must not load the Gateway's writable database owner.
vi.mock("../../state/openclaw-state-db.js", () => {
  throw new Error("Skill discovery must not load the writable shared-state database owner");
});
// mock-isolation: Prepared roots must not load another plugin metadata inventory.
vi.mock("../../plugins/plugin-metadata-snapshot.js", () => {
  throw new Error("Prepared skill discovery must not load plugin metadata discovery");
});
// mock-isolation: Skill scans do not read or validate interactive preview bundles.
vi.mock("../loading/plugin-skill-bundle.js", () => {
  throw new Error("Skill discovery must not load plugin skill preview readers");
});
// mock-isolation: Ordinary skill scans do not need status cards or registry links.
vi.mock("../discovery/status-files.js", () => {
  throw new Error("Skill scans must not load status readers");
});

// mock-isolation: Selection tasks must not load manifest validation or protocol schemas.
vi.mock("../library/bundle.js", async (importOriginal) => {
  worker.evaluateManifestBundle();
  return await importOriginal<typeof import("../library/bundle.js")>();
});
vi.mock(
  "../../../packages/gateway-protocol/src/schema/skill-library.js",
  async (importOriginal) => {
    worker.evaluateProtocolSchemas();
    return await importOriginal<
      typeof import("../../../packages/gateway-protocol/src/schema/skill-library.js")
    >();
  },
);

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it("scans workspace and prepared plugin skills without loading metadata discovery", async () => {
  const workspaceDir = temporary.make("discovery-worker-imports-");
  const skillRoot = path.join(workspaceDir, "skills");
  const skillDir = path.join(skillRoot, "fixture");
  await writeSkill({ dir: skillDir, name: "fixture", description: "Workspace instructions" });
  vi.stubEnv("PATH", "");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));

  await import("./discovery.worker.js");
  if (!worker.read) {
    throw new Error("Discovery worker did not register its task handler");
  }
  const result = await worker.read({
    kind: "scan",
    nativeMode: "auto",
    path: "",
    requests: [
      {
        key: "workspace",
        environment: captureSkillsDiscoveryEnvironment(),
        selection: {
          kind: "selected",
          request: {
            sourcePlan: {
              workspaceDir,
              managedSkillsDir: path.join(workspaceDir, "managed-skills"),
              pluginSkillRoots: [],
              roots: [{ dir: skillRoot, source: "openclaw-workspace", tier: "workspace" }],
            },
            limits: {
              maxCandidatesPerRoot: 10,
              maxSkillsLoadedPerSource: 10,
              maxSkillFileBytes: 1024,
            },
            additionalBins: [],
          },
        },
      },
    ],
  });
  expect(result).toMatchObject({
    kind: "scan",
    results: [
      {
        key: "workspace",
        sources: {
          entries: [
            {
              skill: {
                name: "fixture",
                description: "Workspace instructions",
                filePath: path.join(skillDir, "SKILL.md"),
              },
            },
          ],
          executionEntries: [],
          runtime: { platform: process.platform, bins: [] },
        },
      },
    ],
  });

  const plan = await worker.read({
    kind: "plan",
    input: {
      workspaceDir,
      environment: captureSkillsDiscoveryEnvironment(),
      acpRuntimeAvailable: false,
      pluginContributions: [
        { id: "fixture", origin: "config", rootDir: workspaceDir, roots: ["skills"] },
      ],
      options: {
        bundledSkillsDir: "",
        managedSkillsDir: path.join(workspaceDir, "managed-skills"),
        pluginSkillsDir: path.join(workspaceDir, "plugin-skills"),
      },
    },
  });
  expect(plan).toMatchObject({
    kind: "plan",
    plan: {
      pluginSkillRoots: [{ dir: skillRoot, rejectHardlinks: true }],
      roots: expect.arrayContaining([
        expect.objectContaining({ dir: skillRoot, source: "openclaw-extra", tier: "extra" }),
      ]),
    },
  });
  await expect(
    worker.read({
      kind: "library",
      nativeMode: "off",
      input: { kind: "selection", selections: [], revisions: [], stateDir: workspaceDir },
    }),
  ).resolves.toEqual({ kind: "library", result: { kind: "selection", entries: [] } });

  const skillId = "11111111-1111-4111-8111-111111111111";
  const revision = "a".repeat(64);
  const stateDir = path.join(workspaceDir, "state");
  const directory = path.join(stateDir, "skill-library", skillId, "revisions", revision);
  await writeSkill({ dir: directory, name: "guide", description: "Library instructions" });
  await expect(
    worker.read({
      kind: "library",
      nativeMode: "off",
      input: {
        kind: "selection",
        selections: [{ skillId, revision, name: "personal_guide", ownerProfileId: "owner" }],
        revisions: [{ description: "Library instructions", slug: "guide" }],
        stateDir,
      },
    }),
  ).resolves.toMatchObject({
    kind: "library",
    result: {
      kind: "selection",
      entries: [
        {
          skill: {
            name: "personal_guide",
            description: "Library instructions",
            baseDir: directory,
          },
          librarySlug: "guide",
          disableCommandDispatch: true,
        },
      ],
    },
  });
  expect(worker.evaluateManifestBundle).not.toHaveBeenCalled();
  expect(worker.evaluateProtocolSchemas).not.toHaveBeenCalled();

  await expect(
    worker.read({
      kind: "library",
      nativeMode: "off",
      input: { kind: "manifest", directory, manifestJson: "[]", revision },
    }),
  ).resolves.toMatchObject({
    kind: "library",
    result: {
      kind: "error",
      libraryCode: "INVALID_BUNDLE",
      error: { message: "Published skill manifest is invalid." },
    },
  });
  expect(worker.evaluateManifestBundle).toHaveBeenCalledTimes(1);
  expect(worker.evaluateProtocolSchemas).toHaveBeenCalledTimes(1);
});
