import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { git, repository } from "../../infra/git-worker-lifecycle.test-support.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { inspectNestedRepository } from "./snapshot-inventory.js";

it("ignores owned scratch clones while protecting user repositories beside scratch", async () => {
  const repo = await repository(tempDirs.make("openclaw-scratch-nested-"));
  await fs.mkdir(path.join(repo, ".openclaw/tmp/landing/native/.git"), { recursive: true });
  expect(await inspectNestedRepository(repo)).toBe(false);
  await fs.mkdir(path.join(repo, ".openclaw/tmp-user/native/.git"), { recursive: true });
  expect(await inspectNestedRepository(repo)).toBe(true);
});

it("protects retained submodule history after its .gitmodules name changes", async () => {
  const repo = await repository(tempDirs.make("openclaw-renamed-submodule-parent-"));
  const submodule = await repository(tempDirs.make("openclaw-renamed-submodule-source-"));
  const gitlink = "projects/horizon-base";
  const originalName = "horizon-base";
  const renamedName = "renamed-horizon-base";
  const checkout = path.join(repo, gitlink);

  await git(
    repo,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "--name",
    originalName,
    submodule,
    gitlink,
  );
  await git(repo, "add", ".gitmodules", gitlink);
  await git(repo, "commit", "-m", "add nested submodule");

  const privateGitDir = await git(
    repo,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    `modules/${originalName}`,
  );
  await git(checkout, "checkout", "-b", "private");
  await fs.writeFile(path.join(checkout, "private-note.txt"), "keep this commit\n");
  await git(checkout, "add", "private-note.txt");
  await git(checkout, "commit", "-m", "create private submodule history");
  const privateHead = await git(checkout, "rev-parse", "HEAD");

  await git(repo, "submodule", "deinit", "-f", "--", gitlink);
  await git(
    repo,
    "config",
    "--file",
    ".gitmodules",
    "--rename-section",
    `submodule.${originalName}`,
    `submodule.${renamedName}`,
  );
  await git(repo, "add", ".gitmodules");
  await git(repo, "commit", "-m", "rename submodule mapping");

  expect(await git(privateGitDir, "rev-parse", "refs/heads/private")).toBe(privateHead);
  expect(await inspectNestedRepository(repo)).toBe(true);
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await drainGlobalSingletonLifecycleState();
  vi.restoreAllMocks();
});

it.skipIf(process.platform === "win32").each(["entries", "ENOENT", "ENAMETOOLONG"] as const)(
  "preserves raw directory bytes alongside typed UTF-8 siblings: %s",
  async (listing) => {
    const repo = await repository(tempDirs.make("openclaw-mixed-directory-bytes-"));
    await fs.writeFile(path.join(repo, ".gitignore"), "a-fast/\nz-raw/\n");
    const fast = path.join(repo, "a-fast");
    const raw = path.join(repo, "z-raw");
    const physical = path.join(raw, "x");
    const virtual = Buffer.concat([Buffer.from(`${raw}/`), Buffer.from([0xff])]);
    await fs.mkdir(path.join(fast, "unknown"), { recursive: true });
    await fs.mkdir(physical, { recursive: true });
    const knownFile = path.join(fast, "known.txt");
    await fs.writeFile(knownFile, "typed file\n");
    const physicalPath = (target: Parameters<typeof fs.lstat>[0]) =>
      Buffer.isBuffer(target) && target.subarray(0, virtual.length).equals(virtual)
        ? Buffer.concat([Buffer.from(physical), target.subarray(virtual.length)])
        : target;
    const readdir = fs.readdir;
    vi.spyOn(fs, "readdir").mockImplementation(async (target, options) => {
      if (String(target) === raw && options.withFileTypes && listing !== "entries") {
        throw Object.assign(new Error("unrepresentable directory entry"), { code: listing });
      }
      const entries = await readdir(physicalPath(target), { ...options, recursive: false });
      if (String(target) === raw) {
        if (options.withFileTypes) {
          Object.defineProperty(entries[0], "name", { value: "\uFFFD" });
        } else {
          Reflect.set(entries[0]!, 0, 0xff);
        }
      }
      if (String(target) === fast && options.withFileTypes) {
        for (const entry of entries) {
          if (String(entry.name) === "unknown") {
            Object.assign(entry, {
              isFile: () => false,
              isDirectory: () => false,
              isSymbolicLink: () => false,
            });
          }
        }
      }
      return entries;
    });
    const lstat = fs.lstat;
    const observed: string[] = [];
    vi.spyOn(fs, "lstat").mockImplementation((target, ...args) => {
      observed.push(
        (Buffer.isBuffer(target) ? target : Buffer.from(String(target))).toString("hex"),
      );
      return lstat(physicalPath(target), ...args);
    });
    const inspect = () => inspectNestedRepository(repo);
    expect(await inspect()).toBe(false);
    expect(observed).toContain(virtual.toString("hex"));
    expect(observed).toContain(Buffer.from(path.join(fast, "unknown")).toString("hex"));
    expect(observed).not.toContain(Buffer.from(knownFile).toString("hex"));
    await fs.symlink("missing-git-metadata", path.join(physical, ".git"));
    expect(await inspect()).toBe(true);
  },
);
