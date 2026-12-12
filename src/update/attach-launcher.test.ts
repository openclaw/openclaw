import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markForwarding } from "./attach-launcher.js";

let root: string;
let frontend: string;
let prefix: string;
let launcher: string;
beforeEach(async () => {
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
  await fs.rm(root, { recursive: true, force: true });
});

it.each(["main", "linked", "package"])("creates an absent %s marker exclusively", async (kind) => {
  if (kind === "main") {
    await fs.mkdir(path.join(frontend, ".git"));
  } else if (kind === "linked") {
    await fs.writeFile(path.join(frontend, ".git"), "gitdir: fixture\n");
  }
  const marker = path.join(
    frontend,
    kind === "main" ? ".git/openclaw-launcher" : ".openclaw-launcher",
  );
  const write = vi.spyOn(fs, "writeFile");
  await markForwarding(frontend, launcher, prefix);
  expect(write).toHaveBeenCalledWith(marker, `${launcher}\n`, { flag: "wx" });
  expect(await fs.readFile(marker, "utf8")).toBe(`${launcher}\n`);
});

it("preserves a root marker naming the same launcher through an alias", async () => {
  await fs.mkdir(path.join(frontend, ".git"));
  const alias = path.join(root, "state-alias");
  await fs.symlink(prefix, alias, "junction");
  const marker = path.join(frontend, ".openclaw-launcher");
  const bytes = `  ${path.join(alias, "openclaw-launcher.mjs")}\n\n`;
  await fs.writeFile(marker, bytes);
  await fs.writeFile(path.join(frontend, ".git/openclaw-launcher"), "lower-priority marker\n");
  const write = vi.spyOn(fs, "writeFile");
  await markForwarding(frontend, launcher, prefix);
  expect(write).not.toHaveBeenCalled();
  expect(await fs.readFile(marker, "utf8")).toBe(bytes);
});

it.each(["root", "git", "dangling", "empty"])("preserves a conflicting %s marker", async (kind) => {
  await fs.mkdir(path.join(frontend, ".git"));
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
  const write = vi.spyOn(fs, "writeFile");
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toThrow("was preserved");
  expect(write).not.toHaveBeenCalled();
  expect(await fs.readFile(marker, "utf8")).toBe(bytes);
});

it.each([false, true])(
  "rechecks an exclusively-created competing marker (owned=%s)",
  async (owned) => {
    const marker = path.join(frontend, ".openclaw-launcher");
    const bytes = owned ? `${launcher}\n` : "operator-edited-marker\n";
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, ...args) => {
      await write(marker, bytes);
      return write(file, ...args);
    });
    const result = markForwarding(frontend, launcher, prefix);
    if (owned) {
      await result;
    } else {
      await expect(result).rejects.toThrow("was preserved");
    }
    expect(await fs.readFile(marker, "utf8")).toBe(bytes);
  },
);

it.each(["directory", "symlink"])("refuses a %s marker without opening it", async (kind) => {
  const marker = path.join(frontend, ".openclaw-launcher");
  if (kind === "directory") {
    await fs.mkdir(marker);
  } else {
    await fs.symlink(launcher, marker);
  }
  const read = vi.spyOn(fs, "readFile");
  await expect(markForwarding(frontend, launcher, prefix)).rejects.toThrow("was preserved");
  expect(read).not.toHaveBeenCalled();
  const preserved = await fs.lstat(marker);
  expect(kind === "directory" ? preserved.isDirectory() : preserved.isSymbolicLink()).toBe(true);
});
