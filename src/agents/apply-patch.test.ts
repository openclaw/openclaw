import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createRebindableDirectoryAlias } from "../test-utils/symlink-rebind-race.js";
import { createApplyPatchTool } from "./apply-patch.js";
import { applyPatch, createMemoryPatchSandbox } from "./apply-patch.test-support.js";
import { writeHostFile } from "./host-file-write.js";
import { isHostRootEscapeError } from "./sandbox-paths.js";
import { resolveSandboxFileMutationQueueKey } from "./sandbox/file-mutation-identity.js";
import { createSandboxFsBridgeFromResolver } from "./test-helpers/host-sandbox-fs-bridge.js";
import { isTrustedToolInputError } from "./tool-input-error.js";
import { verifyGatewayShellFile } from "./workspace-write-scope.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function makeDir(workspace = false) {
  return tempDirs.make("openclaw-patch-", workspace ? process.cwd() : undefined);
}

async function makeFile(content: string | Buffer, name = "source.txt", dir = makeDir()) {
  const file = path.join(dir, name);
  await fs.writeFile(file, content);
  return { dir, file };
}

function buildAddFilePatch(targetPath: string, content = "escaped"): string {
  return `*** Begin Patch\n*** Add File: ${targetPath}\n+${content}\n*** End Patch`;
}

function buildDeletePatch(target: string): string {
  return `*** Begin Patch\n*** Delete File: ${target}\n*** End Patch`;
}

function buildUpdatePatch(target: string, hunk: string, moveTo?: string): string {
  const move = moveTo === undefined ? "" : `*** Move to: ${moveTo}\n`;
  return `*** Begin Patch\n*** Update File: ${target}\n${move}@@\n${hunk}\n*** End Patch`;
}

it.skipIf(process.platform === "win32")(
  "preserves an executable installed in place of a text file before patch publication",
  async () => {
    const dir = makeDir();
    const { file } = await makeFile("before\n", "target", dir);
    const other = path.join(dir, "next");
    await fs.writeFile(other, "keep\n", { mode: 0o700 });
    let changed = false;
    await expect(
      applyPatch(buildUpdatePatch("target", "-before\n+after"), {
        cwd: dir,
        workspaceOnly: true,
        prepareHostFileMutation: async () => ({
          assertCurrent() {
            if (!changed) {
              syncFs.renameSync(other, file);
              changed = true;
            }
          },
        }),
      }),
    ).rejects.toThrow(/destination changed to an executable/i);
    expect(await fs.readFile(file, "utf8")).toBe("keep\n");
  },
);

it("fences apply_patch after a file read when permissions change", async () => {
  const { dir, file: target } = await makeFile("original\n", "permission.txt");
  const generation = new AbortController();
  const readFile = fs.readFile.bind(fs);
  const read = vi
    .spyOn(fs, "readFile")
    .mockImplementation(async (...args: Parameters<typeof readFile>) => {
      const value = await readFile(...args);
      if (args[0] === target) {
        generation.abort(new Error("Permission change"));
      }
      return value;
    });
  try {
    const tool = createApplyPatchTool({ cwd: dir, workspaceOnly: false });
    await expect(
      tool.execute(
        "permission-patch",
        { input: buildUpdatePatch("permission.txt", "-original\n+replacement") },
        generation.signal,
      ),
    ).rejects.toThrow("Permission change");
  } finally {
    read.mockRestore();
  }
  expect(await fs.readFile(target, "utf8")).toBe("original\n");
});

async function expectMissingPath(operation: Promise<unknown>) {
  await expect(operation).rejects.toMatchObject({ code: "ENOENT" });
}

describe("applyPatch", () => {
  it.each([
    { name: "launch.cmd", content: "@echo off\n+echo ready", envelope: "\n" },
    { name: "launch.BAT", content: "@echo off\n+echo ready", envelope: "\r\n" },
    { name: "legacy.cmd", content: "@echo off\recho ready", envelope: "\n" },
  ])("creates $name with CMD-compatible line endings", async ({ name, content, envelope }) => {
    const dir = makeDir();
    const input = buildAddFilePatch(name, content).replace(/\n/g, envelope);

    await createApplyPatchTool({ cwd: dir }).execute("create-batch", { input });

    expect(await fs.readFile(path.join(dir, name), "utf8")).toBe("@echo off\r\necho ready\r\n");
  });

  it("keeps new batch line endings through a later update in the same sandbox patch", async () => {
    const memory = createMemoryPatchSandbox();
    await applyPatch(
      `*** Begin Patch
*** Add File: launch.cmd
+@echo off
+echo before
*** Update File: launch.cmd
@@
-echo before
+echo after
*** End Patch`,
      memory.options,
    );

    expect(memory.files.get("/sandbox/launch.cmd")).toBe("@echo off\r\necho after\r\n");
  });

  it("preserves existing LF batch content when updating and moving", async () => {
    const memory = createMemoryPatchSandbox({ "source.cmd": "@echo off\necho before\n" });
    await applyPatch(
      buildUpdatePatch("source.cmd", "-echo before\n+echo after", "dest.bat"),
      memory.options,
    );

    expect(memory.files.get("/sandbox/dest.bat")).toBe("@echo off\necho after\n");
    expect(memory.files.has("/sandbox/source.cmd")).toBe(false);
  });

  it.each([
    { name: "empty", input: "", message: "Provide a patch input." },
    { name: "syntax", input: "bad patch", message: "The first line of the patch" },
    {
      name: "missing anchor",
      input: buildUpdatePatch("source.txt", "-absent\n+after"),
      message: "Failed to find expected lines",
    },
    {
      name: "ambiguous anchor",
      input: buildUpdatePatch("source.txt", "-target\n+after"),
      message: "Found 2 occurrences",
    },
  ])("classifies $name failures as trusted tool input errors", async ({ input, message }) => {
    const content = "target\ntarget\n";
    const { dir, file } = await makeFile(content);
    const error = await createApplyPatchTool({ cwd: dir })
      .execute("invalid-patch", { input })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("message", expect.stringContaining(message));
    expect(isTrustedToolInputError(error)).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(content);
  });

  const priceUpdatePatch = buildUpdatePatch("source.txt", "-price: 5\n+price: 7");

  it.each([true, false])("rejects invalid UTF-8 (workspaceOnly=%s)", async (workspaceOnly) => {
    const original = Buffer.concat([Buffer.from("heading\nprice: 5\n"), Buffer.from([0xff, 0xfe])]);
    const { dir, file: filePath } = await makeFile(original);
    using read = vi.spyOn(syncFs, "readFileSync");

    await expect(applyPatch(priceUpdatePatch, { cwd: dir, workspaceOnly })).rejects.toThrow(
      /valid UTF-8/,
    );
    await expect(fs.readFile(filePath)).resolves.toEqual(original);
    expect(read.mock.calls.filter(([file]) => typeof file === "number")).toHaveLength(0);
  });

  it("preserves a valid UTF-8 BOM in sandbox updates", async () => {
    const memory = createMemoryPatchSandbox({
      "source.txt": Buffer.from("\uFEFFheading\nprice: 5\n", "utf8"),
    });

    await applyPatch(priceUpdatePatch, memory.options);

    expect(memory.files.get("/sandbox/source.txt")).toBe("\uFEFFheading\nprice: 7\n");
  });

  it.each([true, false])(
    "refuses add over existing contents (workspaceOnly=%s)",
    async (workspaceOnly) => {
      const { dir, file: target } = await makeFile(
        "IMPORTANT USER DATA\nsecond line\n",
        "notes.txt",
        makeDir(true),
      );
      const tool = createApplyPatchTool({ cwd: dir, workspaceOnly });
      const patch = buildAddFilePatch("notes.txt", "replacement");

      await expect(tool.execute("call-add-existing", { input: patch }, undefined)).rejects.toThrow(
        /Cannot create notes\.txt: the file already exists/,
      );
      expect(await fs.readFile(target, "utf8")).toBe("IMPORTANT USER DATA\nsecond line\n");
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses existing symlinks in both host modes without changing their targets",
    async () => {
      for (const workspaceOnly of [true, false]) {
        const dir = makeDir(true);
        const target = path.join(dir, "target.txt");
        const link = path.join(dir, "notes.txt");
        await fs.writeFile(target, "keep me\n", "utf8");
        await fs.symlink("target.txt", link);
        const patch = buildAddFilePatch("notes.txt", "replacement");

        await expect(applyPatch(patch, { cwd: dir, workspaceOnly })).rejects.toThrow(
          workspaceOnly ? /symlink/i : /Cannot create notes\.txt: the file already exists/,
        );
        await expect(fs.readFile(target, "utf8")).resolves.toBe("keep me\n");
        await expect(fs.readlink(link)).resolves.toBe("target.txt");
      }
    },
  );

  it.each(["add", "move"] as const)(
    "refuses %s over a competing mid-patch write",
    async (operation) => {
      const moving = operation === "move";
      const memory = createMemoryPatchSandbox(moving ? { "source.txt": "foo\nbar\n" } : {});
      const target = moving ? "dest.txt" : "notes.txt";
      memory.bridge.createFileExclusive = async (params) => {
        memory.files.set(`/sandbox/${target}`, "written by another writer\n");
        return memory.createFileExclusive(params);
      };
      const patch = moving
        ? buildUpdatePatch("source.txt", " foo\n-bar\n+baz", target)
        : buildAddFilePatch(target, "replacement");
      await expect(applyPatch(patch, memory.options)).rejects.toThrow(
        `Cannot create ${target}: the file already exists`,
      );
      expect(memory.files.get(`/sandbox/${target}`)).toBe("written by another writer\n");
      if (moving) {
        expect(memory.files.get("/sandbox/source.txt")).toBe("foo\nbar\n");
      } else {
        expect(memory.writeFile.mock.calls).toHaveLength(0);
      }
    },
  );

  it("allows an add after deleting the same path", async () => {
    const memory = createMemoryPatchSandbox({ "notes.txt": "old\n" });
    const patch =
      "*** Begin Patch\n*** Delete File: notes.txt\n*** Add File: notes.txt\n+new\n*** End Patch";

    const result = await applyPatch(patch, memory.options);

    expect(memory.files.get("/sandbox/notes.txt")).toBe("new\n");
    expect(result.details.summary.added).toEqual(["notes.txt"]);
  });

  it("fails closed on sandbox adds when atomic create is unavailable", async () => {
    const memory = createMemoryPatchSandbox({}, { supportsExclusiveCreate: false });
    const patch = buildAddFilePatch("notes.txt", "new");

    await expect(applyPatch(patch, memory.options)).rejects.toThrow(
      /does not support atomic file creation/,
    );
    expect(memory.files.has("/sandbox/notes.txt")).toBe(false);
  });

  it("updates and moves a file", async () => {
    const memory = createMemoryPatchSandbox({ "source.txt": "It\u2019s here\nold\n" });
    const patch = buildUpdatePatch("source.txt", " It's here\n-old\n+new", "dest.txt");

    const result = await applyPatch(patch, memory.options);

    expect(memory.files.get("/sandbox/dest.txt")).toBe("It\u2019s here\nnew\n");
    expect(memory.files.has("/sandbox/source.txt")).toBe(false);
    expect(result.details.summary.modified).toEqual(["dest.txt"]);
  });

  it.skipIf(process.platform === "win32")(
    "tracks only the executable published by a restricted move after its directory moves",
    async () => {
      const { dir, file } = await makeFile("before\n", "source");
      await fs.chmod(file, 0o700);
      const move = () => buildUpdatePatch("source", "-before\n+after", "bin/sh");
      await applyPatch(move(), { cwd: dir, workspaceOnly: true });
      await fs.rename(path.join(dir, "bin"), path.join(dir, "held"));
      const changed = path.join(dir, "held", "sh");
      await expect(verifyGatewayShellFile(changed)).rejects.toThrow(/restore/i);

      await makeFile("before\n", "source", dir);
      await fs.chmod(file, 0o700);
      const target = path.join(dir, "bin", "sh");
      await fs.mkdir(path.dirname(target));
      let installed = false;
      await expect(
        applyPatch(move(), {
          cwd: dir,
          workspaceOnly: true,
          prepareHostFileMutation: async () => ({
            assertCurrent() {
              if (!installed) {
                syncFs.writeFileSync(target, "after\n", { flag: "wx", mode: 0o700 });
                installed = true;
              }
            },
          }),
        }),
      ).rejects.toThrow(/already exists/i);
      expect(await fs.readFile(file, "utf8")).toBe("before\n");
      await expect(verifyGatewayShellFile(target)).resolves.toBeDefined();
    },
  );

  it.runIf(process.platform !== "win32").each([false, true])(
    "keeps moved scripts executable and writable within destination defaults (workspaceOnly=%s)",
    async (workspaceOnly) => {
      const { dir, file } = await makeFile("#!/bin/sh\necho old\n", "old.sh");
      await fs.chmod(file, 0o550);
      const patch = [
        "*** Begin Patch",
        "*** Update File: old.sh",
        "*** Move to: nested/new.sh",
        "@@",
        "-echo old",
        "+echo moved",
        "*** Update File: nested/new.sh",
        "@@",
        "-echo moved",
        "+echo final",
        "*** End Patch",
      ].join("\n");

      await applyPatch(patch, { cwd: dir, workspaceOnly });

      const moved = path.join(dir, "nested/new.sh");
      const defaultMode = workspaceOnly ? 0o600 : 0o666 & ~process.umask();
      expect((await fs.stat(moved)).mode & 0o777).toBe(defaultMode | 0o110);
      await expect(fs.readFile(moved, "utf8")).resolves.toBe("#!/bin/sh\necho final\n");
      await expectMissingPath(fs.stat(file));
    },
  );

  it.each(["./source.txt", "/sandbox/./source.txt", "/sandbox//source.txt"])(
    "updates in place when legacy bridge move target %s names the source file",
    async (movePath) => {
      const memory = createMemoryPatchSandbox({ "source.txt": "foo\nbar\n" });
      memory.bridge.resolvePath = ({ filePath }) => ({
        relativePath: filePath,
        containerPath: path.posix.isAbsolute(filePath) ? filePath : `/sandbox/${filePath}`,
      });
      const patch = buildUpdatePatch("source.txt", " foo\n-bar\n+baz", movePath);

      const result = await applyPatch(patch, memory.options);

      expect(memory.files.get("/sandbox/source.txt")).toBe("foo\nbaz\n");
      expect(memory.files.size).toBe(1);
      expect(memory.createFileExclusive).not.toHaveBeenCalled();
      expect(memory.remove).not.toHaveBeenCalled();
      expect(result.details.summary.modified).toEqual(["source.txt"]);
    },
  );

  it.each([
    { containerRoot: "C:\\work", movePath: "C:\\work\\.\\source.txt" },
    { containerRoot: "C:\\work", movePath: "c:\\WORK\\SOURCE.txt" },
    { containerRoot: "\\\\server\\share", movePath: "\\\\SERVER\\share\\.\\source.txt" },
  ])(
    "updates and no-ops native Windows legacy same-file moves to $movePath",
    async ({ containerRoot, movePath }) => {
      const memory = createMemoryPatchSandbox({ "source.txt": "before\n" }, { containerRoot });
      memory.bridge.resolvePath = ({ filePath }) => ({
        relativePath: path.win32.isAbsolute(filePath)
          ? path.win32.relative(containerRoot, filePath)
          : filePath,
        containerPath: path.win32.isAbsolute(filePath) ? filePath : `${containerRoot}\\${filePath}`,
      });
      const move = (before: string, after: string) =>
        buildUpdatePatch("source.txt", `-${before}\n+${after}`, movePath);
      await expect(applyPatch(move("before", "after"), memory.options)).resolves.toMatchObject({
        details: { summary: { modified: ["source.txt"] } },
      });
      await expect(applyPatch(move("after", "after"), memory.options)).resolves.toMatchObject({
        content: [{ type: "text", text: "No changes made to source.txt." }],
        details: { summary: { added: [], modified: [], deleted: [] } },
      });
      expect([...memory.files.values()]).toEqual(["after\n"]);
      expect(memory.writeFile).toHaveBeenCalledTimes(1);
      expect(memory.createFileExclusive).not.toHaveBeenCalled();
      expect(memory.remove).not.toHaveBeenCalled();
    },
  );

  it.each([
    { first: "C:\\work\\source.txt", second: "\\\\?\\c:\\WORK\\.\\source.txt", same: true },
    {
      first: "\\\\server\\share\\source.txt",
      second: "\\\\?\\UNC\\SERVER\\share\\.\\source.txt",
      same: true,
    },
    { first: "/workspace/a\\b", second: "/workspace/a/b", same: false },
    { first: "/workspace/C:\\name", second: "/workspace/C:/name", same: false },
  ])("compares legacy queue identity for $first and $second", async ({ first, second, same }) => {
    const { bridge } = createMemoryPatchSandbox();
    bridge.resolvePath = ({ filePath }) => ({ containerPath: filePath, relativePath: filePath });
    const key = (filePath: string) =>
      resolveSandboxFileMutationQueueKey({ bridge, root: "/queue", filePath });
    expect((await key(first)) === (await key(second))).toBe(same);
  });

  it("normalizes supported punctuation while matching update hunks", async () => {
    const cases = [
      ["a\u2010\u2011\u2012\u2013\u2014\u2015\u2212b", "a-------b"],
      ["a\u2018\u2019\u201A\u201Bb", "a''''b"],
      ["a\u201C\u201D\u201E\u201Fb", 'a""""b'],
      [
        "a\u00A0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u205F\u3000b",
        "a             b",
      ],
    ] as const;

    for (const [sourceLine, patchLine] of cases) {
      const memory = createMemoryPatchSandbox({ "source.txt": `${sourceLine}\n` });
      const patch = buildUpdatePatch("source.txt", `-${patchLine}\n+updated`);

      await applyPatch(patch, memory.options);

      expect(memory.files.get("/sandbox/source.txt")).toBe("updated\n");
    }
  });

  it.each([true, false])(
    "contains traversal outside cwd (workspaceOnly=%s)",
    async (workspaceOnly) => {
      const dir = makeDir();
      const escapedPath = path.join(makeDir(), "escaped.txt");
      const relativeEscape = path.relative(dir, escapedPath);
      const pending = applyPatch(buildAddFilePatch(relativeEscape), { cwd: dir, workspaceOnly });
      if (workspaceOnly) {
        await expect(pending).rejects.toThrow(/Path escapes sandbox root/);
        await expectMissingPath(fs.readFile(escapedPath, "utf8"));
      } else {
        expect((await pending).details.summary.added.length).toBe(1);
        await expect(fs.readFile(escapedPath, "utf8")).resolves.toBe("escaped\n");
      }
    },
  );

  it("rejects broken final symlink targets outside cwd with workspace containment", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = makeDir(true);
    const outsideDir = tempDirs.make("outside-broken-link-", path.dirname(dir));
    const outsideFile = path.join(outsideDir, "owned.txt");
    const linkPath = path.join(dir, "jump");
    await fs.symlink(outsideFile, linkPath);

    const patch = buildAddFilePatch("jump", "pwned");

    await expect(applyPatch(patch, { cwd: dir, workspaceOnly: true })).rejects.toThrow(
      /Symlink escapes sandbox root/,
    );
    await expectMissingPath(fs.readFile(outsideFile, "utf8"));
  });

  it("rejects symlinks within cwd with workspace containment", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = makeDir();
    const target = path.join(dir, "target.txt");
    const linkPath = path.join(dir, "link.txt");
    await fs.writeFile(target, "initial\n", "utf8");
    await fs.symlink(target, linkPath);

    const patch = buildUpdatePatch("link.txt", "-initial\n+updated");

    await expect(applyPatch(patch, { cwd: dir, workspaceOnly: true })).rejects.toThrow(
      /path is not a regular file under root|symlink open blocked|unsafe path/i,
    );
    await expect(fs.readFile(target, "utf8")).resolves.toBe("initial\n");
  });

  it("rejects delete path traversal via symlink directories with workspace containment", async () => {
    const dir = makeDir();
    const outsideDir = tempDirs.make("outside-dir-", path.dirname(dir));
    const outsideFile = path.join(outsideDir, "victim.txt");
    await fs.writeFile(outsideFile, "victim\n", "utf8");

    const linkDir = path.join(dir, "linkdir");
    await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : undefined);

    const patch = buildDeletePatch("linkdir/victim.txt");

    await expect(applyPatch(patch, { cwd: dir, workspaceOnly: true })).rejects.toThrow(
      /Symlink escapes sandbox root/,
    );
    await expect(fs.readFile(outsideFile, "utf8")).resolves.toBe("victim\n");
  });

  it("allows host paths outside the workspace by default", async () => {
    const dir = makeDir();
    const escapedPath = path.join(makeDir(), "escaped.txt");
    const relativeEscape = path.relative(dir, escapedPath);

    const patch = buildAddFilePatch(relativeEscape);

    const result = await applyPatch(patch, { cwd: dir });
    expect(result.details.summary.added.length).toBe(1);
    await expect(fs.readFile(escapedPath, "utf8")).resolves.toBe("escaped\n");
  });

  it("allows deleting a symlink itself even if it points outside cwd", async () => {
    const dir = makeDir();
    const outsideDir = tempDirs.make("openclaw-patch-outside-", path.dirname(dir));
    const outsideTarget = path.join(outsideDir, "target.txt");
    await fs.writeFile(outsideTarget, "keep\n", "utf8");

    const linkDir = path.join(dir, "link");
    await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : undefined);

    const patch = buildDeletePatch("link");

    const result = await applyPatch(patch, { cwd: dir });
    expect(result.details.summary.deleted).toEqual(["link"]);
    await expectMissingPath(fs.lstat(linkDir));
    await expect(fs.readFile(outsideTarget, "utf8")).resolves.toBe("keep\n");
  });

  it("rejects move targets whose parent path is a symlink outside cwd", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = makeDir();
    const outsideDir = tempDirs.make("openclaw-patch-outside-", path.dirname(dir));
    const sourcePath = path.join(dir, "source.txt");
    const outsideTarget = path.join(outsideDir, "moved.txt");
    const linkDir = path.join(dir, "link");
    await fs.writeFile(sourcePath, "before\n", "utf8");
    await fs.symlink(outsideDir, linkDir);

    const patch = buildUpdatePatch("source.txt", "-before\n+after", "link/moved.txt");

    await expect(applyPatch(patch, { cwd: dir, workspaceOnly: true })).rejects.toThrow(
      /symlink escapes sandbox root/i,
    );
    await expect(fs.readFile(sourcePath, "utf8")).resolves.toBe("before\n");
    await expectMissingPath(fs.readFile(outsideTarget, "utf8"));
  });

  it.runIf(process.platform !== "win32").each(["remove", "mkdir"] as const)(
    "blocks an outside mutation after directory rebinding before %s",
    async (operation) => {
      const dir = makeDir();
      const inside = path.join(dir, "inside");
      const outside = makeDir();
      const slot = path.join(dir, "slot");
      await fs.mkdir(inside, { recursive: true });
      const outsideTarget = path.join(outside, "target.txt");
      if (operation === "remove") {
        await fs.writeFile(path.join(inside, "target.txt"), "inside\n", "utf8");
        await fs.writeFile(outsideTarget, "outside\n", "utf8");
      }
      await createRebindableDirectoryAlias({ aliasPath: slot, targetPath: inside });
      const patch =
        operation === "remove"
          ? buildDeletePatch("slot/target.txt")
          : buildAddFilePatch("slot/nested/deep/file.txt", "safe");
      await expect(
        applyPatch(patch, {
          cwd: dir,
          workspaceOnly: true,
          prepareHostFileMutation: async () => {
            await createRebindableDirectoryAlias({ aliasPath: slot, targetPath: outside });
            return { assertCurrent: () => {} };
          },
        }),
      ).rejects.toSatisfy(isHostRootEscapeError);
      await expect(fs.readlink(slot)).resolves.toBe(outside);
      if (operation === "remove") {
        await expect(fs.readFile(outsideTarget, "utf8")).resolves.toBe("outside\n");
        await expect(fs.readFile(path.join(inside, "target.txt"), "utf8")).resolves.toBe(
          "inside\n",
        );
      } else {
        await expectMissingPath(fs.stat(path.join(outside, "nested")));
      }
    },
  );

  it.each(["legacy", "empty", "miss", "mapped"] as const)(
    "honors %s path mappings before patch mutation",
    async (mode) => {
      const root = makeDir();
      const mapping = { hostRoot: root, containerRoot: "C:\\NativeWorkspace" };
      const mappings = mode === "legacy" ? undefined : mode === "empty" ? [] : [mapping];
      const runtimeRoot = mode === "miss" ? "C:\\Other" : mapping.containerRoot;
      const bridge = createSandboxFsBridgeFromResolver((filePath) => {
        const relativePath = path.win32.isAbsolute(filePath)
          ? path.win32.relative(runtimeRoot, filePath)
          : filePath;
        return {
          hostPath: path.resolve(root, relativePath),
          relativePath,
          containerPath: path.win32.join(runtimeRoot, relativePath),
        };
      }, mappings);
      const create = vi.spyOn(bridge, "createFileExclusive");
      const tool = createApplyPatchTool({
        cwd: root,
        sandbox: { root, bridge, workspaceMounts: mappings },
      });
      if (mode === "empty" || mode === "miss") {
        await expect(
          tool.execute("denied", { input: buildAddFilePatch("new.txt") }),
        ).rejects.toThrow("Path escapes sandbox root");
        expect(create).not.toHaveBeenCalled();
        expect(await fs.readdir(root)).toEqual([]);
        return;
      }
      await tool.execute("admitted", { input: buildAddFilePatch("new.txt") });
      expect(await fs.readFile(path.join(root, "new.txt"), "utf8")).toBe("escaped\n");
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ filePath: "C:\\NativeWorkspace\\new.txt" }),
      );
      await expect(
        tool.execute("outside", { input: buildAddFilePatch("../outside.txt") }),
      ).rejects.toThrow(/Path escapes sandbox root/);
    },
  );
});

describe("applyPatch through directory aliases", () => {
  it("refuses an alias moved to a different workspace directory during write admission", async () => {
    const cwd = makeDir();
    const alias = path.join(cwd, "alias");
    const first = path.join(cwd, "first");
    const second = path.join(cwd, "second");
    await fs.mkdir(first);
    await fs.mkdir(second);
    await makeFile("before\n", "note", first);
    await makeFile("other\n", "note", second);
    await fs.symlink(first, alias, "junction");
    let moved = false;
    await expect(
      applyPatch(buildUpdatePatch("alias/note", "-before\n+after"), {
        cwd,
        workspaceOnly: true,
        prepareHostFileMutation: async () => ({
          assertCurrent() {
            if (!moved) {
              syncFs.unlinkSync(alias);
              syncFs.symlinkSync(second, alias, "junction");
              moved = true;
            }
          },
        }),
      }),
    ).rejects.toThrow(/destination changed/i);
    expect(await fs.readFile(path.join(first, "note"), "utf8")).toBe("before\n");
    expect(await fs.readFile(path.join(alias, "note"), "utf8")).toBe("other\n");
  });

  it.runIf(process.platform !== "win32").each([
    { name: "direct root", aliasedRoot: false, selfMove: false },
    { name: "canonical input under an aliased root", aliasedRoot: true, selfMove: false },
    { name: "same-file move", aliasedRoot: false, selfMove: true },
  ])(
    "updates and removes contained directory aliases through $name",
    async ({ aliasedRoot, selfMove }) => {
      const dir = makeDir();
      const realDir = path.join(dir, "real");
      await fs.mkdir(realDir, { recursive: true });
      await fs.writeFile(path.join(realDir, "note.txt"), "initial\n", "utf8");
      await fs.symlink(realDir, path.join(dir, "alias"), "dir");
      const cwd = aliasedRoot ? path.join(dir, "workspace-alias") : dir;
      if (aliasedRoot) {
        await fs.symlink(dir, cwd, "dir");
      }
      const target = aliasedRoot ? path.join(dir, "alias", "note.txt") : "alias/note.txt";

      const patch = buildUpdatePatch(
        selfMove ? "real/note.txt" : target,
        "-initial\n+updated",
        selfMove ? "alias/note.txt" : undefined,
      );

      await applyPatch(patch, { cwd });
      await expect(fs.readFile(path.join(realDir, "note.txt"), "utf8")).resolves.toBe("updated\n");
      await applyPatch(`*** Begin Patch\n*** Delete File: ${target}\n*** End Patch`, { cwd });
      await expect(fs.readdir(realDir)).resolves.toEqual([]);
      expect((await fs.lstat(path.join(dir, "alias"))).isSymbolicLink()).toBe(true);
    },
  );

  it.runIf(process.platform !== "win32").each(["add", "move"] as const)(
    "rejects %s destinations through contained directory aliases",
    async (operation) => {
      const dir = makeDir();
      const realDir = path.join(dir, "real");
      await fs.mkdir(realDir);
      await fs.symlink(realDir, path.join(dir, "alias"), "dir");
      await fs.writeFile(path.join(dir, "source.txt"), "original\n");
      const input =
        operation === "add"
          ? buildAddFilePatch("alias/new.txt", "new")
          : buildUpdatePatch("source.txt", "-original\n+new", "alias/new.txt");

      await expect(applyPatch(input, { cwd: dir, workspaceOnly: true })).rejects.toMatchObject({
        name: "FsSafeError",
        code: "symlink",
      });

      await expect(fs.readdir(realDir)).resolves.toEqual([]);
      await expect(fs.readFile(path.join(dir, "source.txt"), "utf8")).resolves.toBe("original\n");
    },
  );

  it("creates, updates, and deletes files in a literal tilde directory", async () => {
    const dir = makeDir();
    await applyPatch(buildAddFilePatch("./~/note.txt", "initial"), { cwd: dir });
    await applyPatch(buildUpdatePatch("./~/note.txt", "-initial\n+updated"), { cwd: dir });

    await expect(fs.readFile(path.join(dir, "~", "note.txt"), "utf8")).resolves.toBe("updated\n");
    await applyPatch(buildDeletePatch("./~/note.txt"), { cwd: dir });
    await expect(fs.readdir(path.join(dir, "~"))).resolves.toEqual([]);
  });
});

describe("apply_patch unrestricted host writes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes a new host file with its original mode and preserves it on an add collision", async () => {
    const dir = makeDir();
    const target = path.join(dir, "created.txt");
    await writeHostFile(target, "original 世界\n");
    await expect(fs.readFile(target, "utf8")).resolves.toBe("original 世界\n");
    if (process.platform !== "win32") {
      expect((await fs.stat(target)).mode & 0o777).toBe(0o666 & ~process.umask());
    }

    await expect(
      applyPatch(buildAddFilePatch(target, "replacement"), { cwd: dir, workspaceOnly: false }),
    ).rejects.toThrow(/the file already exists/);
    await expect(fs.readFile(target, "utf8")).resolves.toBe("original 世界\n");
    await expect(fs.readdir(dir)).resolves.toEqual(["created.txt"]);
  });

  it("leaves no file or staging artifact when host create authority is refused", async () => {
    const dir = makeDir();
    const refused = new Error("Host-create authority changed");
    let prepared = 0;
    await expect(
      writeHostFile(path.join(dir, "refused.txt"), "unpublished", undefined, async () => {
        if (++prepared === 1) {
          return { assertCurrent: () => {} };
        }
        return {
          assertCurrent() {
            throw refused;
          },
        };
      }),
    ).rejects.toBe(refused);
    await expect(fs.readdir(dir)).resolves.toEqual([]);
  });

  function failWrites(filePath: string, originalByteLength: number, phase: "prefix" | "extension") {
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags as never, mode as never);
      if (String(target) === filePath && flags === "r+") {
        const realWrite = handle.write.bind(handle);
        let failed = false;
        handle.write = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          if (phase === "prefix" && !failed && position < originalByteLength) {
            failed = true;
            await realWrite(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          }
          const result = await realWrite(buffer, offset, length, position);
          if (phase === "extension" && position >= originalByteLength) {
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          }
          return result;
        }) as typeof handle.write;
      }
      return handle;
    });
  }

  function hostUpdate(filePath: string) {
    return applyPatch(buildUpdatePatch(filePath, "-original\n+replacement"), {
      cwd: path.dirname(filePath),
      workspaceOnly: false,
    });
  }

  it.each(["prefix", "extension"] as const)(
    "rolls back a host update after a %s write failure",
    async (phase) => {
      const originalContent =
        phase === "prefix" ? `original\n${"important content\n".repeat(64)}` : "original\n";
      const { file: filePath } = await makeFile(originalContent, "important.txt");
      failWrites(filePath, Buffer.byteLength(originalContent), phase);
      await expect(hostUpdate(filePath)).rejects.toThrow("disk full");

      await expect(fs.readFile(filePath, "utf8")).resolves.toBe(originalContent);
      await expect(fs.readdir(path.dirname(filePath))).resolves.toEqual(["important.txt"]);
    },
  );

  it.runIf(process.platform !== "win32")("applies host update hunks in place", async () => {
    const { file: filePath } = await makeFile("original\n", "important.txt");
    await fs.chmod(filePath, 0o640);
    const before = await fs.stat(filePath);

    const result = await hostUpdate(filePath);

    expect(result.details.summary.modified).toEqual(["important.txt"]);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("replacement\n");
    const after = await fs.stat(filePath);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
  });
});
