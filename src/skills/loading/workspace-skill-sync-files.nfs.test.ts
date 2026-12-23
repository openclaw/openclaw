import fs from "node:fs/promises";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { removePathWithinRoot } from "../../infra/fs-safe-remove.js";
import { runSkillsSyncFilesystem } from "./workspace-skill-sync-files.js";

vi.mock("../../infra/fs-safe-remove.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/fs-safe-remove.js")>();
  return { ...actual, removePathWithinRoot: vi.fn(actual.removePathWithinRoot) };
});

const PLACEHOLDER = ".nfs000000000ad31e03000031c7";
const temporary = useAutoCleanupTempDirTracker(afterEach);
const remove = vi.mocked(removePathWithinRoot);
beforeEach(() => {
  remove.mockReset();
});

function removalError(code: "not-removable" | "not-empty", errno: string) {
  return new FsSafeError(code, errno, { cause: Object.assign(new Error(errno), { code: errno }) });
}

async function prepareSkills() {
  const directory = temporary.make("skills-nfs-");
  const prepared = await runSkillsSyncFilesystem(
    { operation: "prepare", directory: path.join(directory, "target") },
    () => {},
    () => {},
  );
  return { directory, target: expectDefined(prepared, "prepared skills sync target").target };
}

it("removes a stale skill once its open file is closed", async () => {
  const { target } = await prepareSkills();
  await fs.mkdir(path.join(target.directory, "stale"));
  remove
    .mockRejectedValueOnce(removalError("not-empty", "ENOTEMPTY"))
    .mockRejectedValueOnce(removalError("not-removable", "EBUSY"));

  await runSkillsSyncFilesystem(
    { operation: "remove", target, relativePath: "stale" },
    () => {},
    () => {},
  );

  await expect(fs.lstat(path.join(target.directory, "stale"))).rejects.toThrow("ENOENT");
});

it("updates a skill around a placeholder that is still open", async () => {
  const { directory, target } = await prepareSkills();
  const source = path.join(directory, "skill");
  const destination = path.join(target.directory, "skill");
  await fs.mkdir(source);
  await fs.mkdir(destination);
  await fs.writeFile(path.join(source, "SKILL.md"), "new");
  await fs.writeFile(path.join(destination, PLACEHOLDER), "old");
  remove.mockRejectedValueOnce(removalError("not-removable", "EBUSY"));

  await runSkillsSyncFilesystem(
    { operation: "copy", target, source, destination, reconcile: true },
    () => {},
    () => {},
  );

  expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toBe("new");
});

it.each([
  { name: "a denied delete", entry: PLACEHOLDER, errno: "EACCES", attempts: 1 },
  { name: "a busy user file", entry: ".nfs-config", errno: "EBUSY", attempts: 5 },
])("still reports $name", async ({ entry, errno, attempts }) => {
  const { target } = await prepareSkills();
  await fs.writeFile(path.join(target.directory, entry), "content");
  const failure = removalError("not-removable", errno);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    remove.mockRejectedValueOnce(failure);
  }

  await expect(
    runSkillsSyncFilesystem(
      { operation: "remove", target, relativePath: entry },
      () => {},
      () => {},
    ),
  ).rejects.toBe(failure);
  expect(remove).toHaveBeenCalledTimes(attempts);
});
