import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { writeJson } from "../../infra/json-files.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import {
  normalizeDownloadedArtifactLock,
  normalizeSkillFileLock,
  readClawHubSkillOriginStrict,
  readClawHubSkillsLockfileStatusSync,
  recordClawHubSkillInstall,
} from "./clawhub-store.js";

it.each([{ skills: [] }, { skills: { demo: null } }])("install preserves lock %j", async (lock) => {
  await withTempDir("clawhub-", async (workspaceDir) => {
    const file = path.join(workspaceDir, ".clawhub", "lock.json");
    await writeJson(file, { version: 1, ...lock });
    const damaged = await readFile(file, "utf8");
    expect.soft(readClawHubSkillsLockfileStatusSync(workspaceDir).kind).toBe("malformed");
    const install = recordClawHubSkillInstall({
      workspaceDir,
      skillDir: path.join(workspaceDir, "skills", "demo"),
      origin: { version: 1, slug: "demo", registry: "hub", installedVersion: "1", installedAt: 1 },
    });
    await expect.soft(install).rejects.toThrow("skills object");
    expect(await readFile(file, "utf8")).toBe(damaged);
  });
});

it("distinguishes missing origin metadata from falsy JSON", async () => {
  await withTempDir("clawhub-", async (dir) => {
    expect((await readClawHubSkillOriginStrict(dir)).kind).toBe("missing");
    for (const value of [null, false, 0, ""]) {
      await writeJson(path.join(dir, ".clawhub", "origin.json"), value);
      expect(await readClawHubSkillOriginStrict(dir)).toMatchObject({
        kind: "malformed",
        error: expect.stringContaining("reinstall the skill from its trusted ClawHub source"),
      });
    }
  });
});

it("preserves raw nonblank provenance strings instead of trimming them", () => {
  const artifact = { kind: "archive", sha256: " digest ", integrity: " integrity " };
  const skillFile = { path: " SKILL.md ", sha256: " digest " };
  expect(normalizeDownloadedArtifactLock(artifact)).toEqual(artifact);
  expect(normalizeSkillFileLock(skillFile)).toEqual(skillFile);
});

it.each(["", " \t\n ", null, 42])("rejects blank or non-string provenance fields: %j", (value) => {
  for (const field of ["sha256", "integrity"]) {
    expect(
      normalizeDownloadedArtifactLock({
        kind: "archive",
        sha256: "digest",
        integrity: "integrity",
        [field]: value,
      }),
    ).toBeUndefined();
  }
  for (const field of ["path", "sha256"]) {
    expect(
      normalizeSkillFileLock({ path: "SKILL.md", sha256: "digest", [field]: value }),
    ).toBeUndefined();
  }
});
