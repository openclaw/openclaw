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

// mock-isolation: Selection materialization needs instructions, not bundle validation.
vi.mock("../library/bundle.js", () => {
  throw new Error("Skill selection must not load manifest validation");
});
// mock-isolation: Selection and discovery do not validate protocol schemas.
vi.mock("typebox", () => {
  throw new Error("Skill selection must not load TypeBox");
});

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
    startedAtMs: Date.now(),
    nativeMode: "auto",
    path: "",
    released: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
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
  const pin = {
    skillId: "00000000-0000-4000-8000-000000000001",
    revision: "a".repeat(64),
    name: "selected-guide",
    ownerProfileId: null,
  };
  const selectedDir = path.join(
    workspaceDir,
    "skill-library",
    pin.skillId,
    "revisions",
    pin.revision,
  );
  await writeSkill({ dir: selectedDir, name: "guide", description: "Selected instructions" });
  await expect(
    worker.read({
      kind: "library",
      nativeMode: "off",
      input: {
        kind: "selection",
        selections: [pin],
        revisions: [{ description: "Selected instructions", slug: "guide" }],
        stateDir: workspaceDir,
      },
    }),
  ).resolves.toMatchObject({
    kind: "library",
    result: {
      kind: "selection",
      entries: [
        {
          skill: {
            name: pin.name,
            description: "Selected instructions",
            filePath: path.join(selectedDir, "SKILL.md"),
          },
          librarySlug: "guide",
        },
      ],
    },
  });
});
