import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as fsSafeAdvanced from "@openclaw/fs-safe/advanced";
import { probeTreeClone, readCloneFileMetadata } from "@openclaw/fs-safe/copy";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterEach, expect, it, vi } from "vitest";
import { captureThrown } from "../../test/helpers/capture-thrown.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  captureRetainedNativeWorkerSource,
  closeDefaultRetainedNativeWorkerSource,
} from "../infra/worker-native-lifecycle.js";
import { capturePluginGenerationArtifact } from "./plugin-generation-artifact.js";
import { expectBytes, observeFileIo, readText } from "./plugin-generation-capture.test-support.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { preparePluginGenerationArtifact } from "./plugin-generation-worker.js";
import { withPluginSourceCaptureDirectory } from "./plugin-package-metadata-capture.js";

vi.mock("@openclaw/fs-safe/advanced", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/advanced")>()),
}));

const temp = useAutoCleanupTempDirTracker(afterEach);
const reloadError = "Plugin source changed while preparing its reload";
const artifacts: ReturnType<typeof capturePluginGenerationArtifact>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const artifact of artifacts.splice(0)) {
    artifact.dispose();
  }
  await closeDefaultRetainedNativeWorkerSource();
});

function fixture(bytes: Buffer, basename = "fixture.bin") {
  const root = fs.realpathSync(temp.make("plugin-streaming-capture-"));
  const source = path.join(root, "source");
  const captures = path.join(root, "captures");
  fs.mkdirSync(source);
  fs.mkdirSync(captures);
  const filename = path.join(source, basename);
  fs.writeFileSync(filename, bytes, { mode: 0o755 });
  return {
    bytes,
    filename,
    directory: source,
    capture(entry?: string) {
      const artifact = withPluginSourceCaptureDirectory(captures, () =>
        capturePluginGenerationArtifact(source, entry, (run) => run()),
      );
      artifacts.push(artifact);
      return artifact;
    },
  };
}

type CopyFile = typeof fsSafeAdvanced.copyRootFileSync;
function interceptCopies(
  filename: string,
  intercept: (options: Parameters<CopyFile>[0], copyFile: CopyFile) => ReturnType<CopyFile>,
) {
  const createBatch = fsSafeAdvanced.createRootFileCopyBatchSync;
  const copies = vi.fn(intercept);
  vi.spyOn(fsSafeAdvanced, "createRootFileCopyBatchSync").mockImplementation(() => {
    const batch = createBatch();
    const copyFile = batch.copyFile.bind(batch);
    return {
      ...batch,
      copyFile: (options) =>
        options.source.absolutePath === filename ? copies(options, copyFile) : copyFile(options),
    };
  });
  return copies;
}

function captureFailure(capture: () => unknown) {
  return captureThrown(capture, "Expected capture to fail");
}

it("excludes Finder metadata from package captures and their source digest", () => {
  const source = fixture(Buffer.from("initial"), "fixture.dat");
  const metadata = path.join(source.directory, ".DS_Store");
  fs.writeFileSync(metadata, "initial Finder metadata");
  const first = source.capture();

  fs.writeFileSync(metadata, "rewritten Finder metadata");
  const second = source.capture();

  expect(fs.existsSync(path.join(path.dirname(second.resolve(source.filename)), ".DS_Store"))).toBe(
    false,
  );
  expect(second.sourceDigest).toBe(first.sourceDigest);
  expectBytes(second.resolve(source.filename), source.bytes);
});

it("rejects changed private worker bytes during host receipt verification and retires the directory", async () => {
  const source = fixture(Buffer.from("initial"), "handoff.dat");
  const createBatch = fsSafeAdvanced.createRootFileOpenBatchSync;
  let changed: string | undefined;
  vi.spyOn(fsSafeAdvanced, "createRootFileOpenBatchSync").mockImplementation(() => {
    const batch = createBatch();
    return {
      ...batch,
      openFile(params) {
        if (
          !changed &&
          path.basename(params.absolutePath) === "handoff.dat" &&
          params.absolutePath !== source.filename
        ) {
          changed = params.rootPath;
          fs.writeFileSync(params.absolutePath, "changed");
        }
        return batch.openFile(params);
      },
    };
  });
  // The rewrite lands at whichever main-thread check reaches the handoff copy first: the
  // identity check (lstat) on a verified copy, or the root-aware open on the full-read path.
  const lstat = fs.lstatSync;
  vi.spyOn(fs, "lstatSync").mockImplementation(((filename: fs.PathLike, options?: never) => {
    const target = String(filename);
    if (!changed && path.basename(target) === "handoff.dat" && target !== source.filename) {
      changed = path.dirname(target);
      fs.writeFileSync(target, "changed");
    }
    return lstat(filename, options);
  }) as typeof fs.lstatSync);
  await expect(
    preparePluginGenerationArtifact({ rootDir: source.directory, source: source.filename }).then(
      async ({ artifact }) => artifact.disposeAsync(),
    ),
  ).rejects.toThrow(/hash mismatch for .*handoff\.dat during receipt verification/);
  expect(changed).toBeDefined();
  expect(fs.existsSync(changed!)).toBe(false);
  expectBytes(source.filename, source.bytes);
});

it.each(["changed bytes", "escaping link"])(
  "rejects tampered retained source: %s",
  async (change) => {
    const bytes = Buffer.from("initial");
    const source = fixture(bytes, "fixture.dat");
    const outside = path.join(temp.make("plugin-custody-outside-"), "fixture.dat");
    fs.writeFileSync(outside, bytes);
    const nativeSource = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
    const create = nativeSource.create.bind(nativeSource);
    vi.spyOn(nativeSource, "create").mockImplementation((filename, options = {}, ...rest) =>
      create(
        new URL("./doctor-capture-probe.test-support.ts", import.meta.url),
        {
          ...options,
          workerData: {
            ...options.workerData,
            doctorCaptureWorkerUrl: String(filename),
            doctorCopyTamper: { mode: change, basename: "fixture.dat", outside },
          },
        },
        ...rest,
      ),
    );
    await withPluginGenerationSourceCustody(async () => {
      const capture = preparePluginGenerationArtifact({
        rootDir: source.directory,
        source: source.filename,
      });
      await expect(
        capture.then(async ({ artifact }) => {
          await artifact.disposeAsync();
          throw new Error("Expected capture to reject the tampered source");
        }),
      ).rejects.toThrow(change === "escaping link" ? "Cannot capture plugin source" : reloadError);
    });
    expect(nativeSource.hasActiveWorkers).toBe(false);
    expectBytes(source.filename, bytes);
  },
);

it.skipIf(process.platform !== "darwin")(
  "clones files and aliases independently on APFS",
  async ({ skip }) => {
    const bytes = Buffer.alloc(128 * 1024 + 1, "Z");
    const source = fixture(bytes, "fixture.dat");
    if (probeTreeClone(source.directory) !== "apfs") {
      skip();
      return;
    }
    const alias = path.join(source.directory, "alias.dat");
    fs.symlinkSync("fixture.dat", alias);
    const artifact = source.capture();
    const captured = [artifact.resolve(alias), artifact.resolve(source.filename)];
    const [original, ...copies] = await readCloneFileMetadata([source.filename, ...captured]);
    expect(original?.cloneId).toBeGreaterThan(0n);
    for (const copy of copies) {
      expect(copy).toMatchObject({ dev: original?.dev, cloneId: original?.cloneId });
      expect(copy?.ino).not.toBe(original?.ino);
    }
    expect(copies[0]?.ino).not.toBe(copies[1]?.ino);
    fs.writeFileSync(captured[0]!, "changed capture");
    expectBytes(source.filename, bytes);
    expectBytes(captured[1]!, bytes);
  },
);

it("streams native bytes into a stable snapshot", () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024, "Z");
  const source = fixture(bytes);
  const observer = observeFileIo(source.filename, false);
  const { value: artifact, io } = observer.measure(() => source.capture());
  observer.restore();
  const { wholeFileReads, largestBuffer } = io;
  const streamedBytes = io.originalBytes + io.capturedBytes;

  expect(wholeFileReads).toBe(0);
  expect(largestBuffer).toBeLessThanOrEqual(1024 * 1024);
  const passes = process.platform === "linux" || process.platform === "darwin" ? 1 : 2;
  expect(streamedBytes).toBeLessThanOrEqual(bytes.length * passes);
  expect(artifact.sourceDigest).toBe(
    "390ebb32ae31f0b3ece04de41d05633762bff6932973d5d02ae284bf78e23d30",
  );
  const captured = artifact.resolve(source.filename);
  expectBytes(captured, bytes);
  if (process.platform !== "win32") {
    expect(fs.statSync(captured).mode & 0o777).toBe(0o700);
  }
  fs.writeFileSync(source.filename, "replaced");
  expectBytes(captured, bytes);
  fs.unlinkSync(source.filename);
  expectBytes(artifact.resolve(source.filename), bytes);
});

it.each(["cold", "warm", "lazy"] as const)(
  "rejects replaced destinations before %s admission",
  (phase) => {
    const source = fixture(Buffer.from("captured"), "fixture.js");
    fs.writeFileSync(path.join(source.directory, "native.bin"), "native");
    const entry = path.join(source.directory, "entry.js");
    fs.writeFileSync(entry, "export const ready = true;");
    if (phase === "warm") {
      source.capture();
    }
    const lazy = phase === "lazy" ? source.capture(entry) : undefined;
    const createFileSync = fsSafeAdvanced.createFileSync;
    let replaced = false;
    const replaceAfterClose = (copied: fsSafeAdvanced.OwnedFileDescriptorSync, target: string) => {
      const close = () => {
        copied.close();
        if (!replaced) {
          replaced = true;
          fs.renameSync(target, `${target}.original`);
          fs.writeFileSync(target, "replaced");
        }
      };
      return { ...copied, close, [Symbol.dispose]: close };
    };
    interceptCopies(source.filename, (options, copyRootFileSync) => {
      const copied = copyRootFileSync(options);
      return { ...copied, ...replaceAfterClose(copied, copied.path) };
    });
    vi.spyOn(fsSafeAdvanced, "createFileSync").mockImplementation((target, options) => {
      const copied = createFileSync(target, options);
      return path.basename(target) === path.basename(source.filename)
        ? replaceAfterClose(copied, target)
        : copied;
    });

    const capture = () => (lazy ? lazy.captureResolvedModule(source.filename) : source.capture());
    expect(capture).toThrow(reloadError);
    if (lazy) {
      expect(capture).toThrow(reloadError);
      for (const specifier of [pathToFileURL(source.filename).href, "./fixture.js"]) {
        expect(() =>
          lazy.captureModule(lazy.resolve(entry), specifier, ["node", "import"]),
        ).toThrow(reloadError);
      }
      expect(lazy.captureRecoverySource).toThrow(reloadError);
    }
    expect(replaced).toBe(true);
    expect(readText(source.filename)).toBe("captured");
  },
);

it.each(["replacement", "growth"] as const)(
  "rejects pinned-source %s and removes failed captures",
  (change) => {
    const source = fixture(Buffer.alloc(64 * 1024 + 1, "P"), "fixture.js");
    let target: string | undefined;
    let refused: unknown;
    interceptCopies(source.filename, (options, copyRootFileSync) => {
      target = options.destination.absolutePath;
      if (change === "replacement") {
        fs.renameSync(source.filename, `${source.filename}.retained`);
        fs.writeFileSync(source.filename, "replacement");
      } else {
        fs.appendFileSync(source.filename, " growth");
      }
      try {
        return copyRootFileSync(options);
      } catch (error) {
        refused = error;
        throw error;
      }
    });
    const failure = captureFailure(() => source.capture());
    if (change === "replacement") {
      expect(refused).toMatchObject({ code: "path-mismatch" });
      expectBytes(`${source.filename}.retained`, source.bytes);
      expect(readText(source.filename)).toBe("replacement");
    } else {
      expect(failure).toMatchObject({
        message: `${reloadError}: copy of ${source.filename} exceeded the admitted size.`,
        cause: { code: "too-large" },
      });
    }
    expect(target).toBeDefined();
    expect(fs.existsSync(target!)).toBe(false);
  },
);

it.each([
  ["EIO", false],
  ["ENOSPC", true],
] as const)("propagates %s without retry (cleanup failure: %s)", (code, cleanupFails) => {
  const source = fixture(Buffer.alloc(64 * 1024 + 1, "C"), "fixture.js");
  const full = code === "ENOSPC";
  const primary = new FsSafeError("helper-failed", "guarded synchronous file copy failed", {
    cause: Object.assign(new Error(full ? "capture filesystem is full" : "injected copy failure"), {
      code,
    }),
  });
  const failure = cleanupFails
    ? new FsSafeError(primary.code, primary.message, {
        cause: new AggregateError(
          [primary, new Error("capture cleanup failed")],
          "copy and cleanup failed",
        ),
      })
    : primary;
  const copies = interceptCopies(source.filename, () => {
    throw failure;
  });
  if (!full) {
    expect(() => source.capture()).toThrow(failure);
  } else {
    const reported = captureFailure(() => source.capture());
    expect(reported).toMatchObject({
      code: "ENOSPC",
      message: expect.stringContaining("capture filesystem is full"),
      cause: failure,
    });
    if (cleanupFails) {
      expect(reported).toHaveProperty("message", expect.stringContaining("capture cleanup failed"));
    }
  }
  expect(copies).toHaveBeenCalledOnce();
});
