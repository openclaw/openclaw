import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerUpdateCli } from "../cli/update-cli.js";
import { defaultRuntime } from "../runtime.js";
import { VERSION } from "../version.js";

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
import { readTrial, resolvePrefix, writeTrial, type Trial } from "./store.js";

let state: string | undefined;
afterEach(async () => {
  vi.resetAllMocks();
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
    runId: "app-run",
    phase: "pending",
    target: path.relative(prefix, release),
    previous: path.relative(prefix, serving),
    version: VERSION,
    buildId: "new-build",
    attempts: 0,
    createdAt: 0,
  };
  await writeTrial(pending, prefix);

  const { publishAppRelease } = await import("./publish-app.js");
  await expect(publishAppRelease(env)).resolves.toEqual(pending);
  expect(mocks.check).not.toHaveBeenCalled();
  expect(await readTrial(prefix)).toEqual(pending);
});

it.each([true, false])(
  "publishes through the app CLI only after the staged release passes its check (%s)",
  async (ok) => {
    state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const prefix = resolvePrefix();
    mocks.root = path.join(state, "runtime/new-build/lib/node_modules/openclaw");
    const serving = path.join(state, "runtime/old-build/lib/node_modules/openclaw");
    const release = path.join(prefix, "releases/new-build/openclaw");
    const runtime = path.join(state, "runtime/service/bun");
    const previous = path.relative(prefix, serving);
    await Promise.all(
      [mocks.root, serving, prefix].map((dir) => fs.mkdir(dir, { recursive: true })),
    );
    await fs.writeFile(path.join(mocks.root, "entry.mjs"), "candidate");
    await fs.symlink(previous, path.join(prefix, "openclaw"));
    mocks.check.mockImplementation(async (root: string) => {
      expect(await fs.readFile(path.join(root, "entry.mjs"), "utf8")).toBe("candidate");
      expect(await readTrial(prefix)).toBeNull();
      return { ok, reason: "fixture refusal" };
    });
    mocks.attach.mockResolvedValue({ previous });
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
    const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
    registerUpdateCli(program);

    const result = program.parseAsync(
      ["update", "publish-app", "--service-runtime", runtime, "--json"],
      { from: "user" },
    );
    if (!ok) {
      await expect(result).rejects.toThrow("The new version failed its checks: fixture refusal");
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(output).not.toHaveBeenCalled();
      expect(await readTrial(prefix)).toBeNull();
    } else {
      await result;
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith({
        prefix,
        runningRoot: serving,
        serviceRuntime: runtime,
        env: process.env,
      });
      const trial = await readTrial(prefix);
      expect(trial).toMatchObject({
        phase: "pending",
        previous,
        target: path.relative(prefix, release),
        buildId: "new-build",
      });
      expect(output).toHaveBeenCalledExactlyOnceWith(trial, 0);
    }
    expect(mocks.check).toHaveBeenCalledExactlyOnceWith(
      release,
      process.execPath,
      process.env,
      45 * 60_000,
    );
    expect(await fs.readlink(path.join(prefix, "openclaw"))).toBe(previous);
  },
);
