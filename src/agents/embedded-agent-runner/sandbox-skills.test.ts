import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { recordExplicitSkillSelectionFileHost } from "../../skills/discovery/skill-command-provenance.js";
import {
  createSyntheticSourceInfo,
  formatSkillsForPromptCore,
} from "../../skills/loading/skill-contract.js";
import { parseSkillsPromptCatalog } from "../../skills/loading/skill-prompt-catalog.js";
import { buildSkillSnapshotProjection } from "../../skills/loading/skill-snapshot-projection.js";
import { recordSkillFileHost, resolveSkillFileHost } from "../../skills/skill-file-host.js";
import type { SkillSnapshot } from "../../skills/types.js";
import { createAgentToolsSandboxContext } from "../test-helpers/agent-tools-sandbox-context.js";
import {
  remapExplicitSkillSelectionPath,
  remapSkillReferencePaths,
  resolveSandboxSkillRuntimeInputs,
} from "./sandbox-skills.js";
import { prepareEmbeddedSkills, preparePluginHarnessSkills } from "./skill-runtime.js";
import { prepareRuntimeSkillEntries, resolveRuntimeSkillsPrompt } from "./skills-prompt.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const hostSkillPath = "/usr/lib/node_modules/openclaw/skills/demo/SKILL.md";
const hostSkillBaseDir = "/usr/lib/node_modules/openclaw/skills/demo";
const workspaceSkill = recordSkillFileHost(
  {
    name: "demo",
    description: "Demo skill",
    filePath: hostSkillPath,
    baseDir: hostSkillBaseDir,
    source: "openclaw-bundled",
    sourceInfo: createSyntheticSourceInfo(hostSkillPath, {
      source: "openclaw-bundled",
      baseDir: hostSkillBaseDir,
    }),
    disableModelInvocation: false,
  },
  "workspace",
);
const snapshot: SkillSnapshot = {
  prompt: formatSkillsForPromptCore([workspaceSkill]),
  skills: [{ name: "demo" }],
  resolvedSkills: [workspaceSkill],
  discoverySkills: [workspaceSkill],
};
const deliveredPath = (name: string, file = "SKILL.md") =>
  `/workspace/.openclaw/sandbox-skills/skills/${name}/${file}`;

function usagePath(name: string, skillFile = hostSkillPath) {
  return {
    readPath: `/state/sandbox-skills/skills/${name}/SKILL.md`,
    skillFile,
    skillName: name,
    skillSource: "workspace" as const,
  };
}

const materializedSandbox = {
  enabled: true,
  workspaceAccess: "rw",
  containerWorkdir: "/workspace",
  skillsWorkspaceDir: "/state/sandbox-skills",
} as const;

type Sandbox = Parameters<typeof resolveSandboxSkillRuntimeInputs>[0]["sandbox"];
const runtimeParams = (sandbox: Sandbox, skillsSnapshot?: SkillSnapshot) => ({
  sandbox,
  skillsSnapshot,
  skillsAnchorWorkspace: "/workspace",
});
const resolveRuntime = (sandbox: Sandbox, skillsSnapshot?: SkillSnapshot) =>
  resolveSandboxSkillRuntimeInputs(runtimeParams(sandbox, skillsSnapshot));

async function promptFor(sandbox: Sandbox, skillsSnapshot?: SkillSnapshot) {
  const params = runtimeParams(sandbox, skillsSnapshot);
  const { skillEntries } = await prepareRuntimeSkillEntries(params);
  const { prompt } = await resolveRuntimeSkillsPrompt(params);
  return { prompt, skillEntries };
}

function remoteEligibility(platform: string, note: string, hasAnyBin = (_bins: string[]) => false) {
  return { remote: { platforms: [platform], note, hasBin: () => false, hasAnyBin } };
}

describe("resolveSandboxSkillRuntimeInputs", () => {
  it("serves only the bound immutable generation with its original description", async () => {
    const workspace = temps.make("sandbox-bound-skills-");
    const copies = ["demo-old", "demo-current"];
    for (const name of copies) {
      const directory = path.join(workspace, "skills", name);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(
        path.join(directory, "SKILL.md"),
        `---\nname: demo\ndescription: ${name}\n---\n${name}\n`,
      );
    }
    const retainedPath = path.join(workspace, "skills", "demo-old", "SKILL.md");
    const sandbox = {
      ...materializedSandbox,
      skillsWorkspaceDir: workspace,
      skillsSelectionBound: true,
      skillUsagePaths: [
        {
          readPath: retainedPath,
          skillFile: retainedPath,
          skillName: "demo",
          skillSource: "bundled" as const,
          sourceRevision: "a".repeat(64),
          sourceArtifact: "skills/demo",
        },
      ],
    };
    const inputs = resolveRuntime(sandbox, snapshot);
    expect(inputs.skillUsagePaths?.[0]?.sourceReadPath).toBeUndefined();
    const result = await promptFor(sandbox, snapshot);
    expect(result.skillEntries.map((entry) => entry.skill.filePath)).toEqual([retainedPath]);
    expect(result.prompt).toContain("demo-old");
    expect(result.prompt).not.toContain("demo-current");
    expect((await promptFor({ ...sandbox, skillUsagePaths: [] }, snapshot)).prompt).toBe("");
  });

  it("preserves session overrides through bound loading and both model prompt builders", async () => {
    const workspace = temps.make("sandbox-session-selection-");
    const selected = path.join(workspace, "skills", "demo", "SKILL.md");
    await fs.mkdir(path.dirname(selected), { recursive: true });
    await fs.writeFile(
      selected,
      "---\nname: demo\ndescription: Selected guest instructions\n---\nGuest body\n",
    );
    const sandbox = {
      ...createAgentToolsSandboxContext({ workspaceDir: workspace, skillsWorkspaceDir: workspace }),
      skillsSelectionBound: true,
      skillUsagePaths: [{ ...usagePath("demo"), readPath: selected }],
    };
    const config = { plugins: { enabled: false }, agents: { defaults: { skills: [] } } };
    for (const enabled of [true, false]) {
      const selectedSnapshot = { ...snapshot, skillOverrides: { demo: enabled } };
      const params = { ...runtimeParams(sandbox, selectedSnapshot), config, agentId: "main" };
      const entries = await prepareRuntimeSkillEntries(params);
      const prompt = await resolveRuntimeSkillsPrompt(params);
      const embedded = await prepareEmbeddedSkills({
        attempt: { config, skillsSnapshot: selectedSnapshot },
        effectiveWorkspace: workspace,
        sandbox,
        sessionAgentId: "main",
        includeCodeModeSkills: false,
        resolveSkillEnvironment: false,
      });
      expect(entries.skillEntries.map((entry) => entry.skill.filePath)).toEqual(
        enabled ? [selected] : [],
      );
      expect(entries.skillsSnapshot).toBeUndefined();
      expect(embedded.skillsSnapshotForRun?.skillOverrides).toEqual({ demo: enabled });
      for (const text of [prompt.prompt, embedded.skillsPrompt]) {
        if (enabled) {
          expect(text).toContain("Selected guest instructions");
          expect(text).toContain(deliveredPath("demo"));
        } else {
          expect(text).toBe("");
        }
        expect(text).not.toContain(hostSkillPath);
        expect(text).not.toContain("Demo skill");
      }
    }
  });

  it("delivers ready paths and a pending recovery notice through both prompt builders", async () => {
    const workspace = temps.make("sandbox-partial-selection-");
    const selected = path.join(workspace, "skills", "ready", "SKILL.md");
    await fs.mkdir(path.dirname(selected), { recursive: true });
    await fs.writeFile(
      selected,
      "---\nname: ready\ndescription: Ready guest helper\n---\nReady body\n",
    );
    const sandbox = {
      ...createAgentToolsSandboxContext({ workspaceDir: workspace, skillsWorkspaceDir: workspace }),
      skillsSelectionBound: true,
      skillsPending: 'Unavailable sandbox skills: "pending": Repair this OpenClaw installation.',
      skillUsagePaths: [{ ...usagePath("ready"), readPath: selected }],
    };
    const config = { plugins: { enabled: false } };
    const params = { ...runtimeParams(sandbox, snapshot), config, agentId: "main" };
    const prepared = await prepareRuntimeSkillEntries(params);
    expect(prepared.skillEntries.map((entry) => entry.skill.name)).toEqual(["ready"]);
    const prompt = await resolveRuntimeSkillsPrompt(params);
    const embedded = await prepareEmbeddedSkills({
      attempt: { config, skillsSnapshot: snapshot },
      effectiveWorkspace: workspace,
      sandbox,
      sessionAgentId: "main",
      includeCodeModeSkills: false,
      resolveSkillEnvironment: false,
    });
    for (const text of [prompt.prompt, embedded.skillsPrompt]) {
      expect(text).toContain("Ready guest helper");
      expect(text).toContain(sandbox.skillsPending);
      expect(text).not.toContain(hostSkillPath);
    }
  });

  it("prepares bound harness skills despite an unrelated read-only resource mount", async () => {
    const workspace = temps.make("sandbox-harness-bound-");
    const selected = path.join(workspace, "skills", "demo-revision", "SKILL.md");
    await fs.mkdir(path.dirname(selected), { recursive: true });
    await fs.writeFile(
      selected,
      "---\nname: demo\ndescription: Verified guest helper\n---\nGuest body\n",
    );
    const sandbox = {
      ...createAgentToolsSandboxContext({ workspaceDir: workspace, skillsWorkspaceDir: workspace }),
      skillsSelectionBound: true,
      skillsPending: 'Unavailable sandbox skills: "pending": Repair this OpenClaw installation.',
      skillUsagePaths: [{ ...usagePath("demo"), readPath: selected }],
      readOnlyResourceMounts: [{ hostPath: "/host/git-shim", containerPath: "/guest/git-shim" }],
    };
    const prepared = await preparePluginHarnessSkills({
      attempt: { config: { plugins: { enabled: false } }, skillsSnapshot: snapshot },
      effectiveWorkspace: workspace,
      sandbox,
      sessionAgentId: "main",
    });
    expect(prepared.skillsSnapshot?.prompt).toContain("Verified guest helper");
    expect(prepared.skillsSnapshot?.prompt).toContain(deliveredPath("demo-revision"));
    expect(prepared.skillsSnapshot?.prompt).toContain(sandbox.skillsPending);
    expect(prepared.skillsSnapshot?.prompt).not.toContain(hostSkillPath);
    expect(prepared.skillReferencePaths).toEqual([
      expect.objectContaining({
        skillFile: hostSkillPath,
        readPath: deliveredPath("demo-revision"),
      }),
    ]);
  });

  it.each([false, true])(
    "uses the anchor without materialized skills (sandbox: %s)",
    (sandboxed) => {
      const runtime = resolveRuntime(sandboxed ? { enabled: true } : undefined, snapshot);
      expect(runtime).toEqual({
        skillsSnapshot: sandboxed ? undefined : snapshot,
        skillsPromptWorkspaceDir: "/workspace",
        skillsWorkspaceDir: "/workspace",
        workspaceOnly: sandboxed,
      });
    },
  );

  it("maps materialized read paths while preserving original file identities", () => {
    const original = usagePath("demo", "/agent-workspace/skills/demo/SKILL.md");
    const runtime = resolveRuntime({ ...materializedSandbox, skillUsagePaths: [original] });
    expect(runtime.skillUsagePaths).toEqual([{ ...original, readPath: deliveredPath("demo") }]);
  });

  it.each([
    ["docker", "/openclaw"],
    ["podman", "/openclaw"],
    ["openshell", "/agent"],
  ])(
    "advertises prepared skills for a read-only /agent workdir on %s under %s",
    (backendId, root) => {
      const original = usagePath("demo", "/agent-workspace/skills/demo/SKILL.md");
      const runtime = resolveRuntime({
        enabled: true,
        backendId,
        workspaceAccess: "ro",
        containerWorkdir: "/agent",
        skillsWorkspaceDir: "/state/sandbox-skills",
        skillUsagePaths: [original],
      });
      expect(runtime.skillsPromptWorkspaceDir).toBe(root);
      expect(runtime.skillUsagePaths).toEqual([
        { ...original, readPath: `${root}/skills/demo/SKILL.md` },
      ]);
    },
  );

  it("refuses a session catalog that appears twice instead of keeping host locations", () => {
    const twice = { ...snapshot, prompt: `${snapshot.prompt}\n${snapshot.prompt}` };
    expect(() =>
      resolveRuntime({ ...materializedSandbox, skillUsagePaths: [usagePath("demo")] }, twice),
    ).toThrow("This session's skills catalog is unreadable. Start a new session.");
  });

  it("keeps the configured catalog when the sandbox receives every skill", () => {
    const skills = Array.from({ length: 60 }, (_, index) =>
      recordSkillFileHost(
        {
          ...workspaceSkill,
          name: `skill-${index}`,
          description: `Skill ${index}: ${"detail ".repeat(60)}`,
          filePath: `/host/skills/skill-${index}/SKILL.md`,
          baseDir: `/host/skills/skill-${index}`,
        },
        "workspace",
      ),
    );
    const produced = buildSkillSnapshotProjection({
      workspaceDir: "/workspace",
      eligible: skills.map((skill) => ({ skill, frontmatter: {} })),
      config: { skills: { limits: { maxSkillsPromptChars: 80_000 } } },
    });
    const sandboxed = resolveRuntime(
      {
        ...materializedSandbox,
        skillUsagePaths: skills.map((skill) => usagePath(skill.name, skill.filePath)),
      },
      produced,
    ).skillsSnapshot?.prompt;
    const descriptions = (prompt = "") =>
      [...prompt.matchAll(/<description>(.*)<\/description>/g)].map((match) => match[1]);
    expect(produced.prompt.length).toBeGreaterThan(18_000);
    expect(descriptions(sandboxed)).toEqual(descriptions(produced.prompt));
    const producerEntries = parseSkillsPromptCatalog(produced.prompt);
    expect(producerEntries.some((entry) => entry.location === deliveredPath(entry.name))).toBe(
      false,
    );
    expect(parseSkillsPromptCatalog(sandboxed ?? "").map((entry) => entry.location)).toEqual(
      producerEntries.map((entry) => deliveredPath(entry.name)),
    );
  });

  it("remaps workspace-hosted explicit references to the delivered sandbox copy", () => {
    const hiddenSkillPath = "/host/skills/hidden/SKILL.md";
    const gatewaySkill = recordSkillFileHost(
      { ...workspaceSkill, name: "gateway-demo" },
      "gateway",
    );
    const runtime = resolveRuntime(
      {
        ...materializedSandbox,
        skillUsagePaths: [
          usagePath("demo"),
          usagePath("gateway-demo"),
          usagePath("hidden", hiddenSkillPath),
        ],
      },
      {
        ...snapshot,
        skills: [...snapshot.skills, { name: "hidden" }],
        resolvedSkills: [workspaceSkill, gatewaySkill],
      },
    );
    expect(
      remapSkillReferencePaths(
        `Read workspace-skill://workspace/demo/SKILL.md, ${hostSkillPath}, workspace-skill://workspace/hidden/SKILL.md, workspace-skill://workspace/hidden/references/setup.md, ${hiddenSkillPath}, and /host/skills/hidden/references/setup.md before acting.`,
        runtime.skillUsagePaths,
      ),
    ).toBe(
      `Read ${deliveredPath("demo")}, ${deliveredPath("gateway-demo")}, ${deliveredPath("hidden")}, ${deliveredPath("hidden", "references/setup.md")}, ${deliveredPath("hidden")}, and ${deliveredPath("hidden", "references/setup.md")} before acting.`,
    );
    const selections = [
      ["demo-2", hostSkillPath, "workspace"],
      ["gateway-demo", hostSkillPath, "gateway"],
      ["hidden-2", hiddenSkillPath, "workspace"],
    ] as const;
    const remapped = selections.map(([name, filePath, host]) =>
      remapExplicitSkillSelectionPath(
        recordExplicitSkillSelectionFileHost({ name, path: filePath }, host),
        runtime.skillUsagePaths,
      ),
    );
    expect(remapped).toEqual(["demo", "gateway-demo", "hidden"].map((name) => deliveredPath(name)));
  });

  it.each([
    { label: "rebuilds sandbox prompts from materialized skill paths", skillsSnapshot: snapshot },
    {
      label: "keeps audited skills out of an explicitly empty sandbox snapshot",
      skillsSnapshot: { prompt: "", skills: [] },
    },
  ])("$label", async ({ skillsSnapshot }) => {
    const root = temps.make("openclaw-sandbox-skills-");
    const materializedWorkspace = path.join(root, "state", "sandbox-skills");
    const skillDir = path.join(materializedWorkspace, "skills", "demo");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      '---\nname: demo\ndescription: demo\nopenclaw: {"requires":{"anyBins":["sandboxbin"]}}\n---\n# demo\n',
      "utf8",
    );
    const skillsEligibility = remoteEligibility("linux", "sandbox", (bins) =>
      bins.includes("sandboxbin"),
    );

    const sandbox = {
      ...materializedSandbox,
      skillsEligibility,
      skillsWorkspaceDir: materializedWorkspace,
      skillUsagePaths: [{ ...usagePath("demo"), readPath: path.join(skillDir, "SKILL.md") }],
    };
    const runtime = resolveRuntime(sandbox, skillsSnapshot);
    const { prompt, skillEntries } = await promptFor(sandbox, skillsSnapshot);

    if (skillsSnapshot === snapshot) {
      expect(prompt).toContain(deliveredPath("demo"));
      const deliveredSkill = runtime.skillsSnapshot?.resolvedSkills?.[0];
      if (!deliveredSkill) {
        throw new Error("missing delivered sandbox skill");
      }
      expect(resolveSkillFileHost(deliveredSkill)).toBeUndefined();
    } else {
      expect(prompt).toBe("");
      expect(skillEntries).toEqual([]);
    }
    expect(prompt.replaceAll("\\", "/")).not.toContain(materializedWorkspace.replaceAll("\\", "/"));
    expect(prompt).not.toContain(hostSkillPath);
    expect(prompt).not.toContain("plugin-skills");
    expect(prompt.replaceAll("\\", "/")).not.toContain("/skills/canvas/SKILL.md");
  });
});
