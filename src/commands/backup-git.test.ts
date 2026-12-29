import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import * as lifecycleWriteCustody from "../infra/lifecycle-write-custody.js";
import { readLifecycleWriteCustody } from "../infra/lifecycle-write-custody.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { createRuntimeEnv } from "../test-utils/plugin-runtime-env.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:fs") & { default: typeof import("node:fs") }
  >();
  const overrides = { existsSync: vi.fn(actual.existsSync) };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});
const { existsSync: nativeExistsSync } = await vi.importActual<typeof import("node:fs")>("node:fs");

const mocks = vi.hoisted(() => ({
  createGitBackup: vi.fn(),
  initializeGitBackupRepository: vi.fn(),
  readGitBackupLog: vi.fn(),
  getRuntimeConfig: vi.fn(),
  recordBackupRunOutcome: vi.fn(),
  restoreGitBackupRef: vi.fn(),
  verifyGitBackupRef: vi.fn(),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  const { createTestConfigReadMocks } = await import("./test-runtime-config-helpers.js");
  return {
    ...actual,
    ...createTestConfigReadMocks(mocks, "getRuntimeConfig"),
    readConfigFileSnapshot: async () => ({ config: mocks.getRuntimeConfig() }),
  };
});

vi.mock("../snapshot/git-backup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../snapshot/git-backup.js")>()),
  createGitBackup: mocks.createGitBackup,
  initializeGitBackupRepository: mocks.initializeGitBackupRepository,
  readGitBackupLog: mocks.readGitBackupLog,
  restoreGitBackupRef: mocks.restoreGitBackupRef,
  verifyGitBackupRef: mocks.verifyGitBackupRef,
}));

// mock-isolation: Git backup settlement uses a controlled outcome; routing has real-ledger coverage.
vi.mock("../cli/local-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/local-state-owner.js")>()),
  runWithLocalStateOwner: mocks.recordBackupRunOutcome,
}));

import {
  backupGitCreateCommand,
  backupGitInitCommand,
  backupGitLogCommand,
  backupGitRestoreCommand,
  backupGitVerifyCommand,
} from "./backup-git.js";

function create(
  options: Parameters<typeof backupGitCreateCommand>[1],
  runtime = createTestRuntime(),
) {
  return backupGitCreateCommand(runtime, { repository: "/tmp/repository", ...options });
}

function restore(
  options: Parameters<typeof backupGitRestoreCommand>[1],
  runtime: Parameters<typeof backupGitRestoreCommand>[0] = createTestRuntime(),
) {
  return backupGitRestoreCommand(runtime, { repository: "/tmp/repository", ...options });
}

function verify(
  options: Parameters<typeof backupGitVerifyCommand>[1],
  runtime = createTestRuntime(),
) {
  return backupGitVerifyCommand(runtime, { repository: "/tmp/repository", ...options });
}

describe("Git backup command agent selection", () => {
  beforeEach(() => {
    mocks.initializeGitBackupRepository.mockReset();
    mocks.readGitBackupLog.mockReset();
    mocks.createGitBackup.mockReset().mockResolvedValue({
      commit: "backup-commit",
      noChanges: false,
      pushed: false,
      warnings: [],
      repositoryPath: "/tmp/repository",
    });
    mocks.getRuntimeConfig.mockReset().mockReturnValue({
      agents: { entries: { main: {}, "ops-team": {} } },
    });
    mocks.recordBackupRunOutcome.mockReset();
    const databasePath = resolveOpenClawStateSqlitePath();
    vi.mocked(existsSync)
      .mockReset()
      .mockImplementation((value) => value === databasePath || nativeExistsSync(value));
    mocks.restoreGitBackupRef.mockReset().mockResolvedValue({
      commit: "backup-commit",
      excludedTables: [],
      excludedConfigStateKeyPrefixes: [],
      targetPath: "/tmp/restored.sqlite",
    });
    mocks.verifyGitBackupRef.mockReset().mockResolvedValue({
      commit: "backup-commit",
      tables: [],
      manifest: { schemaVersion: 1, userVersion: 29 },
    });
    vi.spyOn(fs, "realpath").mockImplementation(async (value) => path.resolve(String(value)));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("escapes repository and commit text while preserving JSON values", async () => {
    const repositoryPath = "/tmp/café\x1b[31m\nforged\tpath\r\x00\x85end";
    const entries = [
      { commit: "a".repeat(40), date: "2026-10-23T00:00:00Z", message: "café\x1b[2J\tforged" },
    ];
    mocks.initializeGitBackupRepository.mockResolvedValue({ repositoryPath });
    mocks.readGitBackupLog.mockResolvedValue(entries);
    const runtime = createRuntimeEnv();
    await backupGitInitCommand(runtime, { repository: repositoryPath });
    expect(runtime.log).toHaveBeenLastCalledWith(
      "Git backup repository ready: /tmp/café\\nforged\\tpath\\rend",
    );
    await backupGitLogCommand(runtime, { repository: repositoryPath });
    expect(runtime.log).toHaveBeenLastCalledWith(
      `${"a".repeat(40)}\t2026-10-23T00:00:00Z\tcafé\\tforged`,
    );
    await backupGitLogCommand(runtime, { repository: repositoryPath, json: true });
    expect(runtime.writeJson).toHaveBeenCalledWith({ repositoryPath, entries }, 2);
  });

  it("escapes restore paths and omission diagnostics without rewriting the result", async () => {
    const result = {
      commit: "backup-commit",
      targetPath: "/tmp/café\x1b[31m\nrestored",
      excludedTables: ["café\x1b[2J\nforged-table"],
      excludedConfigStateKeyPrefixes: ["café\x1b[31m\tforged-key"],
    };
    mocks.restoreGitBackupRef.mockResolvedValue(result);
    const runtime = createRuntimeEnv();
    await restore({ global: true, target: result.targetPath }, runtime);
    expect(runtime.log).toHaveBeenCalledWith(
      "Git backup restored: /tmp/café\\nrestored (backup-commit)",
    );
    expect(runtime.error).toHaveBeenCalledWith(
      "Warning: this redacted backup omits tables: café\\nforged-table",
    );
    expect(runtime.error).toHaveBeenCalledWith(
      "Warning: this redacted backup omits machine-state values under: café\\tforged-key",
    );
    await restore({ global: true, target: result.targetPath, json: true }, runtime);
    expect(runtime.writeJson).toHaveBeenCalledWith(result, 2);
  });

  it.each([
    { engine: "sqlite" },
    { engine: "postgres" },
    { engine: "sqlite", families: { workboard: { engine: "postgres" } } },
  ] as const)("preserves Git backup and restore with database selection %j", async (database) => {
    mocks.getRuntimeConfig.mockReturnValue({ database });
    await expect(
      backupGitCreateCommand(createTestRuntime(), {
        global: true,
        repository: "/tmp/repository",
      }),
    ).resolves.toMatchObject({ commit: "backup-commit" });
    await expect(
      backupGitRestoreCommand(createTestRuntime(), {
        global: true,
        repository: "/tmp/repository",
        target: "/tmp/restored.sqlite",
      }),
    ).resolves.toMatchObject({ commit: "backup-commit" });
  });

  it.each([
    { scope: { global: true }, manifest: { schemaVersion: 1, userVersion: 29 }, noted: true },
    { scope: { global: true }, manifest: { schemaVersion: 1, userVersion: 28 }, noted: false },
    { scope: { global: true }, manifest: { schemaVersion: 2, userVersion: 29 }, noted: false },
    { scope: { agent: "main" }, manifest: { schemaVersion: 1, userVersion: 29 }, noted: false },
  ])(
    "says when a verified backup needs a full archive: $scope $manifest",
    async ({ scope, manifest, noted }) => {
      const result = { commit: "backup-commit", tables: [], manifest };
      mocks.verifyGitBackupRef.mockResolvedValue(result);
      const runtime = createRuntimeEnv();
      await backupGitVerifyCommand(runtime, { repository: "/tmp/repository", ...scope });
      expect(vi.mocked(runtime.log).mock.calls.flat()).toEqual([
        "Git backup verified: backup-commit",
        ...(noted ? [expect.stringContaining("you also need a full archive")] : []),
      ]);
      vi.mocked(runtime.log).mockClear();
      await backupGitVerifyCommand(runtime, {
        repository: "/tmp/repository",
        ...scope,
        json: true,
      });
      expect(runtime.log).not.toHaveBeenCalled();
      expect(runtime.writeJson).toHaveBeenCalledWith(result, 2);
    },
  );

  it.each(["workboard", "logbook", "team-reports", "matrix__account_state"])(
    "selects the recorded plugin store %s for Git verification and restore",
    async (store) => {
      await backupGitVerifyCommand(createTestRuntime(), { repository: "/tmp/repository", store });
      await backupGitRestoreCommand(createTestRuntime(), {
        repository: "/tmp/repository",
        store,
        target: "/tmp/restored.sqlite",
      });
      expect(mocks.verifyGitBackupRef).toHaveBeenCalledWith(
        expect.objectContaining({ identity: { role: "generic", id: store } }),
      );
      expect(mocks.restoreGitBackupRef).toHaveBeenCalledWith(
        expect.objectContaining({ identity: { role: "generic", id: store } }),
      );
    },
  );

  it.each([{ global: true }, { agent: "main" }])(
    "rejects an ambiguous plugin store selector alongside %j",
    async (scope) => {
      await expect(
        backupGitVerifyCommand(createTestRuntime(), {
          repository: "/tmp/repository",
          store: "workboard",
          ...scope,
        }),
      ).rejects.toThrow("Choose exactly one Git backup scope");
      expect(mocks.verifyGitBackupRef).not.toHaveBeenCalled();
    },
  );

  it.each(["", "   "])("rejects blank --ref %j before Git verification or restore", async (ref) => {
    const options = { global: true, ref };
    const error = { name: "ExpectedCliError", message: "--ref must not be blank" };
    await expect(verify(options)).rejects.toMatchObject(error);
    await expect(restore({ ...options, target: "restored.sqlite" })).rejects.toMatchObject(error);
    expect(mocks.verifyGitBackupRef).not.toHaveBeenCalled();
    expect(mocks.restoreGitBackupRef).not.toHaveBeenCalled();
  });

  it.each([undefined, "HEAD~1"])("passes through Git backup ref %j", async (ref) => {
    await verify({ global: true, ref });
    await restore({ global: true, ref, target: "restored.sqlite" });
    expect(mocks.verifyGitBackupRef).toHaveBeenCalledWith(expect.objectContaining({ ref }));
    expect(mocks.restoreGitBackupRef).toHaveBeenCalledWith(expect.objectContaining({ ref }));
  });

  it.each(["success", "failure", "uncertain"] as const)(
    "retains backup custody through artifact and outcome settlement: %s",
    async (outcome) => {
      const beginCustody = lifecycleWriteCustody.beginLifecycleWriteCustody;
      let releaseCustody: (() => void) | undefined;
      vi.spyOn(lifecycleWriteCustody, "beginLifecycleWriteCustody").mockImplementation((phase) => {
        releaseCustody = beginCustody(phase);
        return releaseCustody;
      });
      const entered = createDeferred();
      const settled = createDeferred();
      const failure = new Error("backup failed", {
        cause: new AggregateError([new CommandProcessCleanupError()], "nested cleanup"),
      });
      mocks.createGitBackup.mockImplementation(async () => {
        entered.resolve();
        await settled.promise;
        if (outcome === "uncertain") {
          throw failure;
        }
        if (outcome === "failure") {
          throw new Error("backup failed");
        }
        return { commit: "fixture", noChanges: false, pushed: false, warnings: [] };
      });
      mocks.recordBackupRunOutcome.mockImplementation(async () => {
        expect(readLifecycleWriteCustody()).toEqual([{ phase: "backup", count: 1 }]);
      });
      const running = create({ global: true }).catch((error: unknown) => error);
      await entered.promise;
      try {
        expect(readLifecycleWriteCustody()).toEqual([{ phase: "backup", count: 1 }]);
        settled.resolve();
        const result = await running;
        expect(result instanceof Error).toBe(outcome !== "success");
        if (outcome === "uncertain") {
          expect(result).toBe(failure);
        }
        expect(readLifecycleWriteCustody()).toEqual(
          outcome === "uncertain" ? [{ phase: "backup", count: 1 }] : [],
        );
      } finally {
        settled.resolve();
        await running;
        releaseCustody?.();
      }
      expect(readLifecycleWriteCustody()).toEqual([]);
    },
  );

  it.each([
    [
      "unknown",
      "nope-agent",
      'Unknown agent id "nope-agent". Run openclaw agents list to see configured agents.',
      "Error",
    ],
    ["whitespace-only", "   ", "--agent must not be blank", "ExpectedCliError"],
  ])("rejects an %s Git create agent", async (_label, agent, message, name) => {
    await expect(create({ agents: [agent] })).rejects.toMatchObject({ name, message });
    expect(mocks.createGitBackup).not.toHaveBeenCalled();
  });

  it("resolves every current agent and its configured root for an all-scope backup", async () => {
    const mainAgentDir = path.resolve("external-main");
    const opsAgentDir = path.resolve("external-ops");
    mocks.getRuntimeConfig.mockReturnValue({
      agents: {
        entries: {
          main: { agentDir: mainAgentDir },
          "ops-team": { agentDir: opsAgentDir },
        },
      },
    });

    await create({ all: true });

    expect(mocks.getRuntimeConfig).toHaveBeenCalledOnce();
    expect(mocks.createGitBackup).toHaveBeenCalledWith(
      expect.objectContaining({
        databases: [
          expect.objectContaining({ identity: { role: "global" } }),
          {
            identity: { role: "agent", agentId: "main" },
            path: path.join(mainAgentDir, "openclaw-agent.sqlite"),
          },
          {
            identity: { role: "agent", agentId: "ops-team" },
            path: path.join(opsAgentDir, "openclaw-agent.sqlite"),
          },
        ],
      }),
    );
  });

  it("keeps the --all plus explicit-scope conflict ahead of agent validation", async () => {
    await expect(create({ all: true, agents: ["nope-agent"] })).rejects.toMatchObject({
      name: "ExpectedCliError",
      message: "Use --all by itself, or select --global and --agent scopes explicitly.",
    });
    expect(mocks.getRuntimeConfig).not.toHaveBeenCalled();
    expect(mocks.createGitBackup).not.toHaveBeenCalled();
  });

  it("keeps artifact verify and restore available for an unconfigured agent", async () => {
    await verify({ agent: "retired-agent" });
    await restore({ agent: "retired-agent", target: "/tmp/restored.sqlite" });

    expect(mocks.verifyGitBackupRef).toHaveBeenCalledWith(
      expect.objectContaining({ identity: { role: "agent", agentId: "retired-agent" } }),
    );
    expect(mocks.restoreGitBackupRef).toHaveBeenCalledWith(
      expect.objectContaining({ identity: { role: "agent", agentId: "retired-agent" } }),
    );
  });
});
