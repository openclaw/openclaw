import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSecretRefString } from "./resolve.js";

describe.skipIf(process.platform === "win32")("singleValue secret files", () => {
  let root: string;
  let target: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-secret-file-")));
    target = path.join(root, "login");
    await fs.writeFile(target, "first\n", { mode: 0o600 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  const read = (filePath: string, mode: "json" | "singleValue" = "singleValue") =>
    resolveSecretRefString(
      { source: "file", provider: "login", id: mode === "json" ? "/token" : "value" },
      {
        config: {
          secrets: { providers: { login: { source: "file", path: filePath, mode } } },
        },
      },
    );

  it("reads readable, symlinked and hardlinked files", async () => {
    await fs.symlink(target, path.join(root, "symlink"));
    await expect(read(path.join(root, "symlink"))).resolves.toBe("first");
    await fs.link(target, path.join(root, "hardlink"));
    await expect(read(path.join(root, "hardlink"))).resolves.toBe("first");
    await fs.rm(path.join(root, "hardlink"));
    await fs.chmod(target, 0o644);
    await expect(read(target)).resolves.toBe("first");
  });

  it("follows a mounted secret when its links are swapped", async () => {
    const mount = path.join(root, "mount");
    await fs.mkdir(mount);
    await fs.chmod(mount, 0o1777);
    for (const [version, value] of [
      ["..v1", "first"],
      ["..v2", "second"],
    ] as const) {
      await fs.mkdir(path.join(mount, version), { mode: 0o755 });
      await fs.writeFile(path.join(mount, version, "login"), value, { mode: 0o644 });
    }
    await fs.symlink("..v1", path.join(mount, "..data"));
    await fs.symlink("..data/login", path.join(mount, "login"));
    await expect(read(path.join(mount, "login"))).resolves.toBe("first");

    await fs.symlink("..v2", path.join(mount, "..data_tmp"));
    await fs.rename(path.join(mount, "..data_tmp"), path.join(mount, "..data"));
    await expect(read(path.join(mount, "login"))).resolves.toBe("second");
  });

  it("refuses files and folders that other users can change", async () => {
    await fs.chmod(target, 0o620);
    await expect(read(target)).rejects.toThrow(
      `path is writable by another user: ${target}. Run: chmod go-w '${target}'`,
    );
    await fs.chmod(target, 0o644);
    await fs.chmod(root, 0o777);
    await expect(read(target)).rejects.toThrow(
      `Move the secret file to a folder that only you can change, or restrict this one. Run: chmod go-w '${root}'`,
    );
    await fs.chmod(root, 0o1777);
    await expect(read(target)).resolves.toBe("first");
  });

  it("follows links in filesystem order", async () => {
    await fs.mkdir(path.join(root, "releases", "v2"), { recursive: true });
    await fs.mkdir(path.join(root, "keys"));
    await fs.writeFile(path.join(root, "releases", "token"), "linked", { mode: 0o644 });
    await fs.writeFile(path.join(root, "keys", "token"), "other", { mode: 0o644 });
    await fs.symlink(path.join(root, "releases", "v2"), path.join(root, "keys", "current"));
    await fs.symlink("current/../token", path.join(root, "keys", "login"));
    await expect(read(path.join(root, "keys", "login"))).resolves.toBe("linked");
  });

  it("refuses files and folders owned by someone else", async () => {
    await fs.chmod(target, 0o644);
    const lstat = fs.lstat.bind(fs);
    const uid = process.getuid!();
    let foreign = target;
    vi.spyOn(fs, "lstat").mockImplementation((async (file: string, options?: { bigint: true }) => {
      const stat = await lstat(file, options);
      return file === foreign && !options ? Object.assign(stat, { uid: uid + 1 }) : stat;
    }) as typeof fs.lstat);
    const reason = "path is not owned by the current user or root";
    await expect(read(target)).rejects.toThrow(
      `${reason}: ${target}. Run: sudo chown -h ${uid} '${target}'`,
    );
    foreign = root;
    await expect(read(target)).rejects.toThrow(
      `${reason}: ${root}. Move the secret file to a folder that only you can change`,
    );
  });

  it("tells root to run as the owner instead of taking the file over", async () => {
    await fs.chmod(target, 0o644);
    const uid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(0);
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    const lstat = fs.lstat.bind(fs);
    let foreign = target;
    vi.spyOn(fs, "lstat").mockImplementation((async (file: string, options?: { bigint: true }) => {
      const stat = await lstat(file, options);
      return options ? stat : Object.assign(stat, { uid: file === foreign ? uid + 1 : 0 });
    }) as typeof fs.lstat);
    for (foreign of [target, root]) {
      await expect(read(target)).rejects.toThrow(
        `${foreign}. Run OpenClaw as the user who owns it (${uid + 1})`,
      );
    }
  });

  it("does not follow a link swapped in after the check", async () => {
    await fs.chmod(target, 0o644);
    const other = path.join(root, "other");
    await fs.writeFile(other, "other", { mode: 0o644 });
    const lstat = fs.lstat.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "lstat").mockImplementation((async (file: string, options?: { bigint: true }) => {
      const stat = await lstat(file, options);
      if (file === target && !swapped) {
        swapped = true;
        await fs.rm(target);
        await fs.symlink(other, target);
      }
      return stat;
    }) as typeof fs.lstat);
    await expect(read(target)).rejects.toMatchObject({ cause: { code: "symlink" } });
    expect(swapped).toBe(true);
  });

  it("keeps reading private files in group-writable folders", async () => {
    await fs.chmod(root, 0o775);
    await expect(read(target)).resolves.toBe("first");
  });

  it("keeps JSON files private and unlinked", async () => {
    await fs.writeFile(target, '{"token":"first"}');
    await expect(read(target, "json")).resolves.toBe("first");
    await fs.symlink(target, path.join(root, "symlink"));
    await expect(read(path.join(root, "symlink"), "json")).rejects.toThrow("must not be a symlink");
    await fs.chmod(target, 0o644);
    await expect(read(target, "json")).rejects.toThrow("permissions are too open");
  });
});
