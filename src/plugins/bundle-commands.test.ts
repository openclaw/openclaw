import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  listNativeCommandSpecs,
  mergeNativeCommandSpecs,
} from "../auto-reply/commands-registry.js";
import { expandExplicitSkillReferences } from "../skills/discovery/chat-command-invocation.js";
import { closeSkillsWatchers } from "../skills/runtime/refresh.js";
import { writeWorkspaceSkills } from "../skills/test-support/e2e-test-helpers.js";
import { withEnvAsync } from "../test-utils/env.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { writeArtifacts } from "./public-surface.test-support.js";

const mocks = vi.hoisted(() => ({
  plugins: [] as PluginManifestRecord[],
  warn: vi.fn(),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => ({
      ...actual.createSubsystemLogger(subsystem),
      warn: mocks.warn,
      debug: vi.fn(),
      trace: vi.fn(),
    }),
  };
});

vi.mock("./plugin-registry-contributions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-registry-contributions.js")>()),
  loadPluginManifestRegistryForPluginRegistry: () => ({ diagnostics: [], plugins: mocks.plugins }),
}));

const { prepareSkillCommandsForAgents, prepareSkillCommandsForWorkspace } =
  await import("../skills/discovery/chat-commands.js");
const { buildWorkspaceSkillCommandSpecs } = await import("../skills/discovery/command-specs.js");

const tempDirs = createTempDirTracker();
const plugins = { allow: ["fixture"], entries: { fixture: { enabled: true } } };

afterEach(async () => {
  await closeSkillsWatchers(true);
  mocks.plugins = [];
  mocks.warn.mockReset();
  tempDirs.cleanup();
});

function writeCommands(
  homeDir: string,
  commands: Record<string, string>,
  bundleFormat: "claude" | "cursor" = "claude",
) {
  const pluginRoot = path.join(homeDir, ".openclaw", "extensions", "fixture");
  writeArtifacts(pluginRoot, {
    [`.${bundleFormat}-plugin/plugin.json`]: { name: "fixture" },
    ...commands,
  });
  mocks.plugins = [
    {
      id: "fixture",
      format: "bundle",
      bundleFormat,
      bundleCapabilities: ["commands"],
      origin: "global",
      rootDir: pluginRoot,
    } as PluginManifestRecord,
  ];
  return pluginRoot;
}

function markdown(body: string, ...frontmatter: string[]) {
  return ["---", ...frontmatter, "---", body].join("\n");
}

function loadCommands(skills?: string[]) {
  const workspaceDir = tempDirs.make("openclaw-bundle-commands-workspace-");
  return buildWorkspaceSkillCommandSpecs(workspaceDir, {
    entries: [],
    agentId: "main",
    config: {
      agents: { entries: { main: { skills } } },
      plugins,
    },
  });
}

describe("Bundle command discovery", () => {
  it("keeps a named bundle command reachable when only its numbered name is allowed", async () => {
    const homeDir = tempDirs.make("openclaw-bundle-command-allowlist-");
    await withEnvAsync(
      {
        HOME: homeDir,
        USERPROFILE: homeDir,
        OPENCLAW_HOME: undefined,
        OPENCLAW_STATE_DIR: undefined,
      },
      async () => {
        const pluginRoot = writeCommands(homeDir, {
          "actions/triage.md": "Bundle triage: $ARGUMENTS",
          "actions/explicit.md": "Explicit triage: $ARGUMENTS",
          "actions/legacy.md": "Legacy map: $ARGUMENTS",
          "actions/other.md": "Distinct map: $ARGUMENTS",
          "actions/raw-alias.md": "Raw map alias: $ARGUMENTS",
          "actions/long-name.md": "Long-name map: $ARGUMENTS",
        });
        const setNamedCommands = (
          commands: Record<string, { source: string; description?: string }>,
        ) =>
          writeArtifacts(pluginRoot, {
            ".claude-plugin/plugin.json": { name: "fixture", commands },
          });
        await writeWorkspaceSkills(homeDir, [
          { name: "triage", description: "Workspace triage" },
          { name: "foo-bar", description: "Workspace review" },
        ]);
        const loadNamedCommands = async (skills?: string[], workspaceDir = homeDir) => {
          await using cache = createPluginCache();
          return withPluginCache(cache, () =>
            buildWorkspaceSkillCommandSpecs(workspaceDir, {
              agentId: "main",
              config: {
                agents: { entries: { main: { workspace: workspaceDir, skills } } },
                skills: { allowBundled: [], load: { watch: false } },
                plugins,
              },
            }),
          );
        };
        const invoke = (
          skillCommands: ReturnType<typeof buildWorkspaceSkillCommandSpecs>,
          name: string,
        ) =>
          expandExplicitSkillReferences({
            text: `/skill ${name} login fails`,
            skillCommands,
          }).body;

        setNamedCommands({ triage: { source: "./actions/triage.md" } });
        const nativePlugin = {
          name: "triage_2",
          description: "Native plugin triage",
          acceptsArgs: true,
        };
        for (const [skills, expected, pluginWins] of [
          [undefined, ["foo_bar", "triage", "triage_2"], false],
          [[], [], true],
          [["triage"], ["triage"], true],
          [["triage_2"], ["triage_2"], true],
          [["triage", "triage_2"], ["triage", "triage_2"], false],
        ] as [string[] | undefined, string[], boolean][]) {
          const commands = await loadNamedCommands(skills);
          expect(
            commands.map(({ name }) => name),
            JSON.stringify(skills),
          ).toEqual(expected);
          const primary = listNativeCommandSpecs({ skillCommands: commands });
          const winner = mergeNativeCommandSpecs({ primary, secondary: [nativePlugin] }).find(
            ({ name }) => name === "triage_2",
          );
          if (pluginWins) {
            expect(winner, JSON.stringify(skills)).toBe(nativePlugin);
          } else {
            expect(winner?.description).toBe("Bundle triage: $ARGUMENTS");
          }
          if (expected.includes("triage_2")) {
            expect(invoke(commands, "triage_2")).toBe("Bundle triage: login fails");
            expect(
              mergeNativeCommandSpecs({ primary, secondary: [] }).find(
                ({ name }) => name === "triage_2",
              )?.description,
            ).toBe("Bundle triage: $ARGUMENTS");
          }
        }
        const conflictWorkspace = path.join(homeDir, "conflict");
        await writeWorkspaceSkills(conflictWorkspace, [
          { name: "triage_2", description: "Different workspace skill" },
        ]);
        for (const agentIds of [
          ["recovered", "ordinary"],
          ["ordinary", "recovered"],
          ["recovered", "conflict"],
          ["conflict", "recovered"],
        ]) {
          const reserved = new Set<string>();
          const shared = await prepareSkillCommandsForAgents({
            cfg: {
              agents: {
                ownership: "explicit",
                entries: {
                  recovered: { workspace: homeDir, skills: ["triage_2"] },
                  ordinary: { workspace: homeDir, skills: ["triage", "triage_2"] },
                  conflict: { workspace: conflictWorkspace, skills: ["triage_2"] },
                },
              },
              skills: { allowBundled: [], load: { watch: false } },
              plugins,
            },
            agentIds,
            collectReservedNames: reserved,
          });
          const primary = listNativeCommandSpecs({ skillCommands: shared });
          expect(reserved.has("triage_2"), agentIds.join(", ")).toBe(true);
          if (agentIds.includes("ordinary")) {
            expect(
              mergeNativeCommandSpecs({ primary, secondary: [nativePlugin] }).find(
                ({ name }) => name === "triage_2",
              )?.description,
            ).toBe("Bundle triage: $ARGUMENTS");
          } else {
            expect(
              mergeNativeCommandSpecs({
                primary,
                secondary: [nativePlugin],
                reservedSecondaryNames: reserved,
              }).some(({ name }) => name === "triage_2"),
            ).toBe(false);
          }
        }
        setNamedCommands({
          triage: { source: "./actions/triage.md" },
          triage_2: { source: "./actions/explicit.md" },
          foo_bar: { source: "./actions/legacy.md" },
        });
        const existingCommands = await loadNamedCommands(["triage_2", "foo_bar"]);
        expect(existingCommands.map(({ name }) => name)).toEqual(["triage_2", "foo_bar"]);
        expect(invoke(existingCommands, "triage_2")).toBe("Explicit triage: login fails");
        expect(invoke(existingCommands, "foo_bar")).toBe("Legacy map: login fails");

        setNamedCommands({ foo_bar: { source: "./actions/legacy.md" } });
        const mixedNames = await loadNamedCommands(["foo_bar", "foo_bar_2"]);
        expect(mixedNames.map(({ name }) => name)).toEqual(["foo_bar", "foo_bar_2"]);
        for (const name of ["foo_bar", "foo_bar_2"]) {
          expect(invoke(mixedNames, name)).toBe("Legacy map: login fails");
        }

        const coalescingWorkspace = path.join(homeDir, "coalescing");
        await writeWorkspaceSkills(coalescingWorkspace, [
          { name: "foo-bar", description: "First" },
          { name: "foo_bar", description: "Second" },
        ]);
        writeArtifacts(pluginRoot, { "commands/foo_bar.md": "Directory prompt: $ARGUMENTS" });
        setNamedCommands({
          foo_bar: { source: "./commands/foo_bar.md" },
          "foo-bar": { source: "./actions/other.md" },
        });
        const coalescedCommands = await loadNamedCommands(["foo_bar_4"], coalescingWorkspace);
        expect(coalescedCommands.map(({ name }) => name)).toEqual(["foo_bar_4"]);
        expect(invoke(coalescedCommands, "foo_bar_4")).toBe("Distinct map: login fails");
        setNamedCommands({
          foo_bar: { source: "./actions/other.md" },
          "foo-bar-4": { source: "./actions/legacy.md" },
          foo_bar_4: { source: "./actions/other.md", description: "Updated map description" },
        });
        expect(await loadNamedCommands(["foo_bar_4"], coalescingWorkspace)).toEqual([
          expect.objectContaining({
            name: "foo_bar_4",
            description: "Updated map description",
            promptTemplate: "Distinct map: $ARGUMENTS",
          }),
        ]);

        writeArtifacts(pluginRoot, { "commands/triage.md": "Coalesced triage: $ARGUMENTS" });
        setNamedCommands({
          triage: { source: "./commands/triage.md" },
          "triage-2": { source: "./actions/raw-alias.md" },
        });
        const rawAlias = await loadNamedCommands(["triage-2"], coalescingWorkspace);
        expect(rawAlias.map(({ name, skillName }) => [name, skillName])).toEqual([
          ["triage_2", "triage-2"],
        ]);
        expect(invoke(rawAlias, "triage-2")).toBe("Raw map alias: login fails");

        const longName = `${"a".repeat(29)}_bc`;
        const numberedLongName = `${"a".repeat(29)}__2`;
        await writeWorkspaceSkills(coalescingWorkspace, [
          { name: longName, description: "Long-name workspace skill" },
        ]);
        setNamedCommands({ [longName]: { source: "./actions/long-name.md" } });
        const longCommands = await loadNamedCommands([numberedLongName], coalescingWorkspace);
        expect(longCommands.map(({ name }) => name)).toEqual([numberedLongName]);
        expect(invoke(longCommands, numberedLongName)).toBe("Long-name map: login fails");
      },
    );
  });

  it("loads enabled Claude bundle markdown commands and honors invocation policy", async () => {
    const homeDir = tempDirs.make("openclaw-bundle-commands-home-");
    await withEnvAsync(
      {
        HOME: homeDir,
        USERPROFILE: homeDir,
        OPENCLAW_HOME: undefined,
        OPENCLAW_STATE_DIR: undefined,
      },
      async () => {
        const pluginRoot = writeCommands(homeDir, {
          "commands/alias.md": markdown("Review workflow.", "name: workflows-review"),
          "commands/office-hours.MD": markdown(
            "Give direct engineering advice.",
            "description: Help with scoping and architecture",
          ),
          "commands/workflows/review.md": markdown(
            "Review the code. $ARGUMENTS",
            "name: workflows:review",
            "description: Run a structured review",
          ),
          "commands/model-hidden.md": markdown("Manual only.", "disable-model-invocation: on"),
          "commands/user-enabled.md": markdown("User enabled.", "user-invocable: on"),
          "commands/user-hidden.md": markdown("User hidden.", "user-invocable: off"),
          "commands/user-hidden-false.md": markdown("User hidden.", "user-invocable: false"),
          "commands/not-frontmatter.md": "---not\nname: nope\n---not\nTreat this as Markdown.",
          "commands/.hidden.md": "Hidden file.",
          "commands/.hidden/nested.md": "Hidden directory.",
        });

        const commands = loadCommands();
        expect(loadCommands([])).toEqual([]);
        expect(loadCommands(["workflows:review"]).map((command) => command.name)).toEqual([
          "workflows_review_2",
        ]);
        writeArtifacts(homeDir, {
          "skills/office_hours/SKILL.md": markdown(
            "Native skill.",
            "name: office_hours",
            "description: Office hours",
          ),
        });
        const directoryOnly = await prepareSkillCommandsForWorkspace({
          workspaceDir: homeDir,
          cfg: {
            agents: { entries: { main: { workspace: homeDir, skills: ["office-hours"] } } },
            skills: { allowBundled: [], load: { watch: false } },
            plugins,
          },
          agentId: "main",
        });
        expect(directoryOnly.map(({ name, skillName }) => [name, skillName])).toEqual([
          ["office_hours", "office-hours"],
        ]);
        const entries = {
          first: { workspace: homeDir, skills: ["workflows-review", "office_hours"] },
          second: {
            workspace: homeDir,
            skills: ["workflows:review", "office_hours", "office-hours"],
          },
        };
        const shared = await prepareSkillCommandsForAgents({
          cfg: {
            agents: { ownership: "explicit", entries },
            skills: { allowBundled: [], load: { watch: false } },
            plugins,
          },
        });
        expect(shared.map((command) => command.name).toSorted()).toEqual([
          "office_hours",
          "office_hours_2",
          "workflows_review",
          "workflows_review_2",
        ]);

        const expected: Array<[string, string, string, string, string?]> = [
          ["workflows_review", "workflows-review", "alias.md", "Review workflow."],
          ["model_hidden", "model-hidden", "model-hidden.md", "Manual only."],
          [
            "not_frontmatter",
            "not-frontmatter",
            "not-frontmatter.md",
            "---not\nname: nope\n---not\nTreat this as Markdown.",
            "---not",
          ],
          [
            "office_hours",
            "office-hours",
            "office-hours.MD",
            "Give direct engineering advice.",
            "Help with scoping and architecture",
          ],
          ["user_enabled", "user-enabled", "user-enabled.md", "User enabled."],
          [
            "workflows_review_2",
            "workflows:review",
            "workflows/review.md",
            "Review the code. $ARGUMENTS",
            "Run a structured review",
          ],
        ];
        expect(commands).toEqual(
          expected.map(([name, skillName, file, promptTemplate, description = promptTemplate]) => ({
            name,
            skillName,
            description,
            modelVisible: false,
            promptTemplate,
            bundleFormat: "claude",
            sourceFilePath: path.join(pluginRoot, "commands", file),
          })),
        );
      },
    );
  });

  it.each(["claude", "cursor"] as const)(
    "renders prices and user input using the discovered %s bundle format",
    (bundleFormat) => {
      const homeDir = tempDirs.make("openclaw-bundle-command-prices-");
      writeCommands(homeDir, { "commands/charge.md": "Charge $1.00" }, bundleFormat);
      const skillCommands = loadCommands();
      const expected =
        bundleFormat === "claude"
          ? "Charge new.md.00"
          : "Charge $1.00\n\nUser input:\nold.md new.md";
      for (const text of ["/charge old.md new.md", "/skill charge old.md new.md"]) {
        expect(expandExplicitSkillReferences({ text, skillCommands }).body).toBe(expected);
      }
    },
  );

  it("warns and skips oversized bundle commands without dropping siblings", async () => {
    const homeDir = tempDirs.make("openclaw-bundle-commands-oversized-");
    const pluginRoot = writeCommands(homeDir, {
      "commands/normal.md": markdown(
        "This is a normal command.",
        "description: Normal command that should be loaded",
      ),
      "commands/oversized.md": "x".repeat(1024 * 1024 + 1),
    });

    const oversizedFilePath = path.join(pluginRoot, "commands", "oversized.md");
    const commands = loadCommands();

    expect(commands.map((entry) => entry.skillName)).toEqual(["normal"]);
    expect(mocks.warn).toHaveBeenCalledOnce();
    const warning = String(mocks.warn.mock.calls[0]?.[0]);
    expect(warning).toContain(oversizedFilePath);
    expect(warning).toContain("1048576");
  });
});
