import assert from "node:assert/strict";
import type { ExecFileOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as fileDurability from "@openclaw/fs-safe/durability";
import JSZip from "jszip";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as tar from "tar/raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClosedChunkStream } from "../../test-support/streaming-error-response.js";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  fetchWithSsrFGuard: vi.fn(),
  resolveLlamaCppDataDir: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("@openclaw/fs-safe/durability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/durability")>()),
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: mocks.fetchWithSsrFGuard,
}));
vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({
      ...actual.createSubsystemLogger(name),
      warn: mocks.warn,
    }),
  };
});
vi.mock("./defaults.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./defaults.js")>()),
  resolveLlamaCppDataDir: mocks.resolveLlamaCppDataDir,
}));

import {
  findManagedLlamaServerAsset,
  LLAMA_SERVER_BUILD,
  LLAMA_SERVER_COMMIT,
  LLAMA_SERVER_RELEASE,
  resolveManagedLlamaServerPaths,
  selectLlamaServerAsset,
  type LlamaServerAsset,
} from "./llama-server-assets.js";
import {
  downloadVerifiedFile,
  ensureLlamaServerInstalled,
  sha256File,
  UnsupportedLlamaServerHostError,
} from "./llama-server-install.js";
import { MissingLlamaServerLibraryError } from "./runtime-error.js";

type FileHandle = Awaited<ReturnType<typeof fs.open>>;
const tempRoots: string[] = [];
const pinnedVersion = `version: 0.1.0-dev (build ${LLAMA_SERVER_BUILD}, commit ${LLAMA_SERVER_COMMIT.slice(0, 9)})`;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const expandCalls = () =>
  mocks.execFile.mock.calls.filter(([file]) => file.endsWith("\\expand.exe"));
const expectFile = async (file: string, contents: string | Buffer) =>
  expect(await fs.readFile(file)).toEqual(Buffer.from(contents));
const expectMissing = async (file: string) =>
  expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
const expectEntries = async (dir: string, entries: string[] = []) =>
  expect((await fs.readdir(dir)).toSorted()).toEqual(entries.toSorted());
const expectPublished = async (root: string) =>
  expect((await fs.readdir(root)).every((entry) => !entry.startsWith("."))).toBe(true);
const expectRuntime = async (command: string, files: readonly { target: string }[]) => {
  for (const { target } of files) {
    await expectFile(path.join(path.dirname(command), target), `runtime:${target}`);
  }
};

function mockCommand(
  run: (command: string, args: string[], options: ExecFileOptions) => string | Promise<string>,
  onExpand?: (filter: string, input: string) => Promise<void>,
) {
  mocks.execFile.mockImplementation(
    (
      command: string,
      args: string[],
      options: ExecFileOptions,
      callback: (error: unknown, stdout: string, stderr: string) => void,
    ) => {
      void Promise.resolve()
        .then(async () => {
          if (command.endsWith("\\expand.exe")) {
            const filter = args[0]?.slice(3);
            const destination = args[2];
            if (!filter || !destination) {
              throw new Error("Expected a named CAB extraction");
            }
            await onExpand?.(filter, args[1]!);
            await fs.writeFile(
              path.join(destination, filter),
              `runtime:${filter.replace(/_(?:amd64|arm64)$/u, "")}`,
            );
            return "";
          }
          return run(command, args, options);
        })
        .then(
          (output) => callback(null, output, ""),
          (error: unknown) => callback(error, "", ""),
        );
    },
  );
}

async function createRoot(prefix: string, canonical = false) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const root = canonical ? await fs.realpath(temporary) : temporary;
  tempRoots.push(root);
  mocks.resolveLlamaCppDataDir.mockReturnValue(root);
  return root;
}

function download(
  destination: string,
  payload: Buffer,
  options: Partial<Parameters<typeof downloadVerifiedFile>[0]> = {},
) {
  return downloadVerifiedFile({
    url: "https://downloads.example/model.gguf",
    destination,
    expectedSha256: digest(payload),
    ...options,
  });
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mocks.execFile.mockReset();
  vi.unstubAllEnvs();
  mocks.fetchWithSsrFGuard.mockReset();
  mocks.resolveLlamaCppDataDir.mockReset();
  mocks.warn.mockReset();
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function createDestination(): Promise<{ destination: string; root: string }> {
  const root = await createRoot("llama-server-download-");
  return { destination: path.join(root, "model.gguf"), root };
}

async function createInstalledServer(asset = selectLlamaServerAsset()): Promise<string> {
  await createRoot("llama-server-installed-");
  const { command } = resolveManagedLlamaServerPaths(asset);
  await fs.mkdir(path.dirname(command), { recursive: true });
  await fs.writeFile(command, "");
  return command;
}

async function createCpuArchive(arch: "arm64" | "x64" = "arm64") {
  const root = await createRoot("llama-cpu-install-", true);
  const source = selectLlamaServerAsset("win32", arch, { kind: "cpu" });
  const runtime = source.dependencies![0]!;
  if (runtime.archive !== "vc-redist") {
    throw new Error("expected the Windows CPU asset to use the Visual C++ redistributable");
  }
  const serverBytes = await new JSZip()
    .file(source.executable, "server")
    .generateAsync({ type: "nodebuffer" });
  const runtimeBytes = Buffer.alloc(96, 0x5a);
  runtimeBytes.write("MSCF", 32, "ascii");
  runtimeBytes.writeUInt32LE(48, 40);
  vi.stubEnv("SystemRoot", "C:\\Windows");
  const asset: LlamaServerAsset = {
    ...source,
    sha256: digest(serverBytes),
    dependencies: [
      {
        ...runtime,
        sha256: digest(runtimeBytes),
        size: runtimeBytes.byteLength,
        containerOffset: 32,
        containerSize: 48,
      },
    ],
  };
  mocks.fetchWithSsrFGuard.mockImplementation(async ({ url }: { url: string }) => ({
    response: new Response(new Uint8Array(url === runtime.url ? runtimeBytes : serverBytes)),
    release: vi.fn(),
  }));
  return { root, asset, runtime, runtimeBytes };
}

function mockDownload(payload: Buffer): ReturnType<typeof vi.fn> {
  const release = vi.fn();
  mocks.fetchWithSsrFGuard.mockResolvedValue({
    response: new Response(new Uint8Array(payload), {
      headers: { "content-length": String(payload.byteLength) },
    }),
    release,
  });
  return release;
}

async function mockStreamingDownload() {
  const { fetchWithSsrFGuard } = await vi.importActual<
    typeof import("openclaw/plugin-sdk/ssrf-runtime")
  >("openclaw/plugin-sdk/ssrf-runtime");
  const started = createDeferred<{
    body: ReadableStreamDefaultController<Uint8Array>;
    signal: AbortSignal;
  }>();
  mocks.fetchWithSsrFGuard.mockImplementation((params) =>
    fetchWithSsrFGuard({
      ...params,
      capture: false,
      pinDns: false,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (_url, init) => {
        const signal = init?.signal;
        assert(signal);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(body) {
              signal.addEventListener("abort", () => body.error(signal.reason), { once: true });
              started.resolve({ body, signal });
            },
          }),
        );
      },
    }),
  );
  return started;
}

function injectFileHandle(customize: (handle: FileHandle) => void): void {
  const actualOpen = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await actualOpen(...args);
    customize(handle);
    return handle;
  });
}

function installWriteFileThroughWrite(handle: FileHandle): void {
  handle.writeFile = (async (data: string | NodeJS.ArrayBufferView) => {
    const buffer =
      typeof data === "string"
        ? Buffer.from(data)
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.byteLength - offset);
      if (bytesWritten === 0) {
        throw new Error("injected zero-byte write");
      }
      offset += bytesWritten;
    }
  }) as typeof handle.writeFile;
}

const TEST_ARCHIVE_ROOT = selectLlamaServerAsset("linux", "x64").archiveRoot;

async function archiveFixture(
  options: {
    build?: (dir: string, asset: LlamaServerAsset) => Promise<void>;
    zip?: Record<string, string>;
    aliases?: LlamaServerAsset["regularFileAliases"];
    hardlink?: boolean;
  } = {},
) {
  const root = await createRoot("llama-extract-", true);
  const asset = {
    ...selectLlamaServerAsset(options.zip ? "win32" : "linux", "x64"),
    regularFileAliases: options.aliases ?? [],
    platform: "win32" as const,
    dependencies: [],
  };
  const stage = path.join(root, "stage");
  const buildDir = path.join(stage, asset.archiveRoot);
  await fs.mkdir(buildDir, { recursive: true });
  await fs.writeFile(path.join(buildDir, asset.executable), "binary");
  await options.build?.(buildDir, asset);
  let bytes: Buffer;
  if (options.zip) {
    const zip = new JSZip().file(asset.executable, "binary");
    for (const [name, content] of Object.entries(options.zip)) {
      zip.file(name, content);
    }
    bytes = await zip.generateAsync({ type: "nodebuffer" });
  } else {
    const archivePath = path.join(root, "asset.tar.gz");
    const entries = options.hardlink
      ? [asset.executable, "unexpected-hardlink"].map((file) =>
          path.posix.join(TEST_ARCHIVE_ROOT, file),
        )
      : [TEST_ARCHIVE_ROOT];
    tar.createSync({ file: archivePath, cwd: stage, gzip: true }, entries);
    bytes = await fs.readFile(archivePath);
  }
  const destDir = path.join(root, "dest");
  await fs.mkdir(destDir);
  mocks.resolveLlamaCppDataDir.mockReturnValue(destDir);
  mockDownload(bytes);
  mockCommand(() => pinnedVersion);
  const verifiedAsset = { ...asset, sha256: digest(bytes) };
  const installDir = path.join(destDir, LLAMA_SERVER_RELEASE, "win32-x64");
  const command = path.join(installDir, asset.executable);
  return {
    root,
    destDir,
    command,
    installDir,
    asset: verifiedAsset,
    install: () => ensureLlamaServerInstalled({ asset: verifiedAsset }),
  };
}

describe("managed installer archive admission", () => {
  it("removes stale runtime staging but preserves recent work and unrelated entries", async () => {
    const { destDir, command, install } = await archiveFixture();
    const archiveName = selectLlamaServerAsset("linux", "x64").name;
    const stale = [
      `.download-${randomUUID()}-llama-${LLAMA_SERVER_RELEASE}-bin-ubuntu-vulkan-x64.tar.gz`,
      `.download-${randomUUID()}-${archiveName}`,
      `.download-${randomUUID()}-${archiveName}.partial-${randomUUID()}`,
      `.extract-${randomUUID()}`,
    ];
    const fresh = [
      `.download-${randomUUID()}-${archiveName}`,
      `.download-${randomUUID()}-${archiveName}.partial-${randomUUID()}`,
      `.extract-${randomUUID()}`,
    ];
    const unrelated = [
      ".download-not-a-uuid-llama-b10809-bin-ubuntu-x64.tar.gz",
      `.download-${randomUUID()}-notes.tar.gz`,
      ".extract-not-a-uuid",
      `.extract-${randomUUID()}.bak`,
      "models.ini",
    ];
    const old = new Date(Date.now() - 11 * 60_000);
    for (const name of [...stale, ...fresh, ...unrelated]) {
      const target = path.join(destDir, name);
      if (name.startsWith(".extract-")) {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, "in-progress"), "bytes");
        await fs.utimes(path.join(target, "in-progress"), old, old);
      } else {
        await fs.writeFile(target, "bytes");
      }
      if (!fresh.includes(name)) {
        await fs.utimes(target, old, old);
      }
    }
    const activeTree = path.join(destDir, `.extract-${randomUUID()}`);
    await fs.mkdir(path.join(activeTree, "nested"), { recursive: true });
    await fs.writeFile(path.join(activeTree, "nested", "active"), "bytes");
    await fs.utimes(path.join(activeTree, "nested"), old, old);
    await fs.utimes(activeTree, old, old);
    const fetch = mocks.fetchWithSsrFGuard.getMockImplementation()!;
    mocks.fetchWithSsrFGuard.mockImplementation(async (...args) => {
      for (const name of stale) {
        await expectMissing(path.join(destDir, name));
      }
      return await fetch(...args);
    });

    await expect(install()).resolves.toEqual({ command });

    for (const name of [...fresh, ...unrelated, path.basename(activeTree)]) {
      await expect(fs.lstat(path.join(destDir, name))).resolves.toBeDefined();
    }
    await expectFile(command, "binary");
  });

  it("materializes the pinned SONAME manifest as regular files", async () => {
    const aliases = selectLlamaServerAsset("linux", "x64").regularFileAliases;
    const { install, command, installDir } = await archiveFixture({
      build: async (buildDir, asset) => {
        for (const [source, names] of asset.regularFileAliases) {
          await fs.writeFile(path.join(buildDir, source), `contents:${source}`);
          for (const alias of names) {
            await fs.symlink(source, path.join(buildDir, alias));
          }
        }
      },
      aliases,
    });
    await expect(install()).resolves.toEqual({ command });
    for (const [source, names] of aliases) {
      for (const alias of names) {
        expect((await fs.lstat(path.join(installDir, alias))).isFile()).toBe(true);
        await expectFile(path.join(installDir, alias), `contents:${source}`);
      }
    }
  });

  it("ignores archive-provided symlink targets outside the pinned manifest", async () => {
    const { root, installDir, install } = await archiveFixture({
      build: async (buildDir) => {
        await fs.symlink("../../../escape.txt", path.join(buildDir, "unexpected-link"));
      },
    });

    await install();
    await expectMissing(path.join(installDir, "unexpected-link"));
    await expectMissing(path.join(root, "escape.txt"));
  });

  it("does not publish archive-provided hard links", async () => {
    const { installDir, install } = await archiveFixture({
      build: async (buildDir) => {
        await fs.link(
          path.join(buildDir, "llama-server"),
          path.join(buildDir, "unexpected-hardlink"),
        );
      },
      hardlink: true,
    });
    await install();
    await expectMissing(path.join(installDir, "unexpected-hardlink"));
  });

  it("rejects archives that exceed the llama.cpp entry budget", async () => {
    const { install, destDir } = await archiveFixture({
      build: async (buildDir) => {
        await Promise.all(
          Array.from({ length: 999 }, (_, index) =>
            fs.writeFile(path.join(buildDir, `component-${index}`), "metadata"),
          ),
        );
      },
    });

    await expect(install()).rejects.toThrow(/entry count exceeds limit/u);
    await expectEntries(destDir);
  });

  it("fails when a pinned regular-file alias source is absent", async () => {
    const { install } = await archiveFixture({
      aliases: [["missing.so.1", ["missing.so"]]],
    });
    await expect(install()).rejects.toThrow(
      /does not contain regular alias source missing\.so\.1/u,
    );
  });

  it("rejects a zip entry that escapes through Windows separators", async () => {
    const { root, install, destDir } = await archiveFixture({
      zip: { "..\\..\\escape.txt": "owned" },
    });
    await expect(install()).rejects.toThrow();
    await expectEntries(destDir);
    await expectMissing(path.join(root, "escape.txt"));
  });

  it("extracts the flat Windows zip layout", async () => {
    const { install, command, installDir } = await archiveFixture({
      zip: { "ggml-base.dll": "library" },
    });
    await expect(install()).resolves.toEqual({ command });
    await expectEntries(installDir, ["ggml-base.dll", "llama-server.exe"]);
  });
});

describe("runtime download failures", () => {
  it.each(["server", "dependency"] as const)(
    "identifies a blocked %s download and the existing manual repair path",
    async (stage) => {
      const { root, asset, runtime } = await createCpuArchive();
      const originalFetch = mocks.fetchWithSsrFGuard.getMockImplementation()!;
      const blocked = new Error("upstream connection refused");
      mocks.fetchWithSsrFGuard.mockImplementation(async (params: { url: string }) => {
        if (stage === "server" || params.url === runtime.url) {
          throw blocked;
        }
        return await originalFetch(params);
      });
      mocks.execFile.mockImplementation(
        (
          _command: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callback(new Error("missing runtime DLL"), "", "");
        },
      );
      const result = ensureLlamaServerInstalled({ asset });
      await expect(result).rejects.toThrow(stage === "server" ? asset.name : runtime.name);
      await expect(result).rejects.toThrow(
        stage === "server" ? "github.com" : "download.visualstudio.microsoft.com",
      );
      await expect(result).rejects.toThrow("If this source is unreachable, check");
      await expect(result).rejects.toThrow("/plugins/llama-cpp#use-your-own-llama-server-build");
      await expect(result).rejects.toThrow("upstream connection refused");
      await expect(fs.stat(resolveManagedLlamaServerPaths(asset).command)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await fs.readdir(root)).toEqual([]);
    },
  );

  it("preserves cancellation instead of reporting a download failure", async () => {
    const { root, asset } = await createCpuArchive();
    const controller = new AbortController();
    mocks.fetchWithSsrFGuard.mockImplementation(async () => {
      controller.abort();
      throw new Error("fetch aborted");
    });
    await expect(
      ensureLlamaServerInstalled({ asset, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await fs.readdir(root)).toEqual([]);
  });
});

describe("cached file integrity", () => {
  it("reuses unchanged verified bytes but detects replacement, edits, and deletion", async () => {
    const { destination } = await createDestination();
    const original = Buffer.from("GGUFverified");
    const expectedDigest = digest(original);
    await fs.writeFile(destination, original);
    const scans = vi.spyOn(fileDurability, "sha256File");

    expect(await sha256File(destination)).toBe(expectedDigest);
    expect(await sha256File(destination)).toBe(expectedDigest);
    expect(scans).toHaveBeenCalledTimes(1);
    const previous = await fs.stat(destination);
    const replacement = `${destination}.replacement`;
    await fs.writeFile(replacement, "GGUFcorrupt!");
    await fs.utimes(replacement, previous.atime, previous.mtime);
    await fs.rename(replacement, destination);
    expect(await sha256File(destination)).not.toBe(expectedDigest);
    await fs.writeFile(destination, original);
    expect(await sha256File(destination)).toBe(expectedDigest);
    await fs.rm(destination);
    await expect(sha256File(destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect(scans).toHaveBeenCalledTimes(3);
  });

  it.each(["replacement", "cancellation"] as const)(
    "does not retain a digest after %s during the scan",
    async (mode) => {
      const { destination } = await createDestination();
      const replacement = `${destination}.replacement`;
      await fs.writeFile(destination, Buffer.alloc(2 * 1024 * 1024, 1));
      await fs.writeFile(replacement, "replacement bytes");
      const controller = new AbortController();
      const hashFile = fileDurability.sha256File;
      vi.spyOn(fileDurability, "sha256File").mockImplementationOnce(async (...args) => {
        const hashed = hashFile(...args);
        if (mode === "cancellation") {
          controller.abort();
        } else {
          nodeFs.renameSync(replacement, destination);
        }
        return await hashed;
      });
      await expect(sha256File(destination, controller.signal)).rejects.toThrow(
        mode === "cancellation" ? /abort/iu : "File changed during integrity verification",
      );
      vi.restoreAllMocks();
      const actual = digest(await fs.readFile(destination));
      expect(await sha256File(destination)).toBe(actual);
    },
  );

  it("reuses the download's verified publication without reading it again", async () => {
    const { destination } = await createDestination();
    const payload = Buffer.from("GGUFdownload");
    mockDownload(payload);
    await download(destination, payload);
    const scan = vi.spyOn(fileDurability, "sha256File");
    const opened = vi.spyOn(fs, "open");
    expect(await sha256File(destination)).toBe(digest(payload));
    expect(scan).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });
});

describe("downloadVerifiedFile", () => {
  it("removes only stale partials for this destination before starting a download", async () => {
    const { destination, root } = await createDestination();
    const stale = `${destination}.partial-${randomUUID()}`;
    const preserved = [
      `${destination}.partial-${randomUUID()}`,
      `${destination}.partial-not-a-uuid`,
      `${destination}.partial-${randomUUID()}.bak`,
      path.join(root, `other.gguf.partial-${randomUUID()}`),
      destination,
    ];
    const old = new Date(Date.now() - 11 * 60_000);
    for (const file of [stale, ...preserved]) {
      await fs.writeFile(file, "previous");
      if (file !== preserved[0]) {
        await fs.utimes(file, old, old);
      }
    }
    const payload = Buffer.from("GGUFnew");
    mocks.fetchWithSsrFGuard.mockImplementation(async () => {
      await expectMissing(stale);
      for (const file of preserved) {
        await expectFile(file, "previous");
      }
      return { response: new Response(new Uint8Array(payload)), release: vi.fn() };
    });

    await download(destination, payload);

    await expectFile(destination, payload);
    await expectEntries(
      root,
      preserved.map((file) => path.basename(file)),
    );
  });

  it("warns on failed stale cleanup and still downloads and cleans other leftovers", async () => {
    const { destination } = await createDestination();
    const blocked = `${destination}.partial-${randomUUID()}`;
    const removable = `${destination}.partial-${randomUUID()}`;
    const old = new Date(Date.now() - 11 * 60_000);
    for (const file of [blocked, removable]) {
      await fs.writeFile(file, "leftover");
      await fs.utimes(file, old, old);
    }
    const remove = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
      if (file === blocked) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return await remove(file, options);
    });
    const payload = Buffer.from("GGUFnew");
    mockDownload(payload);

    await download(destination, payload);

    await expectFile(destination, payload);
    await expectFile(blocked, "leftover");
    await expectMissing(removable);
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining(blocked));
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining("permission denied"));
  });

  it("verifies a progressing download that takes forty minutes", async () => {
    const { destination, root } = await createDestination();
    const started = await mockStreamingDownload();
    const chunks = Array.from({ length: 40 }, (_, index) => Buffer.from(`chunk ${index}\n`));
    const payload = Buffer.concat(chunks);
    let progress = createDeferred<void>();
    const onProgress = vi.fn(() => progress.resolve());
    vi.useFakeTimers();
    const pending = download(destination, payload, {
      expectedSize: payload.byteLength,
      onProgress,
    });
    const result = pending.catch((error: unknown) => error);
    const { body, signal } = await started.promise;
    for (const chunk of chunks) {
      await vi.advanceTimersByTimeAsync(60_000);
      if (signal.aborted) {
        break;
      }
      progress = createDeferred<void>();
      body.enqueue(chunk);
      await Promise.race([progress.promise, pending]);
    }
    if (!signal.aborted) {
      body.close();
    }
    expect(await result).toBeUndefined();
    await expectFile(destination, payload);
    expect(await sha256File(destination)).toBe(digest(payload));
    expect(onProgress).toHaveBeenCalledTimes(40);
    expect(onProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({
        downloadedSize: payload.byteLength,
        totalSize: payload.byteLength,
      }),
    );
    await expectEntries(root, ["model.gguf"]);
  });

  it("aborts after five idle minutes and removes the partial download", async () => {
    const { destination, root } = await createDestination();
    const started = await mockStreamingDownload();
    const payload = Buffer.from("complete model");
    const chunk = payload.subarray(0, 4);
    const progress = createDeferred<void>();
    const caller = new AbortController();
    vi.useFakeTimers();
    const pending = download(destination, payload, {
      expectedSize: payload.byteLength,
      signal: caller.signal,
      onProgress: () => progress.resolve(),
    });
    const result = pending.catch((error: unknown) => error);
    try {
      const { body, signal } = await started.promise;
      await vi.advanceTimersByTimeAsync(60_000);
      body.enqueue(chunk);
      await Promise.race([progress.promise, pending]);

      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(signal.aborted).toBe(false);
      const entries = await fs.readdir(root);
      expect(entries).toEqual([expect.stringMatching(/^model\.gguf\.partial-/u)]);
      await expectFile(path.join(root, entries[0]!), chunk);
      await expectMissing(destination);

      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(await result).toMatchObject({ name: "TimeoutError" });
      expect(caller.signal.aborted).toBe(false);
      await expectEntries(root);
    } finally {
      caller.abort();
      await result;
    }
  });

  it.each(["partial", "unavailable", "cancelled"] as const)(
    "preserves the previous artifact and removes partial bytes after %s, then permits retry",
    async (outcome) => {
      const { destination, root } = await createDestination();
      const previous = "GGUFprevious";
      const payload = Buffer.from("GGUFprojector");
      await fs.writeFile(destination, previous);
      const controller = new AbortController();
      const release = mockDownload(outcome === "partial" ? payload.subarray(0, 4) : payload);
      if (outcome === "unavailable") {
        mocks.fetchWithSsrFGuard.mockResolvedValue({
          response: new Response(null, { status: 503 }),
          release,
        });
      }
      await expect(
        download(destination, payload, {
          url: "https://downloads.example/mmproj.gguf",
          expectedSize: payload.byteLength,
          signal: controller.signal,
          onProgress: () => {
            if (outcome === "cancelled") {
              controller.abort();
            }
          },
        }),
      ).rejects.toThrow(
        {
          partial: /size mismatch/u,
          unavailable: /HTTP 503/u,
          cancelled: /abort/iu,
        }[outcome],
      );
      await expectFile(destination, previous);
      await expectEntries(root, ["model.gguf"]);
      expect(release).toHaveBeenCalledOnce();
      expect(mocks.fetchWithSsrFGuard).toHaveBeenCalledWith(
        expect.objectContaining({ signal: controller.signal }),
      );

      mockDownload(payload);
      await download(destination, payload, {
        url: "https://downloads.example/mmproj.gguf",
        expectedSize: payload.byteLength,
      });
      await expectFile(destination, payload);
      await expectEntries(root, ["model.gguf"]);
    },
  );

  it("counts every persisted byte across shared clock ticks after an established sample", async () => {
    const times = [1010, 1010, 1030];
    const { destination } = await createDestination();
    const chunks = [1, 2, 3].map((value) => Buffer.alloc(1_000_000, value));
    const payload = Buffer.concat(chunks);
    const release = vi.fn();
    mocks.fetchWithSsrFGuard.mockResolvedValue({
      response: new Response(createClosedChunkStream(chunks)),
      release,
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    let written = 0;
    injectFileHandle((handle) => {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (...args) => {
        await writeFile(...args);
        clock.mockReturnValue(times[written++]!);
      };
    });
    const onProgress = vi.fn();

    await download(destination, payload, {
      expectedSize: payload.byteLength,
      onProgress,
    });

    expect(onProgress.mock.calls.map(([progress]) => progress.bytesPerSecond)).toEqual([
      100_000_000, 100_000_000, 100_000_000,
    ]);
    expect(onProgress.mock.calls.map(([progress]) => progress.downloadedSize)).toEqual([
      1_000_000, 2_000_000, 3_000_000,
    ]);
    assert.deepStrictEqual(await fs.readFile(destination), payload);
    expect(release).toHaveBeenCalledOnce();
  });

  it("persists complete chunks before reporting progress under positive short writes", async () => {
    const payload = Buffer.from("short writes must not truncate verified downloads");
    const { destination, root } = await createDestination();
    const release = mockDownload(payload);
    const onProgress = vi.fn();
    const writes: number[] = [];
    injectFileHandle((handle) => {
      const actualWrite = handle.write.bind(handle);
      let firstWrite = true;
      handle.write = (async (
        buffer: Uint8Array,
        offset?: number | null,
        length?: number | null,
        position?: number | null,
      ) => {
        const start = offset ?? 0;
        const requested = length ?? buffer.byteLength - start;
        const result = await actualWrite(
          buffer,
          start,
          firstWrite ? Math.min(7, requested) : requested,
          position,
        );
        firstWrite = false;
        writes.push(result.bytesWritten);
        return result;
      }) as typeof handle.write;
      installWriteFileThroughWrite(handle);
    });

    await download(destination, payload, {
      expectedSize: payload.byteLength,
      onProgress,
    });

    await expectFile(destination, payload);
    expect(writes[0]).toBe(7);
    expect(writes.length).toBeGreaterThan(1);
    expect(writes.reduce((total, size) => total + size, 0)).toBe(payload.byteLength);
    const published = await fs.stat(destination);
    expect(onProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ downloadedSize: published.size, totalSize: payload.byteLength }),
    );
    if (process.platform !== "win32") {
      expect(published.mode & 0o777).toBe(0o600);
    }
    expect(release).toHaveBeenCalledOnce();
    await expectEntries(root, ["model.gguf"]);
  });
});

describe("ensureLlamaServerInstalled", () => {
  it.each([
    ["cpu", false],
    ["vulkan", false],
    ["vulkan", true],
  ] as const)(
    "validates the staged %s runtime when the service cwd exists: %s",
    async (backend, existing) => {
      const fixture = await archiveFixture();
      const asset = { ...fixture.asset, backend };
      const { command, installDir } = resolveManagedLlamaServerPaths(asset);
      const localService = { command, cwd: installDir, env: { GGML_VK_VISIBLE_DEVICES: "0" } };
      mockCommand(async (file, args, { cwd, env }) => {
        assert.ok(cwd);
        await fs.access(cwd);
        assert.equal(cwd, existing ? installDir : path.dirname(file));
        expect(env?.GGML_VK_VISIBLE_DEVICES).toBe("0");
        return args[0] === "--list-devices"
          ? "Vulkan0: AMD Radeon RX 7900 (24576 MiB, 24000 MiB free)"
          : pinnedVersion;
      });

      if (existing) {
        await fs.mkdir(installDir, { recursive: true });
      }
      await expect(ensureLlamaServerInstalled({ asset, localService })).resolves.toEqual({
        command,
      });
      await expectFile(command, "binary");
      expect(localService.cwd).toBe(installDir);
      expect(mocks.execFile.mock.calls.map(([, args]) => args[0])).toEqual(
        backend === "vulkan" ? ["--version", "--list-devices"] : ["--version"],
      );
    },
  );

  it("checks the preserved service environment before switching from Vulkan to CPU", async () => {
    const asset = selectLlamaServerAsset("linux", "x64");
    const command = await createInstalledServer(asset);
    const vulkan = selectLlamaServerAsset("linux", "x64", { kind: "vulkan" });
    const cwd = path.dirname(command);
    mockCommand((_, __, { env = process.env }) => {
      if (env.LLAMA_ARG_DEVICE === "Vulkan0") {
        throw new Error("invalid device: Vulkan0");
      }
      return pinnedVersion;
    });
    const probe = (device: string) =>
      ensureLlamaServerInstalled({
        asset,
        localService: {
          command: resolveManagedLlamaServerPaths(vulkan).command,
          cwd,
          env: { LLAMA_ARG_DEVICE: device },
        },
      });
    vi.stubEnv("LLAMA_ARG_DEVICE", "none");
    await expect(probe("Vulkan0")).rejects.toThrow("invalid device: Vulkan0");
    vi.stubEnv("LLAMA_ARG_DEVICE", "Vulkan0");
    await expect(probe("none")).resolves.toEqual({ command });
    expect(mocks.execFile).toHaveBeenLastCalledWith(
      command,
      ["--version"],
      expect.objectContaining({ cwd }),
      expect.any(Function),
    );
  });

  it.each([
    ["libssl.so.3", "OpenSSL 3", "libssl3t64"],
    ["libcrypto.so.3", "OpenSSL 3", "libssl3t64"],
    ["libgomp.so.1", "OpenMP", "libgomp1"],
    ["libcustom.so.1", "libcustom.so.1", "system package manager"],
  ])(
    "diagnoses the missing %s runtime when reusing an installed server",
    async (library, runtime, remedy) => {
      const command = await createInstalledServer();
      const detail = `${command}: error while loading shared libraries: ${library}: cannot open shared object file: No such file or directory`;
      mockCommand(() => {
        throw new Error(detail);
      });
      const failure = await ensureLlamaServerInstalled().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(MissingLlamaServerLibraryError);
      expect(failure).toBeInstanceOf(Error);
      for (const text of [detail, runtime, remedy, "rerun llama.cpp setup"]) {
        expect(failure).toMatchObject({ message: expect.stringContaining(text) });
      }
      if (library !== "libgomp.so.1") {
        expect((failure as Error).message).not.toContain("OpenMP");
      }
      await expectFile(command, "");
      expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
    },
  );

  it("carves the pinned CAB and extracts only the named app-local DLLs", async () => {
    const { asset, runtime, runtimeBytes } = await createCpuArchive("x64");
    const carved: Buffer[] = [];
    let launches = 0;
    mockCommand(
      () => {
        if (++launches === 1) {
          throw new Error("runtime missing");
        }
        return pinnedVersion;
      },
      async (filter, input) => {
        if (filter === runtime.nestedCabinet) {
          carved.push(await fs.readFile(input));
        }
      },
    );
    const controller = new AbortController();
    const { command } = await ensureLlamaServerInstalled({ asset, signal: controller.signal });
    expect(carved).toEqual([runtimeBytes.subarray(32, 80)]);
    const expansions = expandCalls();
    expect(expansions[0]?.[0]).toBe("C:\\Windows\\System32\\expand.exe");
    expect(expansions[0]?.[2]).toMatchObject({
      timeout: 60_000,
      windowsHide: true,
      signal: controller.signal,
    });
    expect(expansions.map(([, args]) => args[0])).toEqual([
      `-F:${runtime.nestedCabinet}`,
      ...runtime.files.map((file) => `-F:${file.source}`),
    ]);
    await expectRuntime(command, runtime.files);
  });

  it("rejects a bundle whose pinned range is not the expected CAB", async () => {
    const { root, asset, runtimeBytes } = await createCpuArchive();
    runtimeBytes.write("NOPE", 32, "ascii");
    asset.dependencies![0]!.sha256 = digest(runtimeBytes);
    mockCommand(() => {
      throw new Error("runtime missing");
    });
    await expect(ensureLlamaServerInstalled({ asset })).rejects.toThrow(
      "does not contain the pinned cabinet",
    );
    expect(expandCalls()).toEqual([]);
    await expectEntries(root);
  });

  it("cancels a queued setup without cancelling another installation or poisoning reuse", async () => {
    const command = await createInstalledServer();
    const started = createDeferred<void>();
    const versionReply = createDeferred<string>();
    mockCommand((file) => {
      if (file === "/usr/bin/sw_vers") {
        return "26.0\n";
      }
      started.resolve();
      return versionReply.promise;
    });
    const first = ensureLlamaServerInstalled();
    await started.promise;
    const controller = new AbortController();
    const queued = ensureLlamaServerInstalled({ signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    versionReply.resolve(`${pinnedVersion}\nbuilt with test compiler`);
    await expect(first).resolves.toMatchObject({ command });
    await expect(ensureLlamaServerInstalled()).resolves.toMatchObject({ command });
    expect(mocks.execFile.mock.calls.filter(([file]) => file === command)).toHaveLength(2);
  });

  it("allows slow version initialization during staging and on reuse", async () => {
    const { root, asset, runtime } = await createCpuArchive();
    const calls: Array<[boolean, string[], number | undefined]> = [];
    const { command: publishedCommand } = resolveManagedLlamaServerPaths(asset);
    mockCommand(async (command, args, options) => {
      calls.push([command === publishedCommand, args, options.timeout]);
      if (options.timeout !== undefined && options.timeout < 23_000) {
        throw Object.assign(new Error("version initialization timed out"), {
          cmd: [command, ...args].join(" "),
          killed: true,
          signal: "SIGTERM" as const,
        });
      }
      await Promise.all(
        runtime.files.map((file) => fs.stat(path.join(path.dirname(command), file.target))),
      );
      return pinnedVersion;
    });

    const { command } = resolveManagedLlamaServerPaths(asset);
    await expect(ensureLlamaServerInstalled({ asset })).resolves.toMatchObject({ command });
    await expect(ensureLlamaServerInstalled({ asset })).resolves.toMatchObject({ command });

    expect(calls).toEqual(
      [false, false, true].map((published) => [published, ["--version"], 120_000]),
    );
    await expectFile(command, "server");
    await expectRuntime(command, runtime.files);
    await expectPublished(root);
  });

  it.each(["verified", "wrong-build"])(
    "does not fetch the VC runtime for a launchable %s CPU ZIP",
    async (build) => {
      const { root, asset, runtime } = await createCpuArchive();
      mockCommand(() =>
        build === "verified" ? pinnedVersion : "version: 0.1.0-dev (build 1, commit deadbeef0)",
      );
      const { command } = resolveManagedLlamaServerPaths(asset);
      const install = ensureLlamaServerInstalled({ asset });
      if (build === "verified") {
        await expect(install).resolves.toMatchObject({ command });
        for (const file of runtime.files) {
          await expectMissing(path.join(path.dirname(command), file.target));
        }
        await expectFile(command, "server");
        await expectPublished(root);
      } else {
        await expect(install).rejects.toThrow(
          `expected b${LLAMA_SERVER_BUILD} (${LLAMA_SERVER_COMMIT.slice(0, 9)})`,
        );
        await expectEntries(root);
      }
      expect(expandCalls()).toHaveLength(0);
      expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalledWith(
        expect.objectContaining({ url: runtime.url }),
      );
    },
  );

  it("preserves both launch errors when the VC runtime fallback cannot start the server", async () => {
    const { root, asset, runtime } = await createCpuArchive();
    let attempt = 0;
    mockCommand((command) => {
      const detail = attempt++ === 0 ? "initial launch failed" : "fallback launch failed";
      throw Object.assign(new Error(detail), { cmd: `${command} --version` });
    });

    await expect(ensureLlamaServerInstalled({ asset })).rejects.toThrow(
      /Initial startup detail: .*initial launch failed.*Fallback detail: .*fallback launch failed/u,
    );
    expect(expandCalls()).toHaveLength(runtime.files.length + 1);
    await expectEntries(root);
  });

  it("aborts fresh validation and removes the unpublished CPU ZIP files", async () => {
    const { root, asset } = await createCpuArchive();
    const controller = new AbortController();
    const timeouts: Array<number | undefined> = [];
    mockCommand((command, _args, options) => {
      timeouts.push(options.timeout);
      controller.abort();
      throw Object.assign(new Error("The operation was aborted"), { cmd: `${command} --version` });
    });

    const { command } = resolveManagedLlamaServerPaths(asset);
    await expect(
      ensureLlamaServerInstalled({ asset, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(timeouts).toEqual([120_000]);
    await expectMissing(command);
    await expectEntries(root);
  });

  it.each(["ready", "corrupt-runtime", "missing-runtime", "no-device"] as const)(
    "publishes the complete CUDA installation only after verification: %s",
    async (outcome) => {
      const root = await createRoot("llama-cuda-install-", true);
      const source = selectLlamaServerAsset("win32", "x64", {
        kind: "cuda",
        devices: [{ driverVersion: "551.78", computeCapability: 8.6 }],
      });
      const runtime = source.dependencies![0]!;
      if (runtime.archive === "vc-redist") {
        throw new Error("expected the CUDA dependency archive before the Visual C++ runtime");
      }
      const vcRuntime = source.dependencies![1]!;
      if (vcRuntime.archive !== "vc-redist") {
        throw new Error("expected the CUDA asset to include the Visual C++ runtime");
      }
      const serverZip = new JSZip()
        .file(source.executable, "server")
        .file("ggml-cuda.dll", "backend");
      const runtimeZip = new JSZip();
      for (const file of runtime.files) {
        if (outcome !== "missing-runtime" || file !== "cudart64_12.dll") {
          runtimeZip.file(file, `runtime:${file}`);
        }
      }
      const serverBytes = await serverZip.generateAsync({ type: "nodebuffer" });
      const runtimeBytes = await runtimeZip.generateAsync({ type: "nodebuffer" });
      const asset: LlamaServerAsset = {
        ...source,
        sha256: digest(serverBytes),
        dependencies: [
          {
            ...runtime,
            sha256: outcome === "corrupt-runtime" ? "0".repeat(64) : digest(runtimeBytes),
          },
          ...(outcome === "no-device" ? [vcRuntime] : []),
        ],
      };
      const release = vi.fn();
      mocks.fetchWithSsrFGuard.mockImplementation(async ({ url }: { url: string }) => {
        const payload = url.endsWith(runtime.name) ? runtimeBytes : serverBytes;
        return { response: new Response(new Uint8Array(payload)), release };
      });
      const validatedFiles: string[][] = [];
      const commandCalls: Array<[string[], number | undefined]> = [];
      mockCommand(async (command, args, options) => {
        commandCalls.push([args, options.timeout]);
        validatedFiles.push(await fs.readdir(path.dirname(command)));
        return args[0] === "--version"
          ? pinnedVersion
          : outcome === "no-device"
            ? "Available devices:\n  (none)"
            : "Available devices:\n  CUDA0: Test GPU (12288 MiB, 11264 MiB free)";
      });
      const result = ensureLlamaServerInstalled({ asset });
      const { command, installDir } = resolveManagedLlamaServerPaths(asset);
      if (outcome === "ready") {
        await expect(result).resolves.toMatchObject({ command });
        for (const file of runtime.files) {
          await expectFile(path.join(installDir, file), `runtime:${file}`);
        }
        expect(validatedFiles.length).toBeGreaterThan(0);
        expect(
          validatedFiles.every((files) => runtime.files.every((file) => files.includes(file))),
        ).toBe(true);
      } else {
        const expected = {
          "corrupt-runtime": /SHA-256 mismatch/u,
          "missing-runtime": /regular file cudart64_12\.dll/u,
          "no-device": /could not initialize an NVIDIA CUDA device/u,
        }[outcome];
        await expect(result).rejects.toThrow(expected);
        await expectMissing(command);
        if (outcome === "no-device") {
          expect(expandCalls()).toHaveLength(0);
          expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalledWith(
            expect.objectContaining({ url: vcRuntime.url }),
          );
        }
      }
      expect(commandCalls).toEqual(
        outcome === "ready" || outcome === "no-device"
          ? [
              [["--version"], 120_000],
              [["--list-devices"], 15_000],
            ]
          : [],
      );
      await expectPublished(root);
      expect(
        mocks.fetchWithSsrFGuard.mock.calls.every(([request]) => !request.url.includes("win-cpu")),
      ).toBe(true);
    },
  );
});

describe("macOS runtime floor", () => {
  it.each([
    ["12.7.6", "none"],
    ["12.7.6", "valid"],
    ["12.7.6", "crashes"],
    [Object.assign(new Error("sw_vers unavailable"), { cmd: "sw_vers" }), "crashes"],
    ["13.3", "crashes"],
  ] as const)(
    "preserves the runtime-floor/launch distinction on macOS %s with %s installation",
    async (productVersion, installed) => {
      await createRoot("llama-server-macos-");
      const asset = selectLlamaServerAsset("darwin", "x64", { kind: "cpu" });
      const { command } = resolveManagedLlamaServerPaths(asset);
      if (installed !== "none") {
        await fs.mkdir(path.dirname(command), { recursive: true });
        await fs.writeFile(command, "");
      }
      mockCommand((file) => {
        if (file !== "/usr/bin/sw_vers") {
          if (installed === "crashes") {
            throw Object.assign(new Error("dyld: Symbol not found: _cblas_sgemm$NEWLAPACK$ILP64"), {
              cmd: "llama-server --version",
            });
          }
          return pinnedVersion;
        } else if (typeof productVersion !== "string") {
          throw productVersion;
        } else {
          return `${productVersion}\n`;
        }
      });
      const install = ensureLlamaServerInstalled({ asset });
      if (installed === "valid") {
        await expect(install).resolves.toMatchObject({ command });
      } else if (productVersion === "12.7.6") {
        await expect(install).rejects.toBeInstanceOf(UnsupportedLlamaServerHostError);
        if (installed === "none") {
          await expect(install).rejects.toThrow("requires macOS 13.3+; this Mac runs macOS 12.7.6");
          await expect(install).rejects.toThrow(
            "/plugins/llama-cpp#use-your-own-llama-server-build",
          );
        } else {
          await expect(install).rejects.toMatchObject({
            message: expect.stringContaining("requires macOS 13.3+"),
            cause: expect.objectContaining({ message: expect.stringContaining("dyld") }),
          });
        }
      } else {
        await expect(install).rejects.not.toBeInstanceOf(UnsupportedLlamaServerHostError);
        await expect(install).rejects.toThrow("dyld");
      }
      expect(mocks.execFile.mock.calls.map(([file]) => file)).toEqual(
        installed === "none"
          ? ["/usr/bin/sw_vers"]
          : installed === "valid"
            ? [command]
            : [command, "/usr/bin/sw_vers"],
      );
      expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
    },
  );
});

it("keeps the Vulkan runtime separate and requires an actual device on reuse", async () => {
  const root = await createRoot("llama-vulkan-", true);
  const cpu = selectLlamaServerAsset("linux", "x64");
  expect(cpu.backend).toBe("cpu");
  const asset = selectLlamaServerAsset("linux", "x64", { kind: "vulkan" });
  expect(asset.name).toBe(`llama-${LLAMA_SERVER_RELEASE}-bin-ubuntu-vulkan-x64.tar.gz`);
  const { command, installDir } = resolveManagedLlamaServerPaths(asset);
  expect(installDir).toBe(path.join(root, LLAMA_SERVER_RELEASE, "linux-x64-vulkan"));
  expect(command).not.toBe(resolveManagedLlamaServerPaths(cpu).command);
  expect(findManagedLlamaServerAsset(command, "linux", "x64")).toEqual(asset);
  await fs.mkdir(installDir, { recursive: true });
  await fs.writeFile(command, "binary");
  let devices =
    "Available devices:\n  Vulkan0: AMD Radeon 780M Graphics (RADV PHOENIX) (32214 MiB, 32122 MiB free)";
  vi.stubEnv("VK_DRIVER_FILES", "radeon.json");
  vi.stubEnv("GGML_VK_VISIBLE_DEVICES", "0");
  mockCommand((_, args, { env = process.env }) => {
    if (args[0] !== "--list-devices") {
      return pinnedVersion;
    }
    return env.GGML_VK_VISIBLE_DEVICES === "1" ? "Available devices:\n  (none)" : devices;
  });
  const probe = (index: string) =>
    ensureLlamaServerInstalled({
      asset,
      localService: { command, cwd: root, env: { GGML_VK_VISIBLE_DEVICES: index } },
    });
  await expect(probe("1")).rejects.toThrow(/Vulkan device/u);
  vi.stubEnv("GGML_VK_VISIBLE_DEVICES", "1");
  await expect(probe("0")).resolves.toEqual({ command });
  expect(mocks.execFile).toHaveBeenLastCalledWith(
    command,
    ["--list-devices"],
    expect.objectContaining({
      cwd: root,
      env: expect.objectContaining({ VK_DRIVER_FILES: "radeon.json" }),
    }),
    expect.any(Function),
  );
  for (const invalid of [
    "Available devices:\n  (none)",
    "Vulkan0: llvmpipe (LLVM 22.1.2) (16384 MiB, 16384 MiB free)",
    `${devices}\n  Vulkan1: Intel Arc A770 (16384 MiB, 16000 MiB free)`,
    `${devices}\n  Vulkan1: AMD Radeon RX 7900 (24576 MiB, 24000 MiB free)`,
  ]) {
    devices = invalid;
    await expect(probe("0")).rejects.toThrow(/Vulkan device/u);
  }
  expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
});

describe("CUDA runtime selection", () => {
  it("selects the pinned Linux runtime only for the speed-up with its required driver", () => {
    const device = { driverVersion: "570.26", computeCapability: 8.9 };
    expect(() =>
      selectLlamaServerAsset("linux", "x64", { kind: "cuda", devices: [device] }),
    ).toThrow(/Setup can't use your NVIDIA graphics card/u);
    expect(
      selectLlamaServerAsset("linux", "x64", { kind: "cuda", devices: [device], speedUp: true })
        .name,
    ).toContain("ubuntu-cuda-12.8-x64");
    expect(() =>
      selectLlamaServerAsset("linux", "x64", {
        kind: "cuda",
        devices: [{ ...device, driverVersion: "570.25" }],
        speedUp: true,
      }),
    ).toThrow(/driver 570\.26/u);
  });

  it("checks the upstream driver and device contract", () => {
    expect(() =>
      selectLlamaServerAsset("win32", "x64", {
        kind: "cuda",
        devices: [{ driverVersion: "551.77", computeCapability: 8.6 }],
      }),
    ).toThrow(/driver 551\.78/u);
    expect(() =>
      selectLlamaServerAsset("win32", "x64", {
        kind: "cuda",
        devices: [{ driverVersion: "580.65", computeCapability: 3.5 }],
      }),
    ).toThrow(/graphics card is too old.*set up your own llama\.cpp server/u);
  });

  it("does not silently replace unavailable CUDA on Windows arm64 with CPU", () => {
    expect(() =>
      selectLlamaServerAsset("win32", "arm64", {
        kind: "cuda",
        devices: [{ driverVersion: "580.1" }],
      }),
    ).toThrow(/can't use your NVIDIA graphics card/u);
  });
});
