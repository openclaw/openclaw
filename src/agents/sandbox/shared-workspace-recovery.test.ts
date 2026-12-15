import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { c as createTar, Parser } from "tar/raw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runWithSpawnBroker } from "../../process/spawn-broker/context.js";
import { useSpawnBrokerTestFixture } from "../../process/spawn-broker/host.test-support.js";
import { supportsSpawnBrokerCommandTransport } from "../../process/spawn-broker/pipe.js";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { resolveSandboxRecoverableTmpfsMounts } from "./mount-plan.js";
import type { SharedWorkspaceMigration } from "./shared-workspace-migration.types.js";
import { startSharedWorkspaceRecoveryHelper } from "./shared-workspace-recovery-helper.js";
import { preserveSharedWorkspaceRuntime } from "./shared-workspace-recovery.js";

const archiveExit = vi.hoisted(() => ({ code: 1, wait: false, data: "", stderr: false }));
const archiveArgs = vi.hoisted(() => [] as string[][]);
const helperId = "2".repeat(64);
const startBroker = useSpawnBrokerTestFixture(afterEach);
vi.mock("./shared-workspace-recovery-helper.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-workspace-recovery-helper.js")>()),
  startSharedWorkspaceRecoveryHelper: vi.fn(async () => "2".repeat(64)),
}));
vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
}));
vi.mock("./mount-plan.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mount-plan.js")>()),
  resolveSandboxRecoverableTmpfsMounts: vi.fn(async () => [] as string[]),
}));
vi.mock("./container-inspect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-inspect.js")>()),
  containerState: vi.fn(),
}));
vi.mock("../../process/spawn-to-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../process/spawn-to-file.js")>();
  return {
    ...actual,
    spawnProcessToFile: (
      _command: string,
      _args: string[],
      options: Parameters<typeof actual.spawnProcessToFile>[2],
      output: Parameters<typeof actual.spawnProcessToFile>[3],
      before: Parameters<typeof actual.spawnProcessToFile>[4],
    ) => {
      archiveArgs.push(_args);
      return actual.spawnProcessToFile(
        process.execPath,
        [
          "-e",
          `${archiveExit.stderr ? "require('node:fs').writeSync(2,'x'.repeat(512*1024));" : ""}process.stdout.write(Buffer.from(${JSON.stringify(archiveExit.data)},'base64'));${archiveExit.wait ? "setInterval(()=>{},1000)" : `process.exit(${archiveExit.code})`}`,
        ],
        options,
        output,
        before,
      );
    },
  };
});

let directory: string;
let migration: SharedWorkspaceMigration;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-recovery-"));
  await fs.writeFile(path.join(directory, "fixture"), "recovery-data");
  await createTar({ cwd: directory, file: path.join(directory, "fixture.tar") }, ["fixture"]);
  archiveExit.data = (await fs.readFile(path.join(directory, "fixture.tar"))).toString("base64");
  vi.stubEnv("OPENCLAW_STATE_DIR", directory);
  archiveExit.code = 1;
  archiveExit.wait = false;
  archiveExit.stderr = false;
  archiveArgs.length = 0;
  vi.mocked(startSharedWorkspaceRecoveryHelper).mockReset().mockResolvedValue(helperId);
  vi.mocked(resolveSandboxRecoverableTmpfsMounts).mockReset().mockResolvedValue([]);
  vi.mocked(execContainer).mockClear();
  migration = {
    key: "test",
    phase: "pending",
    rootDir: directory,
    kind: "container",
    containerName: "legacy-shared",
    createdAtMs: 1,
    id: "1".repeat(64),
    engineId: "docker",
    recoveryDirectory: path.join(directory, "workspace-recovery", "test"),
    files: [],
  };
  vi.mocked(containerState).mockResolvedValue({
    exists: true,
    running: false,
    paused: false,
    id: migration.id,
    readOnlyRoot: true,
    configHash: null,
    sessionKey: "shared",
    sharedWorkspaceCutover: false,
    mounts: [],
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

it.each(["initial", "resumed", "pause"] as const)(
  "retains recovery work when the %s engine operation times out",
  async (operation) => {
    const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
    const deadline = new AbortController();
    const failure = new Error(`${operation} recovery probe timed out`);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const fail = (signal?: AbortSignal) => {
      if (!signal) {
        throw new Error("Recovery operation has no deadline");
      }
      deadline.abort(failure);
      signal.throwIfAborted();
    };
    let inspections = 0;
    vi.mocked(containerState).mockImplementation(async (_engine, _id, options) => {
      inspections++;
      if (operation === "initial" || (operation === "resumed" && inspections === 2)) {
        fail(options?.signal);
      }
      return { ...initial, running: operation === "pause" };
    });
    if (operation === "resumed") {
      migration.pausedByMigration = true;
    }
    if (operation === "pause") {
      vi.mocked(execContainer).mockImplementationOnce(async (_engine, args, options) => {
        expect(args).toEqual(["pause", migration.id]);
        fail(options?.signal);
        return { code: 0, stdout: "", stderr: "" };
      });
    }
    const remove = vi.fn();
    const resume = vi.fn(async () => {});
    try {
      await expect(
        preserveSharedWorkspaceRuntime({
          engine: DOCKER_SANDBOX_ENGINE,
          migration,
          assertCurrent: () => {},
          recovered: async () => {},
          remove,
          resume,
          cleanupHelper: async () => {},
        }),
      ).rejects.toBe(failure);
      expect(remove).not.toHaveBeenCalled();
      if (operation !== "initial") {
        expect(resume).toHaveBeenCalledWith(expect.objectContaining({ pausedByMigration: false }));
      }
    } finally {
      timeout.mockRestore();
    }
  },
);

it.each(["configured", "canonical"] as const)(
  "recovers an existing %s receipt beneath a symlinked state directory",
  async (spelling) => {
    const realState = path.join(directory, "real-state");
    const alias = path.join(directory, "state-alias");
    await fs.mkdir(realState);
    await fs.symlink(realState, alias, "junction");
    vi.stubEnv("OPENCLAW_STATE_DIR", alias);
    migration.recoveryDirectory = path.join(
      spelling === "configured" ? alias : realState,
      "workspace-recovery",
      "test",
    );
    archiveExit.code = 0;
    const receipts: SharedWorkspaceMigration[] = [];
    const remove = vi.fn();
    await preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async (receipt) => {
        receipts.push(receipt);
      },
      remove,
      resume: async () => {},
      cleanupHelper: async () => {},
    });
    const receipt = receipts.at(-1)!;
    expect(receipt.phase).toBe("recovered");
    expect(receipt.recoveryDirectory).toBe(migration.recoveryDirectory);
    expect(receipt.files).toHaveLength(2);
    for (const file of receipt.files) {
      expect(file.path.startsWith(`${await fs.realpath(realState)}${path.sep}`)).toBe(true);
      expect((await fs.stat(file.path)).size).toBe(file.bytes);
    }
    expect(remove).toHaveBeenCalledOnce();
  },
);

it.skipIf(!supportsSpawnBrokerCommandTransport())(
  "publishes complete recovery archives through the Gateway spawn broker",
  async () => {
    const broker = await startBroker();
    archiveExit.code = 0;
    archiveExit.stderr = true;
    const receipts: SharedWorkspaceMigration[] = [];
    const remove = vi.fn();
    await runWithSpawnBroker(broker, () =>
      preserveSharedWorkspaceRuntime({
        engine: DOCKER_SANDBOX_ENGINE,
        migration,
        assertCurrent: () => {},
        recovered: async (receipt) => {
          receipts.push(receipt);
        },
        remove,
        resume: async () => {},
        cleanupHelper: async () => {},
      }),
    );
    const receipt = receipts.at(-1)!;
    expect(receipt.phase).toBe("recovered");
    expect(receipt.files).toHaveLength(2);
    for (const file of receipt.files) {
      expect((await fs.stat(file.path)).size).toBe(file.bytes);
    }
    expect(remove).toHaveBeenCalledOnce();
  },
);

it.each(["escape", "nested-alias"] as const)(
  "retains the runtime when a recovery receipt uses %s",
  async (kind) => {
    const stateDir = path.join(directory, "state");
    const outside = path.join(directory, "outside");
    await fs.mkdir(stateDir);
    await fs.mkdir(outside);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    if (kind === "nested-alias") {
      await fs.symlink(outside, path.join(stateDir, "workspace-recovery"), "junction");
    }
    migration.recoveryDirectory =
      kind === "escape"
        ? path.join(outside, "test")
        : path.join(stateDir, "workspace-recovery", "test");
    archiveExit.code = 0;
    const recovered = vi.fn();
    const remove = vi.fn();
    await expect(
      preserveSharedWorkspaceRuntime({
        engine: DOCKER_SANDBOX_ENGINE,
        migration,
        assertCurrent: () => {},
        recovered,
        remove,
        resume: async () => {},
        cleanupHelper: async () => {},
      }),
    ).rejects.toThrow();
    expect(await fs.readdir(outside)).toEqual([]);
    expect(recovered).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  },
);

it("reclaims an unsuccessful archive attempt before retry", async () => {
  const recovered = vi.fn();
  const remove = vi.fn();
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered,
      remove,
      resume: async () => {},
      cleanupHelper: async () => {},
    }),
  ).rejects.toThrow("Sandbox recovery archive failed");
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
  expect(recovered).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("retains published recovery files when physical removal fails", async () => {
  archiveExit.code = 0;
  const receipts: SharedWorkspaceMigration[] = [];
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async (receipt) => {
        receipts.push(receipt);
      },
      remove: async () => {
        throw new Error("engine unavailable");
      },
      resume: async () => {},
      cleanupHelper: async () => {},
    }),
  ).rejects.toThrow("engine unavailable");
  const receipt = receipts.at(-1)!;
  expect(receipt.phase).toBe("recovered");
  expect(receipt.files).toHaveLength(2);
  for (const file of receipt.files) {
    expect((await fs.stat(file.path)).size).toBe(file.bytes);
  }
});

it.each(supportsSpawnBrokerCommandTransport() ? [false, true] : [false])(
  "cancels its archive process and reclaims unpublished output after access is lost (broker=%s)",
  async (brokered) => {
    archiveExit.wait = true;
    const controller = new AbortController();
    const recovered = vi.fn();
    const remove = vi.fn();
    const broker = brokered ? await startBroker() : undefined;
    const result = runWithSpawnBroker(broker, () =>
      preserveSharedWorkspaceRuntime({
        engine: DOCKER_SANDBOX_ENGINE,
        migration,
        signal: controller.signal,
        assertCurrent: () => controller.signal.throwIfAborted(),
        recovered,
        remove,
        resume: async () => {},
        cleanupHelper: async () => {},
      }),
    );
    const rejected = expect(result).rejects.toThrow();
    await vi.waitFor(async () => {
      const attempts = await fs.readdir(migration.recoveryDirectory);
      const files = await fs.readdir(path.join(migration.recoveryDirectory, attempts[0]!));
      const partial = files.find((file) => file.endsWith(".partial"));
      expect(partial).toBeDefined();
      expect(
        (await fs.stat(path.join(migration.recoveryDirectory, attempts[0]!, partial!))).size,
      ).toBeGreaterThan(0);
    });
    controller.abort();
    await rejected;
    expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
    expect(recovered).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  },
);

it("restores a runtime paused by a cancelled recovery", async () => {
  archiveExit.wait = true;
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  vi.mocked(containerState).mockResolvedValue({ ...initial, running: true });
  const controller = new AbortController();
  const remove = vi.fn();
  const resume = vi.fn(async () => {});
  const result = preserveSharedWorkspaceRuntime({
    engine: DOCKER_SANDBOX_ENGINE,
    migration,
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
    recovered: async () => {},
    remove,
    resume,
    cleanupHelper: async () => {},
  });
  const rejected = expect(result).rejects.toThrow();
  await vi.waitFor(async () => {
    expect(vi.mocked(execContainer)).toHaveBeenCalledWith(
      DOCKER_SANDBOX_ENGINE,
      ["pause", migration.id],
      expect.anything(),
    );
    const attempts = await fs.readdir(migration.recoveryDirectory);
    const files = await fs.readdir(path.join(migration.recoveryDirectory, attempts[0]!));
    expect(files.some((file) => file.endsWith(".partial"))).toBe(true);
  });
  controller.abort();
  await rejected;
  expect(resume).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ pausedByMigration: false }));
  expect(remove).not.toHaveBeenCalled();
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
});

it("captures tmpfs through the trusted helper only after pausing the target", async () => {
  archiveExit.code = 0;
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  if (!initial.exists) {
    throw new Error("Missing recovery fixture runtime");
  }
  const mounts = [
    { type: "tmpfs", source: "", destination: "/tmp", writable: true },
    { type: "bind", source: "/dev/shm/host", destination: "/tmp/host", writable: false },
    { type: "volume", source: "data", destination: "/tmp/volume", writable: true },
    { type: "bind", source: "/host", destination: "/external", writable: false },
  ];
  vi.mocked(containerState).mockResolvedValue({
    ...initial,
    running: true,
    readOnlyRoot: false,
    mounts,
  });
  const events: string[] = [];
  vi.mocked(startSharedWorkspaceRecoveryHelper).mockImplementationOnce(async () => {
    events.push("helper");
    return helperId;
  });
  vi.mocked(execContainer).mockImplementationOnce(async (_engine, args) => {
    expect(args).toEqual(["pause", migration.id]);
    events.push("pause");
    return { code: 0, stdout: "", stderr: "" };
  });
  vi.mocked(resolveSandboxRecoverableTmpfsMounts).mockImplementationOnce(async (params) => {
    expect(params).toMatchObject({
      containerName: helperId,
      mountInfoPath: "/proc/1/mountinfo",
      mounts,
    });
    events.push("mountinfo");
    return ["/tmp"];
  });
  await preserveSharedWorkspaceRuntime({
    engine: DOCKER_SANDBOX_ENGINE,
    migration,
    assertCurrent: () => {},
    recovered: async (receipt) => {
      if (receipt.phase === "recovered") {
        expect(receipt.files).toHaveLength(4);
        events.push("receipt");
      }
    },
    cleanupHelper: async (id) => {
      expect(id).toBe(helperId);
      events.push("cleanup");
    },
    remove: async () => {
      events.push("remove");
    },
    resume: async () => {
      events.push("resume");
    },
  });
  expect(events).toEqual([
    "helper",
    "pause",
    "mountinfo",
    "receipt",
    "cleanup",
    "remove",
    "resume",
  ]);
  expect(archiveArgs[0]).toEqual([
    "exec",
    "--user",
    "0",
    helperId,
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    "LC_ALL=C",
    "/bin/tar",
    "--one-file-system",
    "--anchored",
    "--no-wildcards",
    "--exclude=tmp/host",
    "--exclude=tmp/volume",
    "-C",
    "/proc/1/root",
    "-cf",
    "-",
    "--",
    "tmp",
  ]);
  expect(archiveArgs[1]).toContain("--one-file-system");
  expect(archiveArgs[1]).toContain("/proc/1/root");
  expect(archiveArgs[1]?.at(-1)).toBe(".");
  expect(archiveArgs[2]).toEqual(["export", migration.id]);
});

it("retains a stopped writable root until trusted capture is possible", async () => {
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  if (!initial.exists) {
    throw new Error("Missing recovery fixture runtime");
  }
  vi.mocked(containerState).mockResolvedValue({ ...initial, readOnlyRoot: false });
  const remove = vi.fn();
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async () => {},
      cleanupHelper: async () => {},
      remove,
      resume: async () => {},
    }),
  ).rejects.toThrow("stopped writable root");
  expect(remove).not.toHaveBeenCalled();
  expect(archiveArgs).toEqual([]);
});

it("resumes and retains a runtime whose mount ownership cannot be established", async () => {
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  if (!initial.exists) {
    throw new Error("Missing recovery fixture runtime");
  }
  vi.mocked(containerState).mockResolvedValue({ ...initial, running: true });
  vi.mocked(resolveSandboxRecoverableTmpfsMounts).mockRejectedValueOnce(
    new Error("Cannot establish legacy sandbox mount ownership"),
  );
  const remove = vi.fn();
  const resume = vi.fn(async () => {});
  const cleanupHelper = vi.fn(async () => {});
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async () => {},
      remove,
      resume,
      cleanupHelper,
    }),
  ).rejects.toThrow("Cannot establish legacy sandbox mount ownership");
  expect(remove).not.toHaveBeenCalled();
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ pausedByMigration: false }));
  expect(cleanupHelper).toHaveBeenCalledWith(helperId);
  expect(archiveArgs).toEqual([]);
});

it("rejects a malformed archive even when its exporter exits successfully", async () => {
  archiveExit.code = 0;
  archiveExit.data = Buffer.from("not-a-tar").toString("base64");
  const remove = vi.fn();
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async () => {},
      cleanupHelper: async () => {},
      remove,
      resume: async () => {},
    }),
  ).rejects.toThrow();
  expect(remove).not.toHaveBeenCalled();
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
});

it.each([0, 100, 512])(
  "rejects a valid entry followed by only %s bytes of tar termination",
  async (tail) => {
    archiveExit.code = 0;
    const bytes = Buffer.from(archiveExit.data, "base64");
    const parser = new Parser({ strict: true });
    parser.push(bytes);
    let event;
    do {
      event = parser.next();
      expect(event).toBeDefined();
    } while (event?.type !== "end");
    archiveExit.data = bytes.subarray(0, parser.offset - 512 + tail).toString("base64");
    const remove = vi.fn();
    await expect(
      preserveSharedWorkspaceRuntime({
        engine: DOCKER_SANDBOX_ENGINE,
        migration,
        assertCurrent: () => {},
        recovered: async () => {},
        cleanupHelper: async () => {},
        remove,
        resume: async () => {},
      }),
    ).rejects.toThrow("tar terminator");
    expect(remove).not.toHaveBeenCalled();
    expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
  },
);

it("resumes the runtime when admission is cancelled during archive validation", async () => {
  archiveExit.code = 0;
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  vi.mocked(containerState).mockResolvedValue({ ...initial, running: true });
  const controller = new AbortController();
  const remove = vi.fn();
  const resume = vi.fn(async () => {});
  // oxlint-disable-next-line typescript/unbound-method -- The spy invokes the saved method with its Parser receiver.
  const original = Parser.prototype.next;
  const next = vi.spyOn(Parser.prototype, "next").mockImplementation(function (this: Parser) {
    const event = original.call(this);
    if (event?.type === "entry") {
      controller.abort();
    }
    return event;
  });
  try {
    await expect(
      preserveSharedWorkspaceRuntime({
        engine: DOCKER_SANDBOX_ENGINE,
        migration,
        assertCurrent: () => controller.signal.throwIfAborted(),
        signal: controller.signal,
        recovered: async () => {},
        cleanupHelper: async () => {},
        remove,
        resume,
      }),
    ).rejects.toThrow();
  } finally {
    next.mockRestore();
  }
  expect(remove).not.toHaveBeenCalled();
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ pausedByMigration: false }));
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
});

it("retains the runtime when the recovery helper cannot start", async () => {
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  vi.mocked(containerState).mockResolvedValue({ ...initial, running: true });
  vi.mocked(startSharedWorkspaceRecoveryHelper).mockRejectedValueOnce(
    new Error("image unavailable"),
  );
  const remove = vi.fn();
  const resume = vi.fn();
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async () => {},
      cleanupHelper: async () => {},
      remove,
      resume,
    }),
  ).rejects.toThrow("image unavailable");
  expect(remove).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(vi.mocked(execContainer)).not.toHaveBeenCalled();
  expect(await fs.readdir(migration.recoveryDirectory)).toEqual([]);
});

it("resumes the retained runtime even when helper cleanup fails", async () => {
  archiveExit.code = 0;
  const initial = await containerState(DOCKER_SANDBOX_ENGINE, migration.id);
  vi.mocked(containerState).mockResolvedValue({ ...initial, running: true });
  const cleanupHelper = vi.fn(async () => {
    throw new Error("helper removal failed");
  });
  const remove = vi.fn();
  const resume = vi.fn(async () => {});
  await expect(
    preserveSharedWorkspaceRuntime({
      engine: DOCKER_SANDBOX_ENGINE,
      migration,
      assertCurrent: () => {},
      recovered: async () => {},
      cleanupHelper,
      remove,
      resume,
    }),
  ).rejects.toThrow("helper removal failed");
  expect(cleanupHelper).toHaveBeenCalledTimes(2);
  expect(remove).not.toHaveBeenCalled();
  expect(resume).toHaveBeenCalledWith(
    expect.objectContaining({ phase: "recovered", pausedByMigration: false }),
  );
});
