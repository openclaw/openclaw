import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { copyPluginRecoveryFiles } from "./plugin-recovery-source-copy.js";
import { hashPluginSourceFile, pluginSourceStatIdentity } from "./plugin-source-file.js";
import type { PluginCapturedSourceFact } from "./plugin-source-verification.js";

const temp = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
afterEach(() => vi.restoreAllMocks());

it("recreates a directory link outside the plugin as a junction", () => {
  const root = temp.make("plugin-recovery-copy-");
  const host = path.join(root, "host");
  const boundary = path.join(root, "plugin");
  fs.mkdirSync(host);
  fs.mkdirSync(path.join(boundary, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(host, "index.js"), "export {};\n");
  fs.symlinkSync(host, path.join(boundary, "node_modules/openclaw"), "junction");
  const symlink = vi.spyOn(fs, "symlinkSync");
  const destination = path.join(root, "copy");

  const steps = copyPluginRecoveryFiles(
    { rootDir: boundary, boundaryRoot: boundary, measureBytes: false },
    destination,
  );
  for (let step = steps.next(); !step.done; step = steps.next()) {
    fs.cpSync(...step.value);
  }

  const link = path.join(destination, "node_modules/openclaw");
  expect(symlink).toHaveBeenCalledWith(host, link, "junction");
  expect(fs.realpathSync(link)).toBe(fs.realpathSync(host));
});

it.runIf(process.platform === "linux").each([
  ["writes small files itself where the file system cannot share blocks", false],
  ["leaves every file to the tree copy where the file system shares blocks", true],
] as const)("%s", (_name, sharesBlocks) => {
  const root = fs.realpathSync(temp.make("plugin-recovery-copy-files-"));
  const boundary = path.join(root, "plugin");
  const files: Array<[string, number]> = [
    ["bin/run.js", 0o700],
    ["bin/tool.js", sharesBlocks ? 0o2750 : 0o600],
    ["index.js", 0o600],
  ];
  fs.mkdirSync(path.join(boundary, "bin"), { recursive: true });
  for (const [name, mode] of files) {
    fs.writeFileSync(path.join(boundary, name), name);
    fs.chmodSync(path.join(boundary, name), mode);
  }
  const fchmod = vi.spyOn(fs, "fchmodSync");
  const copyFile = fs.copyFileSync;
  let clones = 0;
  vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode = 0) => {
    // Node's tree copy also calls this spy when its first use comes after the spy is set.
    if (!(mode & fs.constants.COPYFILE_FICLONE_FORCE)) {
      copyFile(from, to, mode);
      return;
    }
    clones += 1;
    if (!sharesBlocks) {
      throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
    }
    copyFile(from, to, fs.constants.COPYFILE_EXCL);
    // Linux clears special mode bits while it clones for an ordinary user.
    fs.chmodSync(to, fs.statSync(from).mode & 0o777);
  });
  const destination = path.join(root, "copy");
  const steps = copyPluginRecoveryFiles(
    { rootDir: boundary, boundaryRoot: boundary, measureBytes: false },
    destination,
  );
  const leftToTreeCopy: string[] = [];
  for (let step = steps.next(); !step.done; step = steps.next()) {
    const [from, to, options] = step.value;
    fs.cpSync(from, to, {
      ...options,
      filter: (source, target) => {
        const accepted = options!.filter!(source, target);
        if (accepted) {
          leftToTreeCopy.push(path.relative(boundary, source));
          expect(target === destination || !fs.existsSync(target)).toBe(true);
        }
        return accepted;
      },
    });
  }

  const names = files.map(([name]) => name);
  expect(leftToTreeCopy.toSorted()).toEqual(["", "bin", ...(sharesBlocks ? names : [])]);
  expect(clones).toBe(1);
  expect(fchmod).not.toHaveBeenCalled();
  for (const [name, mode] of files) {
    const copy = path.join(destination, name);
    expect(fs.readFileSync(copy, "utf8")).toBe(name);
    expect(fs.statSync(copy).mode & 0o7777).toBe(mode);
  }
});

it.each([
  ["on macOS", "darwin", 0, 0],
  ["on Windows", "win32", 0, 0],
  ["when its group would change", "linux", 1, 0],
  ["when it has special mode bits", "linux", 0, 0o2000],
] as const)("leaves a file and the ones after it to the tree copy %s", (...row) => {
  const [, platform, groupOffset, modeBits] = row;
  const root = temp.make("plugin-recovery-copy-tree-");
  const sources = ["asset.txt", "next.txt"].map((name) => path.join(root, name));
  for (const source of sources) {
    fs.writeFileSync(source, "asset", { mode: 0o600 });
  }
  mockProcessPlatform(platform);
  const step = copyPluginRecoveryFiles(
    { rootDir: root, boundaryRoot: root, measureBytes: false },
    path.join(root, "copy"),
  ).next();
  vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
    throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
  });
  const entry = fs.lstatSync(sources[0]!);
  entry.gid += groupOffset;
  entry.mode |= modeBits;
  vi.spyOn(fs, "lstatSync").mockReturnValueOnce(entry);

  for (const source of sources) {
    const target = `${source}.copy`;
    expect(!step.done && step.value[2]?.filter?.(source, target)).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  }
});

it.runIf(process.platform !== "win32")(
  "admits only handoff copies whose bytes still match the recorded hash",
  () => {
    const root = fs.realpathSync(temp.make("plugin-recovery-copy-verify-"));
    const boundary = path.join(root, "plugin");
    fs.mkdirSync(boundary);
    const facts = new Map<string, PluginCapturedSourceFact>();
    for (const name of ["kept.js", "replaced.js"]) {
      fs.writeFileSync(path.join(boundary, name), "original");
      facts.set(name, hashPluginSourceFile(path.join(boundary, name), boundary));
    }
    const destination = path.join(root, "copy");
    const steps = copyPluginRecoveryFiles(
      { rootDir: boundary, boundaryRoot: boundary, files: facts, measureBytes: false },
      destination,
    );
    let step = steps.next();
    while (!step.done) {
      fs.cpSync(...step.value);
      // Same-size bytes written after the copy and before verification.
      fs.writeFileSync(path.join(destination, "replaced.js"), "replaced");
      step = steps.next();
    }
    expect([...step.value.capturedIdentities.keys()]).toEqual(["kept.js"]);
    // The broker reports every verification read, including the rejected copy's.
    expect(step.value.hashReadBytes).toBe("original".length * 2);
    expect(step.value.capturedIdentities.get("kept.js")).toBe(
      pluginSourceStatIdentity(fs.lstatSync(path.join(destination, "kept.js"), { bigint: true })),
    );
  },
);
