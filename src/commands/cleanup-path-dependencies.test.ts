import fs from "node:fs/promises";
import path from "node:path";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import {
  assertCleanupUnlistedLinkCurrent,
  captureCleanupPath,
  cleanupEntryMayRemoveUnlistedLink,
  collectCleanupPathDependencies,
  isCleanupEntryInside,
} from "./cleanup-path-dependencies.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const home = await fs.realpath(tempDirs.make("cleanup-path-dependencies-"));
  const state = path.join(home, "state");
  const external = path.join(home, "external");
  await fs.mkdir(state);
  await fs.mkdir(external);
  return { state, external };
}

it("captures an existing entry and its resolved parent", async () => {
  const { state } = await fixture();
  const file = path.join(state, "notes.txt");
  await fs.writeFile(file, "Retained notes");

  const captured = await captureCleanupPath(file);

  expect(captured).toMatchObject({ requested: file, parent: state, entry: file });
  expect(captured.stat?.isFile()).toBe(true);
});

it("keeps literal hardlink names distinct", async () => {
  const { state } = await fixture();
  const first = path.join(state, "first");
  const second = path.join(state, "second");
  await fs.writeFile(first, "Shared file contents");
  await fs.link(first, second);

  expect((await captureCleanupPath(first)).entry).toBe(first);
  expect((await captureCleanupPath(second)).entry).toBe(second);
});

it.each([
  ["leaf", "dev", 1],
  ["parent", "ino", 1],
  ["leaf", "ino", 2],
  ["parent", "dev", 2],
] as const)("refuses an unknown Windows %s %s at observation %i", async (entry, field, sample) => {
  const { external } = await fixture();
  const file = path.join(external, "file");
  await fs.writeFile(file, "Retained contents");
  const lstat = fs.lstat;
  let observations = 0;
  mockProcessPlatform("win32");
  vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
    const stat = await lstat(target, options);
    if (String(target) === (entry === "leaf" ? file : external) && ++observations === sample) {
      Object.defineProperty(stat, field, { value: 0n });
    }
    return stat;
  });

  await expect(captureCleanupPath(file)).rejects.toMatchObject({
    cause: expect.objectContaining({ message: "Cleanup path identity could not be verified." }),
  });
  observations = 0;
  await expect(collectCleanupPathDependencies([file])).rejects.toMatchObject({
    cause: expect.objectContaining({ message: "Cleanup path identity could not be verified." }),
  });
});

it("keeps missing leaves and resolves computed parent and root entries", async () => {
  const { state } = await fixture();
  const missing = path.join(state, "missing");
  expect(await captureCleanupPath(missing)).toMatchObject({ entry: missing, stat: undefined });
  expect((await captureCleanupPath(`${state}${path.sep}..`)).entry).toBe(path.dirname(state));
  const root = path.parse(state).root;
  expect((await captureCleanupPath(root)).entry).toBe(root);
});

it("records the actual case-equivalent link entry without following its leaf", async (context) => {
  const { state, external } = await fixture();
  const actual = path.join(state, "Config-Link");
  const alias = path.join(state, "config-link");
  try {
    await fs.symlink(external, actual, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      context.skip();
      return;
    }
    throw error;
  }
  const existing = await fs.lstat(actual, { bigint: true });
  const folded = await fs.lstat(alias, { bigint: true }).catch((error: unknown) => {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  });
  if (!folded || existing.dev !== folded.dev || existing.ino !== folded.ino) {
    context.skip();
    return;
  }

  const captured = await captureCleanupPath(alias);

  expect(captured.requested).toBe(alias);
  expect(captured.entry).toBe(actual);
  expect(captured.stat?.isSymbolicLink()).toBe(true);
});

it("captures a case-equivalent file's actual name without conflating its other hardlink", async (context) => {
  const { external } = await fixture();
  const actual = path.join(external, "Config-File");
  const alias = path.join(external, "config-file");
  await fs.writeFile(actual, "Shared file contents");
  const folded = await fs.lstat(alias, { bigint: true }).catch((error: unknown) => {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  });
  if (!folded) {
    context.skip();
    return;
  }
  const other = path.join(external, "other-hardlink");
  await fs.link(actual, other);

  expect((await captureCleanupPath(alias)).entry).toBe(actual);
  expect((await captureCleanupPath(other)).entry).toBe(other);
  const captured = await collectCleanupPathDependencies([alias, other]);
  expect(captured.inputs[0]?.entries.find((entry) => entry.requested === alias)?.entry).toBe(
    actual,
  );
  expect(captured.inputs[1]?.entries.find((entry) => entry.requested === other)?.entry).toBe(other);
});

it("keeps distinct literal case names out of the same link cycle", async (context) => {
  const { state, external } = await fixture();
  const upper = path.join(state, "Workspace-A");
  const lower = path.join(state, "workspace-a");
  await fs.mkdir(path.join(external, "child"));
  try {
    await fs.symlink(external, lower, process.platform === "win32" ? "junction" : "dir");
    const folded = await fs.lstat(upper, { bigint: true }).catch((error: unknown) => {
      if (hasNodeErrorCode(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    });
    if (folded) {
      context.skip();
      return;
    }
    await fs.symlink(
      path.join(lower, "child"),
      upper,
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      context.skip();
      return;
    }
    throw error;
  }

  const captured = await collectCleanupPathDependencies([upper]);

  expect(captured.inputs[0]?.resolution).toEqual({
    kind: "resolved",
    path: path.join(external, "child"),
  });
  expect(
    captured.inputs[0]?.links.flatMap((link) => (link.kind === "named" ? [link.entry] : [])),
  ).toEqual(expect.arrayContaining([upper, lower]));
  expect(captured.inputs[0]?.links.every((link) => !link.cycle)).toBe(true);
  expect(isCleanupEntryInside(upper, lower)).toBe(false);
  expect(isCleanupEntryInside(lower, upper)).toBe(false);
  expect(isCleanupEntryInside(lower, path.join(lower, "child"))).toBe(true);
  expect(isCleanupEntryInside(lower, `${lower}-sibling`)).toBe(false);
});

it("refuses a leaf replacement during directory-entry lookup", async () => {
  const { state } = await fixture();
  const file = path.join(state, "file");
  const retired = path.join(state, "retired");
  await fs.writeFile(file, "Original contents");
  const lstat = fs.lstat;
  let replaced = false;
  vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
    const result = await lstat(target, options);
    if (String(target) === file && !replaced) {
      replaced = true;
      await fs.rename(file, retired);
      await fs.writeFile(file, "Replacement contents");
    }
    return result;
  });

  await expect(captureCleanupPath(file)).rejects.toMatchObject({
    cause: expect.objectContaining({
      message: "Cleanup path changed while resolving its directory entry.",
    }),
  });
  await expect(fs.readFile(file, "utf8")).resolves.toBe("Replacement contents");
  await expect(fs.readFile(retired, "utf8")).resolves.toBe("Original contents");
});

it.each(["file", "directory"] as const)(
  "rejects a %s replacement after native realpath without listing its parent",
  async (kind) => {
    const { external } = await fixture();
    const entry = path.join(external, "workspace");
    const retired = path.join(external, "retired");
    const createEntry = () =>
      kind === "directory" ? fs.mkdir(entry) : fs.writeFile(entry, "Original file");
    await createEntry();
    const realpath = fs.realpath;
    let replaced = false;
    vi.spyOn(fs, "realpath").mockImplementation(async (target) => {
      const result = await realpath(target);
      if (String(target) === entry && !replaced) {
        replaced = true;
        await fs.rename(entry, retired);
        await createEntry();
      }
      return result;
    });
    const readdir = vi.spyOn(fs, "readdir");

    await expect(collectCleanupPathDependencies([entry])).rejects.toMatchObject({
      cause: expect.objectContaining({
        message: "Cleanup path changed while resolving its directory entry.",
      }),
    });
    expect(replaced).toBe(true);
    expect(readdir).not.toHaveBeenCalled();
  },
);

it.each(["hardlink", "missing child"] as const)(
  "refuses a parent replacement with %s",
  async (kind) => {
    const { state } = await fixture();
    const file = path.join(state, "file");
    const retired = `${state}-retired`;
    await fs.writeFile(file, "Retained leaf contents");
    const lstat = fs.lstat;
    let replaced = false;
    let leafReads = 0;
    vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
      if (kind === "missing child" && String(target) === file && ++leafReads === 2) {
        replaced = true;
        await fs.rename(state, retired);
        await fs.mkdir(state);
      }
      const result = await lstat(target, options);
      if (kind === "hardlink" && String(target) === state && !replaced) {
        replaced = true;
        await fs.rename(state, retired);
        await fs.mkdir(state);
        await fs.link(path.join(retired, "file"), file);
      }
      return result;
    });

    await expect(captureCleanupPath(file)).rejects.toMatchObject({
      cause: expect.objectContaining({
        message: "Cleanup path changed while resolving its directory entry.",
      }),
    });
    await expect(fs.readFile(path.join(retired, "file"), "utf8")).resolves.toBe(
      "Retained leaf contents",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "keeps each input's intermediate links when an external tail cannot be inspected",
  async () => {
    const { state, external } = await fixture();
    const project = path.join(external, "project");
    await fs.mkdir(project);
    const intermediate = path.join(state, "projects-current");
    const first = path.join(state, "workspace-main");
    const second = path.join(state, "workspace-support");
    await fs.symlink(project, intermediate);
    await fs.symlink("projects-current/support", first);
    await fs.symlink("projects-current/support", second);
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((target, options) => {
      if (String(target) === path.join(project, "support")) {
        return Promise.reject(
          Object.assign(new Error("unreadable external tail"), { code: "EACCES" }),
        );
      }
      return lstat(target, options);
    });

    const captured = await collectCleanupPathDependencies([first, second]);

    for (const input of captured.inputs) {
      expect(input.entries.map((entry) => entry.entry)).toContain(intermediate);
      expect(input.unresolved).toContainEqual(
        expect.objectContaining({
          lastResolvedParent: project,
          via: expect.objectContaining({ entry: intermediate }),
        }),
      );
    }
    expect(captured.entries.map((entry) => entry.entry)).toEqual(
      expect.arrayContaining([first, second]),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "records raw pivot traversal before dot-dot and its actual target",
  async () => {
    const { state, external } = await fixture();
    const nested = path.join(external, "nested");
    const actual = path.join(external, "actual");
    await fs.mkdir(nested);
    await fs.mkdir(actual);
    const pivot = path.join(state, "pivot");
    const workspace = path.join(state, "workspace-support");
    await fs.symlink(nested, pivot);
    await fs.symlink("pivot/../actual", workspace);

    const captured = await collectCleanupPathDependencies([workspace]);

    expect(captured.inputs[0]?.resolution).toEqual({ kind: "resolved", path: actual });
    expect(captured.entries.map((entry) => entry.entry)).toEqual(
      expect.arrayContaining([workspace, pivot]),
    );
    expect(captured.inputs[0]?.links.some((link) => link.rawTarget === "pivot/../actual")).toBe(
      true,
    );
    expect(captured.unresolved).toEqual([]);
  },
);

it.skipIf(process.platform === "win32").each(["workspace-support", "workspace-support/child"])(
  "terminates link loops through %s without dropping their entries",
  async (target) => {
    const { state } = await fixture();
    const first = path.join(state, "workspace-main");
    const second = path.join(state, "workspace-support");
    await fs.symlink(target, first);
    await fs.symlink("workspace-main", second);

    const captured = await collectCleanupPathDependencies([first]);

    expect(captured.entries.map((entry) => entry.entry)).toEqual(
      expect.arrayContaining([first, second]),
    );
    expect(captured.inputs[0]?.resolution).toMatchObject({
      kind: "unresolved",
      reason: "link-loop",
    });
    expect(captured.unresolved.every((entry) => entry.frontier.reason === "link-loop")).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "reports the owned frontier after an external redirect traverses back into state",
  async () => {
    const { state, external } = await fixture();
    const project = path.join(external, "project");
    const privatePath = path.join(state, "private");
    await fs.mkdir(project);
    await fs.mkdir(privatePath);
    const intermediate = path.join(state, "projects-current");
    const workspace = path.join(state, "workspace-support");
    await fs.symlink(project, intermediate);
    await fs.symlink("projects-current/../../state/private", workspace);
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((target, options) => {
      if (String(target) === privatePath) {
        return Promise.reject(
          Object.assign(new Error("unreadable retained path"), { code: "EACCES" }),
        );
      }
      return lstat(target, options);
    });

    const captured = await collectCleanupPathDependencies([workspace]);

    expect(captured.unresolved).toContainEqual(
      expect.objectContaining({
        frontier: expect.objectContaining({ prefix: privatePath }),
        lastResolvedParent: state,
      }),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "retains unlistable links without assigning them an exact directory-entry name",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory read permissions.");
      return;
    }
    const { state, external } = await fixture();
    const target = path.join(external, "config.json");
    const link = path.join(state, "Config-Link");
    await fs.writeFile(target, "Retained configuration");
    await fs.symlink(target, link);
    const mode = (await fs.stat(state)).mode & 0o777;
    await fs.chmod(state, 0o111);
    try {
      await expect(fs.readdir(state)).rejects.toMatchObject({ code: "EACCES" });
      await expect(captureCleanupPath(link)).rejects.toThrow("Cannot verify");
      const dependencies = await collectCleanupPathDependencies([link]);
      const observed = dependencies.inputs[0]?.links.find((entry) => entry.kind === "unlisted");
      expect(observed).toBeDefined();
      if (!observed || observed.kind !== "unlisted") {
        throw new Error("Expected a verified unlisted link.");
      }
      expect(observed).toMatchObject({ lookup: link, parent: state, rawTarget: target });
      expect(observed).not.toHaveProperty("entry");
      expect(dependencies.entries.some((entry) => entry.requested === link)).toBe(false);
      expect(dependencies.inputs[0]?.resolution).toEqual({ kind: "resolved", path: target });
      expect(dependencies.entries.some((entry) => entry.entry === target)).toBe(true);
      expect(dependencies.unresolved).toEqual([]);
      await assertCleanupUnlistedLinkCurrent(observed);
      expect(cleanupEntryMayRemoveUnlistedLink(await captureCleanupPath(state), observed)).toBe(
        true,
      );
      expect(cleanupEntryMayRemoveUnlistedLink(await captureCleanupPath(external), observed)).toBe(
        false,
      );
      const linkStat = await fs.lstat(link, { bigint: true });
      expect(
        cleanupEntryMayRemoveUnlistedLink(
          { requested: link, entry: link, parent: state, stat: linkStat },
          observed,
        ),
      ).toBe(true);
      await fs.chmod(state, 0o700);
      await fs.unlink(link);
      await fs.symlink(path.join(external, "replacement.json"), link);
      await fs.chmod(state, 0o111);
      await expect(assertCleanupUnlistedLinkCurrent(observed)).rejects.toThrow("Cannot verify");
    } finally {
      await fs.chmod(state, mode);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "follows raw dependencies of unlisted links and terminates their cycles",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory read permissions.");
      return;
    }
    const { state, external } = await fixture();
    const nested = path.join(external, "nested");
    const target = path.join(external, "config.json");
    await fs.mkdir(nested);
    await fs.writeFile(target, "Retained configuration");
    const pivot = path.join(state, "pivot");
    const link = path.join(state, "config-link");
    const loop = path.join(state, "loop");
    await fs.symlink(nested, pivot);
    await fs.symlink("pivot/../config.json", link);
    await fs.symlink("loop/child", loop);
    const mode = (await fs.stat(state)).mode & 0o777;
    try {
      await fs.chmod(state, 0o111);
      await expect(fs.readdir(state)).rejects.toMatchObject({ code: "EACCES" });
      const dependencies = await collectCleanupPathDependencies([link, loop]);

      expect(dependencies.inputs[0]?.resolution).toEqual({ kind: "resolved", path: target });
      expect(dependencies.inputs[0]?.links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "unlisted", lookup: link }),
          expect.objectContaining({ kind: "unlisted", lookup: pivot }),
        ]),
      );
      expect(dependencies.inputs[0]?.unresolved).toEqual([]);
      expect(
        dependencies.inputs[1]?.links.some((entry) => entry.kind === "unlisted" && entry.cycle),
      ).toBe(true);
      expect(dependencies.inputs[1]?.resolution).toMatchObject({
        kind: "unresolved",
        reason: "link-loop",
      });
    } finally {
      await fs.chmod(state, mode);
    }
  },
);
