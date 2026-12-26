import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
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

function mockMounts(mounts: string | undefined) {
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
      return "pos:\t0\nflags:\t0100000\nmnt_id:\t36\nino:\t2\n";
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
  const files: Array<[string, number]> = [
    ["bin/run.js", 0o700],
    ["bin/tool.js", writes ? 0o600 : 0o2750],
    ["index.js", 0o600],
  ];
  fs.mkdirSync(path.join(boundary, "bin"), { recursive: true });
  fs.mkdirSync(destination);
  for (const [name, mode] of files) {
    fs.writeFileSync(path.join(boundary, name), name);
    fs.chmodSync(path.join(boundary, name), mode);
  }
  fs.writeFileSync(path.join(boundary, "empty.js"), "");
  const fchmod = vi.spyOn(fs, "fchmodSync");
  const reads = mockMounts(mounts);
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
  expect(leftToTreeCopy.toSorted()).toEqual(
    ["", "bin", "empty.js", ...(writes ? [] : names)].toSorted(),
  );
  expect(fchmod).not.toHaveBeenCalled();
  for (const [name, mode] of files) {
    const copy = path.join(destination, name);
    expect(fs.readFileSync(copy, "utf8")).toBe(name);
    expect(fs.statSync(copy).mode & 0o7777).toBe(mode);
  }
  expect(reads.filter((file) => file === "/proc/self/mountinfo")).toHaveLength(1);
});

it.each([
  ["its group would change", 1, 0, 0],
  ["it has special mode bits", 0, 0o2000, 0],
  ["it has grown since it was listed", 0, 0, -1],
] as const)("leaves a file and the ones after it to the tree copy when %s", (...row) => {
  const [, groupOffset, modeBits, sizeOffset] = row;
  const root = temp.make("plugin-recovery-copy-tree-");
  const sources = ["asset.txt", "next.txt"].map((name) => path.join(root, name));
  for (const source of sources) {
    fs.writeFileSync(source, "asset", { mode: 0o600 });
  }
  mockMounts(mount(36, "nfs4", "vers=4.1"));
  const step = copyPluginRecoveryFiles(
    { rootDir: root, boundaryRoot: root, measureBytes: false },
    root,
  ).next();
  const entry = fs.lstatSync(sources[0]!);
  entry.gid += groupOffset;
  entry.mode |= modeBits;
  entry.size += sizeOffset;
  vi.spyOn(fs, "lstatSync").mockReturnValueOnce(entry);
  const open = vi.spyOn(fs, "openSync");

  for (const source of sources) {
    const target = `${source}.copy`;
    expect(!step.done && step.value[2]?.filter?.(source, target)).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  }
  expect(open).toHaveBeenCalledWith(`${sources[0]}.copy`, "wx", 0o600);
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
