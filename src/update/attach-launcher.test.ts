import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { attachLauncher, markForwarding } from "./attach-launcher.js";
import * as serviceConversion from "./convert-service.js";
import * as forwardingMarker from "./forwarding-marker.js";

let root: string;
let frontend: string;
let prefix: string;
let launcher: string;

function git(checkout: string, ...args: string[]) {
  return execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
}

async function gitFrontend(kind: "main" | "linked", tracked = false) {
  const checkout = kind === "main" ? frontend : path.join(root, "checkout");
  await fs.mkdir(checkout, { recursive: true });
  git(checkout, "init", "--initial-branch=main");
  git(checkout, "config", "user.name", "OpenClaw Test");
  git(checkout, "config", "user.email", "test@openclaw.invalid");
  if (tracked) {
    await fs.writeFile(path.join(checkout, ".openclaw-launcher"), `${launcher}\n`);
    git(checkout, "add", ".openclaw-launcher");
  }
  git(checkout, "commit", "--allow-empty", "-m", "frontend fixture");
  if (kind === "linked") {
    git(checkout, "worktree", "add", "--detach", frontend);
  }
}

beforeEach(async () => {
  // These fixtures run as the service account; root's stricter policy is exercised explicitly.
  if (process.geteuid) {
    vi.spyOn(process, "geteuid").mockReturnValue(1000);
  }
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-forwarding-"));
  frontend = path.join(root, "frontend");
  prefix = path.join(root, "state");
  launcher = path.join(prefix, "openclaw-launcher.mjs");
  await fs.mkdir(frontend);
  await fs.mkdir(prefix);
  await fs.writeFile(launcher, "// launcher\n");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each(["main", "linked", "package"])("creates an absent %s marker exclusively", async (kind) => {
  if (kind === "main" || kind === "linked") {
    await gitFrontend(kind);
  }
  const marker = path.join(
    frontend,
    kind === "main" ? ".git/openclaw-launcher" : ".openclaw-launcher",
  );
  await markForwarding(frontend, launcher, prefix);
  expect(await fs.readFile(marker, "utf8")).toBe(`${launcher}\n`);
  if (process.platform !== "win32") {
    expect((await fs.stat(marker)).mode & 0o777).toBe(0o666 & ~process.umask());
  }
});

it("creates an untracked marker in an unborn Git checkout", async () => {
  git(frontend, "init", "--initial-branch=main");
  await markForwarding(frontend, launcher, prefix);
  expect(await fs.readFile(path.join(frontend, ".git", "openclaw-launcher"), "utf8")).toBe(
    `${launcher}\n`,
  );
});

it.each(
  (["main", "linked"] as const).flatMap((kind) =>
    (["unstaged", "staged", "renamed", "skip-worktree", "intent-to-add"] as const).map(
      (deletion) => ({ kind, deletion }),
    ),
  ),
)(
  "preserves a $deletion deleted tracked marker in a $kind checkout",
  async ({ kind, deletion }) => {
    await gitFrontend(kind, deletion !== "intent-to-add");
    if (deletion === "staged") {
      git(frontend, "rm", ".openclaw-launcher");
    } else if (deletion === "renamed") {
      git(frontend, "mv", ".openclaw-launcher", "saved-launcher");
    } else {
      if (deletion === "skip-worktree") {
        git(frontend, "update-index", "--skip-worktree", ".openclaw-launcher");
      } else if (deletion === "intent-to-add") {
        await fs.writeFile(path.join(frontend, ".openclaw-launcher"), `${launcher}\n`);
        git(frontend, "add", "--intent-to-add", ".openclaw-launcher");
      }
      await fs.rm(path.join(frontend, ".openclaw-launcher"));
    }
    const index = git(frontend, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = await fs.readFile(index);
    const stageService = vi.spyOn(serviceConversion, "stageReleaseService");
    await expect(
      attachLauncher({ prefix, runningRoot: frontend, env: process.env }),
    ).rejects.toThrow("tracked forwarding marker");
    expect(await fs.readFile(index)).toEqual(before);
    expect(stageService).not.toHaveBeenCalled();
    await expect(fs.lstat(path.join(prefix, "openclaw"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(path.join(frontend, ".openclaw-launcher"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    if (kind === "main") {
      await expect(
        fs.lstat(path.join(frontend, ".git", "openclaw-launcher")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  },
);

it("does not interpret failed Git ownership inspection as an untracked marker", async () => {
  await fs.mkdir(path.join(frontend, ".git"));
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toBeInstanceOf(Error);
  await expect(fs.lstat(path.join(frontend, ".git", "openclaw-launcher"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("preserves a root marker naming the same launcher through an alias", async () => {
  await fs.mkdir(path.join(frontend, ".git"));
  const alias = path.join(root, "state-alias");
  await fs.symlink(prefix, alias, "junction");
  const marker = path.join(frontend, ".openclaw-launcher");
  const bytes = `  ${path.join(alias, "openclaw-launcher.mjs")}\n\n`;
  await fs.writeFile(marker, bytes);
  await fs.writeFile(path.join(frontend, ".git/openclaw-launcher"), "lower-priority marker\n");
  await markForwarding(frontend, launcher, prefix);
  expect(await fs.readFile(marker, "utf8")).toBe(bytes);
});

it.skipIf(process.platform === "win32")(
  "preserves and refuses a same-target marker that root cannot use",
  async () => {
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    const marker = path.join(frontend, ".openclaw-launcher");
    const bytes = `${prefix}${path.sep}.${path.sep}openclaw-launcher.mjs\n`;
    await fs.writeFile(marker, bytes);
    await expect(markForwarding(frontend, launcher, prefix)).rejects.toThrow("was preserved");
    expect(await fs.readFile(marker, "utf8")).toBe(bytes);
  },
);

it.skipIf(process.platform === "win32")(
  "refuses an unusable new launcher before changing the slot, service or marker",
  async () => {
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    await fs.chmod(prefix, 0o777);
    const stageService = vi.spyOn(serviceConversion, "stageReleaseService");
    await expect(
      attachLauncher({ prefix, runningRoot: frontend, env: process.env }),
    ).rejects.toThrow("cannot be used by this account");
    expect(stageService).not.toHaveBeenCalled();
    for (const file of [path.join(prefix, "openclaw"), path.join(frontend, ".openclaw-launcher")]) {
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.each(["root", "git", "dangling", "empty"])("preserves a conflicting %s marker", async (kind) => {
  await gitFrontend("main");
  const marker = path.join(
    frontend,
    kind === "git" ? ".git/openclaw-launcher" : ".openclaw-launcher",
  );
  const foreign = path.join(root, "foreign-launcher.mjs");
  if (kind !== "dangling") {
    await fs.writeFile(foreign, "// foreign\n");
  }
  const bytes = kind === "empty" ? "\n" : `${foreign}\n`;
  await fs.writeFile(marker, bytes);
  if (kind !== "git") {
    await fs.writeFile(path.join(frontend, ".git/openclaw-launcher"), `${launcher}\n`);
  }
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toThrow("was preserved");
  expect(await fs.readFile(marker, "utf8")).toBe(bytes);
});

it.each([false, true])(
  "preserves a competing atomic publication and permits an owned retry (owned=%s)",
  async (owned) => {
    vi.stubEnv("FS_SAFE_NATIVE_MODE", "off");
    const marker = path.join(frontend, ".openclaw-launcher");
    const canonicalMarker = path.join(await fs.realpath(frontend), ".openclaw-launcher");
    const bytes = owned ? `${launcher}\n` : "operator-edited-marker\n";
    const link = fsSync.linkSync.bind(fsSync);
    let raced = false;
    const linkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation((source, destination) => {
      if (destination === canonicalMarker && !raced) {
        raced = true;
        fsSync.writeFileSync(marker, bytes);
      }
      return link(source, destination);
    });
    await expect(markForwarding(frontend, launcher, prefix)).rejects.toBeInstanceOf(Error);
    expect(raced).toBe(true);
    expect(await fs.readFile(marker, "utf8")).toBe(bytes);
    linkSpy.mockRestore();
    if (owned) {
      await markForwarding(frontend, launcher, prefix);
    } else {
      await expect(markForwarding(frontend, launcher, prefix)).rejects.toThrow("was preserved");
    }
    expect(await fs.readFile(marker, "utf8")).toBe(bytes);
  },
);

it.each(["directory", "symlink"])("refuses and preserves a %s marker", async (kind) => {
  const marker = path.join(frontend, ".openclaw-launcher");
  if (kind === "directory") {
    await fs.mkdir(marker);
  } else {
    await fs.symlink(launcher, marker);
  }
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toThrow("was preserved");
  const preserved = await fs.lstat(marker);
  expect(kind === "directory" ? preserved.isDirectory() : preserved.isSymbolicLink()).toBe(true);
});

it("removes an incomplete private stage and allows a complete retry", async () => {
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "off");
  const canonicalRoot = await fs.realpath(frontend);
  const open = fs.open.bind(fs);
  let failedStage: string | undefined;
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    const handle = await open(file, ...args);
    if (
      typeof file === "string" &&
      path.dirname(file) === canonicalRoot &&
      path.basename(file).startsWith(".fs-safe-") &&
      !failedStage
    ) {
      failedStage = file;
      await handle.write("partial marker");
      vi.spyOn(handle, "write").mockRejectedValueOnce(new Error("marker write failed"));
    }
    return handle;
  });
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toBeInstanceOf(Error);
  expect(failedStage).toBeDefined();
  expect(await fs.readdir(frontend)).toEqual([]);
  openSpy.mockRestore();
  await markForwarding(frontend, launcher, prefix);
  expect(await fs.readFile(path.join(frontend, ".openclaw-launcher"), "utf8")).toBe(
    `${launcher}\n`,
  );
});

it("preserves a complete marker when publication acknowledgment is lost", async () => {
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "off");
  const marker = path.join(frontend, ".openclaw-launcher");
  const canonicalMarker = path.join(await fs.realpath(frontend), ".openclaw-launcher");
  const link = fsSync.linkSync.bind(fsSync);
  let published = false;
  const linkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation((source, destination) => {
    link(source, destination);
    if (destination === canonicalMarker && !published) {
      published = true;
      throw new Error("publication acknowledgment lost");
    }
  });
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toBeInstanceOf(Error);
  expect(published).toBe(true);
  expect(await fs.readFile(marker, "utf8")).toBe(`${launcher}\n`);
  linkSpy.mockRestore();
  await markForwarding(frontend, launcher, prefix);
  expect(await fs.readFile(marker, "utf8")).toBe(`${launcher}\n`);
});

it("settles sibling marker preflights before releasing a failed attachment", async () => {
  const otherPath = path.join(root, "other-frontend");
  await fs.mkdir(otherPath);
  const other = await fs.realpath(otherPath);
  const started = createDeferred();
  const release = createDeferred();
  const failure = new Error("foreign marker");
  vi.spyOn(forwardingMarker, "matchesForwardingMarker").mockImplementation(async (marker) => {
    if (marker === path.join(other, ".openclaw-launcher")) {
      started.resolve();
      await release.promise;
      return false;
    }
    throw failure;
  });
  const stageService = vi.spyOn(serviceConversion, "stageReleaseService");
  let settled = false;
  const pending = attachLauncher({
    prefix,
    runningRoot: frontend,
    forwardingRoots: [other],
    env: process.env,
  });
  const rejected = expect(pending).rejects.toBe(failure);
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await started.promise;
    await nextEventLoopTurn();
    expect(settled).toBe(false);
    expect(stageService).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
  await rejected;
  expect(stageService).not.toHaveBeenCalled();
  await expect(fs.lstat(path.join(prefix, "openclaw"))).rejects.toMatchObject({ code: "ENOENT" });
});
