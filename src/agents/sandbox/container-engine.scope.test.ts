import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveGatewayServiceCgroupDirectory } from "../../process/linux-exec-cgroup.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { createEnteredGate, waitForGate } from "../entered-gate.test-support.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainerRaw,
  PODMAN_SANDBOX_ENGINE,
} from "./container-engine.js";
import {
  writeFakeContainerExecutable,
  writeFakeSystemdScope,
} from "./container-engine.scope.test-support.js";
import { bindPodmanSandboxEngine } from "./podman-runtime.js";
import { readSandboxPublicGuidance } from "./public-guidance.js";
import { acquireSandboxGatewayOwner } from "./registry.test-support.js";
import { runSshSandboxCommand } from "./ssh.js";
import { captureSandboxStateOwner } from "./state-owner.js";

vi.mock("../../process/linux-exec-cgroup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/linux-exec-cgroup.js")>()),
  resolveGatewayServiceCgroupDirectory: vi.fn(),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

it.skipIf(process.platform === "win32")(
  "refuses SSH command launch when custody retires during path preparation",
  async ({ signal }) => {
    const directory = tempDirs.make("openclaw-container-custody-");
    const marker = path.join(directory, "effect");
    writeFakeContainerExecutable(
      directory,
      "docker",
      'require("node:fs").writeFileSync(process.argv.at(-1), "created");',
    );
    vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("OPENCLAW_STATE_DIR", directory);
    using lease = acquireSandboxGatewayOwner(directory);
    const owner = await captureSandboxStateOwner();
    const run = (current: typeof owner) =>
      runSshSandboxCommand({
        session: {
          command: path.join(directory, "docker"),
          configPath: "synthetic",
          host: "synthetic",
          assertCurrent: current.assertCurrent,
          prepareCurrent: current.prepareCurrent,
        },
        remoteCommand: marker,
        signal,
      });
    const gate = createEnteredGate();
    const realpath = fs.realpath;
    const lookup = vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
      await gate.wait();
      return realpath(...args);
    });
    const command = run(owner);
    try {
      await waitForGate(gate.entered, command, "physical path preparation", signal);
      lease.release();
    } finally {
      lookup.mockRestore();
      gate.release();
    }
    await expect(command).rejects.toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
    await expect(fs.readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    using _ = acquireSandboxGatewayOwner(directory);
    const next = await captureSandboxStateOwner();
    await run(next);
    expect(await fs.readFile(marker, "utf8")).toBe("created");
  },
);

it.skipIf(process.platform === "win32").for([
  {
    name: "bound local Podman",
    engine: bindPodmanSandboxEngine({ key: "local", globalArgs: [] }),
    scoped: true,
  },
  {
    name: "captured local Podman",
    engine: bindPodmanSandboxEngine({ key: "local", globalArgs: [] }),
    scoped: true,
    captured: true,
  },
  { name: "Podman discovery", engine: PODMAN_SANDBOX_ENGINE, scoped: false },
  {
    name: "remote Podman",
    engine: { ...PODMAN_SANDBOX_ENGINE, globalArgs: ["--url", "unix:///synthetic/podman.sock"] },
    scoped: false,
  },
  { name: "Docker", engine: DOCKER_SANDBOX_ENGINE, scoped: false },
  {
    name: "undelegated Podman",
    engine: bindPodmanSandboxEngine({ key: "local", globalArgs: [] }),
    scoped: false,
    delegated: false,
  },
  {
    name: "rootful Podman",
    engine: bindPodmanSandboxEngine({ key: "local", globalArgs: [] }),
    scoped: false,
    uid: 0,
  },
  {
    name: "non-Linux Podman",
    engine: bindPodmanSandboxEngine({ key: "local", globalArgs: [] }),
    scoped: false,
    platform: "darwin",
  },
] as const)("preserves process I/O and arguments for $name", async (entry, { signal }) => {
  mockProcessPlatform(("platform" in entry ? entry.platform : undefined) ?? "linux");
  vi.spyOn(process, "getuid").mockReturnValue(("uid" in entry ? entry.uid : undefined) ?? 1000);
  vi.mocked(resolveGatewayServiceCgroupDirectory).mockReturnValue(
    "delegated" in entry ? undefined : "/sys/fs/cgroup/system.slice/openclaw.service",
  );
  const directory = tempDirs.make("openclaw-container-scope-");
  writeFakeSystemdScope(directory);
  writeFakeContainerExecutable(
    directory,
    entry.engine.command,
    `
const input = require("node:fs").readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input, scoped: process.env.OPENCLAW_TEST_USER_SCOPE === "true", invocation: process.env.INVOCATION_ID, userBus: process.env.DBUS_SESSION_BUS_ADDRESS, preload: process.env.LD_PRELOAD ?? null, allocator: process.env.MALLOC_CONF ?? null }));
process.stderr.write("engine-stderr");
process.exitCode = 7;
`,
  );
  vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("INVOCATION_ID", "gateway-invocation");
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
  vi.stubEnv("OPENCLAW_TEST_USER_SCOPE", undefined);
  vi.stubEnv("LD_PRELOAD", "/synthetic/libjemalloc.so.2");
  vi.stubEnv("MALLOC_CONF", "background_thread:true");
  const baseEnv = "captured" in entry ? { ...process.env } : undefined;
  const args = ["exec", "$HOME", "space 'quotes' ${HOME}"];
  const result = await execContainerRaw({ ...entry.engine, baseEnv }, args, {
    input: "input\u0000bytes",
    allowFailure: true,
    signal,
  });
  expect(result.code).toBe(7);
  expect(result.stderr.toString()).toBe("engine-stderr");
  expect(JSON.parse(result.stdout.toString())).toEqual({
    args: [...(entry.engine.globalArgs ?? []), ...args],
    input: "input\u0000bytes",
    scoped: entry.scoped,
    invocation: "gateway-invocation",
    userBus: "unix:path=/run/user/1000/bus",
    preload: null,
    allocator: null,
  });
  expect(process.env.INVOCATION_ID).toBe("gateway-invocation");
  expect(baseEnv?.OPENCLAW_TEST_USER_SCOPE).toBeUndefined();
  expect(process.env.MALLOC_CONF).toBe("background_thread:true");
  expect(baseEnv?.LD_PRELOAD).toBe("captured" in entry ? "/synthetic/libjemalloc.so.2" : undefined);
});

it.skipIf(process.platform !== "linux")(
  "identifies a non-executable systemd-run before Podman starts",
  async () => {
    vi.spyOn(process, "getuid").mockReturnValue(1000);
    vi.mocked(resolveGatewayServiceCgroupDirectory).mockReturnValue(
      "/sys/fs/cgroup/system.slice/openclaw.service",
    );
    const directory = tempDirs.make("openclaw-scope-permission-");
    await fs.writeFile(path.join(directory, "systemd-run"), "", { mode: 0o600 });
    const engine = {
      ...PODMAN_SANDBOX_ENGINE,
      globalArgs: ["--remote=false"],
      baseEnv: { PATH: directory },
    };
    const failure = await execContainerRaw(engine, ["exec", "sandbox", "true"], {
      allowFailure: true,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "EACCES" });
    expect(readSandboxPublicGuidance(failure)).toBe(
      "Podman scope could not start. Ask the operator to check the Gateway service account’s execute permissions for systemd-run.",
    );
  },
);
