import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import { createPluginManifestRecordFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createFixtureSkillEntry } from "../test-support/test-helpers.js";

const bundleCommandState = vi.hoisted<{ plugins: PluginManifestRecord[] }>(() => ({ plugins: [] }));

const skillsLoggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  trace: vi.fn(),
}));

const pathCalls = vi.hoisted(() => ({
  sync: [] as string[],
  async: [] as string[],
  concurrency: { active: 0, peak: 0, gate: null as Promise<void> | null },
}));

vi.mock("../../agents/utils/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/utils/paths.js")>();
  return {
    ...actual,
    canonicalizePath: (filePath: string) => {
      pathCalls.sync.push(filePath);
      return actual.canonicalizePath(filePath);
    },
    canonicalizePathAsync: async (filePath: string) => {
      pathCalls.async.push(filePath);
      pathCalls.concurrency.active++;
      pathCalls.concurrency.peak = Math.max(
        pathCalls.concurrency.peak,
        pathCalls.concurrency.active,
      );
      try {
        const gate = pathCalls.concurrency.gate;
        if (gate) {
          await gate;
        }
        return await actual.canonicalizePathAsync(filePath);
      } finally {
        pathCalls.concurrency.active--;
      }
    },
  };
});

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

const tempDirs = createTempDirTracker();
let buildWorkspaceSkillCommandSpecs: typeof import("./command-specs.js").buildWorkspaceSkillCommandSpecs;
let prepareWorkspaceSkillCommandSpecs: typeof import("./command-specs.js").prepareWorkspaceSkillCommandSpecs;

beforeEach(async () => {
  vi.resetModules();
  bundleCommandState.plugins = [];
  pathCalls.sync.length = 0;
  pathCalls.async.length = 0;
  pathCalls.concurrency.active = 0;
  pathCalls.concurrency.peak = 0;
  pathCalls.concurrency.gate = null;
  vi.clearAllMocks();
  ({ buildWorkspaceSkillCommandSpecs, prepareWorkspaceSkillCommandSpecs } =
    await import("./command-specs.js"));
});

afterEach(async () => {
  const { closeSkillsWatchers } = await import("../runtime/refresh.js");
  await closeSkillsWatchers();
  tempDirs.cleanup();
});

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
  it("resolves skill paths asynchronously instead of blocking on the sync canonicalizer", async () => {
    const workspaceDir = tempDirs.make("openclaw-command-specs-prepare-");
    const skillDir = path.join(workspaceDir, "skills", "local");
    await fs.mkdir(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, "SKILL.md");
    await fs.writeFile(
      skillFile,
      "---\nname: local\ndescription: Local procedure\n---\nDo the local procedure.\n",
    );

    const specs = await prepareWorkspaceSkillCommandSpecs(workspaceDir, { eligibility: {} });

    const local = specs.find((spec) => spec.skillName === "local");
    expect(local).toBeDefined();
    expect(pathCalls.sync).toEqual([]);
    expect(pathCalls.async.length).toBeGreaterThan(0);
    expect(local?.skillFile).toBe(await fs.realpath(skillFile));
  });

  it("does not resolve paths for skills that do not emit commands", async () => {
    const workspaceDir = tempDirs.make("openclaw-command-specs-prepare-hidden-");
    const localDir = path.join(workspaceDir, "skills", "local");
    const hiddenDir = path.join(workspaceDir, "skills", "hidden");
    await fs.mkdir(localDir, { recursive: true });
    await fs.mkdir(hiddenDir, { recursive: true });
    await fs.writeFile(
      path.join(localDir, "SKILL.md"),
      "---\nname: local\ndescription: Local procedure\n---\nDo the local procedure.\n",
    );
    const hiddenSkillFile = path.join(hiddenDir, "SKILL.md");
    await fs.writeFile(
      hiddenSkillFile,
      "---\nname: hidden\ndescription: Hidden procedure\nuser-invocable: false\n---\nDo the hidden procedure.\n",
    );

    const specs = await prepareWorkspaceSkillCommandSpecs(workspaceDir, { eligibility: {} });

    expect(specs.map((spec) => spec.skillName)).toContain("local");
    expect(specs.map((spec) => spec.skillName)).not.toContain("hidden");
    expect(pathCalls.async).not.toContain(hiddenSkillFile);
  });

  it("bounds concurrent skill-file canonicalizations during preparation", async () => {
    const workspaceDir = tempDirs.make("openclaw-command-specs-prepare-many-");
    for (let index = 0; index < 12; index++) {
      const skillDir = path.join(workspaceDir, "skills", `skill-${index}`);
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        `---\nname: skill-${index}\ndescription: Skill ${index}\n---\nDo skill ${index}.\n`,
      );
    }
    let release: () => void = () => {};
    pathCalls.concurrency.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const preparing = prepareWorkspaceSkillCommandSpecs(workspaceDir, { eligibility: {} });
    try {
      await vi.waitFor(
        () => {
          expect(pathCalls.concurrency.active).toBe(8);
        },
        { timeout: 30_000, interval: 50 },
      );
      expect(pathCalls.concurrency.peak).toBe(8);
    } finally {
      release();
    }
    const specs = await preparing;

    for (let index = 0; index < 12; index++) {
      expect(specs.map((spec) => spec.skillName)).toContain(`skill-${index}`);
    }
    expect(pathCalls.async.length).toBeGreaterThanOrEqual(12);
    expect(pathCalls.concurrency.peak).toBeLessThanOrEqual(8);
    expect(pathCalls.concurrency.peak).toBeGreaterThan(1);
  });

  it("keeps the sync canonical spelling for a case-variant path", async () => {
    const dir = tempDirs.make("openclaw-command-specs-case-");
    await fs.writeFile(path.join(dir, "skill.md"), "content");
    const variant = path.join(dir, "SKILL.md");
    const { canonicalizePath, canonicalizePathAsync } = await import("../../agents/utils/paths.js");

    expect(await canonicalizePathAsync(variant)).toBe(canonicalizePath(variant));
  });
});
