import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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
import { publishAppRelease } from "./publish-app.js";
import { readTrial, resolvePrefix, writeTrial, type Trial } from "./store.js";

let state: string | undefined;
afterEach(async () => {
  vi.clearAllMocks();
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

  await expect(publishAppRelease(env)).resolves.toEqual(pending);
  expect(mocks.check).not.toHaveBeenCalled();
  expect(await readTrial(prefix)).toEqual(pending);
});
