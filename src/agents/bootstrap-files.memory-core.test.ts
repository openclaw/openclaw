import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import type { MemoryPluginRuntime } from "../plugins/memory-state.js";
import { clearMemoryPluginState, registerMemoryCapability } from "../plugins/memory-state.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import { resolveBootstrapContextForRun } from "./bootstrap-files.js";
import { prepareContextFilesForPrompt } from "./system-prompt-context-files.js";

const { createMemoryRuntime } = await vi.importActual<{
  createMemoryRuntime: (host: {
    runInBackgroundContext: <T>(run: () => T) => T;
  }) => MemoryPluginRuntime;
}>("../../extensions/memory-core/runtime-api.js");

afterEach(() => {
  clearMemoryPluginState();
  resetPluginStateStoreForTests();
});

it.each(["agent", "worktree", "roster-less worktree"] as const)(
  "loads configured personal instructions in %s sessions",
  (mode) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      registerMemoryCapability("memory-core", {
        runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
      });
      const workspaceDir = state.statePath("workspace");
      const profile = ensureProfileForEmail("person@example.test");
      ensureProfileForEmail("other@example.test");
      const personalFile = path.join(workspaceDir, "users", profile.id, "USER.md");
      await fs.mkdir(path.dirname(personalFile), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, "USER.md"), "Shared preferences");
      await fs.writeFile(personalFile, "Personal preferences");
      const worktree = mode !== "agent";
      const bootstrapDir = worktree ? state.statePath("task") : workspaceDir;
      if (worktree) {
        const decoy = path.join(bootstrapDir, "users", profile.id, "USER.md");
        await fs.mkdir(path.dirname(decoy), { recursive: true });
        await fs.writeFile(decoy, "Worktree profile must not override saved preferences");
        await fs.writeFile(path.join(bootstrapDir, "USER.md"), "Shared preferences");
        await fs.writeFile(path.join(bootstrapDir, "AGENTS.md"), "Task project instructions");
        await fs.writeFile(path.join(workspaceDir, "SOUL.md"), "Canonical soul must stay out");
      }
      const warnings: string[] = [];
      const load = async () => {
        const { contextFiles } = await resolveBootstrapContextForRun({
          workspaceDir: bootstrapDir,
          config:
            mode === "roster-less worktree"
              ? { agents: { defaults: { workspace: workspaceDir } } }
              : { agents: { entries: { main: { workspace: workspaceDir } } } },
          agentId: "main",
          sessionKey: "agent:main:person",
          bootstrapUserProfileId: profile.id,
          warn: (message) => warnings.push(message),
        });
        if (worktree) {
          expect(contextFiles.some((file) => file.content === "Task project instructions")).toBe(
            true,
          );
          expect(contextFiles.some((file) => file.content === "Canonical soul must stay out")).toBe(
            false,
          );
        }
        return contextFiles
          .filter((file) => file.path.endsWith("USER.md"))
          .map((file) => file.content);
      };
      expect(await load()).toEqual(["Shared preferences", "Personal preferences"]);
      expect(warnings).toEqual([]);
    }),
);
it("loads the shared USER.md only for agents that opt in", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    registerMemoryCapability("memory-core", {
      runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
    });
    const sharedUserDir = state.statePath("shared");
    await fs.mkdir(sharedUserDir, { recursive: true });
    await fs.writeFile(path.join(sharedUserDir, "USER.md"), "Shared preferences");
    const workspaces = Object.fromEntries(
      await Promise.all(
        ["alpha", "beta", "gamma"].map(async (id) => {
          const workspace = state.statePath(`workspace-${id}`);
          await fs.mkdir(workspace, { recursive: true });
          await fs.writeFile(path.join(workspace, "USER.md"), `${id} workspace preferences`);
          return [id, workspace] as const;
        }),
      ),
    );
    const config = {
      agents: {
        entries: {
          alpha: { workspace: workspaces.alpha, sharedUserDir },
          beta: { workspace: workspaces.beta, sharedUserDir },
          gamma: { workspace: workspaces.gamma },
        },
      },
    };
    const load = async (agentId: string) =>
      (
        await resolveBootstrapContextForRun({
          workspaceDir: workspaces[agentId]!,
          config,
          agentId,
          sessionKey: `agent:${agentId}:main`,
        })
      ).contextFiles.filter((file) => file.path.endsWith("USER.md"));
    expect(await load("alpha")).toEqual([
      { path: path.join(sharedUserDir, "USER.md"), content: "Shared preferences" },
    ]);
    expect((await load("beta")).map((file) => file.content)).toEqual(["Shared preferences"]);
    expect((await load("gamma")).map((file) => file.content)).toEqual([
      "gamma workspace preferences",
    ]);
  }));
it("keeps path order between AGENTS.md files when none is shared", () => {
  const files = ["/w/z/AGENTS.md", "/w/a/AGENTS.md"].map((file) => ({ path: file, content: "" }));
  expect(prepareContextFilesForPrompt(files).map(({ path: file }) => file)).toEqual([
    "/w/a/AGENTS.md",
    "/w/z/AGENTS.md",
  ]);
});
it("loads a symlinked shared AGENTS.md before the workspace file only for agents that opt in", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    // The shared path sorts after the workspace, so path order alone would misplace it.
    const source = path.join(await fs.realpath(state.root), "zz-dotfiles", "AGENTS.md");
    const sharedAgentsDir = state.path(".agents");
    const workspaces = { alpha: state.path("alpha"), beta: state.path("beta") };
    for (const dir of [path.dirname(source), sharedAgentsDir, ...Object.values(workspaces)]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(source, "Shared rules");
    await fs.symlink(source, path.join(sharedAgentsDir, "AGENTS.md"));
    for (const [agentId, dir] of Object.entries(workspaces)) {
      await fs.writeFile(path.join(dir, "AGENTS.md"), `${agentId} rules`);
    }
    const warnings: string[] = [];
    const load = async (agentId: keyof typeof workspaces, sessionKey = `agent:${agentId}:main`) => {
      const { contextFiles } = await resolveBootstrapContextForRun({
        workspaceDir: workspaces[agentId],
        config: {
          agents: {
            entries: {
              alpha: { workspace: workspaces.alpha, sharedAgentsDir },
              beta: { workspace: workspaces.beta },
            },
          },
        },
        agentId,
        sessionKey,
        warn: (message) => warnings.push(message),
      });
      return prepareContextFilesForPrompt(contextFiles)
        .filter(({ basename }) => basename === "agents.md")
        .map(({ file }) => file.content);
    };
    const sharedRules = expect.stringMatching(
      /workspace AGENTS\.md overrides them.*\n\nShared rules$/u,
    );
    expect(await load("alpha")).toEqual([sharedRules, "alpha rules"]);
    expect(await load("alpha", "agent:alpha:subagent:task")).toEqual([sharedRules, "alpha rules"]);
    expect(await load("beta")).toEqual(["beta rules"]);
    expect(warnings).toEqual([]);
    await fs.rm(source);
    expect(await load("alpha")).toEqual(["alpha rules"]);
    expect(warnings).toEqual([`shared AGENTS.md not found in ${sharedAgentsDir}`]);
  }));
it("gives a long shared AGENTS.md only the budget the workspace files leave", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const sharedAgentsDir = state.path(".agents");
    const workspace = state.path("alpha");
    await fs.mkdir(sharedAgentsDir, { recursive: true });
    await fs.mkdir(workspace, { recursive: true });
    const workspaceRules = "w".repeat(600);
    await fs.writeFile(path.join(sharedAgentsDir, "AGENTS.md"), "s".repeat(5_000));
    await fs.writeFile(path.join(workspace, "AGENTS.md"), workspaceRules);
    const { contextFiles } = await resolveBootstrapContextForRun({
      workspaceDir: workspace,
      config: {
        agents: {
          defaults: { bootstrapTotalMaxChars: 1_000 },
          entries: { alpha: { workspace, sharedAgentsDir } },
        },
      },
      agentId: "alpha",
      sessionKey: "agent:alpha:main",
    });
    const own = contextFiles.find((file) => file.path === path.join(workspace, "AGENTS.md"));
    expect(own?.content).toBe(workspaceRules);
  }));
it("loads MEMORY.md that the write tool saved after a network read in the same turn", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    registerMemoryCapability("memory-core", {
      runtime: createMemoryRuntime({ runInBackgroundContext: (run) => run() }),
    });
    const workspaceDir = state.statePath("workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const write = createOpenClawCodingTools({
      workspaceDir,
      config: { tools: { fs: { workspaceOnly: true } } },
      senderIsOwner: true,
      isTurnTainted: () => true,
    }).find((tool) => tool.name === "write");
    await write!.execute("save-memory", { path: "MEMORY.md", content: "Saved from a page" });
    const warnings: string[] = [];
    const { contextFiles } = await resolveBootstrapContextForRun({
      workspaceDir,
      config: { agents: { defaults: { workspace: workspaceDir } } },
      agentId: "main",
      sessionKey: "agent:main:main",
      warn: (message) => warnings.push(message),
    });
    expect(
      contextFiles.filter((file) => file.path.endsWith("MEMORY.md")).map((file) => file.content),
    ).toEqual(["Saved from a page"]);
    expect(warnings).toEqual([]);
  }));
