import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listOpenClawRegisteredAgentDatabases } from "../src/state/openclaw-agent-db-registry-listing.js";
import { closeOpenClawStateDatabaseByPath } from "../src/state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../src/state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../src/state/openclaw-state-db.paths.js";
import { captureFullEnv, setTestEnvValue, withPathResolutionEnv } from "../src/test-utils/env.js";
import { cleanupTempDirs, makeTempDir } from "./helpers/temp-dir.js";
import { installTestEnv } from "./test-env.js";

const require = createRequire(import.meta.url);
const pathsModule = path.resolve(import.meta.dirname, "../src/state/openclaw-state-db.paths.ts");
const tempDirs = new Set<string>();
const cleanups: Array<() => void> = [];
let sandbox: string;
const homeScope = () => [process.env.HOME, process.env.OPENCLAW_TEST_HOME];

function installOwnedEnv() {
  const testEnv = installTestEnv({ mode: "hermetic" });
  const databasePath = resolveOpenClawStateSqlitePath();
  cleanups.push(() => {
    // Callers close their handles before the environment removes its filesystem tree.
    closeOpenClawStateDatabaseByPath(databasePath);
    testEnv.cleanup();
  });
  return { ...testEnv, databasePath };
}

beforeEach(() => {
  const snapshot = captureFullEnv();
  cleanups.push(() => snapshot.restore());
  sandbox = makeTempDir(tempDirs, "openclaw-test-state-lifetime-");
  vi.spyOn(os, "tmpdir").mockReturnValue(sandbox);
  setTestEnvValue("VITEST_WORKER_ID", "7");
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.restoreAllMocks();
  cleanupTempDirs(tempDirs);
});

it("does not reuse a legacy database in a recycled PID namespace", () => {
  const legacyPath = path.join(
    sandbox,
    `openclaw-test-state/${process.pid}-7/state/openclaw.sqlite`,
  );
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("PRAGMA user_version = 9; CREATE TABLE agent_databases (agent_id TEXT PRIMARY KEY)");
  legacy.close();
  const legacyBytes = fs.readFileSync(legacyPath);
  const testEnv = installOwnedEnv();
  expect(listOpenClawRegisteredAgentDatabases()).toEqual([]);
  const database = openOpenClawStateDatabase();
  expect(database.path).toBe(path.join(testEnv.tempHome, ".openclaw", "state", "openclaw.sqlite"));

  cleanups.pop()?.();
  expect(fs.existsSync(testEnv.tempHome)).toBe(false);
  expect(fs.existsSync(database.path)).toBe(false);
  expect(fs.readFileSync(legacyPath)).toEqual(legacyBytes);
});

it("restores the caller while retaining a failed test home", () => {
  const callerHome = homeScope();
  const testEnv = installOwnedEnv();
  const marker = path.join(testEnv.tempHome, "retained-marker");
  fs.writeFileSync(marker, "failed fixture");
  closeOpenClawStateDatabaseByPath(testEnv.databasePath);

  testEnv.cleanup({ preserveHome: true });

  expect(homeScope()).toEqual(callerHome);
  expect(fs.readFileSync(marker, "utf8")).toBe("failed fixture");
});

it("owns distinct nested and subsequent generations and restores the caller's state", () => {
  const callerState = path.join(sandbox, "caller-state");
  fs.mkdirSync(callerState);
  fs.writeFileSync(path.join(callerState, "keep"), "caller-owned");
  setTestEnvValue("OPENCLAW_STATE_DIR", callerState);
  const callerHome = homeScope();
  const outer = installOwnedEnv();
  const outerDatabase = openOpenClawStateDatabase();
  expect(resolveOpenClawStateSqlitePath()).toBe(outer.databasePath);
  expect(openOpenClawStateDatabase()).toBe(outerDatabase);
  const nestedHome = makeTempDir(tempDirs, "nested-home-", sandbox);
  withPathResolutionEnv(nestedHome, {}, () => {
    expect(resolveOpenClawStateSqlitePath()).toBe(
      path.join(nestedHome, ".openclaw", "state", "openclaw.sqlite"),
    );
  });
  expect(resolveOpenClawStateSqlitePath()).toBe(outer.databasePath);

  const inner = installOwnedEnv();
  expect(inner.databasePath).not.toBe(outer.databasePath);
  expect(openOpenClawStateDatabase().path).toBe(inner.databasePath);
  cleanups.pop()?.();
  expect(fs.existsSync(inner.tempHome)).toBe(false);
  expect(fs.existsSync(inner.databasePath)).toBe(false);
  expect(homeScope()).toEqual([outer.tempHome, outer.tempHome]);
  expect(openOpenClawStateDatabase()).toBe(outerDatabase);

  cleanups.pop()?.();
  expect(fs.existsSync(outer.databasePath)).toBe(false);
  expect(homeScope()).toEqual(callerHome);
  expect(process.env.OPENCLAW_STATE_DIR).toBe(callerState);
  const next = installOwnedEnv();
  expect([outer.databasePath, inner.databasePath]).not.toContain(next.databasePath);
  expect(fs.readFileSync(path.join(callerState, "keep"), "utf8")).toBe("caller-owned");
});

it("shares the owned path across module reloads, inherited workers, and subprocesses", async () => {
  const testEnv = installOwnedEnv();
  const freshPaths = await vi.importActual<
    typeof import("../src/state/openclaw-state-db.paths.js")
  >("../src/state/openclaw-state-db.paths.js?lifetime");
  expect(freshPaths.resolveOpenClawStateSqlitePath()).toBe(testEnv.databasePath);
  const source = `
      import { resolveOpenClawStateSqlitePath } from ${JSON.stringify(pathToFileURL(pathsModule).href)};
      process.stdout.write(resolveOpenClawStateSqlitePath());
    `;
  const childPath = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source],
    { env: { ...process.env }, encoding: "utf8" },
  );
  expect(childPath).toBe(testEnv.databasePath);

  const worker = new Worker(
    `require(${JSON.stringify(require.resolve("tsx/cjs"))});
       const { parentPort } = require("node:worker_threads");
       const { resolveOpenClawStateSqlitePath } = require(${JSON.stringify(pathsModule)});
       parentPort.postMessage(resolveOpenClawStateSqlitePath());`,
    { eval: true, execArgv: [], env: { ...process.env, VITEST_WORKER_ID: "8" } },
  );
  try {
    expect(await once(worker, "message")).toEqual([testEnv.databasePath]);
  } finally {
    await worker.terminate();
  }
});
