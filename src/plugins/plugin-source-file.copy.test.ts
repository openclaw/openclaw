import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as fsSafe from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "./plugin-generation-metrics.js";
import { createPluginGenerationReceipt } from "./plugin-generation-receipt.js";
import { copyPluginSourceFile, pluginSourceStatIdentity } from "./plugin-source-file.js";

vi.mock("@openclaw/fs-safe/advanced", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/advanced")>()),
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function fixture(bytes = Buffer.from("captured")) {
  const root = fs.realpathSync(dirs.make("plugin-small-copy-"));
  const source = path.join(root, "input.js");
  fs.mkdirSync(path.join(root, "capture"));
  fs.writeFileSync(source, bytes, { mode: 0o755 });
  const target = path.join(root, "capture", "input.js");
  const copy = () => copyPluginSourceFile(source, root, target, { hashCopiedContent: true });
  return { root, source, target, bytes, copy };
}

it("copies small files through owned descriptors with the same bytes, identity and mode", () => {
  const { source, target, bytes, copy } = fixture();
  const admitted = fs.statSync(source, { bigint: true });
  const copied = copy();
  expect(copied).toEqual({
    contentHash: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    sourceIdentity: pluginSourceStatIdentity(admitted),
    capturedIdentity: pluginSourceStatIdentity(fs.lstatSync(target, { bigint: true })),
  });
  expect(fs.statSync(target).ino).not.toBe(fs.statSync(source).ino);
  expect(fs.statSync(source, { bigint: true }).mtimeNs).toBe(admitted.mtimeNs);
  if (process.platform === "linux") {
    const stat = fs.statSync(target, { bigint: true });
    expect(stat.mtimeNs).toBeLessThan(stat.ctimeNs);
  }
  if (process.platform !== "win32") {
    expect(fs.statSync(target).mode & 0o777).toBe(0o700);
  }
  fs.writeFileSync(source, "edited");
  expect(fs.readFileSync(target)).toEqual(bytes);
});

it.runIf(process.platform === "linux")(
  "withholds the receipt shortcut when the filesystem cannot distinguish same-tick writes",
  () => {
    const { target, copy } = fixture();
    const read = fs.fstatSync;
    // Model a filesystem where write and chmod land in the same clock tick.
    vi.spyOn(fs, "fstatSync").mockImplementation((fd, options) => {
      const stat = read(fd, options);
      if ("mtimeNs" in stat) {
        stat.mtimeNs = stat.ctimeNs;
      }
      return stat;
    });
    const timestamps = vi.spyOn(fs, "futimesSync").mockImplementation(() => {
      throw Object.assign(new Error("timestamps unavailable"), { code: "EPERM" });
    });
    const content = copy()!;
    expect(content.contentHash).toBe(createHash("sha256").update("captured").digest("hex"));
    expect(fs.readFileSync(target, "utf8")).toBe("captured");
    expect(timestamps).toHaveBeenCalledOnce();
    expect(content.capturedIdentity).toBeUndefined();
  },
);

it.each(["capture", "receipt"])(
  "closes native batch descriptors without Node warnings during %s",
  (operation) => {
    const { root, source, target, bytes } = fixture();
    const createBatch = fsSafe.createRootFileOpenBatchSync;
    const close = fs.closeSync;
    const nativeDescriptors = new Set<number>();
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
      if (nativeDescriptors.has(fd)) {
        process.emitWarning(`File descriptor ${fd} closed but not opened in unmanaged mode`);
      }
      close(fd);
    });
    vi.spyOn(fsSafe, "createRootFileOpenBatchSync").mockImplementation(() => {
      const batch = createBatch();
      return {
        ...batch,
        openFile(params) {
          const opened = batch.openFile(params);
          if (!opened.ok) {
            return opened;
          }
          nativeDescriptors.add(opened.fd);
          return {
            ...opened,
            close: () => {
              nativeDescriptors.delete(opened.fd);
              close(opened.fd);
            },
          };
        },
      };
    });
    if (operation === "capture") {
      using batch = fsSafe.createRootFileOpenBatchSync();
      copyPluginSourceFile(source, root, target, { openFile: batch.openFile.bind(batch) });
      expect(fs.readFileSync(target)).toEqual(bytes);
    } else {
      const receipt = createPluginGenerationReceipt();
      receipt.file({
        target: source,
        boundary: root,
        sizeBytes: bytes.length,
        native: true,
        onContent() {},
      });
      expect(receipt.finish().sourceDigest).toBe(
        createHash("sha256").update(String(bytes.length)).update("\0").update(bytes).digest("hex"),
      );
    }
    expect(warnings).not.toHaveBeenCalled();
    expect(nativeDescriptors.size).toBe(0);
  },
);

// Windows timestamp and path canonicalization may miss the identity shortcut; that only falls
// back to the full read, which the tamper assertions below cover on every platform elsewhere.
it.runIf(process.platform !== "win32")(
  "admits an unchanged copy by identity and rereads a copy changed after hashing",
  () => {
    const { root, target, copy } = fixture();
    const content = copy()!;
    const record = (receipt: ReturnType<typeof createPluginGenerationReceipt>) =>
      receipt.file({
        target,
        boundary: root,
        sizeBytes: content.sizeBytes,
        native: false,
        onContent() {},
        prepared: content,
      });
    const first = createPluginGenerationReceipt();
    record(first);
    const prepared = first.finish();
    const metrics = createPluginGenerationMetrics();
    const unchanged = createPluginGenerationReceipt(prepared);
    record(unchanged);
    expect(withPluginGenerationMetrics(metrics, () => unchanged.finish())).toEqual(prepared);
    expect(metrics.receiptFileReads).toBe(0);
    fs.writeFileSync(target, "tampered");
    const changed = createPluginGenerationReceipt(prepared);
    record(changed);
    expect(() => changed.finish()).toThrow("Plugin source changed while preparing its reload");
  },
);

it.runIf(process.platform !== "win32")(
  "rereads through the root-aware open when a parent directory is swapped for a link",
  () => {
    const root = fs.realpathSync(dirs.make("plugin-receipt-parent-"));
    const boundary = path.join(root, "capture");
    const source = path.join(root, "input.js");
    const target = path.join(boundary, "sub", "input.js");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(source, "captured");
    const content = copyPluginSourceFile(source, root, target, { hashCopiedContent: true })!;
    const record = (receipt: ReturnType<typeof createPluginGenerationReceipt>) =>
      receipt.file({
        target,
        boundary,
        sizeBytes: content.sizeBytes,
        native: false,
        onContent() {},
        prepared: content,
      });
    const first = createPluginGenerationReceipt();
    record(first);
    const prepared = first.finish();
    // The leaf keeps its identity; only its parent now leaves the boundary.
    fs.renameSync(path.join(boundary, "sub"), path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), path.join(boundary, "sub"));
    const swapped = createPluginGenerationReceipt(prepared);
    record(swapped);
    expect(() => swapped.finish()).toThrow();
  },
);

it.runIf(process.platform !== "win32")(
  "revalidates parent directories after the receipt yields between batches",
  () => {
    const root = fs.realpathSync(dirs.make("plugin-receipt-yield-"));
    const boundary = path.join(root, "capture");
    const directory = path.join(boundary, "sub");
    fs.mkdirSync(directory, { recursive: true });
    // More files than one 32-event receipt batch, so finishing must yield in between.
    const copies = Array.from({ length: 40 }, (_, index) => {
      const source = path.join(root, `input-${index}.js`);
      const target = path.join(directory, `input-${index}.js`);
      fs.writeFileSync(source, `export const value = ${index};`);
      return {
        target,
        content: copyPluginSourceFile(source, root, target, { hashCopiedContent: true })!,
      };
    });
    const record = (receipt: ReturnType<typeof createPluginGenerationReceipt>) => {
      for (const { target, content } of copies) {
        receipt.file({
          target,
          boundary,
          sizeBytes: content.sizeBytes,
          native: false,
          onContent() {},
          prepared: content,
        });
      }
    };
    const first = createPluginGenerationReceipt();
    record(first);
    const prepared = first.finish();
    const swapped = createPluginGenerationReceipt(prepared);
    record(swapped);
    const steps = swapped.finishSteps();
    expect(steps.next().done).toBe(false);
    // After the first batch, the checked directory leaves the boundary behind a link.
    fs.renameSync(directory, path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), directory);
    expect(() => {
      while (!steps.next().done) {}
    }).toThrow();
  },
);

it("refuses source growth during the bounded transfer", () => {
  const { source, copy } = fixture();
  const write = fs.writeSync;
  let changed = false;
  vi.spyOn(fs, "writeSync").mockImplementation((...args) => {
    if (!changed) {
      changed = true;
      fs.appendFileSync(source, "more");
    }
    return Reflect.apply(write, fs, args);
  });
  expect(copy).toThrow("Plugin source changed");
});

it.each(["leaf", "parent", "hardlink"])("refuses substituted destination %s", (change) => {
  const { target: destination, copy } = fixture();
  const transfer = fsSafe.copyFileDescriptorSync;
  vi.spyOn(fsSafe, "copyFileDescriptorSync").mockImplementation((source, target, options) => {
    if (change === "hardlink") {
      fs.linkSync(destination, `${destination}.alias`);
    } else {
      const replaced = change === "parent" ? path.dirname(destination) : destination;
      fs.renameSync(replaced, `${replaced}.original`);
      if (change === "parent") {
        fs.mkdirSync(replaced);
      }
      fs.writeFileSync(destination, "foreign");
    }
    return transfer(source, target, options);
  });
  expect(copy).toThrow();
  if (change !== "hardlink") {
    expect(fs.readFileSync(destination, "utf8")).toBe("foreign");
  }
});

it("preserves disk-full diagnostics and does not retry descriptor transfer", () => {
  const { copy } = fixture();
  const cause = Object.assign(new Error("capture filesystem is full"), { code: "ENOSPC" });
  const failure = new FsSafeError("helper-failed", "descriptor copy failed", { cause });
  const transfer = vi.spyOn(fsSafe, "copyFileDescriptorSync").mockImplementation(() => {
    throw failure;
  });
  expect(copy).toThrow("capture filesystem is full");
  expect(transfer).toHaveBeenCalledOnce();
  expect(copy).toThrow(expect.objectContaining({ code: "already-exists" }));
  expect(transfer).toHaveBeenCalledOnce();
});

it("admits Windows copies through the native spelling of an aliased root", () => {
  const { root, source, target } = fixture(Buffer.alloc(128 * 1024, 1));
  const alias = `${root}-alias`;
  fs.symlinkSync(root, alias, "dir");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const copyFile = vi.fn<typeof fsSafe.copyRootFileSync>(() => {
    throw new FsSafeError("path-mismatch", "fixture stop");
  });

  expect(() =>
    copyPluginSourceFile(path.join(alias, "input.js"), alias, target, { copyFile }),
  ).toThrow("fixture stop");
  expect(copyFile.mock.calls[0]?.[0].source).toEqual({
    rootPath: root,
    absolutePath: source,
  });
  fs.unlinkSync(alias);
});
