import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import {
  formatChildRuntimeSpawnWarning,
  prepareChildRuntimeViability,
  probeChildRuntimeExecutable,
} from "./child-runtime-viability.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn(actual.execFile),
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
  };
});

const directories = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(!supportsSpawnBrokerCommandTransport())(
  "keeps a working runtime available when the broker temporary directory disappears",
  async () => {
    const directory = directories.make("oc-runtime-temp-", "/tmp");
    const execPath = path.join(directory, "node");
    const temporary = path.join(directory, "temporary");
    const wrapper = path.join(directory, "broker.mts");
    await fs.symlink(process.execPath, execPath);
    await fs.mkdir(temporary, { mode: 0o700 });
    await fs.writeFile(
      wrapper,
      `process.env.TMPDIR = ${JSON.stringify(temporary)};
       await import(${JSON.stringify(new URL("../process/spawn-broker/worker.ts", import.meta.url).href)});`,
    );
    const broker = createSpawnBrokerHost({ workerUrl: pathToFileURL(wrapper) });
    try {
      await broker.ready();
      await fs.rm(temporary, { recursive: true });
      await runWithSpawnBroker(broker, async () => {
        await expect(probeChildRuntimeExecutable(execPath)).rejects.toMatchObject({
          code: "ENOENT",
          syscall: "mkdtemp",
        });
        expect((await prepareChildRuntimeViability({ execPath })).publish()).toEqual({
          execPath,
          available: true,
        });
        await fs.mkdir(temporary, { mode: 0o700 });
        await expect(probeChildRuntimeExecutable(execPath)).resolves.toMatchObject({
          status: 0,
          stdout: expect.stringMatching(/\d+\.\d+/),
        });
      });
    } finally {
      await broker.close();
    }
  },
);

it.skipIf(!supportsSpawnBrokerCommandTransport()).each(["removed", "loader failure"])(
  "probes through the broker on every observation and detects a runtime %s",
  async (failure) => {
    const directory = directories.make("openclaw-runtime-broker-");
    const execPath = path.join(directory, "node");
    await fs.symlink(process.execPath, execPath);
    const broker = createSpawnBrokerHost();
    try {
      await broker.ready();
      const probes = vi.spyOn(broker, "spawnExeca");
      vi.mocked(execFile).mockClear();
      vi.mocked(spawn).mockClear();
      vi.mocked(spawnSync).mockClear();
      await runWithSpawnBroker(broker, async () => {
        for (let observation = 0; observation < 2; observation++) {
          expect((await prepareChildRuntimeViability({ execPath })).publish()).toEqual({
            execPath,
            available: true,
          });
        }
        if (failure === "removed") {
          await broker.close();
        }
        await fs.unlink(execPath);
        if (failure === "loader failure") {
          await fs.writeFile(
            execPath,
            "#!/bin/sh\necho 'node: error while loading shared libraries: libfixture.so' >&2\nexit 127\n",
            { mode: 0o700 },
          );
        }
        expect((await prepareChildRuntimeViability({ execPath })).publish()).toEqual({
          execPath,
          available: false,
        });
      });
      expect(execFile).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(probes).toHaveBeenCalledTimes(3);
    } finally {
      await broker.close();
    }
  },
);

it("diagnoses a failed launch without synchronous runtime filesystem checks", async () => {
  const error = Object.assign(new Error("synthetic child launch failure"), {
    code: "EACCES",
    path: process.execPath,
  });
  let calls;
  let warning;
  {
    using filesystem = observeMainThreadFs();
    expect((await prepareChildRuntimeViability()).publish().available).toBe(true);
    warning = await formatChildRuntimeSpawnWarning(error);
    calls = filesystem.stacks().filter(({ stack }) => stack.includes("child-runtime-viability"));
  }
  expect(warning).toBeUndefined();
  expect(error).toMatchObject({ code: "EACCES", path: process.execPath });
  expect(calls).toEqual([]);
});

it("hides the probe console window on the direct probe path", async () => {
  vi.mocked(execFile).mockClear();
  expect((await prepareChildRuntimeViability()).publish().available).toBe(true);
  expect(execFile).toHaveBeenCalledWith(
    process.execPath,
    ["--version"],
    expect.objectContaining({ windowsHide: true }),
    expect.any(Function),
  );
});

it.skipIf(!supportsSpawnBrokerCommandTransport())(
  "hides the probe console window on the broker probe path",
  async () => {
    const broker = createSpawnBrokerHost();
    try {
      await broker.ready();
      const probes = vi.spyOn(broker, "spawnExeca");
      await runWithSpawnBroker(broker, async () => {
        expect((await prepareChildRuntimeViability()).publish().available).toBe(true);
      });
      expect(probes).toHaveBeenCalledWith(
        [process.execPath, "--version"],
        expect.objectContaining({ windowsHide: true }),
      );
    } finally {
      await broker.close();
    }
  },
);
