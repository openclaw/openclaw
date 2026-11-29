import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import JSZip from "jszip";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPathWithinBase } from "../../test/helpers/paths.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";

const binaryMime = "application/octet-stream";
const streamDir = "stream-inbound";

type FileStore = ReturnType<(typeof import("@openclaw/fs-safe/store"))["fileStore"]>;

function mockFileStore(wrap: (store: FileStore) => Partial<FileStore>) {
  vi.doMock("@openclaw/fs-safe/store", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@openclaw/fs-safe/store")>();
    return {
      ...actual,
      fileStore: (options: Parameters<typeof actual.fileStore>[0]) => {
        const store = actual.fileStore(options);
        return { ...store, ...wrap(store) };
      },
    };
  });
}

async function fileFixture(filePath: string, content: string | Buffer, ageMs = 0, size?: number) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  if (size !== undefined) {
    await fs.truncate(filePath, size);
  }
  if (ageMs) {
    const time = (Date.now() - ageMs) / 1000;
    await fs.utimes(filePath, time, time);
  }
  return filePath;
}

describe("media store", () => {
  let store: typeof import("./store.js");
  let home = "";
  let tempHome: TempHomeEnv;

  beforeAll(async () => {
    tempHome = await createTempHomeEnv("openclaw-test-home-");
    home = tempHome.home;
    store = await import("./store.js");
  });

  afterAll(async () => {
    try {
      await tempHome.restore();
    } finally {
      vi.resetModules();
    }
  });

  afterEach(() => {
    __setFsSafeTestHooksForTest(undefined);
    vi.restoreAllMocks();
  });

  async function expectPathMissing(targetPath: string) {
    const result = fs.stat(targetPath);
    await expect(result).rejects.toBeInstanceOf(Error);
    await expect(result).rejects.toMatchObject({ code: "ENOENT" });
  }

  it.each([
    { maxBytes: undefined, size: 5 * 1024 * 1024 + 1, message: "Media exceeds 5MB limit" },
    { maxBytes: 256 * 1024, size: 256 * 1024 + 1, message: "Media exceeds 256KB limit" },
  ])("enforces buffer size limit: $message", async ({ maxBytes, size, message }) => {
    await expect(
      store.saveMediaBuffer(Buffer.alloc(size), binaryMime, "fractional-buffer", maxBytes),
    ).rejects.toThrow(message);
  });

  async function expectSourceError(
    source: string,
    expected: { code: string; name?: string; message?: string; cause?: unknown },
    maxBytes?: number,
  ) {
    const result = store.saveMediaSource(source, undefined, "outbound", maxBytes);
    await expect(result).rejects.toBeInstanceOf(Error);
    await expect(result).rejects.toMatchObject(expected);
    return result.catch((error: unknown) => error);
  }

  it("rejects directory sources with a typed error", async () => {
    await expectSourceError(home, { code: "not-file" });
  });

  it("reports the fractional source byte limit", async () => {
    const source = await fileFixture(
      path.join(home, "fractional-source.bin"),
      Buffer.alloc(1.5 * 1024 * 1024 + 1),
    );
    await expectSourceError(
      source,
      {
        name: "SaveMediaSourceError",
        code: "too-large",
        message: "Media exceeds 1.50MB limit",
        cause: expect.any(Error),
      },
      1.5 * 1024 * 1024,
    );
  });

  it.runIf(process.platform !== "win32")("rejects symlink sources", async () => {
    const target = await fileFixture(path.join(home, "sensitive.txt"), "sensitive");
    const source = path.join(home, "symlink-source.txt");
    await fs.symlink(target, source);
    expect(await expectSourceError(source, { code: "invalid-path" })).toHaveProperty(
      "message",
      expect.stringContaining("symlink"),
    );
  });

  it("saves streams with detected extension without buffering first", async () => {
    const chunk = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
    const stream = (async function* () {
      yield chunk;
      chunk.fill(0);
    })();
    const saved = await store.saveMediaStream(stream, undefined, streamDir, 1024, "photo.bin");

    expect(saved).toMatchObject({
      id: expect.stringMatching(/^photo---[a-f0-9-]{36}\.jpg$/),
      size: 4,
      contentType: "image/jpeg",
    });
    await expect(fs.readFile(saved.path)).resolves.toEqual(Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  });

  it("preserves the original generic extension of stored streams", async () => {
    const buffer = Buffer.from("custom binary");
    const original = "report.CuStOm";
    const saved = await store.saveMediaStream(
      Readable.from([buffer]),
      binaryMime,
      streamDir,
      1024,
      original,
    );
    expect(store.extractOriginalFilename(saved.path)).toBe(original);
    await expect(fs.readFile(saved.path)).resolves.toEqual(buffer);
  });

  it.each(["save", "resolve", "read"] as const)(
    "rejects traversal subdirs before %s",
    async (operation) => {
      const mediaDir = await store.ensureMediaDir();
      const outside = path.join(home, `outside-media-${operation}`);
      if (operation !== "save") {
        await fs.mkdir(outside, { recursive: true });
        await fs.writeFile(path.join(outside, "passwd"), "not media");
      }
      const subdir = path.relative(mediaDir, outside);
      const result =
        operation === "save"
          ? store.saveMediaBuffer(Buffer.from("escape"), "text/plain", subdir)
          : operation === "resolve"
            ? store.resolveMediaBufferPath("passwd", subdir)
            : store.readMediaBuffer("passwd", subdir);
      await expect(result).rejects.toThrow("unsafe media subdir");
      if (operation === "save") {
        await expectPathMissing(outside);
      }
    },
  );

  it.each([
    { contents: "source bytes", maxBytes: undefined },
    { contents: "too large", maxBytes: 3 },
  ])("reads media IDs within limit $maxBytes", async ({ contents, maxBytes }) => {
    const saved = await store.saveMediaBuffer(Buffer.from(contents), "text/plain");
    const result = store.readMediaBuffer(saved.id, "inbound", maxBytes);
    if (maxBytes !== undefined) {
      await expect(result).rejects.toMatchObject({
        name: "FsSafeError",
        code: "too-large",
        message: `readMediaBuffer: media ID ${JSON.stringify(saved.id)} is 9 bytes; maximum is 3 bytes`,
      });
    } else {
      const read = await result;
      await expect(fs.realpath(read.path)).resolves.toBe(await fs.realpath(saved.path));
      expect(read).toMatchObject({ size: contents.length, buffer: Buffer.from(contents) });
    }
  });

  it("finishes short nonblocking media reads", async () => {
    const content = Buffer.from("synthetic media bytes");
    const saved = await store.saveMediaBuffer(content, "text/plain");
    let shortened = false;
    __setFsSafeTestHooksForTest({
      afterOpen: (filePath, handle) => {
        if (path.basename(filePath) !== saved.id) {
          return;
        }
        __setFsSafeTestHooksForTest(undefined);
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementationOnce((async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number | null,
        ) => {
          shortened = true;
          return await read(buffer, offset, Math.min(1, length), position);
        }) as typeof handle.read);
      },
    });

    const result = await store.readMediaBuffer(saved.id);
    expect(shortened).toBe(true);
    expect(result.buffer.toString("utf8")).toBe(content.toString("utf8"));
    expect(result.size).toBe(content.length);
  });

  it("does not let a mixed-case image header disguise a stored ZIP", async () => {
    const zip = new JSZip();
    zip.file("hello.txt", "hi");
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const saved = await store.saveMediaBuffer(
      buffer,
      "IMAGE/PNG",
      "inbound",
      5 * 1024 * 1024,
      "fake.png",
    );
    expect(saved.contentType).toBe("application/zip");
    expect(path.basename(saved.path)).toMatch(/^fake---[a-f0-9-]{36}\.zip$/);
  });

  it.each([
    {
      mode: "recursive",
      options: { recursive: true, pruneEmptyDirs: true },
      removed: [0, 1, 2, 4],
    },
    { mode: "shallow", options: undefined, removed: [0, 1] },
    { mode: "root only", options: { recursive: false }, removed: [0] },
  ])(
    "cleans expired media at $mode depth and preserves live siblings",
    async ({ mode, options, removed }) => {
      const mediaDir = await store.ensureMediaDir();
      expect(isPathWithinBase(home, mediaDir)).toBe(true);
      expect(path.normalize(mediaDir)).toContain(`${path.sep}.openclaw${path.sep}media`);
      expect((await fs.stat(mediaDir)).isDirectory()).toBe(true);
      const files = await Promise.all(
        ["", "inbound", "cache/session/images", "cache/session/docs", "prune/session/images"].map(
          (subdir) => store.saveMediaBuffer(Buffer.from("media"), "text/plain", subdir),
        ),
      );
      // Keep file ages independent of setup and cleanup latency.
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      for (const [index, saved] of files.entries()) {
        const time = (now - (index === 3 ? 0 : 10_000)) / 1000;
        await fs.utimes(saved.path, time, time);
      }
      await store.cleanOldMedia(1_000, options);
      for (const [index, saved] of files.entries()) {
        if (removed.includes(index)) {
          await expectPathMissing(saved.path);
        } else {
          expect((await fs.stat(saved.path)).isFile()).toBe(true);
        }
      }
      if (mode === "recursive") {
        for (const subdir of ["cache/session/images", "prune/session", "prune"]) {
          await expectPathMissing(path.join(mediaDir, subdir));
        }
        expect((await fs.stat(mediaDir)).isDirectory()).toBe(true);
      } else {
        expect((await fs.stat(path.join(mediaDir, "inbound"))).isDirectory()).toBe(true);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not follow symlinked top-level directories during recursive cleanup",
    async () => {
      const mediaDir = await store.ensureMediaDir();
      const outsideDir = path.join(home, "outside-media");
      const outsideFile = path.join(outsideDir, "old.txt");
      const symlinkPath = path.join(mediaDir, "linked-dir");
      await fileFixture(outsideFile, "outside", 10_000);
      await fs.symlink(outsideDir, symlinkPath);

      await store.cleanOldMedia(1_000, { recursive: true, pruneEmptyDirs: true });

      const outsideStat = await fs.stat(outsideFile);
      const symlinkStat = await fs.lstat(symlinkPath);
      expect(outsideStat.isFile()).toBe(true);
      expect(symlinkStat.isSymbolicLink()).toBe(true);
    },
  );

  it.each([
    ["<>:\u0001.txt", /^[a-f0-9-]{36}\.txt$/],
    [
      "report\rC\nL\tT\fF\x1bE\x00N\x7fD\u202efd\u200bp\ufeffsafe.exe",
      /^reportCLTFEND_fd_p_safe---[a-f0-9-]{36}\.txt$/,
    ],
  ] as const)("sanitizes original filename %j", async (originalFilename, expectedIdPattern) => {
    const saved = await store.saveMediaBuffer(
      Buffer.from("test content"),
      "text/plain",
      "inbound",
      undefined,
      originalFilename,
    );
    expect(saved.id).toMatch(expectedIdPattern);
  });
  describe("playback cache", () => {
    const clearMedia = async () => {
      await fs.rm(store.getMediaDir(), { recursive: true, force: true });
    };
    beforeEach(clearMedia);
    afterEach(clearMedia);
    it("evicts oldest playback transcodes when insertion enforcement exceeds its byte budget", async () => {
      const mediaDir = await store.ensureMediaDir();
      const cacheDir = path.join(mediaDir, store.PLAYBACK_TRANSCODE_SUBDIR);
      const sparseSize = (512 * 1024 * 1024) / 2;
      const oldPath = await fileFixture(path.join(cacheDir, "v2-old.mp4"), "", 2_000, sparseSize);
      const newPath = await fileFixture(path.join(cacheDir, "v2-new.mp4"), "", 1_000, sparseSize);

      const inserted = Buffer.from("inserted");
      const insertedPath = await store.writePlaybackTranscodeCache({
        buffer: inserted,
        fileName: "v2-inserted.mp4",
        maxBytes: inserted.byteLength,
        tempPrefix: ".playback-cache-test",
      });

      await expect(fs.stat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(newPath)).resolves.toMatchObject({ size: sparseSize });
      await expect(fs.readFile(insertedPath)).resolves.toEqual(inserted);
    });

    it("prunes only playback entries using the fixed seven-day retention", async () => {
      const mediaDir = await store.ensureMediaDir();
      const cacheDir = path.join(mediaDir, store.PLAYBACK_TRANSCODE_SUBDIR);
      const expiredAge = 7 * 24 * 60 * 60 * 1000 + 1_000;
      const freshPath = await fileFixture(path.join(cacheDir, "v2-fresh.m4a"), "fresh", 5 * 60_000);
      const oldPath = await fileFixture(path.join(cacheDir, "v2-expired.m4a"), "old", expiredAge);
      const transientPath = await fileFixture(
        path.join(mediaDir, "expired-transient.m4a"),
        "transient",
        expiredAge,
      );

      const quotaPath = await fileFixture(
        path.join(cacheDir, "v2-quota.m4a"),
        "",
        24 * 60 * 60_000,
        512 * 1024 * 1024,
      );
      {
        using observer = observeMainThreadFs();
        await store.prunePlaybackTranscodeCache();
        expect(observer.calls()).toEqual({});
      }
      await expect(fs.stat(quotaPath)).rejects.toMatchObject({ code: "ENOENT" });

      await expect(fs.stat(freshPath)).resolves.toMatchObject({ size: 5 });
      await expect(fs.stat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(transientPath)).resolves.toMatchObject({ size: 9 });
    });
  });

  describe("inbound media scope stamp", () => {
    async function expectScopeCase(params: {
      originalFilename?: string;
      scope?: string;
      expectedIdPattern: RegExp;
    }) {
      const saved = await store.saveMediaBuffer(
        Buffer.from("scoped bytes"),
        "text/plain",
        "inbound",
        5 * 1024 * 1024,
        params.originalFilename,
        undefined,
        { scope: params.scope },
      );
      expect(saved.id).toMatch(params.expectedIdPattern);
      // Round-trip: the stamped id must resolve back to the exact file written.
      const resolved = await store.resolveMediaBufferPath(saved.id, "inbound");
      expect(path.basename(resolved)).toBe(saved.id);
      await expect(fs.realpath(resolved)).resolves.toBe(await fs.realpath(saved.path));
    }

    it("stamps the id with the scope between the original name and uuid", () =>
      expectScopeCase({
        originalFilename: "report.txt",
        scope: "tg--5240776892",
        expectedIdPattern: /^report---tg--5240776892---[a-f0-9-]{36}\.txt$/,
      }));

    it("stamps the id with the scope when there is no original filename", () =>
      expectScopeCase({
        scope: "tg--5240776892",
        expectedIdPattern: /^tg--5240776892---[a-f0-9-]{36}\.txt$/,
      }));

    it("keeps the scope and thread id in the stamp", () =>
      expectScopeCase({
        originalFilename: "clip.mp4",
        scope: "tg--5240776892-t123",
        // The buffer is plain text, so the stored extension follows the detected
        // MIME (text/plain -> .txt); the assertion is about the scope stamp.
        expectedIdPattern: /^clip---tg--5240776892-t123---[a-f0-9-]{36}\.txt$/,
      }));

    it.each([
      { name: "slash", scope: "tg/5240776892" },
      { name: "backslash", scope: "tg\\5240776892" },
      { name: "null byte", scope: "tg\u00005240776892" },
      { name: "dot-dot", scope: ".." },
      { name: "absolute unix", scope: "/etc/passwd" },
      { name: "traversal prefix", scope: "../escape" },
    ] as const)("omits an unsafe scope ($name) and falls back to the original format", (tc) =>
      expectScopeCase({
        originalFilename: "report.txt",
        scope: tc.scope,
        expectedIdPattern: /^report---[a-f0-9-]{36}\.txt$/,
      }),
    );

    it("omits an empty scope and falls back to the original format", () =>
      expectScopeCase({
        originalFilename: "report.txt",
        scope: "   ",
        expectedIdPattern: /^report---[a-f0-9-]{36}\.txt$/,
      }));

    it("stamps the id for streamed saves", async () => {
      const stream = new Readable({
        read() {
          this.push(Buffer.from("streamed"));
          this.push(null);
        },
      });
      const saved = await store.saveMediaStream(
        stream,
        "text/plain",
        "inbound",
        5 * 1024 * 1024,
        undefined,
        undefined,
        { scope: "tg--5240776892" },
      );
      expect(saved.id).toMatch(/^tg--5240776892---[a-f0-9-]{36}\.txt$/);
      const resolved = await store.resolveMediaBufferPath(saved.id, "inbound");
      expect(path.basename(resolved)).toBe(saved.id);
    });

    it("preserves backwards-compatible ids when no scope is provided", async () => {
      const saved = await store.saveMediaBuffer(
        Buffer.from("legacy bytes"),
        "text/plain",
        "inbound",
        5 * 1024 * 1024,
        "legacy.txt",
      );
      // No scope => identical shape to the pre-change id.
      expect(saved.id).toMatch(/^legacy---[a-f0-9-]{36}\.txt$/);
      expect(saved.id).not.toContain("tg-");
      const resolved = await store.resolveMediaBufferPath(saved.id, "inbound");
      expect(path.basename(resolved)).toBe(saved.id);
    });
  });
});

describe("media store filesystem faults", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  function freshStore(scope: string) {
    vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make(scope));
    return importFreshModule<typeof import("./store.js")>(
      import.meta.url,
      `./store.js?scope=${scope}`,
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("@openclaw/fs-safe/store");
    vi.doUnmock("../infra/fs-safe-filesystem-worker.js");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  function errnoError(code: string): Error {
    return Object.assign(new Error(code), { code });
  }

  function pathFault(target: string, code: string, error: Error) {
    let injected = false;
    return {
      assertInjected: () => expect(injected).toBe(true),
      async run<T>(candidate: unknown, original: () => Promise<T>): Promise<T> {
        if (candidate === target) {
          injected = true;
          if (code !== "ENOENT") {
            throw error;
          }
          await fs.rm(target, { recursive: true, force: true });
        }
        return await original();
      },
    };
  }

  it.each([
    ["readdir", "EACCES"],
    ["readdir", "ENOENT"],
    ["rmdir", "EACCES"],
    ["rmdir", "ENOENT"],
  ] as const)(
    "distinguishes media cleanup %s/%s from missing directories",
    async (operation, code) => {
      const store = await freshStore(`cleanup-${operation}-${code}`);
      const mediaDir = await store.ensureMediaDir();
      const scopedDir = path.join(mediaDir, "inbound");
      const liveFile = await fileFixture(path.join(scopedDir, "live.txt"), "live media");
      const injectedError = errnoError(code);
      const fault = pathFault(operation === "readdir" ? mediaDir : scopedDir, code, injectedError);
      if (operation === "readdir") {
        const original = fs.readdir;
        vi.spyOn(fs, "readdir").mockImplementation((...args) =>
          fault.run(args[0], () => original(...args)),
        );
      } else {
        const original = fs.rmdir;
        vi.spyOn(fs, "rmdir").mockImplementation((...args) =>
          fault.run(args[0], () => original(...args)),
        );
      }
      const result = store.cleanOldMedia(60_000, { recursive: true, pruneEmptyDirs: true });
      if (code === "ENOENT") {
        await expect(result).resolves.toBeUndefined();
        await expect(fs.stat(liveFile)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(result).rejects.toBe(injectedError);
        await expect(fs.readFile(liveFile, "utf8")).resolves.toBe("live media");
      }
      fault.assertInjected();
    },
  );

  it.each([
    ["readdir", "EACCES"],
    ["lstat", "EACCES"],
    ["lstat", "ENOENT"],
    ["remove", "EACCES"],
    ["remove", "ENOENT"],
  ] as const)("handles playback quota %s/%s at the writer boundary", async (operation, code) => {
    const injectedError = errnoError(code);
    const oldName = "v2-quota-old.mp4";
    const insertedName = "v2-quota-inserted.mp4";
    let injected = false;
    if (operation === "remove") {
      vi.doMock("../infra/fs-safe-filesystem-worker.js", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("../infra/fs-safe-filesystem-worker.js")>();
        return {
          ...actual,
          runFsSafeStoreOperation: async (
            command: Parameters<typeof actual.runFsSafeStoreOperation>[0],
          ) => {
            if (
              command.type === "remove-store-file" &&
              command.relativePath === `playback-transcode/${oldName}`
            ) {
              injected = true;
              if (code !== "ENOENT") {
                throw injectedError;
              }
              await fs.unlink(path.join(command.rootDir, command.relativePath));
            }
            return await actual.runFsSafeStoreOperation(command);
          },
        };
      });
    }
    const store = await freshStore(`playback-quota-${operation}-${code}`);
    const cacheDir = path.join(await store.ensureMediaDir(), store.PLAYBACK_TRANSCODE_SUBDIR);
    const oldPath = path.join(cacheDir, oldName);
    const oldSize = 512 * 1024 * 1024;
    await fileFixture(oldPath, "", 2_000, oldSize);
    const fault = pathFault(operation === "readdir" ? cacheDir : oldPath, code, injectedError);
    if (operation === "readdir") {
      const original = fs.readdir;
      vi.spyOn(fs, "readdir").mockImplementation((...args) =>
        fault.run(args[0], () => original(...args)),
      );
    } else if (operation === "lstat") {
      const original = fs.lstat;
      vi.spyOn(fs, "lstat").mockImplementation((...args) =>
        fault.run(args[0], () => original(...args)),
      );
    }
    const result = store.writePlaybackTranscodeCache({
      buffer: Buffer.from("x"),
      fileName: insertedName,
      maxBytes: 1,
      tempPrefix: ".playback-quota-test",
    });
    if (code === "ENOENT") {
      await expect(result).resolves.toBe(path.join(cacheDir, insertedName));
      await expect(fs.stat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await expect(result).rejects.toBe(injectedError);
      await expect(fs.stat(oldPath)).resolves.toMatchObject({ size: oldSize });
    }
    if (operation === "remove") {
      expect(injected).toBe(true);
    } else {
      fault.assertInjected();
    }
    await expect(fs.readFile(path.join(cacheDir, insertedName), "utf8")).resolves.toBe("x");
  });

  it.each(["ENOENT", "ENOSPC", "not-found", "wrapped-ENOENT", "wrapped-ENOSPC"] as const)(
    "does not replay failed buffer writes (%s)",
    async (code) => {
      const segment = "retry-buffer";
      const nestedError = code.startsWith("wrapped-") ? errnoError(code.slice(8)) : undefined;
      const injectedError =
        code === "not-found" || nestedError
          ? new FsSafeError(
              "not-found",
              "media target not found",
              nestedError ? { cause: nestedError } : undefined,
            )
          : errnoError(code);
      const attempts: string[] = [];
      mockFileStore((actual) => ({
        write: async (...args) => {
          if (args[0].includes(`${segment}/`)) {
            attempts.push(args[0]);
            if (code === "ENOSPC" || attempts.length === 1) {
              if (code === "ENOENT") {
                await fs.rm(path.dirname(actual.path(args[0])), { recursive: true, force: true });
              }
              throw injectedError;
            }
          }
          return actual.write(...args);
        },
      }));
      const scoped = await freshStore(`buffer-write-${code}`);
      const result = scoped.saveMediaBuffer(Buffer.from("voice"), "audio/ogg", segment);
      await expect(result).rejects.toBe(code === "wrapped-ENOSPC" ? nestedError : injectedError);
      expect(attempts).toHaveLength(1);
      if (code.endsWith("ENOSPC")) {
        await expect(result).rejects.toMatchObject({ code: "ENOSPC" });
        expect(path.basename(attempts[0] ?? "")).toMatch(/^[^/\\]+\.ogg$/);
        expect(
          await fs.readdir(path.join(await scoped.ensureMediaDir(), segment)).catch(() => []),
        ).toStrictEqual([]);
      }
    },
  );

  it("closes the source when stream staging fails", async () => {
    const subdir = "stream-before-open";
    let sourceClosed = false;
    const stream = (async function* () {
      try {
        yield Buffer.from("media stream staged into a missing directory");
      } finally {
        sourceClosed = true;
      }
    })();
    const originalOpen = fs.open.bind(fs);
    let directoryPruned = false;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (
        !directoryPruned &&
        typeof args[0] === "string" &&
        args[0].includes(`${path.sep}${subdir}${path.sep}`) &&
        args[1] === "wx"
      ) {
        await fs.rmdir(path.dirname(args[0]));
        directoryPruned = true;
      }
      return await originalOpen(...args);
    });

    const store = await freshStore("stream-before-open");
    await expect(store.saveMediaStream(stream, "text/plain", subdir, 1024)).rejects.toMatchObject({
      code: "ENOENT",
    });

    expect(directoryPruned).toBe(true);
    expect(sourceClosed).toBe(true);
  });

  it("rejects a source that fails before staging starts reading it", async () => {
    // Baileys returns a live decrypt stream; a small undecryptable file fails before staging opens.
    const subdir = "stream-early-error";
    const stream = new PassThrough();
    const store = await freshStore(subdir);
    const saving = store.saveMediaStream(stream, "image/jpeg", subdir, 1024);
    stream.destroy(new Error("bad decrypt"));

    await expect(saving).rejects.toThrow("bad decrypt");
    await expect(fs.readdir(path.join(store.getMediaDir(), subdir))).resolves.toEqual([]);
  });

  it("rejects publication failure without replaying a consumed stream", async () => {
    const subdir = "stream-final-rename";
    const input = Buffer.from("media stream must not become an empty success");
    const stream = (async function* () {
      yield input;
    })();
    const injectedError = errnoError("ENOENT");
    const originalRename = fs.rename.bind(fs);
    let stagedBytes: Buffer | undefined;
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (
        !stagedBytes &&
        typeof target === "string" &&
        target.includes(`${path.sep}${subdir}${path.sep}`) &&
        path.basename(target).startsWith("publication---")
      ) {
        stagedBytes = await fs.readFile(source);
        throw injectedError;
      }
      return await originalRename(source, target);
    });

    const store = await freshStore("stream-final-rename");
    await expect(
      store.saveMediaStream(stream, "text/plain", subdir, 1024, "publication.txt"),
    ).rejects.toBe(injectedError);

    expect(stagedBytes).toEqual(input);
    await expect(fs.readdir(path.join(store.getMediaDir(), subdir))).resolves.toEqual([]);
  });
});
