import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterEach, describe, expect, it, vi } from "vitest";

const removePathWithinRootMock = vi.hoisted(() => vi.fn());

vi.mock("../../infra/fs-safe-remove.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/fs-safe-remove.js")>();
  return {
    ...actual,
    removePathWithinRoot: removePathWithinRootMock,
  };
});

const { runSkillsSyncFilesystem } = await import("./workspace-skill-sync-files.js");

const tempDirs: string[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("workspace-skill-sync-files NFS resilience", () => {
  it("retries raw and FsSafeError-wrapped EBUSY/ENOTEMPTY errors when removing a stale skill directory", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-sync-nfs-"));
    tempDirs.push(rootDir);
    const skillsDir = path.join(rootDir, "skills");
    const staleDir = path.join(skillsDir, "stale-skill");
    await fs.mkdir(staleDir, { recursive: true });
    await fs.writeFile(path.join(staleDir, "SKILL.md"), "# stale\n", "utf8");

    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory: skillsDir },
      () => {},
      () => {},
    );

    const actual = await vi.importActual<typeof import("../../infra/fs-safe-remove.js")>(
      "../../infra/fs-safe-remove.js",
    );
    removePathWithinRootMock
      .mockRejectedValueOnce(
        new FsSafeError("not-removable", "busy", {
          cause: Object.assign(new Error("busy"), { code: "EBUSY" }),
        }),
      )
      .mockRejectedValueOnce(
        new FsSafeError("not-empty", "not empty", {
          cause: Object.assign(new Error("not empty"), { code: "ENOTEMPTY" }),
        }),
      )
      .mockImplementationOnce(actual.removePathWithinRoot);

    await runSkillsSyncFilesystem(
      { operation: "remove", target: prepared.target, relativePath: "stale-skill" },
      () => {},
      () => {},
    );

    expect(removePathWithinRootMock).toHaveBeenCalledTimes(3);
    await expect(fs.stat(staleDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("tolerates busy hex .nfs silly-renamed placeholder files without failing sync", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-sync-nfs-stale-"));
    tempDirs.push(rootDir);
    const skillsDir = path.join(rootDir, "skills");
    const sillyName = ".nfs000000000ad31e03000031c7";
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(path.join(skillsDir, sillyName), "open-fd", "utf8");

    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory: skillsDir },
      () => {},
      () => {},
    );
    removePathWithinRootMock.mockRejectedValue(
      new FsSafeError("not-removable", "busy", {
        cause: Object.assign(new Error("busy"), { code: "EBUSY" }),
      }),
    );

    await expect(
      runSkillsSyncFilesystem(
        { operation: "remove", target: prepared.target, relativePath: sillyName },
        () => {},
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(removePathWithinRootMock).toHaveBeenCalledTimes(5);
  });

  it("does not swallow EBUSY on non-silly-rename files or directories", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-sync-nfs-strict-"));
    tempDirs.push(rootDir);
    const skillsDir = path.join(rootDir, "skills");
    await fs.mkdir(path.join(skillsDir, ".nfs000000000ad31e03000031c7"), { recursive: true });
    await fs.writeFile(path.join(skillsDir, ".nfs-config"), "user-file", "utf8");

    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory: skillsDir },
      () => {},
      () => {},
    );
    const busyError = new FsSafeError("not-removable", "busy", {
      cause: Object.assign(new Error("busy"), { code: "EBUSY" }),
    });
    removePathWithinRootMock.mockRejectedValue(busyError);

    await expect(
      runSkillsSyncFilesystem(
        { operation: "remove", target: prepared.target, relativePath: ".nfs-config" },
        () => {},
        () => {},
      ),
    ).rejects.toBe(busyError);

    await expect(
      runSkillsSyncFilesystem(
        {
          operation: "remove",
          target: prepared.target,
          relativePath: ".nfs000000000ad31e03000031c7",
        },
        () => {},
        () => {},
      ),
    ).rejects.toBe(busyError);
  });

  it("returns cleanly when a stale entry disappears before lstat", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-sync-nfs-enoent-"));
    tempDirs.push(rootDir);
    const skillsDir = path.join(rootDir, "skills");
    await fs.mkdir(skillsDir, { recursive: true });

    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory: skillsDir },
      () => {},
      () => {},
    );

    await expect(
      runSkillsSyncFilesystem(
        { operation: "remove", target: prepared.target, relativePath: "already-gone" },
        () => {},
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(removePathWithinRootMock).not.toHaveBeenCalled();
  });

  it("aborts retry immediately when ownership assertion fails", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-sync-nfs-cancel-"));
    tempDirs.push(rootDir);
    const skillsDir = path.join(rootDir, "skills");
    await fs.mkdir(path.join(skillsDir, "stale-skill"), { recursive: true });

    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory: skillsDir },
      () => {},
      () => {},
    );
    let cancelled = false;
    removePathWithinRootMock.mockImplementationOnce(async () => {
      cancelled = true;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });

    await expect(
      runSkillsSyncFilesystem(
        { operation: "remove", target: prepared.target, relativePath: "stale-skill" },
        () => {
          if (cancelled) {
            throw new Error("lease expired");
          }
        },
        () => {},
      ),
    ).rejects.toThrow("lease expired");
    expect(removePathWithinRootMock).toHaveBeenCalledTimes(1);
  });
});
