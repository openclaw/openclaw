import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as openclawRoot from "../../infra/openclaw-root.js";
import { resolveSkillTreeHardlinkPolicy } from "./skill-hardlink-policy.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const posix = process.platform !== "win32";

it("allows bundled skill trees without consulting package ownership", () => {
  const directory = tempDirs.make("skill-hardlink-bundled-");
  expect(resolveSkillTreeHardlinkPolicy({ source: "openclaw-bundled", baseDir: directory })).toBe(
    "allow",
  );
  expect(resolveSkillTreeHardlinkPolicy({ source: "openclaw-custodian", baseDir: directory })).toBe(
    "allow",
  );
});

it("allows immutable Nix-store skill trees in Nix mode", () => {
  const baseDir = "/nix/store/openclaw-2026.12.2/skills/demo";
  expect(
    resolveSkillTreeHardlinkPolicy({ source: "workspace", baseDir }, { OPENCLAW_NIX_MODE: "1" }),
  ).toBe("allow");
  expect(resolveSkillTreeHardlinkPolicy({ source: "workspace", baseDir }, {})).toBe("reject");
});

it.runIf(posix)(
  "allows extension skill roots that resolve inside the OpenClaw package root",
  async () => {
    const packageRoot = await fs.realpath(tempDirs.make("skill-hardlink-package-"));
    const skillDir = path.join(packageRoot, "dist", "extensions", "browser", "skills", "triage");
    await fs.mkdir(skillDir, { recursive: true });
    const roots = vi
      .spyOn(openclawRoot, "resolveOpenClawPackageRootsSync")
      .mockReturnValue([packageRoot]);
    try {
      expect(resolveSkillTreeHardlinkPolicy({ source: "openclaw-extra", baseDir: skillDir })).toBe(
        "allow",
      );
      // The reported install reaches these trees through a symlinked plugin root.
      const linkedRoot = path.join(packageRoot, ".openclaw", "plugin-skills", "triage");
      await fs.mkdir(path.dirname(linkedRoot), { recursive: true });
      await fs.symlink(skillDir, linkedRoot);
      expect(
        resolveSkillTreeHardlinkPolicy({ source: "openclaw-extra", baseDir: linkedRoot }),
      ).toBe("allow");
    } finally {
      roots.mockRestore();
    }
  },
);

it("rejects skill roots outside package ownership", () => {
  const directory = tempDirs.make("skill-hardlink-workspace-");
  expect(resolveSkillTreeHardlinkPolicy({ source: "workspace", baseDir: directory })).toBe(
    "reject",
  );
  expect(resolveSkillTreeHardlinkPolicy({ source: "openclaw-extra", baseDir: directory })).toBe(
    "reject",
  );
  expect(resolveSkillTreeHardlinkPolicy({ source: "unknown", baseDir: directory })).toBe("reject");
});

it("ignores package metadata declared by the evaluated skill tree", async () => {
  const projectRoot = tempDirs.make("skill-hardlink-project-");
  const skillDir = path.join(projectRoot, "skills", "demo");
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
  expect(resolveSkillTreeHardlinkPolicy({ source: "workspace", baseDir: skillDir })).toBe("reject");
  expect(resolveSkillTreeHardlinkPolicy({ source: "openclaw-extra", baseDir: skillDir })).toBe(
    "reject",
  );
});
