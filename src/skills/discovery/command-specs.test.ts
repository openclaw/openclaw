import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import { createPluginManifestRecordFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createFixtureSkillEntry } from "../test-support/test-helpers.js";
import type { SkillEntry } from "../types.js";

const bundleCommandState = vi.hoisted<{ plugins: PluginManifestRecord[] }>(() => ({ plugins: [] }));
const preparedEntriesState = vi.hoisted<{ entries: SkillEntry[] }>(() => ({ entries: [] }));
const canonicalizePathSpy = vi.hoisted(() => vi.fn());
const canonicalizePathAsyncSpy = vi.hoisted(() => vi.fn());

const skillsLoggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  trace: vi.fn(),
}));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => ({
      ...actual.createSubsystemLogger(subsystem),
      ...skillsLoggerMock,
    }),
  };
});

vi.mock("../../plugins/plugin-registry-contributions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/plugin-registry-contributions.js")>()),
  loadPluginManifestRegistryForPluginRegistry: () => ({
    diagnostics: [],
    plugins: bundleCommandState.plugins,
  }),
}));

vi.mock("../../agents/utils/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/utils/paths.js")>();
  return {
    ...actual,
    canonicalizePath: (filePath: string) => {
      canonicalizePathSpy(filePath);
      return actual.canonicalizePath(filePath);
    },
    canonicalizePathAsync: (filePath: string) => {
      canonicalizePathAsyncSpy(filePath);
      return actual.canonicalizePathAsync(filePath);
    },
  };
});

vi.mock("../loading/workspace-skill-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../loading/workspace-skill-loader.js")>()),
  prepareWorkspaceSkills: async () => preparedEntriesState.entries,
}));

const tempDirs = createTempDirTracker();
let buildWorkspaceSkillCommandSpecs: typeof import("./command-specs.js").buildWorkspaceSkillCommandSpecs;
let prepareWorkspaceSkillCommandSpecs: typeof import("./command-specs.js").prepareWorkspaceSkillCommandSpecs;

beforeEach(async () => {
  vi.resetModules();
  bundleCommandState.plugins = [];
  preparedEntriesState.entries = [];
  vi.clearAllMocks();
  ({ buildWorkspaceSkillCommandSpecs, prepareWorkspaceSkillCommandSpecs } =
    await import("./command-specs.js"));
});

afterEach(() => tempDirs.cleanup());

describe("buildWorkspaceSkillCommandSpecs", () => {
  it("uses shared user-invocable skill exposure policy", () => {
    const specs = buildWorkspaceSkillCommandSpecs("/workspace", {
      entries: [
        createFixtureSkillEntry("visible"),
        createFixtureSkillEntry("hidden-by-exposure", {
          exposure: {
            includeInRuntimeRegistry: true,
            includeInAvailableSkillsPrompt: true,
            userInvocable: false,
          },
        }),
        createFixtureSkillEntry("hidden-by-invocation", {
          invocation: {
            userInvocable: false,
            disableModelInvocation: false,
          },
        }),
      ],
    });

    expect(specs.map((spec) => spec.skillName)).toEqual(["visible"]);
  });

  it("preserves workspace skill descriptions for provider-specific limits", () => {
    const entry = createFixtureSkillEntry("emoji-skill");
    entry.skill.displayName = "Emoji Skill";
    entry.skill.description = `${"a".repeat(98)}😀 extra text beyond the limit`;

    const specs = buildWorkspaceSkillCommandSpecs("/workspace", {
      entries: [entry],
    });

    expect(specs[0]).toMatchObject({
      displayName: "Emoji Skill",
      description: entry.skill.description,
      skillFile: entry.skill.filePath,
    });
    expect(specs[0]).not.toHaveProperty("skillFileHost");
  });

  it("preserves bundle command descriptions for provider-specific limits", async () => {
    const description = `${"a".repeat(98)}😀 extra text beyond the limit`;
    const workspaceDir = tempDirs.make("openclaw-command-specs-");
    const pluginRoot = path.join(workspaceDir, "bundle-plugin");
    const files = [
      [".claude-plugin/plugin.json", JSON.stringify({ name: "bundle-plugin" })],
      [
        "commands/bundle-emoji.md",
        `---\nname: bundle-emoji\ndescription: ${description}\n---\nRun the bundled command.\n`,
      ],
    ] as const;
    for (const [file, content] of files) {
      const target = path.join(pluginRoot, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
    }
    bundleCommandState.plugins = [
      createPluginManifestRecordFixture({
        id: "bundle-plugin",
        format: "bundle",
        bundleFormat: "claude",
        bundleCapabilities: ["commands"],
        origin: "global",
        rootDir: pluginRoot,
      }),
    ];

    const specs = buildWorkspaceSkillCommandSpecs(workspaceDir, {
      entries: [],
      config: { plugins: { entries: { "bundle-plugin": { enabled: true } } } },
    });

    expect(specs[0]).toMatchObject({
      skillName: "bundle-emoji",
      description,
      promptTemplate: "Run the bundled command.",
    });
  });

  it("bounds the skill command debug cache and re-logs evicted keys", () => {
    const entries = Array.from({ length: 1025 }, (_, index) =>
      createFixtureSkillEntry(`raw ${index}`),
    );

    buildWorkspaceSkillCommandSpecs("/workspace", { entries });
    expect(skillsLoggerMock.trace).toHaveBeenCalledTimes(1025);

    buildWorkspaceSkillCommandSpecs("/workspace", { entries: [entries[0]!] });
    expect(skillsLoggerMock.trace).toHaveBeenCalledTimes(1026);
  });
});

describe("prepareWorkspaceSkillCommandSpecs", () => {
  it("resolves skill files asynchronously without synchronous realpath", async () => {
    const workspaceDir = tempDirs.make("openclaw-command-specs-async-");
    const targetDir = path.join(workspaceDir, "real-skill");
    const targetFile = path.join(targetDir, "SKILL.md");
    const linkDir = path.join(workspaceDir, "linked-skill");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(targetFile, "# Linked skill\n");
    await fs.symlink(targetDir, linkDir, "junction");
    const linkedFile = path.join(linkDir, "SKILL.md");
    const missingFile = path.join(workspaceDir, "missing", "SKILL.md");
    // Case-alias spelling of the on-disk "real-skill" directory. On a
    // case-insensitive filesystem this resolves to the same file, and the
    // async result must keep the synchronous builder's spelling rather than
    // the native realpath on-disk casing; on case-sensitive filesystems both
    // fall back to the input path.
    const caseAliasFile = path.join(workspaceDir, "REAL-SKILL", "SKILL.md");

    const linked = createFixtureSkillEntry("linked-skill");
    linked.skill.filePath = linkedFile;
    const linkedDuplicate = createFixtureSkillEntry("linked-skill-copy");
    linkedDuplicate.skill.filePath = linkedFile;
    const missing = createFixtureSkillEntry("missing-skill");
    missing.skill.filePath = missingFile;
    const caseAlias = createFixtureSkillEntry("case-alias-skill");
    caseAlias.skill.filePath = caseAliasFile;
    const hidden = createFixtureSkillEntry("hidden-skill", {
      invocation: { userInvocable: false, disableModelInvocation: false },
    });
    hidden.skill.filePath = path.join(workspaceDir, "hidden", "SKILL.md");
    preparedEntriesState.entries = [linked, linkedDuplicate, missing, caseAlias, hidden];

    const specs = await prepareWorkspaceSkillCommandSpecs(workspaceDir, { eligibility: {} });

    expect(canonicalizePathSpy).not.toHaveBeenCalled();
    expect(canonicalizePathAsyncSpy.mock.calls).toEqual([
      [linkedFile],
      [missingFile],
      [caseAliasFile],
    ]);
    // Expected values come from the synchronous canonicalizePath (the
    // identity the sync builder and usage accounting already use), not from
    // the native async realpath under test.
    const { canonicalizePath: syncCanonicalizePath } = await vi.importActual<
      typeof import("../../agents/utils/paths.js")
    >("../../agents/utils/paths.js");
    expect(specs.map((spec) => [spec.skillName, spec.skillFile])).toEqual([
      ["linked-skill", syncCanonicalizePath(linkedFile)],
      ["linked-skill-copy", syncCanonicalizePath(linkedFile)],
      ["missing-skill", syncCanonicalizePath(missingFile)],
      ["case-alias-skill", syncCanonicalizePath(caseAliasFile)],
    ]);
    // Catalog parity: the async prepare path emits the same skill-file
    // identities as the synchronous builder for the same entries.
    const syncSpecs = buildWorkspaceSkillCommandSpecs(workspaceDir, {
      entries: preparedEntriesState.entries,
    });
    expect(specs.map((spec) => [spec.skillName, spec.skillFile])).toEqual(
      syncSpecs.map((spec) => [spec.skillName, spec.skillFile]),
    );
  });
});
