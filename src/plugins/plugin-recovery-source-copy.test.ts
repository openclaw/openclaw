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

const mount = (id: number, type: string, options: string, source = "srv:/x") =>
  `${id} 25 0:${id} /sub /home/a\\040b rw,relatime shared:1 - ${type} ${source} rw,${options},hard`;

function mockMounts(directory: string, mounts: string | undefined) {
  const readFile = fs.readFileSync;
  const reads: string[] = [];
  vi.spyOn(fs, "readFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.readFileSync>
  ) => {
    const file = String(args[0]);
    if (!file.startsWith("/proc/self/")) {
      return readFile(...args);
    }
    reads.push(file);
    if (file.startsWith("/proc/self/fdinfo/")) {
      const opened = fs.readlinkSync(file.replace("fdinfo", "fd"));
      const id = opened === fs.realpathSync(directory) ? 36 : 25;
      return `pos:\t0\nflags:\t0100000\nmnt_id:\t${id}\nino:\t2\n`;
    }
    if (mounts === undefined) {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }
    return `${mounts}\n`;
  }) as typeof fs.readFileSync);
  return reads;
}

it.runIf(process.platform === "linux").each([
  ["NFSv4.1", true, mount(36, "nfs4", "vers=4.1")],
  ["NFSv4.0", true, mount(36, "nfs4", "vers=4.0")],
  ["NFSv3", true, mount(36, "nfs", "vers=3,mountvers=3")],
  [
    "NFSv4.1 above another mount",
    true,
    `${mount(36, "nfs4", "vers=4.1")}\n${mount(361, "ext4", "")}`,
  ],
  ["NFSv4.2", false, mount(36, "nfs4", "vers=4.2")],
  ["a later NFS version", false, mount(36, "nfs4", "vers=4.10")],
  [
    "NFSv4.2 with an older version in its name",
    false,
    mount(36, "nfs4", "vers=4.2", "srv:/vers=4.1"),
  ],
  ["NFS of an unknown version", false, mount(36, "nfs4", "proto=tcp")],
  ["SMB", false, mount(36, "cifs", "vers=3.0")],
  ["FUSE", false, mount(36, "fuse.nfs", "vers=4.1")],
  [
    "a local disk below NFSv4.1",
    false,
    `${mount(136, "nfs4", "vers=4.1")}\n${mount(36, "ext4", "")}`,
  ],
  ["a mount missing from the table", false, mount(361, "nfs4", "vers=4.1")],
  ["an unreadable mount table", false, undefined],
] as const)("copies small files to %s (written directly: %s)", (_name, writes, mounts) => {
  const root = fs.realpathSync(temp.make("plugin-recovery-copy-files-"));
  const boundary = path.join(root, "plugin");
  const destination = path.join(root, "copy");
  const files: Array<[string, number, string]> = [
    ["bin/run.js", 0o700, "run"],
    ["bin/tool.js", writes ? 0o600 : 0o2750, "tool"],
    ["empty.js", 0o600, ""],
    ["index.js", 0o600, "index();"],
  ];
  fs.mkdirSync(path.join(boundary, "bin"), { recursive: true });
  fs.mkdirSync(destination);
  for (const [name, mode, content] of files) {
    fs.writeFileSync(path.join(boundary, name), content);
    fs.chmodSync(path.join(boundary, name), mode);
  }
  fs.symlinkSync("index.js", path.join(boundary, "link.js"));
  const fchmod = vi.spyOn(fs, "fchmodSync");
  const fchown = vi.spyOn(fs, "fchownSync");
  const open = vi.spyOn(fs, "openSync");
  const close = vi.spyOn(fs, "closeSync");
  const reads = mockMounts(destination, mounts);
  const steps = copyPluginRecoveryFiles(
    { rootDir: boundary, boundaryRoot: boundary, measureBytes: false },
    destination,
    true,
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
  expect(leftToTreeCopy.toSorted()).toEqual(["", "bin", ...(writes ? [] : names), "link.js"]);
  expect(fs.readlinkSync(path.join(destination, "link.js"))).toBe("index.js");
  expect(fchmod).not.toHaveBeenCalled();
  expect(fchown).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(open.mock.calls.length);
  for (const [name, mode, content] of files) {
    const copy = path.join(destination, name);
    expect(fs.readFileSync(copy, "utf8")).toBe(content);
    expect(fs.statSync(copy).mode & 0o7777).toBe(mode);
  }
  expect(reads.filter((file) => file === "/proc/self/mountinfo")).toHaveLength(1);
});

it.each([
  ["on another platform", "darwin", true],
  ["for the copy worker", "linux", false],
] as const)("does not look for the mount %s", (_name, platform, writeSmallFiles) => {
  mockProcessPlatform(platform);
  const root = temp.make("plugin-recovery-copy-platform-");
  const reads = mockMounts(root, mount(36, "nfs4", "vers=4.1"));
  const open = vi.spyOn(fs, "openSync");
  copyPluginRecoveryFiles(
    { rootDir: root, boundaryRoot: root, measureBytes: false },
    root,
    writeSmallFiles,
  ).next();
  expect(open).not.toHaveBeenCalled();
  expect(reads).toEqual([]);
});

const fail = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

function prepareSmallFile() {
  const root = temp.make("plugin-recovery-copy-failure-");
  const source = path.join(root, "asset.txt");
  const target = `${source}.copy`;
  fs.writeFileSync(source, "asset", { mode: 0o600 });
  mockMounts(root, mount(36, "nfs4", "vers=4.1"));
  const step = copyPluginRecoveryFiles(
    { rootDir: root, boundaryRoot: root, measureBytes: false },
    root,
    true,
  ).next();
  return { source, target, copy: () => !step.done && step.value[2]?.filter?.(source, target) };
}

it.runIf(process.platform === "linux")(
  "leaves a file to the tree copy when its target exists",
  () => {
    const { target, copy } = prepareSmallFile();
    fs.writeFileSync(target, "previous copy");

    expect(copy()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("previous copy");
  },
);

const failClose = (code: string) => {
  const close = fs.closeSync;
  vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
    close(fd);
    fail(code)();
  });
};

it.runIf(process.platform === "linux").each<[string, () => void, boolean?]>([
  [
    "given its mode",
    () => {
      const open = fs.openSync;
      vi.spyOn(fs, "openSync").mockImplementation((file, flags) => open(file, flags, 0o400));
      vi.spyOn(fs, "fchmodSync").mockImplementationOnce(fail("ENOSPC"));
    },
  ],
  ["written", () => vi.spyOn(fs, "writeFileSync").mockImplementationOnce(fail("ENOSPC"))],
  ["closed", () => failClose("ENOSPC")],
  [
    "written, closed or removed",
    () => {
      vi.spyOn(fs, "writeFileSync").mockImplementationOnce(fail("ENOSPC"));
      failClose("EIO");
      vi.spyOn(fs, "unlinkSync").mockImplementationOnce(fail("EACCES"));
    },
    true,
  ],
])("reports the first error with both paths when a target cannot be %s", (...row) => {
  const [, prepare, remains = false] = row;
  const { source, target, copy } = prepareSmallFile();
  prepare();
  const open = vi.spyOn(fs, "openSync");
  const close = vi.spyOn(fs, "closeSync");

  expect(copy).toThrow(
    expect.objectContaining({
      code: "ENOSPC",
      message: `ENOSPC, copy '${source}' -> '${target}'`,
    }),
  );
  expect(close).toHaveBeenCalledTimes(open.mock.calls.length);
  expect(fs.existsSync(target)).toBe(remains);
});

it.runIf(process.platform === "linux").each(["uid", "gid"] as const)(
  "corrects the mode and tries the owner as Node does (%s)",
  (id) => {
    const { source, target, copy } = prepareSmallFile();
    fs.chmodSync(source, 0o640);
    const entry = fs.lstatSync(source);
    entry[id] += 1;
    vi.spyOn(fs, "lstatSync").mockReturnValueOnce(entry);
    const open = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) =>
      open(file, flags, file === target ? 0o600 : mode),
    );
    const chown = vi.spyOn(fs, "fchownSync").mockImplementationOnce(fail("EPERM"));

    expect(copy()).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("asset");
    expect(fs.statSync(target).mode & 0o7777).toBe(0o640);
    expect(chown).toHaveBeenCalledExactlyOnceWith(expect.any(Number), entry.uid, entry.gid);
  },
);

it.runIf(process.platform === "linux").each([
  ["it has special mode bits", 0, 0o2000, 0],
  ["it is larger than 64 KiB", 0, 0, 64 * 1024 + 1 - "asset".length],
  ["it has grown since it was listed", 1, 0, -1],
] as const)("leaves a file to the tree copy when %s (opened: %s)", (...row) => {
  const [, opened, modeBits, sizeOffset] = row;
  const { source, target, copy } = prepareSmallFile();
  const entry = fs.lstatSync(source);
  entry.mode |= modeBits;
  entry.size += sizeOffset;
  vi.spyOn(fs, "lstatSync").mockReturnValueOnce(entry);
  const open = vi.spyOn(fs, "openSync");

  expect(copy()).toBe(true);
  expect(open).toHaveBeenCalledTimes(opened);
  expect(fs.existsSync(target)).toBe(false);
  expect(copy()).toBe(false);
  expect(fs.existsSync(target)).toBe(true);
});

it.runIf(process.platform !== "win32")(
  "admits only handoff copies whose bytes still match the recorded hash",
  async () => {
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
      expect(step.value[2]?.preserveTimestamps).toBeFalsy();
      await fs.promises.cp(...step.value);
      // Both timestamps qualify. Only the content check can reject the same-size edit.
      fs.writeFileSync(path.join(destination, "replaced.js"), "replaced");
      for (const name of facts.keys()) {
        fs.utimesSync(path.join(destination, name), 1000, 1000);
      }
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

it.runIf(process.platform === "linux")(
  "leaves a multiply linked handoff to the receipt without touching its timestamps",
  async () => {
    const root = fs.realpathSync(temp.make("plugin-recovery-copy-links-"));
    const boundary = path.join(root, "plugin");
    fs.mkdirSync(boundary);
    const source = path.join(boundary, "index.js");
    fs.writeFileSync(source, "original");
    const files = new Map([["index.js", hashPluginSourceFile(source, boundary)]]);
    const destination = path.join(root, "copy");
    const target = path.join(destination, "index.js");
    const steps = copyPluginRecoveryFiles(
      { rootDir: boundary, boundaryRoot: boundary, files, measureBytes: false },
      destination,
    );
    let step = steps.next();
    while (!step.done) {
      await fs.promises.cp(...step.value);
      fs.utimesSync(target, 1000, 1000);
      fs.linkSync(target, path.join(root, "other.js"));
      step = steps.next();
    }
    expect(step.value.capturedIdentities.size).toBe(0);
    expect(step.value.hashReadBytes).toBe(0);
    expect(fs.statSync(target).mtimeMs).toBe(1000000);
  },
);
