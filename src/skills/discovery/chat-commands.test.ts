import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createFixtureSkillEntry } from "../test-support/test-helpers.js";
import type { SkillCommandSpec } from "../types.js";
import {
  expandExplicitSkillReferences,
  hasSkillReferenceCandidate,
  resolveSkillCommandInvocation,
} from "./chat-command-invocation.js";

let listSkillCommandsForAgents: typeof import("./chat-commands.js").listSkillCommandsForAgents;
let listSkillCommandsForWorkspace: typeof import("./chat-commands.js").listSkillCommandsForWorkspace;
let lastCommandBuildOptions:
  | { pluginMetadataSnapshot?: unknown; librarySelections?: unknown }
  | undefined;

function makeCommand(
  name: string,
  skillName = name,
  description = "Demo",
  librarySlug?: string,
): SkillCommandSpec {
  return { name, skillName, description, ...(librarySlug ? { librarySlug } : {}) };
}

function expand(
  text: string,
  skillCommands: SkillCommandSpec[],
  allSkillCommands?: SkillCommandSpec[],
  markdownCodeLiteral = false,
) {
  return expandExplicitSkillReferences({
    text,
    skillCommands,
    allSkillCommands,
    markdownCodeLiteral,
  });
}

function agentConfig(
  entries: NonNullable<OpenClawConfig["agents"]>["entries"],
  skills?: string[],
): OpenClawConfig {
  return { agents: { entries, ...(skills ? { defaults: { skills } } : {}) } };
}

const tempDirs = createTempDirTracker();
const resolveNodeExecEligibilityMock = vi.hoisted(() =>
  vi.fn((_params: { agentId?: string }) => ({ canExec: false })),
);

async function workspace(name: string) {
  const dir = path.join(tempDirs.make("openclaw-skills-"), name);
  await fs.mkdir(dir);
  return dir;
}

// mock-isolation: Skill discovery uses an empty built-in registry to isolate skill filtering and naming.
vi.mock("../../auto-reply/commands-registry.data.js", () => ({
  listReservedChatSlashCommandNames: () => new Set<string>(),
}));

vi.mock("./command-specs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./command-specs.js")>();
  const fixtures: Record<string, string[]> = {
    main: ["demo-skill"],
    research: ["demo-skill", "extra-skill"],
    "shared-defaults": ["alpha-skill", "beta-skill", "hidden-skill"],
  };
  return {
    ...actual,
    buildWorkspaceSkillCommandSpecs: (dir, opts) => {
      lastCommandBuildOptions = opts;
      const entries = (fixtures[path.basename(dir)] ?? []).map((name) =>
        createFixtureSkillEntry(name),
      );
      return actual.buildWorkspaceSkillCommandSpecs(dir, { ...opts, entries });
    },
  } satisfies typeof actual;
});

vi.mock("../runtime/remote.js", () => ({
  getRemoteSkillEligibility: () => ({}),
}));

// mock-isolation: Command-discovery tests supply node eligibility without opening host approval storage.
vi.mock("../../agents/exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: resolveNodeExecEligibilityMock,
}));

// mock-isolation: Command discovery uses the eligibility fixture without reading host approval storage.
vi.mock("../../agents/exec-defaults.legacy.js", () => ({
  resolveNodeExecEligibilityLegacy: resolveNodeExecEligibilityMock,
}));

beforeAll(async () => {
  ({ listSkillCommandsForAgents, listSkillCommandsForWorkspace } =
    await import("./chat-commands.js"));
});

afterAll(() => tempDirs.cleanup());

beforeEach(() => {
  vi.clearAllMocks();
  lastCommandBuildOptions = undefined;
  resolveNodeExecEligibilityMock.mockReturnValue({ canExec: false });
});

describe("skill commands", () => {
  it("preserves multiline args for /skill invocations", () => {
    const invocation = resolveSkillCommandInvocation({
      commandBodyNormalized: "/skill demo_skill first line\nsecond line",
      skillCommands: [makeCommand("demo_skill", "demo-skill")],
    });
    expect(invocation).toMatchObject({
      command: { name: "demo_skill" },
      args: "first line\nsecond line",
    });
  });
  it("treats only odd backslash runs as escaping a reference", () => {
    expect(
      expand(String.raw`Ignore \$demo_skill but resolve \\$demo_skill.`, [
        makeCommand("demo_skill", "demo-skill"),
      ]).skills.map((command) => command.name),
    ).toEqual(["demo_skill"]);
  });
  it("renders a leading bundle command template and leaves dollar-like bundle text literal", () => {
    const bundleCommand = {
      ...makeCommand("workflows_review", "workflows-review", "Review a workflow"),
      promptTemplate: "Review this workflow.\n\nFocus on:\n$ARGUMENTS",
      sourceFilePath: "/tmp/plugin/commands/workflows-review.md",
    };
    expect(expand("/workflows_review retries", [bundleCommand])).toEqual({
      body: "Review this workflow.\n\nFocus on:\nretries",
      skills: [bundleCommand],
    });
    const text = "Keep $workflows_review literal.";
    for (const visible of [[bundleCommand], []]) {
      expect(expand(text, visible, [bundleCommand])).toEqual({ body: text, skills: [] });
    }
    const alias = "/workflows_review_2";
    const fallback = { ...bundleCommand, name: alias.slice(1) };
    expect(expand(alias, [bundleCommand], [fallback])).toEqual({
      body: alias,
      skills: [],
    });
    expect(
      expand(alias, [bundleCommand], [{ ...fallback, sourceFilePath: "/other/review.md" }]).error,
    ).toContain("is not available for this agent");
  });

  it("expands positional bundle arguments once and preserves the original argument string", () => {
    const command: SkillCommandSpec = { ...makeCommand("diffdocs"), bundleFormat: "claude" };
    const promptTemplate = "Compare $ARGUMENTS[0] against $ARGUMENTS[1].";
    expect(expand("/diffdocs old.md new.md", [{ ...command, promptTemplate }]).body).toBe(
      "Compare old.md against new.md.",
    );
    const args = '"old $1.md" new\\ file.md "" #123';
    expect(
      expand(`/skill diffdocs ${args}`, [
        { ...command, promptTemplate: "$0 / $1 / $2 / $3 / $4\n$ARGUMENTS" },
      ]).body,
    ).toBe(`old $1.md / new file.md /  / #123 / $4\n${args}`);
    const escaped = String.raw`Cost: \$1.00. Path: \\$1. Input: $ARGUMENTS`;
    expect(expand("/diffdocs old.md new.md", [{ ...command, promptTemplate: escaped }]).body).toBe(
      String.raw`Cost: $1.00. Path: \\new.md. Input: old.md new.md`,
    );
  });

  it("leaves unknown leading slash commands byte-identical", () => {
    const text = "/compact with $demo_skill";
    expect(expand(text, [makeCommand("demo_skill", "demo-skill")])).toEqual({
      body: text,
      skills: [],
    });
  });

  it.each([
    ["/foo run it", "foo", "foo?", "foo!", "foo_2"],
    ["Run it with $foo_bar.", "foo_bar", "foo-bar", "foo:bar", "foo_bar_2"],
  ])(
    "prefers an available command for %s when hidden skill names collide",
    (text, name, availableName, hiddenName, allAvailableName) => {
      const available = makeCommand(name, availableName, "Allowed skill");
      const hidden = makeCommand(name, hiddenName, "Hidden skill");
      expect(expand(text, [available], [hidden, { ...available, name: allAvailableName }])).toEqual(
        {
          body: [
            "Use the following explicitly referenced skills for this request. Read each skill's SKILL.md before acting:",
            `- ${available.skillName}`,
            "",
            "User request:",
            text,
          ].join("\n"),
          skills: [available],
        },
      );
    },
  );

  it("rejects a rendered skill reference that exceeds its prompt budget", () => {
    const text = "/demo_skill";
    expect(
      expand(text, [
        {
          ...makeCommand("demo_skill", "demo-skill"),
          modelVisible: false,
          skillFile: `/tmp/${"nested/".repeat(80)}SKILL.md`,
        },
      ]),
    ).toEqual({
      body: text,
      error:
        "Skill reference metadata is too long. Keep each rendered reference at 512 characters or less.",
      skills: [],
    });
  });

  it("rejects a combined reference prefix that exceeds its prompt budget", () => {
    const skillCommands = Array.from({ length: 8 }, (_, index) =>
      makeCommand(`skill_${index + 1}`, `skill-${index + 1}-${"x".repeat(110)}`),
    );
    const text = skillCommands.map((skill) => `$${skill.name}`).join(" ");
    expect(expand(text, skillCommands)).toEqual({
      body: text,
      error:
        "Combined skill reference metadata is too long. Use fewer or shorter skill references.",
      skills: [],
    });
  });
  it("deduplicates by skillName across agents, keeping the first registration", async () => {
    const mainWorkspace = await workspace("main");
    const researchWorkspace = await workspace("research");
    const commands = listSkillCommandsForAgents({
      cfg: agentConfig({
        main: { workspace: mainWorkspace },
        research: { workspace: researchWorkspace },
      }),
    });
    expect(commands.map((entry) => entry.name)).toEqual(["demo_skill", "extra_skill"]);
  });

  it("skips agents with missing workspaces gracefully", async () => {
    const validWorkspace = await workspace("research");
    const cfg = agentConfig({
      valid: { workspace: validWorkspace },
      broken: { workspace: path.join(validWorkspace, "nonexistent") },
    });
    const commands = listSkillCommandsForAgents({
      cfg,
      agentIds: ["valid", "broken"],
    });
    expect(commands.map((entry) => entry.skillName)).toContain("demo-skill");
    resolveNodeExecEligibilityMock.mockClear();
    expect(
      listSkillCommandsForAgents({
        cfg,
        agentIds: ["broken"],
        sessionEntry: { skillLibrarySelections: [] },
      }),
    ).toEqual([]);
    expect(resolveNodeExecEligibilityMock).not.toHaveBeenCalled();
  });
  it("inherits defaults while preserving session context and the admitted plugin generation", async () => {
    const sharedWorkspace = await workspace("shared-defaults");
    const pluginMetadataSnapshot = createEmptyPluginMetadataSnapshot(sharedWorkspace);
    const librarySelections = [
      { skillId: "library-guide", revision: "revision", name: "guide", ownerProfileId: "profile" },
    ];
    const sessionEntry = {
      execHost: "node" as const,
      execNode: "build-node",
      skillLibrarySelections: librarySelections,
    };

    const commands = listSkillCommandsForWorkspace({
      workspaceDir: sharedWorkspace,
      cfg: agentConfig({ alpha: { workspace: sharedWorkspace } }, ["alpha-skill"]),
      agentId: "alpha",
      pluginMetadataSnapshot,
      sessionEntry,
      sessionKey: "agent:alpha:main",
      execOverrides: { security: "allowlist" },
    });

    expect(commands.map((entry) => entry.skillName)).toEqual(["alpha-skill"]);
    expect(lastCommandBuildOptions?.pluginMetadataSnapshot).toBe(pluginMetadataSnapshot);
    expect(lastCommandBuildOptions?.librarySelections).toBe(librarySelections);
    expect(resolveNodeExecEligibilityMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionEntry,
        sessionKey: "agent:alpha:main",
        execOverrides: { security: "allowlist" },
      }),
    );
  });

  it("keeps a named skill distinct from a numbered command with the same folded spelling", () => {
    const dashboard = makeCommand("dashboard_2", "dashboard");
    const numbered = makeCommand("dashboard_2_2", "dashboard-2");
    for (const skillCommands of [
      [dashboard, numbered],
      [numbered, dashboard],
    ]) {
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: "/skill dashboard-2",
          skillCommands,
        })?.command,
      ).toBe(numbered);
      expect(expand("use $dashboard-2", skillCommands).skills).toEqual([numbered]);
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: "/skill dashboard_2",
          skillCommands,
        })?.command,
      ).toBe(dashboard);
    }
  });

  it("prefers a workspace exact name match over a library slug alias carried by an earlier spec", () => {
    const library = makeCommand("s_guide_abc123", "s_guide_abc123", "Library", "demo-helper");
    const workspaceSpec = makeCommand("demo-helper", "demo-helper", "Workspace");
    const invocation = resolveSkillCommandInvocation({
      commandBodyNormalized: "/skill demo-helper",
      skillCommands: [library, workspaceSpec],
    });
    expect(invocation?.command).toBe(workspaceSpec);
  });

  it("prefers an exact skillName match on a later spec over a slug match on an earlier spec", () => {
    const library = makeCommand("s_guide_abc123", "s_guide_abc123", "Library", "demo-helper");
    const workspaceSpec = makeCommand("workspace_cmd", "demo-helper", "Workspace");
    const invocation = resolveSkillCommandInvocation({
      commandBodyNormalized: "/skill demo-helper",
      skillCommands: [library, workspaceSpec],
    });
    expect(invocation?.command).toBe(workspaceSpec);
  });

  it("resolves an ambiguous slug shared by two specs to neither", () => {
    const first = makeCommand("s_one_aaaa", "s_one_aaaa", "First", "demo-helper");
    const second = makeCommand("s_two_bbbb", "s_two_bbbb", "Second", "demo-helper");
    expect(
      resolveSkillCommandInvocation({
        commandBodyNormalized: "/skill demo-helper",
        skillCommands: [first, second],
      }),
    ).toBeNull();
  });

  it("normalizes the stored slug and the lookup input symmetrically", () => {
    const command = makeCommand("s_guide_abc123", "s_guide_abc123", "Library", "Demo_Helper");
    for (const input of ["demo-helper", "Demo_Helper", "demo_helper"]) {
      expect(
        resolveSkillCommandInvocation({
          commandBodyNormalized: `/skill ${input}`,
          skillCommands: [command],
        })?.command,
      ).toBe(command);
    }
  });

  it("does not resolve a library slug alias as a direct native command", () => {
    const library = makeCommand("s_guide_abc123", "s_guide_abc123", "Library", "demo-helper");
    expect(
      resolveSkillCommandInvocation({
        commandBodyNormalized: "/demo-helper run it",
        skillCommands: [library],
      }),
    ).toBeNull();
  });

  it("resolves a shared slug when the visible list holds exactly one match", () => {
    const visible = makeCommand("s_one_aaaa", "s_one_aaaa", "Visible", "demo-helper");
    const hidden = makeCommand("s_two_bbbb", "s_two_bbbb", "Hidden", "demo-helper");
    const result = expand("$demo-helper run it", [visible], [visible, hidden]);
    expect(result.skills).toEqual([visible]);
  });

  it.each(["$demo-helper run it", "/skill demo-helper run it"])(
    "renders the generated skillName when the only slug match is allowlist-hidden (%s)",
    (text) => {
      const hidden = makeCommand("s_guide_abc123", "s_guide_abc123", "Hidden", "demo-helper");
      const result = expand(text, [], [hidden]);
      expect(result.error).toContain('Skill "s_guide_abc123" is not available');
      expect(result.error).not.toContain("demo-helper");
      expect(result.skills).toEqual([]);
    },
  );

  it("resolves a library slug in a $-reference when a bundle command owns the exact name", () => {
    const bundle = {
      ...makeCommand("review", "review", "Bundle"),
      promptTemplate: "Review it.",
    };
    const library = makeCommand("s_review_abc123", "s_review_abc123", "Library", "review");
    const result = expand("$review run it", [bundle, library]);
    expect(result.skills).toEqual([library]);
    const invocation = resolveSkillCommandInvocation({
      commandBodyNormalized: "/skill review run it",
      skillCommands: [bundle, library],
    });
    expect(invocation?.command).toBe(bundle);
  });

  it.each([
    ["bare reference", "Run $hidden-skill now", true],
    ["single-backtick inline code", "Quote `$hidden-skill` literally", false],
    ["double-backtick inline code", "Quote ``$hidden-skill`` literally", false],
    ["triple-backtick inline code", "Quote ```$hidden-skill``` literally", false],
    ["backtick inside double-backtick span", "Quote ``a ` $hidden-skill b`` literally", false],
    ["tilde fence without any backtick", "Example:\n~~~\nRun $hidden-skill\n~~~\nDone", false],
    ["tilde fence with info string", "Example:\n~~~text\nRun $hidden-skill\n~~~\nDone", false],
    ["backtick fence", "Example:\n```\nRun $hidden-skill\n```\nDone", false],
    ["backtick fence with info string", "Example:\n```md\nRun $hidden-skill\n```\nDone", false],
    ["backticks inside tilde fence", "~~~\n``` $hidden-skill ```\n~~~", false],
    ["tilde inside backtick fence", "```\n~~~ $hidden-skill\n```", false],
    ["unclosed inline backtick is literal", "A stray ` tick, then $hidden-skill", true],
    ["unclosed backtick fence", "```\n$hidden-skill", false],
    ["unclosed tilde fence", "~~~\n$hidden-skill", false],
    ["escaped reference", String.raw`Literal \$hidden-skill only`, false],
    ["escaped backticks do not open code", String.raw`Quote \`$hidden-skill\` literally`, true],
    ["mixed code and bare reference", "Quote `$hidden-skill`, run $manual-skill", true],
    ["three-space indented fence", "   ```\n$hidden-skill\n   ```", false],
    ["four-space indented code block", "Para\n\n    $hidden-skill code\n\nDone", false],
    ["four-space indent inside a paragraph", "Para\n    $hidden-skill still para", true],
    ["longer closing fence", "````\n$hidden-skill\n```\nstill $also-hidden\n````", false],
    ["shorter fence does not close", "````\n$hidden-skill\n```\n$also-hidden", false],
    ["longer tilde fence", "~~~~\n$hidden-skill\n~~~\n$also-hidden\n~~~~", false],
    ["multiline inline code", "Quote `start\n$hidden-skill end` done", false],
    ["reference after a closed fence", "```\ncode\n```\nRun $hidden-skill", true],
    ["CRLF fence", "```\r\n$hidden-skill\r\n```", false],
    ["tab indented code block", "Para\n\n\t$hidden-skill code", false],
    ["resolved image description code", "![`$hidden-skill`](/image)", false],
    ["reference image description code", "![`$hidden-skill`][id]\n\n[id]: /image", false],
    ["image description code inside a link", "[![`$hidden-skill`](/image)](/link)", false],
    ["link text code", "[`$hidden-skill`](/link)", false],
    ["html comment code", "<!-- `$hidden-skill` -->", false],
    ["image code plus bare reference", "![`$hidden-skill`](/image) run $manual-skill", true],
    ["image title code", '![alt](/image "`$hidden-skill`")', false],
    ["link title code", "[a](/link '`$hidden-skill`')", false],
    ["link destination", "[a]($hidden-skill)", false],
    ["image destination", "![a]($hidden-skill)", false],
    ["reference definition title", '[id]: /image "`$hidden-skill`"\n\n![alt][id]', false],
    ["reference label", "[a][$hidden-skill]\n\n[$hidden-skill]: /link", false],
    ["autolink", "<https://example.test/$hidden-skill>", false],
    ["bare image description", "![$hidden-skill](/image)", true],
  ])("detached code-region candidate detection: %s", (_name, text, expected) => {
    expect(hasSkillReferenceCandidate(text, { markdownCodeLiteral: true })).toBe(expected);
  });

  it.each([
    ["single-backtick inline code", "Quote `$hidden-skill` literally"],
    ["backtick fence", "Example:\n```\nRun $hidden-skill\n```\nDone"],
    ["tilde fence", "Example:\n~~~\nRun $hidden-skill\n~~~\nDone"],
    ["four-space indented code block", "Para\n\n    $hidden-skill code\n\nDone"],
  ])("interactive candidate detection keeps code references: %s", (_name, text) => {
    expect(hasSkillReferenceCandidate(text)).toBe(true);
  });

  it("interactive backtick reference still expands an allowed skill", () => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const result = expand("Run `$demo-skill` now", [demo]);
    expect(result.error).toBeUndefined();
    expect(result.skills).toEqual([demo]);
    expect(result.body).toContain("User request:");
  });

  it("interactive backtick reference still refuses an excluded skill", () => {
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    const result = expand("Run `$hidden-skill` now", [], [hidden]);
    expect(result.error).toContain('Skill "hidden-skill" is not available');
    expect(result.skills).toEqual([]);
  });

  it("detached image description code stays literal and does not refuse an excluded skill", () => {
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    const text = "![`$hidden-skill`](/image)";
    expect(expand(text, [], [hidden], true)).toEqual({ body: text, skills: [] });
    expect(expand(text, [], [hidden]).error).toContain('Skill "hidden-skill" is not available');
  });

  it.each([
    ["four-space indented /skill", "    /skill hidden-skill"],
    ["tab indented /skill", "\t/skill hidden-skill"],
    ["four-space indented direct command", "    /hidden_skill"],
    ["indented /skill after a paragraph break", "Para\n\n    /skill hidden-skill"],
    ["slash form in a backtick fence", "```\n/skill hidden-skill\n```"],
    ["slash form in a tilde fence", "~~~\n/skill hidden-skill\n~~~"],
    ["slash form in inline code", "`/skill hidden-skill`"],
    ["slash form after paragraph text", "Para\n    /skill hidden-skill"],
  ])("detached: keeps a slash invocation literal in Markdown code: %s", (_name, text) => {
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    expect(expand(text, [], [hidden], true)).toEqual({ body: text, skills: [] });
  });

  it("detached: does not expand an allowed slash invocation inside indented code", () => {
    const text = "    /skill demo-skill";
    expect(expand(text, [makeCommand("demo_skill", "demo-skill")], undefined, true)).toEqual({
      body: text,
      skills: [],
    });
  });

  it("interactive indented slash invocation keeps the established syntax", () => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    expect(expand("    /skill demo-skill", [demo]).skills).toEqual([demo]);
    expect(expand("    /skill hidden-skill", [], [hidden]).error).toContain(
      'Skill "hidden-skill" is not available',
    );
  });

  it.each([
    ["top-level /skill", "/skill hidden-skill"],
    ["one-space indented /skill", " /skill hidden-skill"],
    ["two-space indented /skill", "  /skill hidden-skill"],
    ["three-space indented /skill", "   /skill hidden-skill"],
    ["top-level direct command", "/hidden_skill"],
    ["three-space indented direct command", "   /hidden_skill"],
  ])("still rejects an excluded slash invocation outside code: %s", (_name, text) => {
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    const result = expand(text, [], [hidden]);
    expect(result.error).toContain('Skill "hidden-skill" is not available');
    expect(result.skills).toEqual([]);
  });

  it.each(["/skill demo-skill", "   /skill demo-skill", "/demo_skill"])(
    "still expands an allowed slash invocation outside code: %s",
    (text) => {
      const demo = makeCommand("demo_skill", "demo-skill");
      const result = expand(text, [demo]);
      expect(result.error).toBeUndefined();
      expect(result.skills).toEqual([demo]);
      expect(result.body).toContain("User request:");
    },
  );

  it.each([
    ["four-space indented name after a blank line", "/skill\n\n    demo-skill"],
    ["tab indented name after a blank line", "/skill\n\n\tdemo-skill"],
    ["CRLF indented name after a blank line", "/skill\r\n\r\n    demo-skill"],
    ["uppercase /SKILL with indented name", "/SKILL\n\n    demo-skill"],
    ["inline code name", "/skill `demo-skill`"],
    ["backtick fence name", "/skill\n\n```\ndemo-skill\n```"],
    ["tilde fence name", "/skill\n\n~~~\ndemo-skill\n~~~"],
    ["unclosed fence name", "/skill\n\n```\ndemo-skill"],
  ])("detached: keeps a /skill name literal in Markdown code: %s", (_name, text) => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    const hiddenText = text.replace("demo-skill", "hidden-skill");
    expect(expand(text, [demo], [demo, hidden], true)).toEqual({ body: text, skills: [] });
    expect(expand(hiddenText, [], [hidden], true)).toEqual({ body: hiddenText, skills: [] });
  });

  it.each([
    ["name on the next line", "/skill\ndemo-skill"],
    ["name after a blank line and one space", "/skill\n\n demo-skill"],
    ["name after a blank line and three spaces", "/skill\n\n   demo-skill"],
    ["name with indented args", "/skill demo-skill\n\n    hidden-skill"],
  ])("detached: still resolves a /skill name outside code: %s", (_name, text) => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    expect(expand(text, [demo], [demo, hidden], true).skills).toEqual([demo]);
    const hiddenText = text.replace("demo-skill", "hidden-skill");
    expect(expand(hiddenText, [], [hidden], true).error).toContain(
      'Skill "hidden-skill" is not available',
    );
  });

  it("interactive /skill name in indented code keeps the established syntax", () => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    expect(expand("/skill\n\n    demo-skill", [demo]).skills).toEqual([demo]);
    expect(expand("/skill\n\n    hidden-skill", [], [hidden]).error).toContain(
      'Skill "hidden-skill" is not available',
    );
  });

  it("detached: expands a bare dollar reference after a code-literal /skill name", () => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    for (const text of [
      "/skill\n\n    hidden-skill\n\nRun $demo-skill",
      "/skill `hidden-skill` run $demo-skill",
    ]) {
      const result = expand(text, [demo], [demo, hidden], true);
      expect(result.error).toBeUndefined();
      expect(result.skills).toEqual([demo]);
    }
  });

  it("detached: does not render a bundle template for a code-literal /skill name", () => {
    const bundle = {
      ...makeCommand("demo_skill", "demo-skill"),
      promptTemplate: "Template $ARGUMENTS",
    };
    const text = "/skill\n\n    demo-skill retries";
    expect(expand(text, [bundle], undefined, true)).toEqual({ body: text, skills: [] });
    expect(expand(text, [bundle]).body).toBe("Template retries");
  });

  it("expands a bare dollar reference after an indented slash example", () => {
    const demo = makeCommand("demo_skill", "demo-skill");
    const hidden = makeCommand("hidden_skill", "hidden-skill");
    const text = "    /skill hidden-skill\n\nRun $demo-skill";
    const result = expand(text, [demo], [demo, hidden], true);
    expect(result.error).toBeUndefined();
    expect(result.skills).toEqual([demo]);
  });
});
