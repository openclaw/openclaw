import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withEnv, withEnvAsync } from "../../test-utils/env.js";
import { loadWorkspaceSkills } from "../loading/workspace-skill-loader.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import { createFixtureSkillEntry } from "../test-support/test-helpers.js";
import type { SkillEntry } from "../types.js";
import { buildWorkspaceSkillStatus } from "./status.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
const createTempWorkspaceDir = () => tempDirs.make("openclaw-skill-status-");

function makeEntry(
  name: string,
  metadata?: SkillEntry["metadata"],
  source = "openclaw-workspace",
): SkillEntry {
  return { ...createFixtureSkillEntry(name, { source }), metadata };
}

function requireReportedSkill(report: ReturnType<typeof buildWorkspaceSkillStatus>, name: string) {
  return report.skills.find((entry) => entry.name === name);
}

describe("buildWorkspaceSkillStatus", () => {
  it.each([
    [false, true, ["brew", "node", "uv"], "uv-2"],
    [false, true, ["go", "brew", "download"], "brew-1"],
    [true, false, ["brew", "download", "go"], "go-2"],
  ] as const)(
    "preserves installer preference (prefer brew: %s, available: %s, kinds: %j)",
    async (preferBrew, brewAvailable, kinds, expectedId) => {
      const workspaceDir = createTempWorkspaceDir();
      if (brewAvailable) {
        await fs.writeFile(path.join(workspaceDir, "brew"), "", { mode: 0o755 });
      }
      const entry = makeEntry("installer-preference", {
        install: kinds.map((kind) => ({ kind })),
      });
      const report = withEnv({ PATH: brewAvailable ? workspaceDir : "" }, () =>
        buildWorkspaceSkillStatus(workspaceDir, {
          entries: [entry],
          config: { skills: { install: { preferBrew } } },
        }),
      );
      expect(report.skills.map((skill) => skill.install.map((option) => option.id))).toEqual([
        [expectedId],
      ]);
    },
  );

  it("keeps config-disabled skills visible in status when eligibility is passed", async () => {
    const workspaceDir = createTempWorkspaceDir();
    await writeSkill({
      dir: path.join(workspaceDir, "skills"),
      name: "hot-reload-probe",
      description: "Lifecycle probe",
    });

    // Regression: skills.status passes eligibility (node-skill merge); the
    // loader must stay unfiltered so disabled skills still report with flags.
    const report = buildWorkspaceSkillStatus(workspaceDir, {
      config: { skills: { entries: { "hot-reload-probe": { enabled: false } } } },
      eligibility: { nodeSkills: { canExec: false } },
    });
    expect(requireReportedSkill(report, "hot-reload-probe")).toMatchObject({ disabled: true });
  });

  it("flags a skill whose file mentions a file that is not there", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const body = "Run [the renderer](./scripts/render.py).\n";
    for (const name of ["broken", "complete"]) {
      await writeSkill({
        dir: path.join(workspaceDir, "skills", name),
        name,
        description: name,
        body,
      });
    }
    await fs.mkdir(path.join(workspaceDir, "skills", "complete", "scripts"));
    await fs.writeFile(path.join(workspaceDir, "skills", "complete", "scripts", "render.py"), "");

    const entries = loadWorkspaceSkills(workspaceDir);
    const status = () => buildWorkspaceSkillStatus(workspaceDir, { entries });
    const report = status();
    expect(requireReportedSkill(report, "broken")?.missingFiles).toBe(true);
    expect(requireReportedSkill(report, "complete")?.missingFiles).toBeUndefined();
    await fs.unlink(path.join(workspaceDir, "skills", "complete", "SKILL.md"));
    expect(requireReportedSkill(status(), "broken")).toMatchObject({
      missingFiles: true,
      firstMissingFile: { target: "./scripts/render.py", line: 6 },
    });
  });

  it("requires explicit enablement before exposing bundled coding-agent", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const config = { skills: { allowBundled: ["coding-agent"] } };
    const entries = loadWorkspaceSkills(workspaceDir, {
      managedSkillsDir: path.join(workspaceDir, ".managed"),
      bundledSkillsDir: path.resolve("skills"),
      config,
    });
    const codingAgent = entries.find((entry) => entry.skill.name === "coding-agent");
    if (!codingAgent) {
      throw new Error("skill entry coding-agent missing");
    }

    const eligibility = {
      remote: {
        platforms: [process.platform],
        hasBin: () => false,
        hasAnyBin: (bins: string[]) => bins.includes("codex"),
      },
    };
    const read = (enabled = false) =>
      withEnv(
        { PATH: "" },
        () =>
          buildWorkspaceSkillStatus(workspaceDir, {
            entries: [codingAgent],
            eligibility,
            config: enabled
              ? { skills: { ...config.skills, entries: { "coding-agent": { enabled: true } } } }
              : config,
          }).skills[0],
      );
    expect(read()).toMatchObject({
      eligible: false,
      requirements: { config: ["skills.entries.coding-agent.enabled"] },
      missing: { config: ["skills.entries.coding-agent.enabled"] },
    });
    expect(read(true)).toMatchObject({ eligible: true, missing: { config: [] } });
  });

  it("does not mark an unknown-source skill as bundled by bundled name alone", async () => {
    const bundledDir = tempDirs.make("openclaw-bundled-");
    await writeSkill({
      dir: path.join(bundledDir, "peekaboo"),
      name: "peekaboo",
      description: "Bundled peekaboo",
    });

    await withEnvAsync({ OPENCLAW_BUNDLED_SKILLS_DIR: bundledDir }, async () => {
      const report = buildWorkspaceSkillStatus("/tmp/ws", {
        entries: [makeEntry("peekaboo", undefined, "unknown")],
        config: { skills: { allowBundled: ["other-skill"] } },
      });
      const skill = requireReportedSkill(report, "peekaboo");

      expect(skill).toMatchObject({
        source: "unknown",
        bundled: false,
        blockedByAllowlist: false,
        eligible: true,
      });
    });
  });

  it("filters install options by OS", () => {
    const entry = makeEntry("install-skill", {
      requires: { bins: ["missing-bin"] },
      install: ["darwin", "linux", "win32"].map((os) => ({
        id: os,
        kind: "download",
        os: [os],
        url: `https://example.com/${os}.tar.bz2`,
      })),
    });

    const report = withEnv({ PATH: "" }, () =>
      buildWorkspaceSkillStatus("/tmp/ws", {
        entries: [entry],
      }),
    );
    expect(report.skills.map((skill) => skill.install.map((option) => option.id))).toEqual([
      ["darwin", "linux", "win32"].includes(process.platform) ? [process.platform] : [],
    ]);
  });
});
