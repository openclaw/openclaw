import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireSqliteStagingToken } from "../infra/sqlite-staging-token.js";
import { retainPluginSourceCaptureInstance } from "../plugins/plugin-source-capture-directory.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  bindInstalledCaptureImage,
  initialCaptureToolFacts,
  observeExecCaptureHolder,
  prepareOwnedCaptureAssembly,
  waitForCaptureChild,
} from "./agent-exec-capture-holder-qualification.js";
import {
  markExecCaptureHolder,
  observeExecCleanup,
  witnessExecCaptureRoot,
} from "./agent-exec-cleanup-qualification.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const born = "133014551234567890";

it("binds the installed file across case spellings only if both denote the same object", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-image-"));
  const installed = path.join(root, "reader.exe");
  const selected = path.join(root, "reader.EXE");
  await fs.writeFile(installed, "fixture", { flag: "wx" });
  const original = initialCaptureToolFacts();
  await expect(
    bindInstalledCaptureImage(installed, installed, original, () => {}),
  ).resolves.toMatchObject({
    executable: await fs.realpath(installed),
  });
  expect(original).toMatchObject({
    regular: true,
    singleLink: true,
    volume: true,
    fileId: true,
    spelling: "exact",
    installedIdentity: true,
  });

  let separate = true;
  try {
    await fs.writeFile(selected, "distinct", { flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
    separate = false;
  }
  const spelling = initialCaptureToolFacts();
  const bound = bindInstalledCaptureImage(selected, installed, spelling, () => {});
  if (separate) {
    await expect(bound).rejects.toThrow();
    expect(spelling.installedIdentity).toBe(false);
  } else {
    await expect(bound).resolves.toMatchObject({ executable: await fs.realpath(installed) });
    expect(spelling.installedIdentity).toBe(true);
  }
  await fs.link(installed, path.join(root, "another-link"));
  const linked = initialCaptureToolFacts();
  await expect(bindInstalledCaptureImage(installed, installed, linked, () => {})).rejects.toThrow();
  expect(linked).toMatchObject({ regular: true, singleLink: false, installedIdentity: true });
});

it("waits for a failed compiler to close and retains its file if closure stays unconfirmed", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-settlement-"));
  const written = createDeferredCore<string>();
  const closed = createDeferredCore();
  const failed = new Error("compiler exited");
  const preparation = prepareOwnedCaptureAssembly(
    root,
    async (target) => {
      await fs.writeFile(target, "partial", { flag: "wx" });
      written.resolve(target);
      await waitForCaptureChild(Promise.reject(failed), closed.promise, Date.now() + 5_000);
    },
    () => {},
  );
  const target = await written.promise;
  expect(await fs.readFile(target, "utf8")).toBe("partial");
  closed.resolve();
  await expect(preparation).rejects.toBe(failed);
  expect(await fs.readdir(root)).toEqual([]);

  const unsettled = createDeferredCore();
  const retained = createDeferredCore<string>();
  const stages: string[] = [];
  await expect(
    prepareOwnedCaptureAssembly(
      root,
      async (file) => {
        retained.resolve(file);
        await fs.writeFile(file, "pending", { flag: "wx" });
        await waitForCaptureChild(Promise.resolve(), unsettled.promise, Date.now() + 10);
      },
      (stage) => stages.push(stage),
    ),
  ).rejects.toThrow();
  unsettled.resolve();
  expect(stages).toContain("compile-cleanup");
  expect(await fs.readFile(await retained.promise, "utf8")).toBe("pending");
});

it("retains only the emitted bytes after the preparation child exits and its directory is removed", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-prepare-"));
  const bytes = Buffer.from("case-owned output");
  let compiledFile: string | undefined;
  const prepared = await prepareOwnedCaptureAssembly(
    root,
    async (target) => {
      compiledFile = target;
      await promisify(execFile)(
        process.execPath,
        [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1], Buffer.from(process.argv[2],'base64'),{flag:'wx'})",
          target,
          bytes.toString("base64"),
        ],
        { timeout: 5_000 },
      );
    },
    () => {},
  );
  expect(prepared).toEqual({
    assembly: bytes.toString("base64"),
    digest: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(compiledFile).toBeDefined();
  expect(await fs.readdir(root)).toEqual([]);
});

it("refuses an oversized compiler output and never unlinks an unrelated linked artifact", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-output-"));
  await expect(
    prepareOwnedCaptureAssembly(
      root,
      (target) => fs.writeFile(target, Buffer.alloc(65_537)),
      () => {},
    ),
  ).rejects.toThrow();
  expect(await fs.readdir(root)).toEqual([]);
  const outside = path.join(root, "untouched");
  await fs.writeFile(outside, "sentinel");
  const compileError = new Error("case compiler failed");
  const stages: string[] = [];
  await expect(
    prepareOwnedCaptureAssembly(
      root,
      async (target) => {
        await fs.link(outside, target);
        throw compileError;
      },
      (stage) => stages.push(stage),
    ),
  ).rejects.toMatchObject({ errors: [compileError, expect.any(Error)] });
  expect(stages).toEqual(["compile-cleanup"]);
  expect(await fs.readFile(outside, "utf8")).toBe("sentinel");
  expect((await fs.lstat(outside)).nlink).toBe(2);
});

it("binds one busy leaf to the still-live capture and separates a reused process ID", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-holder-"));
  const token = retainPluginSourceCaptureInstance(root, "state");
  const generation = path.dirname(path.dirname(token.createDirectory()));
  const file = path.join(generation, "owner.sqlite");
  const calls: object[] = [];
  const observer = observeExecCaptureHolder(await witnessExecCaptureRoot(root), async (input) => {
    calls.push(input);
    const owner = { pid: process.pid, born };
    return { known: [owner], holders: [owner, { ...owner, born: "133014551234567891" }] };
  });
  try {
    expect(() => acquireSqliteStagingToken(generation, "reclaim")).toThrow();
    const result = await observer.inspect(file, Date.now() + 10_000);
    expect(calls).toContainEqual({
      mode: "leaf-holder",
      pids: [process.pid],
      files: [file, file + "-journal"],
      leaf: "database",
    });
    expect(result).toMatchObject({
      status: "leaf-listed",
      stage: "complete",
      reason: "none",
      peer: "present",
      leaf: "database",
      worker: 1,
      broker: 0,
      unknown: 1,
      localReferences: 1,
    });
    const nonce = "0123456789ab";
    vi.stubEnv("OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT", nonce);
    const sink = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    markExecCaptureHolder(result);
    const raw = sink.mock.calls.map(([text]) => String(text)).join("");
    const received = observeExecCleanup(nonce);
    for (const char of raw) {
      received.consume(char);
    }
    expect(received.receipt().captureHolder).toEqual(result);
    expect(raw).not.toContain(generation);
    expect(raw).not.toContain(born);
  } finally {
    observer.close();
    await token.releaseAsync();
  }
  await expect(fs.stat(generation)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a changed file identity, a missing pair, an outside path and an expired observation", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-witness-"));
  const dir = path.join(root, "tmp", "plugin-captures", "12345678-1234-1234-1234-123456789abc");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "owner.sqlite");
  const journal = file + "-journal";
  await fs.writeFile(file, "");
  await fs.writeFile(journal, "");
  const read = vi.fn(async (input: object) => {
    if ("files" in input) {
      await fs.rename(journal, journal + ".original");
      await fs.writeFile(journal, "");
    }
    return { known: [{ pid: process.pid, born }], holders: [{ pid: process.pid, born }] };
  });
  const witness = observeExecCaptureHolder(await witnessExecCaptureRoot(root), read);
  try {
    expect(await witness.inspect(file, Date.now() + 10_000)).toMatchObject({
      status: "unverified",
      stage: "after-peer",
      reason: "changed",
    });
    expect(read).toHaveBeenCalledOnce();
    read.mockClear();
    expect((await witness.inspect(file, Date.now() - 1)).status).toBe("unavailable");
    await fs.unlink(journal);
    expect(await witness.inspect(file, Date.now() + 10_000)).toMatchObject({
      status: "unverified",
      stage: "before-peer",
      reason: "missing",
    });
    expect(
      (await witness.inspect(path.join(root, "outside.sqlite"), Date.now() + 10_000)).status,
    ).toBe("unverified");
    expect(read).not.toHaveBeenCalled();
  } finally {
    witness.close();
  }
});

it("registers a surviving leaf only when its allocator witnessed the pair before removal", async () => {
  const root = await fs.realpath(dirs.make("exec-owned-token-"));
  const native = vi.fn(async () => {
    const worker = { pid: process.pid, born };
    return { known: [worker], holders: [worker] };
  });
  const observer = observeExecCaptureHolder(await witnessExecCaptureRoot(root), native);
  const token = retainPluginSourceCaptureInstance(root, "state");
  try {
    const generation = path.dirname(path.dirname(token.createDirectory()));
    const db = path.join(generation, "owner.sqlite");
    expect(await observer.waitForAllocationForTest(generation)).toBe(true);
    observer.beforeRemoval();
    const actual = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation((...args) =>
      args[0] === db + "-journal"
        ? Promise.reject(Object.assign(new Error("removed"), { code: "ENOENT" }))
        : actual(...args),
    );
    const observed = await observer.inspect(db, Date.now() + 10_000);
    expect(observed).toMatchObject({
      status: "leaf-listed",
      stage: "complete",
      peer: "removed",
      worker: 1,
      localReferences: 1,
    });
    expect(native).toHaveBeenCalledOnce();
  } finally {
    observer.close();
    vi.restoreAllMocks();
    await token.releaseAsync();
  }
});

it("bounds a stalled listing and refuses a replaced invocation even with the same file names", async () => {
  const parent = await fs.realpath(dirs.make("exec-holder-timeout-"));
  const root = path.join(parent, "invocation");
  const dir = path.join(root, "tmp", "plugin-captures", "12345678-1234-1234-1234-123456789abc");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "owner.sqlite");
  await fs.writeFile(file, "");
  await fs.writeFile(file + "-journal", "");
  const original = await witnessExecCaptureRoot(root);
  const stalled = vi.fn(
    (_input: object, _deadline: number, mark: (stage: "rm-register") => void) => {
      mark("rm-register");
      return new Promise<unknown>(() => {});
    },
  );
  const witness = observeExecCaptureHolder(original, stalled);
  try {
    // The witness reserves its final second for normal worker/supervisor settlement.
    expect(await witness.inspect(file, Date.now() + 1_300)).toMatchObject({
      status: "unavailable",
      stage: "rm-register",
      reason: "deadline",
      peer: "present",
    });
    expect(stalled).toHaveBeenCalledOnce();
    await fs.rename(root, path.join(parent, "prior"));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, "");
    await fs.writeFile(file + "-journal", "");
    expect((await witness.inspect(file, Date.now() + 10_000)).status).toBe("unverified");
    expect(stalled).toHaveBeenCalledOnce();
  } finally {
    witness.close();
  }
});
