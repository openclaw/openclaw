import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerUpdateCli } from "../cli/update-cli.js";
import * as launchctl from "../daemon/launchd-exec.js";
import * as services from "../daemon/service.js";
import { nativeExit } from "../daemon/systemd-exec.test-support.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { SqliteWorkerBroker } from "../infra/sqlite-worker-broker.js";
import { defaultRuntime } from "../runtime.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import type * as AttachLauncherModule from "./attach-launcher.js";
import * as conversion from "./convert-service.js";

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
  switchLink,
  writeTrial,
} from "./store.js";

let state: string | undefined;
beforeEach(() => {
  mocks.check.mockReset();
  mocks.attach.mockReset();
  mocks.buildId = "new-build";
  vi.spyOn(launchctl, "execLaunchctl").mockResolvedValue(
    nativeExit("", "Could not find service", 113),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (state) {
    await fs.rm(state, { recursive: true, force: true });
  }
});

function installedGateway(entry?: string) {
  vi.spyOn(services, "resolveGatewayService").mockReturnValue({
    ...services.resolveGatewayService(),
    readCommand: async () =>
      entry ? { programArguments: [process.execPath, entry, "gateway"] } : null,
    hasInstalledDefinition: async () => Boolean(entry),
  });
}

async function installDirectGateway(prefix: string) {
  const serving = path.join(path.dirname(prefix), "runtime/old-build/lib/node_modules/openclaw");
  const entry = path.join(serving, "dist/index.js");
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, "");
  await fs.writeFile(path.join(serving, "package.json"), JSON.stringify({ name: "openclaw" }));
  installedGateway(entry);
  mocks.attach.mockImplementation(
    (await vi.importActual<typeof AttachLauncherModule>("./attach-launcher.js")).attachLauncher,
  );
  return serving;
}

it("resumes a pending handoff with the serving Gateway as its rollback target", async () => {
  const { env, prefix, serving: retired } = await seedPublication(true);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(prefix, "hand-off.json"));
  const pending = await publishAppRelease(env);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
  await fs.rm(retired, { recursive: true });
  const serving = await installDirectGateway(prefix);
  vi.spyOn(conversion, "stageReleaseService").mockResolvedValue();
  mocks.check.mockClear();

  const resumed = await publishAppRelease(env);
  expect(resumed).toMatchObject({ runId: pending.runId, config: pending.config });
  expect(await fs.realpath(path.resolve(prefix, resumed.previous))).toBe(
    await fs.realpath(serving),
  );
  expect(await readTrial(prefix)).toEqual(resumed);
  expect((await fs.readFile(path.join(serving, ".openclaw-launcher"), "utf8")).trim()).toBe(
    path.join(prefix, "openclaw-launcher.mjs"),
  );
  expect(mocks.check).not.toHaveBeenCalled();
});

it("keeps the recorded rollback release across an interrupted launcher switch", async () => {
  const { env, prefix, serving } = await seedPublication(true);
  mocks.attach.mockImplementation(
    (await vi.importActual<typeof AttachLauncherModule>("./attach-launcher.js")).attachLauncher,
  );
  const pending = await publishAppRelease(env);
  const slot = path.join(prefix, "openclaw");
  await switchLink(pending.target, prefix);
  await publishAppRelease(env);
  expect(await readTrial(prefix)).toEqual(pending);
  expect(await fs.realpath(slot)).toBe(await fs.realpath(path.resolve(prefix, pending.target)));
  await fs.unlink(slot);
  await publishAppRelease(env);
  expect(await readTrial(prefix)).toEqual(pending);
  expect(await fs.realpath(slot)).toBe(await fs.realpath(serving));
});

it.each(["selected", "missing"])(
  "preserves the %s release link when service staging refuses",
  async (selection) => {
    const { env, prefix, serving } = await seedPublication(true);
    const slot = path.join(prefix, "openclaw");
    const pending = selection === "missing" ? await publishAppRelease(env) : null;
    if (pending) {
      await fs.unlink(slot);
    }
    await installDirectGateway(prefix);
    vi.spyOn(conversion, "stageReleaseService").mockRejectedValue(new Error("pin mismatch"));

    await expect(publishAppRelease(env)).rejects.toThrow("pin mismatch");
    if (pending) {
      await expect(fs.lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.realpath(slot)).toBe(await fs.realpath(serving));
    }
    expect(await readTrial(prefix)).toEqual(pending);
  },
);

it("keeps the loaded launcher's release for rollback when the saved command names another build", async () => {
  mockProcessPlatform("darwin");
  const { env, prefix, serving: loaded } = await seedPublication(true);
  await installDirectGateway(prefix);
  vi.mocked(launchctl.execLaunchctl).mockImplementation(async ([, target]) =>
    nativeExit(
      [
        `${target} = {`,
        "\tstate = running",
        "\tpath = /gateway.plist",
        `\tprogram = ${process.execPath}`,
        `\targuments = {\n\t\t${process.execPath}\n\t\t${path.join(prefix, "openclaw-launcher.mjs")}\n\t\tgateway\n\t}`,
        "\tenvironment = {\n\t\tapp.mode => test\n\t}",
        "}",
      ].join("\n"),
    ),
  );
  vi.spyOn(conversion, "stageReleaseService").mockResolvedValue();
  const trial = await publishAppRelease(env);
  expect(await fs.realpath(path.resolve(prefix, trial.previous))).toBe(await fs.realpath(loaded));
});

it("refuses another installation's service on a pending retry with no release link", async () => {
  const { env, prefix, serving } = await seedPublication(true);
  const pending = await publishAppRelease(env);
  const other = { ...env, OPENCLAW_STATE_DIR: path.join(path.dirname(prefix), "other-profile") };
  const otherPrefix = resolvePrefix(other);
  await writeTrial(pending, otherPrefix);
  const entry = path.join(serving, "openclaw.mjs");
  await fs.writeFile(entry, "");
  installedGateway(entry);
  mocks.attach.mockClear();
  await expect(publishAppRelease(other)).rejects.toThrow(/gateway status --deep/);
  expect(mocks.attach).not.toHaveBeenCalled();
  expect(await readTrial(otherPrefix)).toEqual(pending);
});

async function seedPublication(converted = false) {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  const env = process.env;
  const prefix = resolvePrefix(env);
  mocks.root = path.join(state, "seed/openclaw");
  const serving = converted
    ? path.join(prefix, "releases/old-build/openclaw")
    : path.join(state, "old/openclaw");
  await fs.mkdir(mocks.root, { recursive: true });
  await fs.writeFile(path.join(mocks.root, "package.json"), "{}");
  await fs.mkdir(serving, { recursive: true });
  await fs.writeFile(path.join(serving, "package.json"), JSON.stringify({ name: "openclaw" }));
  installedGateway(converted ? path.join(prefix, "openclaw-launcher.mjs") : undefined);
  await fs.mkdir(prefix, { recursive: true });
  await fs.symlink(serving, path.join(prefix, "openclaw"));
  mocks.check.mockResolvedValue({ ok: true });
  mocks.attach.mockResolvedValue({ previous: path.relative(prefix, serving) });
  return { env, prefix, serving };
}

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
  expect(await readTrial(prefix)).toEqual(pending);
  // No Gateway started that trial; the next launch's build replaces it instead of blocking.
  const replacement = await publishAppRelease(env);
  expect(replacement).toMatchObject({ phase: "pending", buildId: "other-build" });
  expect(replacement.runId).not.toBe(pending.runId);
  await writeTrial({ ...replacement, phase: "trial" }, prefix);
  mocks.buildId = "third-build";
  await expect(publishAppRelease(env)).rejects.toThrow(
    `Update ${replacement.runId} is already running.`,
  );
  expect(await readUpdateLock(prefix)).toBeNull();
});

it("opens no store when publishing for an already-converted service", async () => {
  const { env, prefix } = await seedPublication(true);
  const realAttachment = await vi.importActual<typeof AttachLauncherModule>("./attach-launcher.js");
  mocks.attach.mockImplementation(realAttachment.attachLauncher);
  const nativeOpen = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(() => {
    throw new Error("Unexpected native store open during publication");
  });
  const workerOpen = vi
    .spyOn(SqliteWorkerBroker.prototype, "open")
    .mockRejectedValue(new Error("Unexpected worker store open during publication"));
  await expect(publishAppRelease(env)).resolves.toMatchObject({ phase: "pending" });
  expect(mocks.check).toHaveBeenCalledExactlyOnceWith(
    path.join(prefix, "releases", "new-build", "openclaw"),
    process.execPath,
    env,
    45 * 60_000,
  );
  expect(nativeOpen).not.toHaveBeenCalled();
  expect(workerOpen).not.toHaveBeenCalled();
});

it("releases the preparation lock after a failed candidate check", async () => {
  const { env, prefix } = await seedPublication();
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
  registerUpdateCli(program);
  const runtime = path.join(prefix, "runtime", "bun");
  const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
  const publish = () =>
    program.parseAsync(["update", "publish-app", "--service-runtime", runtime, "--json"], {
      from: "user",
    });
  mocks.check.mockResolvedValue({ ok: false, reason: "invalid candidate" });
  await expect(publish()).rejects.toThrow("invalid candidate");
  expect(mocks.attach).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
  expect(await readTrial(prefix)).toBeNull();
  expect(await readUpdateLock(prefix)).toBeNull();
  mocks.check.mockResolvedValue({ ok: true });
  await publish();
  expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ serviceRuntime: runtime, env }),
  );
  const trial = await readTrial(prefix);
  expect(trial).toMatchObject({ phase: "pending", buildId: "new-build" });
  expect(output).toHaveBeenCalledExactlyOnceWith(trial, 0);
});
