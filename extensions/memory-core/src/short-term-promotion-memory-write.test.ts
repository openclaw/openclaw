import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  commitMemoryContent,
  hashMemoryContent,
  MemoryWriteConflictError,
  readMemoryContent,
  resolveMemoryWritePath,
} from "./short-term-promotion-memory-write.js";

const openState = vi.hoisted(() => ({
  failInPlaceWriteAfterBytes: null as number | null,
  shortFirstRestoreWrite: false,
  beforeInPlaceOpen: null as ((filePath: string) => Promise<void>) | null,
  beforeRename: null as ((filePath: string) => Promise<void>) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (...args) => {
    const inPlace =
      args[1] === "r+" ||
      (typeof args[1] === "number" && (args[1] & actual.constants.O_RDWR) !== 0);
    if (inPlace && openState.beforeInPlaceOpen) {
      const beforeOpen = openState.beforeInPlaceOpen;
      openState.beforeInPlaceOpen = null;
      await beforeOpen(String(args[0]));
    }
    const handle = await actual.open(...(args as Parameters<typeof actual.open>));
    const partialBytes = openState.failInPlaceWriteAfterBytes;
    if (!inPlace || partialBytes === null) {
      return handle;
    }
    openState.failInPlaceWriteAfterBytes = null;
    let shortWriteArmed = openState.shortFirstRestoreWrite;
    openState.shortFirstRestoreWrite = false;
    const realWrite = handle.write.bind(handle);
    let failNextWrite = true;
    const failingWriteFile = async (content: string) => {
      failNextWrite = false;
      const partial = Buffer.from(content, "utf-8").subarray(0, partialBytes);
      await realWrite(partial, 0, partial.length, 0);
      throw Object.assign(new Error("EFBIG: file too large, write"), { code: "EFBIG" });
    };
    const write = async (buffer: Buffer, offset: number, length: number, position: number) => {
      if (failNextWrite) {
        failNextWrite = false;
        await realWrite(buffer, offset, Math.min(length, partialBytes), position);
        throw Object.assign(new Error("EFBIG: file too large, write"), { code: "EFBIG" });
      }
      const cappedLength = shortWriteArmed && length > 1 ? Math.floor(length / 2) : length;
      shortWriteArmed = false;
      return await realWrite(buffer, offset, cappedLength, position);
    };
    Object.defineProperties(handle, {
      writeFile: { value: failingWriteFile },
      write: { value: write },
    });
    return handle;
  };
  const rename: typeof actual.rename = async (from, to) => {
    if (openState.beforeRename) {
      const beforeRename = openState.beforeRename;
      openState.beforeRename = null;
      await beforeRename(String(to));
    }
    return await actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, open, rename }, open, rename };
});

// Root ignores directory permissions, so a read-only parent cannot force the
// in-place fallback there; those cases would silently prove atomic replacement.
const readOnlyParentRejectsWrites = process.getuid?.() !== 0;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  openState.failInPlaceWriteAfterBytes = null;
  openState.shortFirstRestoreWrite = false;
  openState.beforeInPlaceOpen = null;
  openState.beforeRename = null;
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function setupMemoryFile(originalContent: string, readOnlyParent = false): Promise<string> {
  const tempRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "memory-write-test-")),
  );
  const memoryDir = path.join(tempRoot, "workspace");
  await fs.mkdir(memoryDir);
  const memoryPath = path.join(memoryDir, "MEMORY.md");
  await fs.writeFile(memoryPath, originalContent, "utf-8");
  if (readOnlyParent) {
    await fs.chmod(memoryDir, 0o555);
  }
  cleanups.push(async () => {
    await fs.chmod(memoryDir, 0o755);
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  return memoryPath;
}

const original = "# Long-Term Memory\n\n- existing entry that must survive\n";
function commit(
  filePath: string,
  content: string | null,
  options: Partial<Parameters<typeof commitMemoryContent>[0]> = {},
) {
  return commitMemoryContent({
    filePath,
    tempPrefix: `${path.basename(filePath)}.test`,
    expectedHash: hashMemoryContent(original),
    expectedContent: original,
    allowInPlaceFallback: true,
    content,
    ...options,
  });
}

it.runIf(process.platform !== "win32")(
  "does not read a link substituted after resolving local MEMORY.md",
  async () => {
    const memoryPath = await setupMemoryFile(original);
    const workspaceDir = path.dirname(memoryPath);
    const outside = path.join(workspaceDir, "..", "outside.md");
    await fs.writeFile(outside, "outside contents");
    const resolved = await resolveMemoryWritePath(memoryPath, workspaceDir);
    await fs.unlink(memoryPath);
    await fs.symlink(outside, memoryPath);

    await expect(readMemoryContent(resolved, workspaceDir)).rejects.toThrow();
    expect(await fs.readFile(outside, "utf8")).toBe("outside contents");
  },
);

it.runIf(process.platform !== "win32")(
  "replaces the workspace entry without following a link swapped at atomic publication",
  async () => {
    const memoryPath = await setupMemoryFile(original);
    const outside = path.join(path.dirname(memoryPath), "..", "outside.md");
    await fs.writeFile(outside, original);
    openState.beforeRename = async (target) => {
      expect(target).toBe(memoryPath);
      await fs.unlink(memoryPath);
      await fs.symlink(outside, memoryPath);
    };
    const content = `${original}- replacement entry\n`;

    await commit(memoryPath, content);
    expect(await fs.readFile(outside, "utf8")).toBe(original);
    expect((await fs.lstat(memoryPath)).isFile()).toBe(true);
    expect(await fs.readFile(memoryPath, "utf8")).toBe(content);
  },
);

it.runIf(process.platform !== "win32" && readOnlyParentRejectsWrites)(
  "does not follow a link substituted before the in-place fallback opens",
  async () => {
    const memoryPath = await setupMemoryFile(original, true);
    const directory = path.dirname(memoryPath);
    const outside = path.join(directory, "..", "outside.md");
    await fs.writeFile(outside, original);
    openState.beforeInPlaceOpen = async (openedPath) => {
      expect(openedPath).toBe(memoryPath);
      await fs.chmod(directory, 0o755);
      await fs.unlink(memoryPath);
      await fs.symlink(outside, memoryPath);
      await fs.chmod(directory, 0o555);
    };

    await expect(commit(memoryPath, `${original}- replacement entry\n`)).rejects.toThrow();
    expect(await fs.readFile(outside, "utf8")).toBe(original);
    expect(await fs.readlink(memoryPath)).toBe(outside);
  },
);

it.each(["missing/MEMORY.md", ...(process.platform === "win32" ? [] : ["missing/../MEMORY.md"])])(
  "rejects a memory target whose missing suffix is %s",
  async (suffix) => {
    const memoryPath = await setupMemoryFile("existing memory");
    const filePath = `${path.dirname(memoryPath)}${path.sep}${suffix.replaceAll("/", path.sep)}`;

    await expect(resolveMemoryWritePath(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(Boolean(process.versions.bun) && process.platform !== "win32")(
  "rejects a non-directory symlink before a parent traversal",
  async () => {
    const tempRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "memory-write-not-directory-")),
    );
    cleanups.push(async () => await fs.rm(tempRoot, { recursive: true, force: true }));
    const regularFile = path.join(tempRoot, "regular-file");
    const regularLink = path.join(tempRoot, "regular-link");
    const collision = path.join(tempRoot, "collision.md");
    await fs.writeFile(regularFile, "regular");
    await fs.writeFile(collision, "collision");
    await fs.symlink(regularFile, regularLink);

    const invalidPath = `${regularLink}${path.sep}..${path.sep}${path.basename(collision)}`;
    await expect(resolveMemoryWritePath(invalidPath)).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(await fs.readFile(collision, "utf8")).toBe("collision");
  },
);

it.runIf(process.platform !== "win32" && readOnlyParentRejectsWrites)(
  "uses the checked in-place fallback when the parent rejects a sibling temp file",
  async () => {
    const memoryPath = await setupMemoryFile(original, true);
    const replacement = `${original}- replacement entry\n`;
    await commit(memoryPath, replacement);
    expect(await fs.readFile(memoryPath, "utf-8")).toBe(replacement);
  },
);

it.each([[false, false], ...(readOnlyParentRejectsWrites ? [[true, false]] : []), [false, true]])(
  "rejects changed preimages (read-only=%s, removal=%s)",
  async (readOnlyParent, removal) => {
    const externalEdit = `${original}- external edit\n`;
    const memoryPath = await setupMemoryFile(externalEdit, readOnlyParent);
    await expect(
      commit(memoryPath, removal ? null : `${original}- replacement entry\n`),
    ).rejects.toBeInstanceOf(MemoryWriteConflictError);
    expect(await fs.readFile(memoryPath, "utf-8")).toBe(externalEdit);
  },
);

it.runIf(process.platform !== "win32" && readOnlyParentRejectsWrites)(
  "completes the restore across short writes before truncating",
  async () => {
    const memoryPath = await setupMemoryFile(original, true);
    const promoted = `# Long-Term Memory\n\n## 2026-08-19\n${"- promoted entry\n".repeat(200)}`;
    openState.failInPlaceWriteAfterBytes = 1024;
    openState.shortFirstRestoreWrite = true;

    await expect(commit(memoryPath, promoted)).rejects.toMatchObject({ code: "EFBIG" });

    expect(await fs.readFile(memoryPath, "utf-8")).toBe(original);
  },
);

it.each(
  [
    { kind: "isolated continuation", bytes: [0x80] },
    { kind: "invalid leading byte", bytes: [0xff] },
    { kind: "overlong encoding", bytes: [0xc0, 0xaf] },
    { kind: "truncated two-byte sequence", bytes: [0xc2] },
    { kind: "truncated three-byte sequence", bytes: [0xe2, 0x82] },
    { kind: "truncated four-byte sequence", bytes: [0xf0, 0x9f, 0x92] },
    { kind: "encoded surrogate", bytes: [0xed, 0xa0, 0x80] },
    { kind: "code point above Unicode range", bytes: [0xf4, 0x90, 0x80, 0x80] },
  ].flatMap(({ kind, bytes }) =>
    (["start", "middle", "end"] as const).flatMap((position) =>
      (["append", "delete"] as const).map((operation) => ({ kind, bytes, position, operation })),
    ),
  ),
)("preserves $kind at $position during $operation", async ({ bytes, position, operation }) => {
  const valid = Buffer.from(original);
  const offset =
    position === "start" ? 0 : position === "middle" ? Math.floor(valid.length / 2) : valid.length;
  const malformed = Buffer.concat([
    valid.subarray(0, offset),
    Buffer.from(bytes),
    valid.subarray(offset),
  ]);
  const memoryPath = await setupMemoryFile("placeholder");
  await fs.writeFile(memoryPath, malformed);
  const lossy = malformed.toString("utf-8");

  const failure = await commit(
    memoryPath,
    operation === "delete" ? null : `${lossy}- promoted entry\n`,
    { expectedHash: hashMemoryContent(lossy), expectedContent: lossy },
  ).catch((error: unknown) => error);

  await expect(fs.readFile(memoryPath)).resolves.toEqual(malformed);
  expect(failure).toMatchObject({ message: expect.stringContaining("not valid UTF-8") });
});

it("preserves malformed UTF-8 when the parent is read-only", async () => {
  const malformed = Buffer.from([0x61, 0xff, 0x62]);
  const memoryPath = await setupMemoryFile("placeholder", true);
  await fs.writeFile(memoryPath, malformed);
  const lossy = malformed.toString("utf-8");

  await expect(
    commit(memoryPath, `${lossy}- promoted entry\n`, {
      expectedHash: hashMemoryContent(lossy),
      expectedContent: lossy,
    }),
  ).rejects.toThrow("not valid UTF-8");

  expect(await fs.readFile(memoryPath)).toEqual(malformed);
});

it.each(["append", "delete"] as const)(
  "handles valid non-ASCII memory including a literal replacement character during %s",
  async (operation) => {
    // A literal U+FFFD is valid UTF-8; only malformed bytes should block mutation.
    const unicode = "# Long-Term Memory\n\n- note: 中文 🦀 \uFFFD tail\n";
    const memoryPath = await setupMemoryFile(unicode);
    const content = operation === "delete" ? null : `${unicode}- promoted entry\n`;

    await commitMemoryContent({
      filePath: memoryPath,
      tempPrefix: `${path.basename(memoryPath)}.promotion`,
      expectedHash: hashMemoryContent(unicode),
      expectedContent: unicode,
      content,
    });

    if (content === null) {
      await expect(fs.readFile(memoryPath)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.readFile(memoryPath)).toEqual(Buffer.from(content));
    }
  },
);

it("still creates a missing memory file (first promotion)", async () => {
  const memoryPath = await setupMemoryFile("placeholder");
  await fs.rm(memoryPath);

  await commitMemoryContent({
    filePath: memoryPath,
    tempPrefix: `${path.basename(memoryPath)}.promotion`,
    content: "# Long-Term Memory\n\n- first entry\n",
  });

  expect(await fs.readFile(memoryPath, "utf-8")).toContain("first entry");
});
