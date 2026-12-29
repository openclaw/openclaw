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
import {
  remapExplicitSkillSelectionPath,
  remapSkillReferencePaths,
  resolveSandboxSkillRuntimeInputs,
} from "./sandbox-skills.js";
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
    const gatewayCatalogPath = "/host/plugin/agents/reviewer.md";
    const gatewayCanonicalPath = "/host/plugin/admitted/reviewer.md";
    const flatPaths = [
      { name: "reviewer", file: "/host/agents/reviewer.md" },
      { name: "declared", file: "/host/declared/SKILL.md" },
      { name: "nested", file: "/host/skills/hidden/reviewer.md" },
    ];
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
          {
            ...usagePath("hidden-gateway", gatewayCanonicalPath),
            sourceFilePath: gatewayCatalogPath,
            resourceScope: "file" as const,
          },
          {
            ...usagePath("hidden-workspace", gatewayCanonicalPath),
            resourceScope: "file" as const,
          },
          ...flatPaths.map(({ name, file }) => ({
            ...usagePath(name, file),
            resourceScope: "file" as const,
          })),
        ],
      },
      {
        ...snapshot,
        skills: [
          ...snapshot.skills,
          { name: "hidden" },
          { name: "hidden-gateway", gatewayFilePath: gatewayCatalogPath },
          { name: "hidden-workspace" },
          ...flatPaths.map(({ name }) => ({ name })),
        ],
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
    for (const { name, file } of flatPaths) {
      const virtual = `workspace-skill://workspace/${name}/SKILL.md`;
      const target = deliveredPath(name);
      expect(
        remapSkillReferencePaths("Read " + file + ". Next step.", runtime.skillUsagePaths),
      ).toBe("Read " + target + ". Next step.");
      expect(remapSkillReferencePaths(virtual + ".", runtime.skillUsagePaths)).toBe(target + ".");
      expect(
        remapSkillReferencePaths(
          `Read "${file}", file://${file}, ${virtual} and [instructions](${file}).`,
          runtime.skillUsagePaths,
        ),
      ).toBe(`Read "${target}", file://${target}, ${target} and [instructions](${target}).`);
      expect(
        remapSkillReferencePaths(
          `Read [usage](${file}#usage), file://${file}#usage and ${virtual}#usage.`,
          runtime.skillUsagePaths,
        ),
      ).toBe(`Read [usage](${target}#usage), file://${target}#usage and ${target}#usage.`);
      const companion = `workspace-skill://workspace/${name}/references/setup.md`;
      expect(remapSkillReferencePaths(companion, runtime.skillUsagePaths)).toBe(companion);
    }
    for (const reference of [
      gatewayCatalogPath + ".bak",
      "/host/plugin/agents/other.md",
      "/host/plugin/admitted/other.md",
      "workspace-skill://workspace/hidden-gateway/SKILL.md",
      "/host/agents/reviewer.md.bak",
      "/host/agents/reviewer.md.bak#usage",
      "/host/agents/reviewer.md-notes#usage",
      "prefix#/host/agents/reviewer.md#usage",
      "/host/agents/reviewer.md/notes",
      "/host/agents/reviewer-other.md",
      "/prefix/host/agents/reviewer.md",
      "/host/declared/private.txt",
    ]) {
      expect(remapSkillReferencePaths(reference, runtime.skillUsagePaths)).toBe(reference);
    }
    const selections = [
      ["demo-2", hostSkillPath, "workspace"],
      ["gateway-demo", hostSkillPath, "gateway"],
      ["hidden-2", hiddenSkillPath, "workspace"],
      ["hidden-gateway", gatewayCanonicalPath, "gateway"],
      ["hidden-workspace", gatewayCanonicalPath, "workspace"],
    ] as const;
    for (const paths of [runtime.skillUsagePaths, runtime.skillUsagePaths?.toReversed()]) {
      for (const reference of [gatewayCatalogPath, gatewayCanonicalPath]) {
        expect
          .soft(remapSkillReferencePaths(reference, paths))
          .toBe(deliveredPath("hidden-gateway"));
      }
      expect
        .soft(
          remapSkillReferencePaths("workspace-skill://workspace/hidden-workspace/SKILL.md", paths),
        )
        .toBe(deliveredPath("hidden-workspace"));
      const remapped = selections.map(([name, filePath, host]) =>
        remapExplicitSkillSelectionPath(
          recordExplicitSkillSelectionFileHost({ name, path: filePath }, host),
          paths,
        ),
      );
      expect
        .soft(remapped)
        .toEqual(
          ["demo", "gateway-demo", "hidden", "hidden-gateway", "hidden-workspace"].map((name) =>
            deliveredPath(name),
          ),
        );
    }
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
