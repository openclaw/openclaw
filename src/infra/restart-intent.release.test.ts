import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ packageRoot: vi.fn(), readOwner: vi.fn() }));
vi.mock("./openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-root.js")>()),
  resolveOpenClawPackageRoot: mocks.packageRoot,
}));
vi.mock("./gateway-owner-lease.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-owner-lease.js")>()),
  readGatewayOwnerLeaseAsync: mocks.readOwner,
}));

import { prepareGatewayRestartIntentLegacyProcess } from "./restart-intent.js";

const tempDirs: string[] = [];

function createInstallation() {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-restart-intent-release-")),
  );
  tempDirs.push(dir);
  const prefix = path.join(dir, "git-install");
  const release = (id: string) => path.join(prefix, "releases", id, "openclaw");
  for (const id of ["previous", "serving"]) {
    fs.mkdirSync(path.join(release(id), "dist"), { recursive: true });
    fs.writeFileSync(path.join(release(id), "package.json"), '{"name":"openclaw"}');
    fs.writeFileSync(path.join(release(id), "dist", "index.js"), "");
  }
  fs.symlinkSync(release("serving"), path.join(prefix, "openclaw"), "junction");
  const launcher = path.join(prefix, "openclaw-launcher.mjs");
  fs.writeFileSync(launcher, "");
  return { dir, launcher, release };
}

function prepare(
  installation: ReturnType<typeof createInstallation>,
  options?: { deadline: number; onWait: () => void },
) {
  mocks.readOwner.mockResolvedValueOnce(undefined).mockResolvedValue({ state: "live" });
  return prepareGatewayRestartIntentLegacyProcess({
    env: { ...process.env, OPENCLAW_STATE_DIR: installation.dir },
    command: { programArguments: [process.execPath, installation.launcher, "gateway"] },
    runtimePid: process.pid,
    readRuntime: async () => ({ status: "running", pid: process.pid }),
    assertCurrent: () => {},
    ...options,
  });
}

afterEach(() => {
  mocks.readOwner.mockReset();
  mocks.packageRoot.mockReset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["previous", "serving"])(
  "waits for its own Gateway when the command runs from the %s release",
  async (id) => {
    const installation = createInstallation();
    mocks.packageRoot.mockResolvedValue(installation.release(id));
    await expect(prepare(installation)).resolves.toMatchObject({ pid: process.pid });
  },
);

it("does not wait for the Gateway of another installation", async () => {
  mocks.packageRoot.mockResolvedValue(createInstallation().release("previous"));
  await expect(prepare(createInstallation())).resolves.toBeUndefined();
});

it("stops looking once the shared deadline has passed", async () => {
  const installation = createInstallation();
  mocks.packageRoot.mockResolvedValue(installation.release("serving"));
  const onWait = vi.fn();
  const looking = prepare(installation, { deadline: performance.now(), onWait });
  mocks.readOwner.mockReset().mockResolvedValue(undefined);
  await expect(looking).resolves.toBeUndefined();
  expect(onWait).not.toHaveBeenCalled();
});
