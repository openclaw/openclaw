import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { flushLogger, getLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  withDoctorLintStateEnv,
  withReadOnlyPluginStateSnapshot,
} from "./doctor-lint-state-snapshot.js";
import { runDoctorLintCli } from "./doctor-lint.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

vi.mock("../infra/sqlite-snapshot-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/sqlite-snapshot-source.js")>();
  return {
    ...actual,
    async forkSqlitePrivateSnapshot(...args: Parameters<typeof actual.forkSqlitePrivateSnapshot>) {
      const prepared = await actual.forkSqlitePrivateSnapshot(...args);
      return { ...prepared, cleanupAsync: () => prepared.cleanupAsync().then(() => false) };
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetLogger();
  await closeOpenClawStateDatabaseAsync();
});

it.each([true, false])(
  "keeps invalid-config errors and cleanup warnings (json=%s)",
  async (json) => {
    await withOpenClawTestState(
      {
        prefix: "doctor-lint-cleanup-",
        env: { OPENCLAW_UPDATE_IN_PROGRESS: "1", OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: "1" },
      },
      async (state) => {
        await state.writeConfig({ gateway: { mode: "fixture-invalid-mode" } });
        openOpenClawStateDatabase({ env: state.env });
        await closeOpenClawStateDatabaseAsync();
        const runtime = createTestRuntime();
        const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        const tty = createCliTtyMock([process.stdout]);
        tty.set(!json);
        try {
          expect(await runDoctorLintCli(runtime, { json, severityMin: "error" })).toBe(1);
          if (json) {
            const report = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
            expect(report.ok).toBe(false);
            expect(report.findings).toContainEqual(
              expect.objectContaining({
                severity: "error",
                path: "gateway.mode",
              }),
            );
            expect(report.warnings).toContainEqual(
              expect.objectContaining({
                severity: "warning",
                requirement: "temporary-snapshot-cleanup",
              }),
            );
          } else {
            expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("gateway.mode"));
            expect(runtime.error).toHaveBeenCalledWith(
              expect.stringContaining(
                "Temporary doctor lint state snapshot cleanup did not complete.",
              ),
            );
          }
        } finally {
          tty.restore();
        }
      },
    );
  },
);

const readLogs = (stateDir: string) =>
  listDirectoryTreeStrictSync(stateDir)
    .filter(({ relativePath }) => relativePath.endsWith(".log"))
    .map(({ relativePath }) => fs.readFileSync(path.join(stateDir, relativePath), "utf8"));

it("keeps file logs out of the temporary state copy", async () => {
  await withOpenClawTestState({ prefix: "doctor-lint-log-" }, async (state) => {
    setLoggerOverride({ level: "info" });
    const copy = await withReadOnlyPluginStateSnapshot(state.env, (inspect) =>
      inspect(async (env) => {
        getLogger().warn("inspection diagnostic");
        await flushLogger();
        const stateDir = env.OPENCLAW_STATE_DIR!;
        expect(readLogs(stateDir)).toEqual([]);
        return stateDir;
      }),
    );
    getLogger().warn("later diagnostic");
    await flushLogger();
    expect(fs.existsSync(copy)).toBe(false);
    expect(readLogs(state.stateDir)).toEqual([expect.stringContaining("later diagnostic")]);
  });
});

it("keeps inspection logs in a configured log file", async () => {
  await withOpenClawTestState({ prefix: "doctor-lint-log-file-" }, async (state) => {
    const file = state.path("configured.log");
    setLoggerOverride({ level: "info", file });
    const copy = await withReadOnlyPluginStateSnapshot(state.env, (inspect) =>
      inspect(async (env) => {
        getLogger().warn("inspection diagnostic");
        await flushLogger();
        return env.OPENCLAW_STATE_DIR!;
      }),
    );
    expect(fs.existsSync(copy)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toContain("inspection diagnostic");
  });
});

it("keeps warnings from checks that return to the source state", async () => {
  await withOpenClawTestState({ prefix: "doctor-lint-log-source-" }, async (state) => {
    setLoggerOverride({ level: "info" });
    await withReadOnlyPluginStateSnapshot(state.env, (inspect) =>
      inspect(async () => {
        getLogger().warn("private diagnostic");
        await withDoctorLintStateEnv(
          state.env,
          async () => getLogger().warn("source diagnostic"),
          "captured",
        );
        await flushLogger();
      }),
    );
    const [log, ...others] = readLogs(state.stateDir);
    expect(others).toEqual([]);
    expect(log).toContain("source diagnostic");
    expect(log).not.toContain("private diagnostic");
  });
});
