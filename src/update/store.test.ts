import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import * as processIdentity from "../shared/pid-alive.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  acquireUpdateLock,
  allocateStaging,
  collectReleases,
  createTrialPending,
  publishStaging,
  readUpdateLock,
  retireDeadUpdateLock,
  switchLink,
  writeTrial,
  type UpdateLock,
} from "./store.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
async function prefix() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-store-"));
  directories.push(dir);
  return dir;
}

async function seedDeadLock(dir: string): Promise<UpdateLock> {
  const owner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await once(owner, "exit");
  expect(owner.pid).toBeTypeOf("number");
  const lock = { runId: "dead-pid", pid: owner.pid!, startedAt: Date.now(), deadlineMs: 60_000 };
  await fs.mkdir(path.join(dir, "releases"), { recursive: true });
  await fs.writeFile(path.join(dir, "releases", ".update.lock"), JSON.stringify(lock));
  return lock;
}

it.each([false, true])(
  "keeps one live owner past its budget and reclaims a dead owner (unknown identity: %s)",
  async (unknownIdentity) => {
    if (unknownIdentity) {
      vi.spyOn(processIdentity, "getFileLockProcessStartTime").mockReturnValue(null);
    }
    const dir = await prefix();
    const first = await acquireUpdateLock({ runId: "first", deadlineMs: -1 }, dir);
    expect(first.acquired).toBe(true);
    if (!first.acquired) {
      throw new Error("The first preparation did not acquire custody");
    }
    expect(first.reclaimedRunId).toBeUndefined();
    try {
      expect((await acquireUpdateLock({ runId: "second", deadlineMs: 60_000 }, dir)).acquired).toBe(
        false,
      );
      expect(await readUpdateLock(dir)).toMatchObject({
        runId: "first",
        pid: process.pid,
        dead: false,
      });
    } finally {
      await first.release();
    }
    await seedDeadLock(dir);
    expect(await readUpdateLock(dir)).toMatchObject({ dead: true });
    const replacement = await acquireUpdateLock({ runId: "replacement", deadlineMs: 60_000 }, dir);
    expect(replacement).toMatchObject({ acquired: true, reclaimedRunId: "dead-pid" });
    if (replacement.acquired) {
      expect(await readUpdateLock(dir)).toMatchObject({ runId: "replacement", dead: false });
      await replacement.release();
    }
    expect(await readUpdateLock(dir)).toBeNull();
  },
);

it("serializes contenders while removing one dead owner's lock", async ({ signal }) => {
  const dir = await prefix();
  await seedDeadLock(dir);
  const file = path.join(dir, "releases", ".update.lock");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rm = fs.rm.bind(fs);
  let delayed = false;
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === file && !delayed) {
      delayed = true;
      entered.resolve();
      await resume.promise;
    }
    return rm(target, options);
  });
  const first = acquireUpdateLock({ runId: "first", deadlineMs: 60_000 }, dir);
  let second: Awaited<typeof first> | undefined;
  try {
    await withinTest(entered.promise, signal);
    second = await acquireUpdateLock({ runId: "second", deadlineMs: 60_000 }, dir);
  } finally {
    resume.resolve();
  }
  const settled = await first;
  try {
    expect([settled, second].filter((result) => result?.acquired)).toHaveLength(1);
    expect(await readUpdateLock(dir)).toMatchObject({
      runId: settled.acquired ? "first" : "second",
      dead: false,
    });
  } finally {
    if (settled.acquired) {
      await settled.release();
    }
    if (second?.acquired) {
      await second.release();
    }
  }
});

it("preserves a replacement during late release and stale readiness cleanup", async () => {
  const dir = await prefix();
  const stale = await seedDeadLock(dir);
  const first = await acquireUpdateLock({ runId: "first", deadlineMs: 60_000 }, dir);
  if (!first.acquired) {
    throw new Error("The first preparation did not acquire custody");
  }
  const file = path.join(dir, "releases", ".update.lock");
  await fs.rename(file, `${file}.retired`);
  await fs.writeFile(
    file,
    JSON.stringify({
      runId: "replacement",
      pid: process.pid,
      startedAt: Date.now(),
      deadlineMs: 60_000,
    }),
  );
  try {
    await first.release();
    await retireDeadUpdateLock({ ...stale, dead: true }, dir);
    expect(await readUpdateLock(dir)).toMatchObject({ runId: "replacement", dead: false });
  } finally {
    await first.release();
  }
});

it.each(["runId", "pid", "startedAt", "deadlineMs", "starttime"] as const)(
  "preserves a dead successor with different %s custody metadata",
  async (field) => {
    const dir = await prefix();
    const stale = await seedDeadLock(dir);
    const successor = { ...stale };
    if (field === "runId") {
      successor.runId = "successor";
    } else if (field === "pid") {
      successor.pid = (await seedDeadLock(dir)).pid;
      expect(successor.pid).not.toBe(stale.pid);
    } else if (field === "starttime") {
      Object.assign(successor, { starttime: 1 });
    } else {
      successor[field] += 1;
    }
    const file = path.join(dir, "releases", ".update.lock");
    const bytes = JSON.stringify(successor);
    await fs.writeFile(file, bytes);
    expect(await readUpdateLock(dir)).toMatchObject({ dead: true });

    await retireDeadUpdateLock({ ...stale, dead: true }, dir);

    expect(await fs.readFile(file, "utf8")).toBe(bytes);
  },
);

it.each([
  { name: "reused PID", recorded: 1, observed: 2, dead: true },
  { name: "same process", recorded: 1, observed: 1, dead: false },
  { name: "unreadable process", recorded: 1, observed: null, dead: false },
  { name: "uncaptured identity", recorded: null, observed: 2, dead: false },
  { name: "malformed identity", recorded: "invalid", observed: 2, dead: false },
  { name: "legacy expired owner", recorded: undefined, observed: 2, dead: true },
])("uses process identity for an expired lock: $name", async ({ recorded, observed, dead }) => {
  const dir = await prefix();
  vi.spyOn(processIdentity, "getFileLockProcessStartTime").mockReturnValue(observed);
  await fs.mkdir(path.join(dir, "releases"));
  await fs.writeFile(
    path.join(dir, "releases", ".update.lock"),
    JSON.stringify({
      runId: "prior",
      pid: process.pid,
      startedAt: Date.now() - 60_000,
      deadlineMs: 1,
      starttime: recorded,
    }),
  );
  expect(await readUpdateLock(dir)).toMatchObject({ runId: "prior", dead });
  const next = await acquireUpdateLock({ runId: "next", deadlineMs: 60_000 }, dir);
  try {
    expect(next.acquired).toBe(dead);
    if (next.acquired) {
      expect(next.reclaimedRunId).toBe("prior");
      expect(next.lock).toMatchObject({ starttime: observed });
    }
  } finally {
    if (next.acquired) {
      await next.release();
    }
  }
});

it("does not select an installation Windows cannot open through the new link", async () => {
  const dir = await prefix();
  const root = await prefix();
  await fs.writeFile(path.join(root, "package.json"), "{}");
  vi.stubGlobal("process", { ...process, platform: "win32" });
  try {
    vi.spyOn(fs, "stat").mockRejectedValueOnce(
      Object.assign(new Error("blocked"), { code: "UNKNOWN" }),
    );
    await expect(switchLink(root, dir)).rejects.toThrow("Windows could not open");
    expect(await fs.readdir(dir)).toEqual([]);
    expect(await fs.readFile(path.join(root, "package.json"), "utf8")).toBe("{}");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shortens grace only for preparation with a v2 trial and protects both trial roots", async () => {
  const dir = await fs.realpath(await prefix());
  const env = { OPENCLAW_STATE_DIR: path.join(dir, "state") };
  const root = (id: string) => path.join(dir, "releases", id, "openclaw");
  for (const id of ["selected", "target", "previous", "running", "surplus"]) {
    await fs.mkdir(root(id), { recursive: true });
    await fs.writeFile(
      path.join(root(id), "package.json"),
      '{"name":"openclaw","openclaw":{"releaseLeaseProtocol":1}}',
    );
  }
  await switchLink(root("selected"), dir);
  const prepare = () =>
    collectReleases(dir, { env, keep: [root("running")], reclaimSurplus: true });
  expect(await prepare()).toEqual({ removed: [], warnings: [] });
  await createTrialPending(
    {
      runId: "trial",
      target: path.relative(dir, root("target")),
      previous: path.relative(dir, root("previous")),
      version: "2.0.0",
    },
    dir,
  );
  expect(await collectReleases(dir)).toEqual({ removed: [], warnings: [] });
  expect(await prepare()).toEqual({ removed: [path.dirname(root("surplus"))], warnings: [] });
  expect((await fs.readdir(path.join(dir, "releases"))).toSorted()).toEqual([
    ".trial",
    "previous",
    "running",
    "selected",
    "target",
  ]);
  const external = path.join(dir, "external-checkout");
  await fs.mkdir(external);
  await fs.writeFile(path.join(external, "package.json"), '{"name":"openclaw"}');
  await switchLink(external, dir);
  expect(await collectReleases(dir, { env })).toEqual({ removed: [], warnings: [] });
  expect(await prepare()).toEqual({ removed: [path.dirname(root("selected"))], warnings: [] });
  expect(await fs.realpath(path.join(dir, "openclaw"))).toBe(external);
  expect((await fs.readdir(path.join(dir, "releases"))).toSorted()).toEqual([
    ".trial",
    "previous",
    "running",
    "target",
  ]);
});

it("publishes the prepared tree by rename and replaces only an unstarted trial", async () => {
  const dir = await prefix();
  await fs.mkdir(path.join(dir, "releases"), { recursive: true });
  const stage = await allocateStaging({ id: "candidate" }, dir);
  await fs.mkdir(stage.releaseRoot, { recursive: true });
  expect(path.basename(stage.path)).toMatch(/^\.staging-[0-9a-f-]{36}$/);
  await fs.writeFile(path.join(stage.releaseRoot, "package.json"), '{"version":"2.0.0"}');
  const releaseRoot = await publishStaging(stage);
  expect(releaseRoot).toBe(path.join(dir, "releases", "candidate", "openclaw"));
  expect(await fs.readFile(path.join(releaseRoot, "package.json"), "utf8")).toContain('"2.0.0"');
  await expect(fs.stat(stage.path)).rejects.toMatchObject({ code: "ENOENT" });
  const input = {
    runId: "trial",
    target: path.relative(dir, releaseRoot),
    previous: "releases/old/openclaw",
    version: "2.0.0",
  };
  const trial = await createTrialPending(input, dir);
  for (const phase of ["trial", "restoring"] as const) {
    await writeTrial({ ...trial, phase }, dir);
    await expect(createTrialPending(input, dir)).rejects.toThrow("already");
  }
  await writeTrial(trial, dir);
  expect(await createTrialPending({ ...input, runId: "replacement" }, dir)).toMatchObject({
    phase: "pending",
    runId: "replacement",
  });
  await writeTrial({ ...trial, phase: "committed" }, dir);
  expect(await createTrialPending({ ...input, runId: "next" }, dir)).toMatchObject({
    phase: "pending",
    runId: "next",
    attempts: 0,
  });
});

it("keeps bundled plugin dependency links resolvable inside the published release", async () => {
  const dir = await prefix();
  await fs.mkdir(path.join(dir, "releases"), { recursive: true });
  const stage = await allocateStaging({ id: "candidate" }, dir);
  const storePkg = path.join(
    stage.releaseRoot,
    "node_modules",
    ".pnpm",
    "@lancedb+native@1.0.0",
    "node_modules",
    "@lancedb",
    "native",
  );
  await fs.mkdir(storePkg, { recursive: true });
  await fs.writeFile(path.join(storePkg, "binding.node"), "native-bytes");
  const storeDep = path.join(
    stage.releaseRoot,
    "node_modules",
    ".pnpm",
    "@lancedb+lancedb@1.0.0",
    "node_modules",
    "@lancedb",
    "lancedb",
  );
  await fs.mkdir(storeDep, { recursive: true });
  await fs.symlink(storePkg, path.join(storeDep, "native"), "junction");
  const linkParent = path.join(
    stage.releaseRoot,
    "dist",
    "extensions",
    "memory-lancedb",
    "node_modules",
    "@lancedb",
  );
  await fs.mkdir(linkParent, { recursive: true });
  await fs.symlink(storeDep, path.join(linkParent, "lancedb"), "junction");

  const releaseRoot = await publishStaging(stage);

  const link = path.join(
    releaseRoot,
    "dist",
    "extensions",
    "memory-lancedb",
    "node_modules",
    "@lancedb",
    "lancedb",
  );
  const publishedDep = path.join(
    releaseRoot,
    "node_modules",
    ".pnpm",
    "@lancedb+lancedb@1.0.0",
    "node_modules",
    "@lancedb",
    "lancedb",
  );
  expect(path.resolve(path.dirname(link), await fs.readlink(link))).toBe(publishedDep);
  const transitive = path.join(publishedDep, "native");
  expect(path.resolve(path.dirname(transitive), await fs.readlink(transitive))).toBe(
    path.join(
      releaseRoot,
      "node_modules",
      ".pnpm",
      "@lancedb+native@1.0.0",
      "node_modules",
      "@lancedb",
      "native",
    ),
  );
  expect(await fs.readFile(path.join(link, "native", "binding.node"), "utf8")).toBe("native-bytes");
});

it("rewrites a link chain when the outer link is visited before its inner hop", async () => {
  const dir = await prefix();
  await fs.mkdir(path.join(dir, "releases"), { recursive: true });
  const stage = await allocateStaging({ id: "candidate" }, dir);
  const root = stage.releaseRoot;
  const pkg = path.join(root, "vendor", "package");
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, "binding.node"), "native-bytes");
  const inner = path.join(root, "vendor", "zz-inner");
  await fs.symlink(pkg, inner, "junction");
  const outer = path.join(root, "vendor", "aa-outer");
  await fs.symlink(inner, outer, "junction");

  const releaseRoot = await publishStaging(stage);

  const publishedOuter = path.join(releaseRoot, "vendor", "aa-outer");
  const publishedInner = path.join(releaseRoot, "vendor", "zz-inner");
  expect(path.resolve(path.dirname(publishedInner), await fs.readlink(publishedInner))).toBe(
    path.join(releaseRoot, "vendor", "package"),
  );
  expect(path.resolve(path.dirname(publishedOuter), await fs.readlink(publishedOuter))).toBe(
    path.join(releaseRoot, "vendor", "zz-inner"),
  );
  expect((await fs.stat(publishedInner)).isDirectory()).toBe(true);
  expect((await fs.stat(publishedOuter)).isDirectory()).toBe(true);
  expect(await fs.readFile(path.join(publishedOuter, "binding.node"), "utf8")).toBe("native-bytes");
});

it.each(["relative", "external", "dangling"] as const)(
  "leaves %s dist links verbatim across the publish rename",
  async (kind) => {
    const dir = await prefix();
    await fs.mkdir(path.join(dir, "releases"), { recursive: true });
    const stage = await allocateStaging({ id: "candidate" }, dir);
    const linkParent = path.join(stage.releaseRoot, "dist", "extensions", "plugin", "node_modules");
    await fs.mkdir(linkParent, { recursive: true });
    const link = path.join(linkParent, "dep");
    let recorded: string;
    if (kind === "relative") {
      const vendor = path.join(stage.releaseRoot, "dist", "vendor", "dep");
      await fs.mkdir(vendor, { recursive: true });
      recorded = path.relative(linkParent, vendor);
      await fs.symlink(recorded, link);
    } else if (kind === "external") {
      recorded = path.join(dir, "external", "dep");
      await fs.mkdir(recorded, { recursive: true });
      await fs.symlink(recorded, link, "junction");
    } else {
      recorded = path.join(stage.releaseRoot, "node_modules", "absent");
      await fs.symlink(recorded, link, "junction");
    }

    const releaseRoot = await publishStaging(stage);

    const published = path.join(releaseRoot, "dist", "extensions", "plugin", "node_modules", "dep");
    expect(await fs.readlink(published)).toBe(recorded);
    if (kind !== "dangling") {
      expect((await fs.stat(published)).isDirectory()).toBe(true);
    }
  },
);

it.each(["win32", "linux"] as const)(
  "handles a brief lock on the finished release folder on %s",
  async (platform) => {
    const dir = await prefix();
    await fs.mkdir(path.join(dir, "releases"), { recursive: true });
    const stage = await allocateStaging({ id: "candidate" }, dir);
    const target = path.join(stage.releaseRoot, "node_modules", "dep");
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, path.join(stage.releaseRoot, "dep"), "junction");
    const rename = fs.rename.bind(fs);
    const locked = Object.assign(new Error("EPERM: folder is in use"), { code: "EPERM" });
    const attempt = vi.spyOn(fs, "rename").mockRejectedValueOnce(locked).mockImplementation(rename);

    const publish = withMockedPlatform(platform, () =>
      publishStaging(stage, { deadlineAtMs: Date.now() + 10_000 }),
    );

    if (platform === "linux") {
      await expect(publish).rejects.toBe(locked);
      expect(attempt).toHaveBeenCalledOnce();
      expect(await fs.readdir(path.join(dir, "releases"))).toEqual([path.basename(stage.path)]);
      return;
    }
    const releaseRoot = await publish;
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(path.join(dir, "releases"))).toEqual(["candidate"]);
    expect(await fs.readlink(path.join(releaseRoot, "dep"))).toBe(
      path.join(releaseRoot, "node_modules", "dep"),
    );
  },
);
