import { beforeEach, expect, it, vi } from "vitest";
import { prepareEmbeddedSkills } from "../skill-runtime.js";

const prepare = (attempt: Parameters<typeof prepareEmbeddedSkills>[0]["attempt"]) =>
  prepareEmbeddedSkills({
    includeCodeModeSkills: true,
    attempt,
    effectiveWorkspace: "/tmp/workspace",
    sandbox: null,
    sessionAgentId: "main",
  });
const snapshot = () => ({ prompt: "skills prompt", skills: [] });
const detached = { sessionPersistence: "detached", disableTools: true, config: {} } as const;

const mocks = vi.hoisted(() => ({
  mapSandboxSkillEntriesForPrompt: vi.fn(),
  prepareInstalledSkillCatalog: vi.fn(),
  prepareWorkspaceSkills: vi.fn(async () => []),
}));

vi.mock("../../installed-skill-runtime.js", () => ({
  prepareInstalledSkillCatalog: mocks.prepareInstalledSkillCatalog,
}));

// mock-isolation: inject skill entries without filesystem discovery while testing startup.
vi.mock("../../../skills/loading/workspace-skill-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../skills/loading/workspace-skill-loader.js")>()),
  prepareWorkspaceSkills: mocks.prepareWorkspaceSkills,
}));

vi.mock("../sandbox-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sandbox-skills.js")>()),
  mapSandboxSkillEntriesForPrompt: mocks.mapSandboxSkillEntriesForPrompt,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prepareInstalledSkillCatalog.mockReset().mockReturnValue([]);
});

it.each([
  { operation: "settled-tool-finalization" },
  { ...detached, modelRun: true },
  { ...detached, promptMode: "none" },
] as const)("does not prepare skills or resolve their environment for %j", async (attempt) => {
  expect(await prepare(attempt)).toMatchObject({
    skillsPrompt: "",
    skillsSnapshotForRun: undefined,
    codeModeSkills: [],
  });
  for (const mock of Object.values(mocks)) {
    expect(mock).not.toHaveBeenCalled();
  }
});

it.each([
  ["durable", true, true],
  ["detached", false, true],
  ["detached", true, false],
] as const)(
  "preserves skills (persistence=%s, raw=%s, disableTools=%s)",
  async (sessionPersistence, modelRun, disableTools) => {
    const prepared = await prepare({
      sessionPersistence,
      modelRun,
      disableTools,
      config: {},
      skillsSnapshot: snapshot(),
    });

    expect(prepared.skillsPrompt).toBe("skills prompt");
  },
);
