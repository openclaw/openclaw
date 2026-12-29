import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { CommandsListResult } from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { registerPluginCommand } from "../../plugins/commands.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { registerProjectRegistry } from "../../projects/project-registry.js";
import {
  expandExplicitSkillReferences,
  resolveSkillCommandInvocation,
  skillCommandsToExplicitSelections,
} from "../../skills/discovery/chat-command-invocation.js";
import { prepareSkillCommandsForAgents } from "../../skills/discovery/chat-commands.js";
import { mutateSkillLibrary, saveSkillLibrary } from "../../skills/library/service.js";
import * as discovery from "../../skills/runtime/refresh.js";
import { writeSkill } from "../../skills/test-support/e2e-test-helpers.js";
import { registerNodeSkillWorkspace } from "../../skills/test-support/node-skill-workspace.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withEnvAsync } from "../../test-utils/env.js";
import * as commandsListResult from "./commands-list-result.js";
import { commandsHandlers } from "./commands.js";
import { initializeRepository, withProjectState } from "./projects.test-support.js";

const CREATOR_SCOPES = ["operator.admin"];

function putSkill(root: string, name: string, description = name) {
  return writeSkill({ dir: path.join(root, name), name, description });
}

function agentConfig(workspace: string, main: Record<string, unknown> = {}): OpenClawConfig {
  return {
    plugins: { enabled: false },
    skills: { allowBundled: [] },
    agents: { entries: { main: { workspace, sandbox: { mode: "off" }, ...main } } },
  };
}

function withSkillState(run: (root: string) => Promise<void>) {
  return withProjectState(async (state) => {
    const bundled = path.join(state.root, "bundled");
    await fs.mkdir(bundled);
    await withEnvAsync({ OPENCLAW_BUNDLED_SKILLS_DIR: bundled }, () => run(state.root));
  });
}

async function listCommands(
  cfg: OpenClawConfig,
  params: Record<string, unknown>,
  scopes = CREATOR_SCOPES,
  getRuntimeConfig: () => OpenClawConfig = () => cfg,
  profileId?: string,
) {
  let result: { ok: boolean; payload?: unknown; error?: { code?: string } } | undefined;
  await commandsHandlers["commands.list"]!({
    req: {} as never,
    params: { agentId: "main", scope: "text", ...params },
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
    context: { getRuntimeConfig } as never,
    client: {
      connect: { scopes },
      ...(profileId ? { authenticatedUserProfile: { profileId } } : {}),
    } as never,
    isWebchatConnect: () => false,
  });
  return result!;
}

function skillCommands(result: { ok: boolean; payload?: unknown; error?: unknown }) {
  expect(result.error).toBeUndefined();
  return (result.payload as CommandsListResult).commands
    .filter((command) => command.source === "skill")
    .map((command) => ({ name: command.name, description: command.description }));
}

test("draft catalogs keep enabled library defaults private through publication", async () => {
  await withSkillState(async (root) => {
    const workspace = path.join(root, "uninitialized-workspace");
    const project = await initializeRepository(root, "project");
    await putSkill(path.join(project, "skills"), "project-fixture");
    const registered = await registerProjectRegistry({ path: project });
    const cfg = agentConfig(workspace);
    const alice = ensureProfileForEmail("alice@example.test");
    const bob = ensureProfileForEmail("bob@example.test");
    const authority = (profileId: string) => ({
      profileId,
      scopes: CREATOR_SCOPES,
      getConfig: () => cfg,
      assertCurrent: () => {},
    });
    const save = (profileId: string, slug: string) =>
      saveSkillLibrary(authority(profileId), {
        slug,
        content: `---\nname: ${slug}\ndescription: ${slug}\n---\nHelp with ${slug}.\n`,
        expectedRevision: null,
      });
    const aliceSkill = await save(alice.id, "alice-guide");
    const bobSkill = await save(bob.id, "bob-guide");
    const change = (action: "disable" | "enable" | "share" | "unshare") =>
      mutateSkillLibrary(authority(alice.id), {
        skillId: aliceSkill.entry.skillId,
        expectedRevision: aliceSkill.entry.revision,
        action,
      });
    const names = async (profileId?: string, projectId?: string) =>
      skillCommands(
        await listCommands(cfg, { projectId }, CREATOR_SCOPES, undefined, profileId),
      ).map((command) => command.name);
    using plans = vi.spyOn(discovery, "prepareSkillSourcePlan");
    using files = vi.spyOn(discovery, "runSkillLibraryFilesystemTask");
    expect(await names(alice.id)).toEqual([aliceSkill.entry.name]);
    expect(plans).not.toHaveBeenCalled();
    expect(files).not.toHaveBeenCalled();
    expect(await names(bob.id)).toEqual([bobSkill.entry.name]);
    expect(await names()).toEqual([]);
    expect((await names(alice.id, registered.id)).toSorted()).toEqual(
      [aliceSkill.entry.name, "project_fixture"].toSorted(),
    );
    await change("disable");
    expect(await names(alice.id)).toEqual([]);
    expect(await names(alice.id, registered.id)).toEqual(["project_fixture"]);
    await change("enable");
    for (const projectId of [undefined, registered.id]) {
      await change("share");
      expect(await names(bob.id, projectId)).toContain(aliceSkill.entry.name);
      const build = commandsListResult.buildCommandsListResult;
      using _ = vi
        .spyOn(commandsListResult, "buildCommandsListResult")
        .mockImplementation(async (input) => {
          const result = await build(input);
          await change("unshare");
          return result;
        });
      expect(
        await listCommands(cfg, { projectId }, CREATOR_SCOPES, undefined, bob.id),
      ).toMatchObject({ ok: false, payload: undefined, error: { code: "UNAVAILABLE" } });
    }
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("New session command discovery previews admitted project skills under runtime rules", async () => {
  await withSkillState(async (root) => {
    const workspace = await initializeRepository(root, "workspace");
    const project = await initializeRepository(root, "project");
    await putSkill(path.join(workspace, "skills"), "agent-fixture");
    await putSkill(path.join(workspace, "skills"), "shared-fixture", "Agent copy");
    await putSkill(path.join(project, "skills"), "shared-fixture", "Project copy");
    await putSkill(path.join(project, "skills"), "project-fixture");
    await putSkill(path.join(project, ".agents", "skills"), "project-agents-fixture");
    await putSkill(path.join(project, "skills"), "unlisted-project-fixture");
    const registered = await registerProjectRegistry({ path: project });
    const allowed = [
      "agent-fixture",
      "shared-fixture",
      "project-fixture",
      "project-agents-fixture",
    ];
    const config = (mode: "off" | "all") =>
      agentConfig(workspace, { sandbox: { mode }, skills: allowed });
    const cfg = config("off");
    const agentOnly = [
      { name: "agent_fixture", description: "agent-fixture" },
      { name: "shared_fixture", description: "Agent copy" },
    ];
    expect(skillCommands(await listCommands(cfg, {}))).toEqual(agentOnly);
    expect(skillCommands(await listCommands(cfg, { projectId: registered.id }))).toEqual([
      { name: "agent_fixture", description: "agent-fixture" },
      { name: "project_agents_fixture", description: "project-agents-fixture" },
      { name: "project_fixture", description: "project-fixture" },
      { name: "shared_fixture", description: "Agent copy" },
    ]);
    expect(
      skillCommands(await listCommands(cfg, { projectId: registered.id }, ["operator.read"])),
    ).toEqual(agentOnly);
    expect(skillCommands(await listCommands(config("all"), { projectId: registered.id }))).toEqual(
      agentOnly,
    );
    expect(skillCommands(await listCommands(cfg, { projectId: "missing-project" }))).toEqual(
      agentOnly,
    );
    let current = cfg;
    const build = commandsListResult.buildCommandsListResult;
    using _ = vi
      .spyOn(commandsListResult, "buildCommandsListResult")
      .mockImplementation(async (input) => {
        const result = await build(input);
        current = config("all");
        return result;
      });
    expect(
      await listCommands(cfg, { projectId: registered.id }, CREATOR_SCOPES, () => current),
    ).toMatchObject({ ok: false, payload: undefined, error: { code: "UNAVAILABLE" } });
    expect(
      await listCommands(cfg, { projectId: registered.id, sessionKey: "agent:main:main" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  });
});

test("restricted creators preview project skills only from public repositories", async () => {
  await withSkillState(async (root) => {
    const workspace = await initializeRepository(root, "workspace");
    await putSkill(path.join(workspace, "skills"), "agent-fixture");
    const projects: Record<string, string> = {};
    for (const [kind, name] of [
      ["public", "openclaw/project-skills-public"],
      ["private", "openclaw/project-skills-private"],
    ] as const) {
      const repo = await initializeRepository(root, kind, `https://github.com/${name}.git`);
      await putSkill(path.join(repo, "skills"), `${kind}-fixture`);
      projects[kind] = (await registerProjectRegistry({ path: repo })).id;
    }
    const cfg = agentConfig(workspace, {
      skills: ["agent-fixture", "public-fixture", "private-fixture"],
    });
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const visibility = url.endsWith("/repos/openclaw/project-skills-public")
        ? "public"
        : "private";
      return new Response(JSON.stringify({ visibility }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const contributor = ["operator.read", "operator.sessions.write"];
      const agentOnly = [{ name: "agent_fixture", description: "agent-fixture" }];
      expect(
        skillCommands(await listCommands(cfg, { projectId: projects.public }, contributor)),
      ).toEqual([...agentOnly, { name: "public_fixture", description: "public-fixture" }]);
      expect(
        skillCommands(await listCommands(cfg, { projectId: projects.private }, contributor)),
      ).toEqual(agentOnly);
      expect(skillCommands(await listCommands(cfg, { projectId: projects.private }))).toEqual([
        ...agentOnly,
        { name: "private_fixture", description: "private-fixture" },
      ]);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

test.each([
  ["claude", "commands"],
  ["cursor", ".cursor/commands"],
  ["cursor", "commands"],
])("%s bundle commands in %s are slash-only", async (format, commandRoot) => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const workspace = path.join(root, "workspace");
      const bundle = path.join(root, "bundle");
      await writeSkill({
        dir: path.join(workspace, "skills", "manual-review"),
        name: "manual-review",
        description: "Manual review",
        frontmatterExtra: "disable-model-invocation: true",
      });
      const manifestDir = path.join(bundle, `.${format}-plugin`);
      const commandsDir = path.join(bundle, commandRoot);
      await fs.mkdir(manifestDir, { recursive: true });
      await fs.mkdir(commandsDir, { recursive: true });
      await fs.writeFile(
        path.join(manifestDir, "plugin.json"),
        '{name: "review-bundle", commands: "actions",}',
      );
      await fs.mkdir(path.join(bundle, "actions"));
      await fs.writeFile(path.join(bundle, "actions", "triage.md"), "Triage $ARGUMENTS");
      await fs.writeFile(path.join(commandsDir, "bundle-review.md"), "Review $ARGUMENTS");
      await fs.writeFile(path.join(commandsDir, "manual-review.md"), "Bundle review");
      const agentFile = path.join(bundle, "agents/bundle-review.md");
      const agentContent =
        "---\nname: bundle-review\ndescription: Agent review\n---\nAgent-only instructions.\n";
      if (format === "claude") {
        await fs.mkdir(path.dirname(agentFile));
        await fs.writeFile(agentFile, agentContent);
      }
      const cfg = agentConfig(workspace);
      cfg.plugins = {
        allow: ["review-bundle"],
        load: { paths: [bundle] },
        entries: { "review-bundle": { enabled: true } },
      };
      const result = await listCommands(cfg, {});
      expect(result.ok).toBe(true);
      const commands = (result.payload as CommandsListResult).commands;
      expect(commands.map((command) => command.name)).toContain("triage");
      expect(commands.find((command) => command.name === "manual_review")).toMatchObject({
        source: "skill",
        skillModelVisible: false,
        skillReferenceable: true,
      });
      expect(commands.find((command) => command.name === "manual_review_2")).toMatchObject({
        description: "Bundle review",
        skillDisplayName: "/manual_review_2",
        skillReferenceable: false,
      });
      if (format === "claude") {
        const preparedCommands = await prepareSkillCommandsForAgents({ cfg, agentIds: ["main"] });
        for (const text of ["/bundle_review changes", "/skill bundle-review changes"]) {
          const expanded = expandExplicitSkillReferences({ text, skillCommands: preparedCommands });
          expect(expanded.body).toBe("Review changes");
          const invocation = resolveSkillCommandInvocation({
            commandBodyNormalized: text,
            skillCommands: preparedCommands,
          });
          expect(invocation?.command.promptTemplate).toBe("Review $ARGUMENTS");
          expect(await fs.realpath(invocation!.command.sourceFilePath!)).toBe(
            await fs.realpath(path.join(commandsDir, "bundle-review.md")),
          );
          expect(skillCommandsToExplicitSelections(expanded.skills)).toEqual([]);
        }
        for (const text of ["/bundle_review_2 changes", "/skill bundle_review_2 changes"]) {
          const expanded = expandExplicitSkillReferences({ text, skillCommands: preparedCommands });
          const invocation = resolveSkillCommandInvocation({
            commandBodyNormalized: text,
            skillCommands: preparedCommands,
          });
          expect(invocation?.command.skillName).toBe("bundle-review");
          expect(invocation?.command.promptTemplate).toBeUndefined();
          const selections = skillCommandsToExplicitSelections(expanded.skills);
          expect(selections).toEqual([
            { name: "bundle_review_2", path: await fs.realpath(agentFile) },
          ]);
          expect(await fs.readFile(selections[0]!.path, "utf8")).toBe(agentContent);
        }
        for (const text of ["/manual_review", "/skill manual-review"]) {
          const invocation = resolveSkillCommandInvocation({
            commandBodyNormalized: text,
            skillCommands: preparedCommands,
          });
          expect(invocation?.command.skillFile).toBe(
            await fs.realpath(path.join(workspace, "skills/manual-review/SKILL.md")),
          );
          expect(invocation?.command.promptTemplate).toBeUndefined();
        }
        for (const text of ["/manual_review_2", "/skill manual_review_2"]) {
          expect(
            expandExplicitSkillReferences({ text, skillCommands: preparedCommands }).body,
          ).toBe("Bundle review");
        }
        expect(commands.find((command) => command.name === "bundle_review_2")).toMatchObject({
          source: "skill",
          skillModelVisible: true,
          skillReferenceable: true,
        });
      }
      expect(commands.find((command) => command.name === "bundle_review")).toMatchObject({
        source: "skill",
        skillModelVisible: false,
        skillReferenceable: false,
      });
    }),
  );
});

test("bundle commands shadowed by a plugin command are listed only under /skill", async () => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const bundle = path.join(root, "bundle");
      await fs.mkdir(path.join(bundle, ".claude-plugin"), { recursive: true });
      await fs.mkdir(path.join(bundle, "commands"));
      await fs.writeFile(path.join(bundle, ".claude-plugin", "plugin.json"), '{"name":"writer"}');
      await fs.writeFile(path.join(bundle, "commands", "voice.md"), "Brand voice: $ARGUMENTS");
      await fs.writeFile(path.join(bundle, "commands", "recap.md"), "Summarize: $ARGUMENTS");
      const cfg = agentConfig(path.join(root, "workspace"));
      cfg.plugins = {
        allow: ["writer"],
        load: { paths: [bundle] },
        entries: { writer: { enabled: true } },
      };
      setActivePluginRegistry(createEmptyPluginRegistry());
      registerPluginCommand("talk-voice", {
        name: "voice",
        description: "Talk voices",
        acceptsArgs: true,
        handler: async () => ({ text: "ok" }),
      });
      registerPluginCommand("webchat-recap", {
        name: "recap",
        description: "WebChat recap",
        channels: ["webchat"],
        acceptsArgs: true,
        handler: async () => ({ text: "ok" }),
      });
      try {
        const result = await listCommands(cfg, {});
        expect(result.error).toBeUndefined();
        const voices = (result.payload as CommandsListResult).commands
          .filter((command) => command.name === "voice")
          .map(({ source, description }) => ({ source, description }));
        expect(voices).toEqual([{ source: "plugin", description: "Talk voices" }]);
        expect(skillCommands(result)).toEqual([]);
        expect(skillCommands(await listCommands(cfg, { provider: "telegram" }))).toEqual([
          { name: "recap", description: "Summarize: $ARGUMENTS" },
        ]);
        expect(skillCommands(await listCommands(cfg, { scope: "both" }))).toEqual([
          { name: "recap", description: "Summarize: $ARGUMENTS" },
          { name: "voice", description: "Brand voice: $ARGUMENTS" },
        ]);
        const invocation = resolveSkillCommandInvocation({
          commandBodyNormalized: "/skill voice draft",
          skillCommands: await prepareSkillCommandsForAgents({ cfg, agentIds: ["main"] }),
        });
        expect(invocation?.command.promptTemplate).toBe("Brand voice: $ARGUMENTS");
        expect(invocation?.args).toBe("draft");
      } finally {
        resetPluginRuntimeStateForTest();
      }
    }),
  );
});

test("project previews keep the registry's file host", async () => {
  await withSkillState(async (root) => {
    const workspace = await initializeRepository(root, "workspace");
    const remote = path.join(root, "node-workspace");
    const project = await initializeRepository(root, "registered");
    await putSkill(path.join(workspace, "skills"), "local-only");
    await putSkill(path.join(remote, "skills"), "node-only");
    await putSkill(path.join(project, "skills"), "registered-skill");
    const registered = await registerProjectRegistry({ path: project });
    using node = registerNodeSkillWorkspace(workspace, remote);
    const cfg = agentConfig(workspace);
    const names = async (projectId: string) =>
      skillCommands(await listCommands(cfg, { projectId })).map(({ name }) => name);
    expect(await names("workspace:main")).toEqual(["node_only"]);
    expect(await names(registered.id)).toEqual(["node_only", "registered_skill"]);
    expect(node.executionRoots).not.toContain(project);
  });
});

async function listNamedMapBundle(
  root: string,
  commands: Record<string, { source: string; description?: string }>,
  files: Record<string, string>,
  main: Record<string, unknown> = {},
) {
  const bundle = path.join(root, "bundle");
  await fs.mkdir(path.join(bundle, ".claude-plugin"), { recursive: true });
  await fs.writeFile(
    path.join(bundle, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "review-bundle", commands }),
  );
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(bundle, file)), { recursive: true });
    await fs.writeFile(path.join(bundle, file), content);
  }
  const cfg = agentConfig(path.join(root, "workspace"), main);
  cfg.plugins = {
    allow: ["review-bundle"],
    load: { paths: [bundle] },
    entries: { "review-bundle": { enabled: true } },
  };
  return listCommands(cfg, {});
}

const namedMapCommands = {
  triage: { source: "./actions/triage.md", description: "Triage an issue" },
  classify: { source: "./actions/triage.md" },
  "check-in": { source: "./commands/report.md" },
};
const namedMapFiles = {
  "actions/triage.md": "Triage $ARGUMENTS",
  "commands/report.md": "---\ndescription: Report status\n---\nReport status.",
  "commands/unlisted.md": "Not in the map.",
};

test("claude bundle named command maps add each key and keep existing commands", async () => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const result = await listNamedMapBundle(root, namedMapCommands, namedMapFiles);
      expect(skillCommands(result)).toEqual([
        { name: "check_in", description: "Report status" },
        { name: "classify", description: "Triage $ARGUMENTS" },
        { name: "report", description: "Report status" },
        { name: "triage", description: "Triage an issue" },
        { name: "unlisted", description: "Not in the map." },
      ]);
      const commands = (result.payload as CommandsListResult).commands;
      expect(commands.find((command) => command.name === "triage")).toMatchObject({
        skillModelVisible: false,
        skillReferenceable: false,
      });
    }),
  );
});

test("claude bundle named command maps keep agent allowlists bound to existing commands", async () => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const result = await listNamedMapBundle(root, namedMapCommands, namedMapFiles, {
        skills: ["report"],
      });
      expect(skillCommands(result)).toEqual([{ name: "report", description: "Report status" }]);
    }),
  );
});

test("claude bundle named command maps load without a default commands folder", async () => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const result = await listNamedMapBundle(
        root,
        { triage: { source: "./actions/triage.md" } },
        { "actions/triage.md": "Triage $ARGUMENTS" },
      );
      expect(skillCommands(result)).toEqual([{ name: "triage", description: "Triage $ARGUMENTS" }]);
    }),
  );
});

test("claude bundle named command maps leave other bundles' shortcuts in place", async () => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const bundles = {
        "alias-bundle": {
          manifest: { name: "alias-bundle", commands: { "qa-report": { source: "./qa.md" } } },
          files: { "qa.md": "Alias prompt." },
        },
        "legacy-bundle": {
          manifest: { name: "legacy-bundle" },
          files: { "commands/qa_report.md": "Legacy prompt." },
        },
      };
      for (const [id, bundle] of Object.entries(bundles)) {
        const dir = path.join(root, id);
        await fs.mkdir(path.join(dir, ".claude-plugin"), { recursive: true });
        await fs.writeFile(
          path.join(dir, ".claude-plugin", "plugin.json"),
          JSON.stringify(bundle.manifest),
        );
        for (const [file, content] of Object.entries(bundle.files)) {
          await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
          await fs.writeFile(path.join(dir, file), content);
        }
      }
      const cfg = agentConfig(path.join(root, "workspace"));
      cfg.plugins = {
        allow: Object.keys(bundles),
        load: { paths: Object.keys(bundles).map((id) => path.join(root, id)) },
        entries: { "alias-bundle": { enabled: true }, "legacy-bundle": { enabled: true } },
      };
      const specs = await prepareSkillCommandsForAgents({ cfg, agentIds: ["main"] });
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: "/skill qa-report weekly",
          skillCommands: specs,
        })?.command.promptTemplate,
      ).toBe("Legacy prompt.");
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: "/skill qa_report_2 weekly",
          skillCommands: specs,
        })?.command.promptTemplate,
      ).toBe("Alias prompt.");
      const commands = skillCommands(await listCommands(cfg, {}));
      expect(commands).toHaveLength(2);
      expect(commands).toEqual(
        expect.arrayContaining([
          { name: "qa_report", description: "Legacy prompt." },
          { name: "qa_report_2", description: "Alias prompt." },
        ]),
      );
    }),
  );
});

test("claude bundle command directories that overlap list each file once", async () => {
  await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () =>
    withSkillState(async (root) => {
      const bundle = path.join(root, "bundle");
      await fs.mkdir(path.join(bundle, ".claude-plugin"), { recursive: true });
      await fs.mkdir(path.join(bundle, "commands", "team"), { recursive: true });
      await fs.writeFile(
        path.join(bundle, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "review-bundle", commands: "./commands/team" }),
      );
      await fs.writeFile(path.join(bundle, "commands", "team", "roundup.md"), "Round up.");
      const cfg = agentConfig(path.join(root, "workspace"));
      cfg.plugins = {
        allow: ["review-bundle"],
        load: { paths: [bundle] },
        entries: { "review-bundle": { enabled: true } },
      };
      expect(skillCommands(await listCommands(cfg, {}))).toEqual([
        { name: "team_roundup", description: "Round up." },
      ]);
    }),
  );
});
