import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { expandExplicitSkillReferences } from "../skills/discovery/chat-command-invocation.js";
import { closeSkillsWatchers } from "../skills/runtime/refresh.js";
import { withEnvAsync } from "../test-utils/env.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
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

const { prepareSkillCommandsForAgents } = await import("../skills/discovery/chat-commands.js");
const { buildWorkspaceSkillCommandSpecs } = await import("../skills/discovery/command-specs.js");

const tempDirs = createTempDirTracker();
const plugins = { entries: { fixture: { enabled: true } } };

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
