import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { mergeNativeCommandSpecs } from "../../auto-reply/commands-registry.js";
import { createSkillCommandLoaders } from "../../auto-reply/reply/skill-command-loaders.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { readWorkspaceSkillSources } from "../loading/workspace-skill-source-reader.js";
import { resolveWorkspaceSkillSourcePlan } from "../loading/workspace-skill-sources.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import { registerNodeSkillWorkspace } from "../test-support/node-skill-workspace.js";
import { createFixtureSkillEntry } from "../test-support/test-helpers.js";
import { resolveWorkshopSkillsDir } from "../test-support/workshop-config.test-support.js";
import {
  expandExplicitSkillReferences,
  listSkillCommandsForWorkspace,
  listSkillCommandsForAgents,
  prepareSkillCommandsForAgents,
  resolveSkillCommandInvocation,
} from "./chat-commands.js";
import {
  buildWorkspaceSkillCommandSpecs,
  prepareWorkspaceSkillCommandSpecs,
} from "./command-specs.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));

function putSkill(dir: string, name: string, description = name, metadata?: string) {
  return writeSkill({ dir: path.join(dir, name), name, description, metadata });
}

function configFor(
  entries: NonNullable<OpenClawConfig["agents"]>["entries"],
  skills?: OpenClawConfig["skills"],
): OpenClawConfig {
  return {
    plugins: { allow: ["skill-workshop"] },
    agents: { entries },
    ...(skills ? { skills } : {}),
  };
}

const bridge = () => ({ readFile: vi.fn(), writeFile: vi.fn(), stat: vi.fn() });

const skillNames = (commands: readonly { skillName: string }[]) =>
  commands.map((command) => command.skillName);
const commandLoaders = (params: Parameters<typeof createSkillCommandLoaders>[1]) =>
  createSkillCommandLoaders(() => import("./chat-commands.runtime.js"), params);

async function remoteFixture(name: string, description: string, bins?: string[]) {
  const root = tempDirs.make("remote-skill-commands-");
  const gateway = path.join(root, "missing-gateway-workspace");
  const remote = path.join(root, "remote");
  await putSkill(path.join(remote, "skills"), name, description);
  const cfg = configFor({ main: { workspace: gateway, ...(bins ? {} : { skills: [name] }) } });
  const release = registerAgentWorkspaceAccess(gateway, {
    bridge: bridge(),
    loadSkills: async (request) => ({
      ...(await readWorkspaceSkillSources({
        ...request,
        sourcePlan:
          bins && request.sourcePlan.roots.length === 0
            ? request.sourcePlan
            : resolveWorkspaceSkillSourcePlan(remote, { workspaceOnly: true }),
      })),
      ...(bins ? { runtime: { platform: process.platform, bins } } : {}),
    }),
  });
  return { root, cfg, release, params: { workspaceDir: gateway, cfg, agentId: "main" } };
}

async function withBundledDir(root: string, run: () => Promise<void>) {
  const bundledSkillsDir = path.join(root, "bundled");
  await fs.mkdir(bundledSkillsDir);
  await withEnvAsync(
    { OPENCLAW_STATE_DIR: root, OPENCLAW_BUNDLED_SKILLS_DIR: bundledSkillsDir },
    run,
  );
}

function menuNames(cfg: OpenClawConfig, workspace: string) {
  const agentMenu = listSkillCommandsForAgents({ cfg, agentIds: ["main"] });
  const workspaceMenu = listSkillCommandsForWorkspace({
    cfg,
    workspaceDir: workspace,
    agentId: "main",
  });
  expect(skillNames(workspaceMenu)).toEqual(skillNames(agentMenu));
  return skillNames(agentMenu);
}

describe("skill command discovery through workspace loading", () => {
  function registerEntry(root: string, entry: ReturnType<typeof createFixtureSkillEntry>) {
    return registerAgentWorkspaceAccess(root, {
      bridge: bridge(),
      loadSkills: async () => ({
        entries: [entry],
        executionEntries: [],
        runtime: { platform: process.platform, bins: [] },
      }),
    });
  }

  it.for(["regular", "case alias", "empty", "whitespace", "relative"] as const)(
    "matches synchronous command identity for path kind %s",
    async (kind, context) => {
      const root = tempDirs.make("skill-command-path-");
      const dir = path.join(root, "workspace");
      await fs.mkdir(dir);
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, "Guide");
      const alias = path.join(root, "WORKSPACE", "SKILL.md");
      if (kind === "case alias" && !nodeFs.existsSync(alias)) {
        context.skip();
      }
      const entry = createFixtureSkillEntry("guide");
      entry.skill.baseDir = dir;
      entry.skill.filePath = {
        regular: file,
        "case alias": alias,
        empty: "",
        whitespace: "  ",
        relative: path.relative(process.cwd(), file),
      }[kind];
      if (kind === "case alias") {
        entry.frontmatter = { "command-dispatch": "tool", "command-tool": "session_status" };
      }
      const release = registerEntry(root, entry);
      try {
        const config = { skills: { allowBundled: [] }, plugins: { enabled: false } };
        const expected = buildWorkspaceSkillCommandSpecs(root, { entries: [entry], config });
        expect(expected).toHaveLength(1);
        expect(await prepareWorkspaceSkillCommandSpecs(root, { eligibility: {}, config })).toEqual(
          expected,
        );
      } finally {
        release();
      }
    },
  );

  it("refreshes a symlink, preserves an unavailable file and rejects expired preparation", async () => {
    const root = tempDirs.make("skill-command-path-");
    const entry = createFixtureSkillEntry("guide");
    const link = path.join(root, "SKILL.md");
    entry.skill.filePath = link;
    entry.skill.baseDir = root;
    const release = registerEntry(root, entry);
    const prepare = (skillFilter?: string[], assertCurrent?: () => void) =>
      prepareWorkspaceSkillCommandSpecs(
        root,
        {
          eligibility: {},
          config: { skills: { allowBundled: [] }, plugins: { enabled: false } },
          skillFilter,
        },
        assertCurrent,
      );
    try {
      const first = path.join(root, "first.md");
      const second = path.join(root, "second.md");
      await fs.writeFile(first, "Guide");
      await fs.symlink(first, link);
      using lookups = vi.spyOn(nodeFs, "realpath");
      expect(await prepare([])).toEqual([]);
      expect(await prepare(["", "  "])).toEqual([]);
      expect(lookups.mock.calls.some(([file]) => file === link)).toBe(false);
      expect(await prepare([" guide "])).toMatchObject([{ skillFile: await fs.realpath(first) }]);
      await fs.rename(first, second);
      expect(await prepare()).toMatchObject([{ skillFile: link }]);
      await fs.unlink(link);
      await fs.symlink(second, link);
      expect(await prepare()).toMatchObject([{ skillFile: await fs.realpath(second) }]);
      lookups.mockClear();
      await expect(
        prepare(undefined, () => {
          if (lookups.mock.calls.some(([file]) => file === link)) {
            throw new Error("expired");
          }
        }),
      ).rejects.toThrow("expired");
    } finally {
      release();
    }
  });

  it("advertises agent-local aliases and omits shortcuts that select different skills", async () => {
    const root = tempDirs.make("agent-skill-command-collision-");
    const prefix = "a".repeat(31);
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    for (const [workspace, names] of [
      [first, ["code-review", "manual", `${prefix}-one`]],
      [
        second,
        ["code_review", "code_review_2", "code-review", "code-review-3", "manual", `${prefix}-two`],
      ],
    ] as const) {
      await Promise.all(names.map((name) => putSkill(path.join(workspace, "skills"), name)));
    }
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { first: { workspace: first }, second: { workspace: second } },
      },
      plugins: { enabled: false },
      skills: { allowBundled: [], load: { watch: false } },
    };
    await withBundledDir(root, async () => {
      const shared = await prepareSkillCommandsForAgents({ cfg, agentIds: ["first", "second"] });
      const local = await prepareSkillCommandsForAgents({ cfg, agentIds: ["second"] });
      expect(local.find((cmd) => cmd.skillName === `${prefix}-two`)?.name).toBe(`${prefix}_`);
      expect(shared.find((cmd) => cmd.skillName === "code-review-3")?.name).toBe("code_review_3_2");
      for (const cmd of shared) {
        expect(
          resolveSkillCommandInvocation({
            commandBodyNormalized: `/${cmd.name}`,
            skillCommands: local,
          })?.command.skillName,
        ).toBe(cmd.skillName);
      }
      expect(shared.map((cmd) => cmd.name).toSorted()).toEqual([
        "code_review_2",
        "code_review_3",
        "code_review_3_2",
        "manual",
      ]);
      for (const [id, dir] of [
        ["first", first],
        ["second", second],
      ] as const) {
        const commands =
          id === "second" ? local : await prepareSkillCommandsForAgents({ cfg, agentIds: [id] });
        const manual = resolveSkillCommandInvocation({
          commandBodyNormalized: "/manual",
          skillCommands: commands,
        });
        expect(manual?.command.skillFile).toBe(
          await fs.realpath(path.join(dir, "skills/manual/SKILL.md")),
        );
      }
    });
  });

  it("keeps a numbered alias that only one agent uses and reserves a genuinely ambiguous alias", async () => {
    const root = tempDirs.make("shared-skill-alias-");
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const common = path.join(root, "common");
    await putSkill(common, "code-review");
    await putSkill(path.join(first, "skills"), "code_review");
    await fs.mkdir(second);
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { first: { workspace: first }, second: { workspace: second } },
      },
      plugins: { enabled: false },
      skills: { allowBundled: [], load: { extraDirs: [common], watch: false } },
    };
    const reserved = new Set<string>();
    const shared = await prepareSkillCommandsForAgents({ cfg, collectReservedNames: reserved });
    expect(shared.map(({ name, skillName }) => [name, skillName])).toEqual([
      ["code_review_2", "code-review"],
    ]);
    for (const [agentId, expected] of [
      ["first", "code-review"],
      ["second", undefined],
    ] as const) {
      const local = await prepareSkillCommandsForAgents({ cfg, agentIds: [agentId] });
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: "/code_review_2",
          skillCommands: local,
        })?.command.skillName,
      ).toBe(expected);
    }
    const plugin = { name: "code_review", description: "Plugin command", acceptsArgs: false };
    const other = { ...plugin, name: "other" };
    expect(
      mergeNativeCommandSpecs({
        primary: [],
        secondary: [plugin, other],
        reservedSecondaryNames: reserved,
      }),
    ).toEqual([other]);
  });

  it("discovers remote skills while keeping live and retired native menus Gateway-only", async () => {
    const { root, cfg, release, params } = await remoteFixture("hello", "Remote command");
    const gatewaySkills = path.join(root, "gateway-skills");
    const menuConfig = configFor(
      {
        main: {
          workspace: params.workspaceDir,
          skills: ["hello", "gateway-command", "workspace-command"],
        },
      },
      { load: { extraDirs: [gatewaySkills] } },
    );
    try {
      expect(skillNames(await prepareSkillCommandsForAgents({ cfg, agentIds: ["main"] }))).toEqual([
        "hello",
      ]);
      expect(listSkillCommandsForAgents({ cfg, agentIds: ["main"] })).toEqual([]);
      expect(skillNames(await commandLoaders(params).loadSkillCommands!())).toEqual(["hello"]);
      await putSkill(gatewaySkills, "gateway-command", "Gateway-owned command");
      await putSkill(path.join(params.workspaceDir, "skills"), "workspace-command", "Stale copy");
      expect(menuNames(menuConfig, params.workspaceDir)).toEqual(["gateway-command"]);
    } finally {
      release();
    }
    await expect(prepareSkillCommandsForAgents({ cfg, agentIds: ["main"] })).rejects.toThrow(
      "stopped or not ready",
    );
    expect(menuNames(menuConfig, params.workspaceDir)).toEqual(["gateway-command"]);
  });

  it("loads Gateway bundled instructions with Harness binary eligibility despite a workspace collision", async () => {
    const { root, release, params } = await remoteFixture("control-ui", "Workspace replacement", [
      "remote-dashboard-helper",
    ]);
    const bundled = path.join(root, "gateway-bundled");
    try {
      await putSkill(
        bundled,
        "control-ui",
        "Gateway bundled dashboard",
        '{"openclaw":{"requires":{"bins":["remote-dashboard-helper"]}}}',
      );
      await withEnvAsync({ OPENCLAW_BUNDLED_SKILLS_DIR: bundled }, async () => {
        const loaders = commandLoaders(params);
        expect(await loaders.loadSkillCommands!()).toEqual([
          expect.objectContaining({
            skillName: "control-ui",
            description: "Workspace replacement",
          }),
        ]);
        expect(await loaders.loadBundledSkillCommand!("control-ui")).toMatchObject({
          skillSource: "bundled",
          description: "Gateway bundled dashboard",
          skillFile: await fs.realpath(path.join(bundled, "control-ui", "SKILL.md")),
        });
        const filtered = commandLoaders({ ...params, skillFilter: ["another-skill"] });
        expect(await filtered.loadBundledSkillCommand!("control-ui")).toBeUndefined();
        expect(await loaders.loadBundledSkillCommand!("../control-ui")).toBeUndefined();
      });
    } finally {
      release();
    }
  });

  it.each(["workspace", "workshop"] as const)(
    "applies the allowlist to %s skills without loading another agent's skills",
    async (source) => {
      const root = tempDirs.make("openclaw-skill-command-discovery-");
      const workspaceDir = path.join(root, "workspace");
      const config = configFor(
        {
          alpha: {
            agentDir: path.join(root, "alpha"),
            workspace: workspaceDir,
            skills: ["allowed"],
          },
          beta: { agentDir: path.join(root, "beta"), workspace: workspaceDir },
        },
        { allowBundled: [], entries: { disabled: { enabled: false } } },
      );
      const skillRoot =
        source === "workshop"
          ? resolveWorkshopSkillsDir(config, "alpha")
          : path.join(workspaceDir, "skills");
      await putSkill(path.join(workspaceDir, "skills"), "allowed");
      for (const name of ["hidden", "disabled"]) {
        await putSkill(skillRoot, name);
      }
      await putSkill(resolveWorkshopSkillsDir(config, "beta"), "beta-only");
      await withBundledDir(root, async () => {
        const params = { workspaceDir, cfg: config, agentId: "alpha" };
        const skillCommands = listSkillCommandsForWorkspace(params);
        const allSkillCommands = listSkillCommandsForWorkspace({
          ...params,
          includeAllowlistHidden: true,
        });
        const visible = source === "workshop" ? ["allowed", "hidden"] : ["allowed"];
        expect(skillNames(skillCommands)).toEqual(visible);
        expect(await prepareSkillCommandsForAgents({ cfg: config, agentIds: ["alpha"] })).toEqual(
          skillCommands,
        );
        expect(skillNames(allSkillCommands)).toEqual(["allowed", "hidden"]);
        for (const text of source === "workshop"
          ? []
          : ["Use $hidden for this task.", "/hidden run it", "/skill hidden run it"]) {
          expect(expandExplicitSkillReferences({ text, skillCommands, allSkillCommands })).toEqual({
            body: text,
            error:
              'Skill "hidden" is not available for this agent. Update the skill allowlist or choose an allowed skill.',
            skills: [],
          });
        }
        expect(
          skillNames(listSkillCommandsForWorkspace({ ...params, skillFilter: ["hidden"] })),
        ).toEqual(["hidden"]);
      });
    },
  );

  it("keeps a created session's registered project root Gateway-owned", async () => {
    const root = tempDirs.make("node-agent-created-project-");
    const gateway = path.join(root, "missing-gateway-workspace");
    const remote = path.join(root, "remote");
    const project = path.join(root, "gateway-project");
    await putSkill(path.join(remote, "skills"), "node-agent-skill");
    await putSkill(path.join(project, "skills"), "gateway-project-skill");
    const cfg = configFor(
      { main: { workspace: gateway, skills: ["node-agent-skill", "gateway-project-skill"] } },
      { allowBundled: [] },
    );
    using node = registerNodeSkillWorkspace(gateway, remote);
    const observe = async (load: () => Promise<readonly { skillName: string }[]>) => {
      node.executionRoots.length = 0;
      const skills = skillNames(await load()).toSorted();
      return { skills, nodeRoots: [...node.executionRoots] };
    };
    const sessionCommands = async (entry: Record<string, unknown>) => {
      const sessionEntry: SessionEntry = { sessionId: "s", updatedAt: 0, ...entry };
      const reply = await observe(() =>
        commandLoaders({ workspaceDir: gateway, cfg, agentId: "main", sessionEntry })
          .loadSkillCommands!(),
      );
      const catalog = await observe(() =>
        prepareSkillCommandsForAgents({ cfg, agentIds: ["main"], sessionEntry }),
      );
      expect(catalog).toEqual(reply);
      return reply;
    };
    const both = ["gateway-project-skill", "node-agent-skill"];
    await withBundledDir(root, async () => {
      expect(await sessionCommands({ projectId: "registered-alpha", spawnedCwd: project })).toEqual(
        { skills: both, nodeRoots: [undefined] },
      );
      expect(await sessionCommands({ spawnedCwd: project })).toEqual({
        skills: ["node-agent-skill"],
        nodeRoots: [project],
      });
      expect(await sessionCommands({ projectId: "workspace:main", spawnedCwd: project })).toEqual({
        skills: ["node-agent-skill"],
        nodeRoots: [project],
      });
      const worktree = {
        id: "wt",
        branch: "main",
        repoRoot: project,
        canonicalWorkspaceDir: project,
      };
      expect((await sessionCommands({ worktree })).skills).toEqual(both);
      const toolOverrides = { skills: { "node-agent-skill": false } };
      expect((await sessionCommands({ worktree, toolOverrides })).skills).toEqual([
        "gateway-project-skill",
      ]);
    });
  });

  it("invokes a session's project skills through the reply-path loaders", async () => {
    const root = tempDirs.make("openclaw-session-project-invocation-");
    const workspaceDir = path.join(root, "workspace");
    const project = path.join(root, "project");
    await putSkill(path.join(workspaceDir, "skills"), "agent-fixture");
    await putSkill(path.join(project, "skills"), "project-fixture");
    await putSkill(path.join(project, ".agents", "skills"), "project-agents-fixture");
    const cfg = configFor(
      {
        main: {
          workspace: workspaceDir,
          skills: ["agent-fixture", "project-fixture", "project-agents-fixture"],
        },
      },
      { allowBundled: [] },
    );
    const load = (spawnedCwd?: string) =>
      commandLoaders({
        workspaceDir,
        cfg,
        agentId: "main",
        sessionEntry: spawnedCwd
          ? { sessionId: "project-session", updatedAt: 0, spawnedCwd }
          : undefined,
      }).loadSkillCommands!();
    await withBundledDir(root, async () => {
      expect(skillNames(await load())).toEqual(["agent-fixture"]);
      const skillCommands = await load(project);
      expect(skillNames(skillCommands)).toEqual([
        "agent-fixture",
        "project-agents-fixture",
        "project-fixture",
      ]);
      const expansion = expandExplicitSkillReferences({
        text: "$project_agents_fixture and $project_fixture review this",
        skillCommands,
      });
      expect(expansion.error).toBeUndefined();
      expect(skillNames(expansion.skills)).toEqual(["project-agents-fixture", "project-fixture"]);
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: "/project_fixture now",
          skillCommands,
        })?.command.skillName,
      ).toBe("project-fixture");
    });
  });
});
