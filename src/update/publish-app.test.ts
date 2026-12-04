import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as durability from "../infra/directory-durability.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import {
  createUpdateRunAsync,
  recordUpdateRunPhaseAsync,
} from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import type * as VersionModule from "../version.js";
import { VERSION } from "../version.js";
import { announceReady } from "./gateway-trial.js";
import { writeLauncher } from "./launcher.js";

vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof VersionModule>()),
  resolveRuntimeServiceBuildId: () => "new-build",
}));

const mocks = vi.hoisted(() => ({ root: "", check: vi.fn(), attach: vi.fn() }));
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
  readBuiltGatewayBuildId: async () => "new-build",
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
import { acquireUpdateLock, readTrial, resolvePrefix, writeTrial, type Trial } from "./store.js";

let state: string | undefined;
afterEach(async () => {
  vi.clearAllMocks();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
  if (state) {
    await fs.rm(state, { recursive: true, force: true });
  }
});

it("resumes the pending trial of an interrupted app handoff instead of refusing it", async () => {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: state };
  openOpenClawStateDatabase({ env });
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
  expect((await getUpdateRunAsync(pending.runId, { env }))?.status).toBe("running");
  await expect(publishAppRelease(env)).resolves.toEqual(pending);
  expect(await listUpdateRunsAsync({ limit: 10 }, { env })).toHaveLength(1);
});

async function seedPublication() {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  const env = process.env;
  openOpenClawStateDatabase({ env });
  const prefix = resolvePrefix(env);
  mocks.root = path.join(state, "seed/openclaw");
  const serving = path.join(state, "old/openclaw");
  await fs.mkdir(mocks.root, { recursive: true });
  await fs.writeFile(path.join(mocks.root, "package.json"), "{}");
  await fs.mkdir(serving, { recursive: true });
  await fs.mkdir(prefix, { recursive: true });
  await fs.symlink(serving, path.join(prefix, "openclaw"));
  mocks.check.mockResolvedValue({ ok: true });
  mocks.attach.mockResolvedValue({ previous: path.relative(prefix, serving) });
  return { env, prefix };
}

it("refuses a held update lock without publishing a trial", async () => {
  const { env, prefix } = await seedPublication();
  const lock = await acquireUpdateLock({ runId: "ordinary-update", deadlineMs: 60_000 }, prefix);
  if (!lock.acquired) {
    throw new Error("fixture lock was not acquired");
  }
  try {
    await expect(publishAppRelease(env)).rejects.toThrow(/already running/i);
    expect(await readTrial(prefix)).toBeNull();
    expect(mocks.check).not.toHaveBeenCalled();
  } finally {
    await lock.release();
  }
});

it("refuses a different active trial and keeps the original receipt", async () => {
  const { env, prefix } = await seedPublication();
  const original = await publishAppRelease(env);
  const other = { ...original, target: "releases/other/openclaw", runId: "other-run" };
  await writeTrial(other, prefix);
  mocks.check.mockClear();
  await expect(publishAppRelease(env)).rejects.toThrow(/already running/i);
  expect(await readTrial(prefix)).toEqual(other);
  expect(mocks.check).not.toHaveBeenCalled();
});

it.each(["succeeded", "failed"] as const)(
  "settles an app run as %s through Gateway readiness",
  async (status) => {
    const { env, prefix } = await seedPublication();
    const pending = await publishAppRelease(env);
    expect((await getUpdateRunAsync(pending.runId, { env }))?.status).toBe("running");
    await writeTrial(
      {
        ...pending,
        phase: status === "succeeded" ? "committed" : "rolled-back",
        outcome: {
          status: status === "succeeded" ? "succeeded" : "rolled-back",
          at: Date.now(),
          ...(status === "failed" ? { reason: "startup failed" } : {}),
        },
      },
      prefix,
    );
    await announceReady(null);
    expect((await getUpdateRunAsync(pending.runId, { env }))?.status).toBe(status);
  },
);

it("finishes a failed check without publishing a trial and releases the lock", async () => {
  const { env, prefix } = await seedPublication();
  mocks.check.mockResolvedValue({ ok: false, reason: "invalid candidate" });
  await expect(publishAppRelease(env)).rejects.toThrow("invalid candidate");
  const rows = await listUpdateRunsAsync({ limit: 10 }, { env });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.status).toBe("failed");
  expect(await readTrial(prefix)).toBeNull();
  mocks.check.mockResolvedValue({ ok: true });
  await expect(publishAppRelease(env)).resolves.toMatchObject({ phase: "pending" });
});

it("keeps a published trial running when directory sync fails after its rename", async () => {
  const { env, prefix } = await seedPublication();
  const syncDirectory = durability.syncDirectoryIfSupported;
  const syncError = new Error("trial directory sync failed");
  const spy = vi
    .spyOn(durability, "syncDirectoryIfSupported")
    .mockImplementation(async (directory) => {
      const result = await syncDirectory(directory);
      if (directory === path.join(prefix, "releases") && (await readTrial(prefix))) {
        throw syncError;
      }
      return result;
    });
  try {
    await expect(publishAppRelease(env)).rejects.toThrow(syncError);
    const trial = await readTrial(prefix);
    expect(trial?.phase).toBe("pending");
    expect((await getUpdateRunAsync(trial!.runId, { env }))?.status).toBe("running");
  } finally {
    spy.mockRestore();
  }
  const pending = await readTrial(prefix);
  const serving = await fs.realpath(path.join(prefix, "openclaw"));
  await fs.mkdir(path.join(serving, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(serving, "dist", "index.js"),
    "process.on('message', m => { if (m.type === 'openclaw.stop') process.exit(0); }); process.send({type:'openclaw.ready',buildId:'old-build'}); console.log('OLD READY');",
  );
  const launcher = await writeLauncher(prefix);
  const child = spawn(process.execPath, [launcher, "gateway", "run"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const ready = Promise.withResolvers<void>();
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (output.includes("OLD READY")) {
        ready.resolve();
      }
    });
    child.once("error", ready.reject);
    child.once("exit", () => ready.reject(new Error("launcher exited before rollback readiness")));
    await ready.promise;
    expect(await readTrial(prefix)).toMatchObject({
      phase: "rolled-back",
      outcome: { status: "rolled-back" },
    });
    expect((await getUpdateRunAsync(pending!.runId, { env }))?.status).toBe("running");
    await announceReady(null);
    expect(await getUpdateRunAsync(pending!.runId, { env })).toMatchObject({ status: "failed" });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  }
});

it.each([false, true])(
  "finishes a receipt-free run before an app retry (dead lock: %s)",
  async (deadLock) => {
    const { env, prefix } = await seedPublication();
    const abandoned = await createUpdateRunAsync({ trigger: "cli" }, { env });
    await recordUpdateRunPhaseAsync(abandoned.runId, "activating", {}, { env });
    expect((await getUpdateRunAsync(abandoned.runId, { env }))?.status).toBe("running");
    expect(await readTrial(prefix)).toBeNull();
    if (deadLock) {
      const owner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      await once(owner, "exit");
      await fs.mkdir(path.join(prefix, "releases"), { recursive: true });
      await fs.writeFile(
        path.join(prefix, "releases", ".update.lock"),
        JSON.stringify({
          runId: abandoned.runId,
          pid: owner.pid,
          startedAt: Date.now(),
          deadlineMs: 60_000,
        }),
      );
    }
    const trial = await publishAppRelease(env);
    expect(await getUpdateRunAsync(abandoned.runId, { env })).toMatchObject({
      status: "failed",
      reason: "interrupted",
    });
    expect(await listUpdateRunsAsync({ active: true, limit: 10 }, { env })).toMatchObject([
      { runId: trial.runId, status: "running" },
    ]);
  },
);
