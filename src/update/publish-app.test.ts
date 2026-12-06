import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { SqliteWorkerBroker } from "../infra/sqlite-worker-broker.js";
import { VERSION } from "../version.js";
import type * as AttachLauncherModule from "./attach-launcher.js";

const mocks = vi.hoisted(() => ({
  root: "",
  buildId: "new-build",
  check: vi.fn(),
  attach: vi.fn(),
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => mocks.root,
}));
vi.mock("../infra/install-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-owner.js")>()),
  readInstallOwner: async () => ({ owner: "macos-app" }),
}));
vi.mock("../infra/update-git-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-git-runtime.js")>()),
  readBuiltGatewayBuildId: async () => mocks.buildId,
}));
vi.mock("./run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run.js")>()),
  runCheckRelease: mocks.check,
}));
vi.mock("./attach-launcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./attach-launcher.js")>()),
  attachLauncher: mocks.attach,
}));
import { publishAppRelease } from "./publish-app.js";
import {
  acquireUpdateLock,
  readTrial,
  readUpdateLock,
  resolvePrefix,
  writeTrial,
  type Trial,
} from "./store.js";

let state: string | undefined;
beforeEach(() => {
  mocks.check.mockReset();
  mocks.attach.mockReset();
  mocks.buildId = "new-build";
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (state) {
    await fs.rm(state, { recursive: true, force: true });
  }
});

it("resumes the pending trial of an interrupted app handoff instead of refusing it", async () => {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: state };
  const prefix = resolvePrefix(env);
  mocks.root = path.join(state, "runtime/new-build/lib/node_modules/openclaw");
  const serving = path.join(state, "runtime/old-build/lib/node_modules/openclaw");
  const release = path.join(prefix, "releases/new-build/openclaw");
  await Promise.all([serving, release].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.symlink(path.relative(prefix, serving), path.join(prefix, "openclaw"));
  // Publication succeeded, then the restart failed or the app quit before dispatch.
  const pending: Trial = {
    v: 2,
    runId: "f3b0dfd0-263f-4ed5-b809-fab5661ad036",
    phase: "pending",
    target: path.relative(prefix, release),
    previous: path.relative(prefix, serving),
    version: VERSION,
    buildId: "new-build",
    attempts: 0,
    createdAt: 0,
  };
  await writeTrial(pending, prefix);

  await expect(publishAppRelease(env)).resolves.toEqual(pending);
  expect(mocks.check).not.toHaveBeenCalled();
  expect(await readTrial(prefix)).toEqual(pending);
});

async function seedPublication(converted = false) {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  const env = process.env;
  const prefix = resolvePrefix(env);
  mocks.root = path.join(state, "seed/lib/node_modules/openclaw");
  const serving = converted
    ? path.join(prefix, "releases/old-build/openclaw")
    : path.join(state, "old/openclaw");
  await fs.mkdir(mocks.root, { recursive: true });
  await fs.writeFile(path.join(mocks.root, "package.json"), "{}");
  await fs.mkdir(serving, { recursive: true });
  await fs.mkdir(prefix, { recursive: true });
  await fs.symlink(serving, path.join(prefix, "openclaw"));
  mocks.check.mockResolvedValue({ ok: true });
  mocks.attach.mockResolvedValue({ previous: path.relative(prefix, serving) });
  return { env, prefix };
}

it("loads the published SDK from a bundled plugin after relocation", async () => {
  const { env, prefix } = await seedPublication();
  const plugin = path.join("dist", "extensions", "sample");
  const setup = path.join(plugin, "setup.mjs");
  await fs.mkdir(path.join(mocks.root, plugin), { recursive: true });
  await fs.writeFile(path.join(mocks.root, plugin, "package.json"), '{"name":"sample"}');
  await fs.writeFile(
    path.join(mocks.root, "package.json"),
    JSON.stringify({ name: "openclaw", exports: { "./plugin-sdk/core": "./sdk.mjs" } }),
  );
  await fs.writeFile(path.join(mocks.root, "sdk.mjs"), 'export default "published SDK"');
  await fs.writeFile(
    path.join(mocks.root, setup),
    'import sdk from "openclaw/plugin-sdk/core"; console.log(sdk)',
  );

  const { target } = await publishAppRelease(env);
  await fs.rename(mocks.root, `${mocks.root}-moved`);
  const output = execFileSync(process.execPath, [path.join(prefix, target, setup)], {
    encoding: "utf8",
  });
  expect(output.trim()).toBe("published SDK");
});

it("refuses a held update lock without publishing a trial", async () => {
  const { env, prefix } = await seedPublication();
  const lock = await acquireUpdateLock({ runId: "ordinary-update", deadlineMs: 60_000 }, prefix);
  if (!lock.acquired) {
    throw new Error("fixture lock was not acquired");
  }
  try {
    await expect(publishAppRelease(env)).rejects.toThrow(
      "Update ordinary-update is already running.",
    );
    expect(await readTrial(prefix)).toBeNull();
    expect(mocks.check).not.toHaveBeenCalled();
  } finally {
    await lock.release();
  }
});

it("serializes racing app publications and preserves the first trial", async () => {
  const { env, prefix } = await seedPublication();
  const checking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  mocks.check.mockImplementationOnce(async () => {
    checking.resolve();
    await proceed.promise;
    return { ok: true };
  });
  const first = publishAppRelease(env);
  try {
    await checking.promise;
    const lock = await readUpdateLock(prefix);
    mocks.buildId = "other-build";
    await expect(publishAppRelease(env)).rejects.toThrow(
      `Update ${lock!.runId} is already running.`,
    );
  } finally {
    proceed.resolve();
    await first.catch(() => undefined);
  }
  const pending = await first;
  expect(await readUpdateLock(prefix)).toBeNull();
  await expect(publishAppRelease(env)).rejects.toThrow(
    `Update ${pending.runId} is already running.`,
  );
  expect(await readTrial(prefix)).toEqual(pending);
  expect(await readUpdateLock(prefix)).toBeNull();
  expect(mocks.check).toHaveBeenCalledOnce();
});

it("opens no store when publishing for an already-converted service", async () => {
  const { env } = await seedPublication(true);
  const realAttachment = await vi.importActual<typeof AttachLauncherModule>("./attach-launcher.js");
  mocks.attach.mockImplementation(realAttachment.attachLauncher);
  const nativeOpen = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(() => {
    throw new Error("Unexpected native store open during publication");
  });
  const workerOpen = vi
    .spyOn(SqliteWorkerBroker.prototype, "open")
    .mockRejectedValue(new Error("Unexpected worker store open during publication"));
  await expect(publishAppRelease(env)).resolves.toMatchObject({ phase: "pending" });
  expect(nativeOpen).not.toHaveBeenCalled();
  expect(workerOpen).not.toHaveBeenCalled();
});

it("releases the preparation lock after a failed candidate check", async () => {
  const { env, prefix } = await seedPublication();
  mocks.check.mockResolvedValue({ ok: false, reason: "invalid candidate" });
  await expect(publishAppRelease(env)).rejects.toThrow("invalid candidate");
  expect(await readTrial(prefix)).toBeNull();
  expect(await readUpdateLock(prefix)).toBeNull();
  mocks.check.mockResolvedValue({ ok: true });
  await expect(publishAppRelease(env)).resolves.toMatchObject({ phase: "pending" });
});
