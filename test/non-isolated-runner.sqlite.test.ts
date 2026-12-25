import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { JsonTestResults } from "vitest/node";
import type { VitestReportCapture } from "../scripts/lib/vitest-report-capture.mts";
import { runVitestShutdownCommand } from "./helpers/vitest-shutdown-command.ts";
import { withRunnerFixture } from "./non-isolated-runner.fixture-support.ts";
import { sqliteLifecycleFixtureFiles } from "./non-isolated-runner.sqlite-fixtures.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
it("retires settled SQLite owners and attributes retained custody without poisoning the next file", (context) => {
  const run = withRunnerFixture("non-isolated-sqlite-lifecycle", async ({ root, args, env }) => {
    const files = sqliteLifecycleFixtureFiles();
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), content);
    }
    await fs.writeFile(
      path.join(root, "vitest.config.ts"),
      `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
class Ordered extends BaseSequencer {
  async sort(files) { return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId)); }
}
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: "sqlite-owner-retirement", pool: "threads", isolate: false,
    maxWorkers: 1, fileParallelism: false,
    runner: ${JSON.stringify(path.join(repoRoot, "test/non-isolated-runner.ts"))},
    sequence: { sequencer: Ordered },
  },
});
`,
    );
    const reportPath = path.join(root, "report.json");
    const result = await runVitestShutdownCommand({
      bin: process.execPath,
      args: [
        ...args,
        "--reporter=json",
        `--reporter=${path.join(repoRoot, "scripts/lib/vitest-report-capture.mts")}`,
        `--outputFile.json=${reportPath}`,
      ],
      cwd: repoRoot,
      env: { ...env, FORCE_COLOR: undefined, NO_COLOR: "1" },
      maxBytes: 4 * 1024 * 1024,
      signal: context.signal,
    });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    const output = result.stdout + result.stderr;
    expect(output).toMatch(/entered=before-test-close-join pendingResourceCloses=[1-9]/u);
    expect(output).toContain("Synthetic independent singleton cleanup refused");
    expect(output.match(/retained-lease-independent-reset: \d+/gu)).toEqual([
      "retained-lease-independent-reset: 1",
      "retained-lease-independent-reset: 2",
    ]);
    expect(output.match(/retained-lease-failed-reset: \d+/gu)).toEqual([
      "retained-lease-failed-reset: 1",
    ]);
    const identityMatch = output.match(/retained-lease-identity: (.+)/u);
    expect(identityMatch, output).not.toBeNull();
    const identity: { leaseId: string; path: string } = JSON.parse(identityMatch![1]!);
    expect(identity.leaseId).toMatch(/\S/u);
    expect(identity.path).toContain(path.join(root, "retained-agent-state"));
    const report: JsonTestResults = JSON.parse(await fs.readFile(reportPath, "utf8"));
    expect(report).toMatchObject({
      numTotalTests: 21,
      numPassedTests: 20,
      numFailedTests: 0,
      numPendingTests: 1,
      numTodoTests: 0,
    });
    expect(report.testResults.map((file) => path.basename(file.name)).toSorted()).toEqual(
      Object.keys(files)
        .filter((name) => name.endsWith(".test.ts"))
        .toSorted(),
    );
    const failed = report.testResults.filter((file) => file.status === "failed");
    expect(failed.map((file) => path.basename(file.name))).toEqual(["13-a-retained-lease.test.ts"]);
    for (const detail of [
      "Synthetic retired lease cleanup refused",
      `leaseId=${identity.leaseId}`,
      `path=${identity.path}`,
    ]) {
      expect(failed[0]?.message).toContain(detail);
    }
    const capture: VitestReportCapture = JSON.parse(
      await fs.readFile(`${reportPath}.capture.json`, "utf8"),
    );
    expect(capture).toMatchObject({
      processTimedOut: false,
      ended: { reason: "failed", unhandledErrors: 0, failedModules: 1, suiteErrors: 2 },
    });
  });
  context.onTestFinished(() => run);
  return run;
});

it.for(["lease", "cancellation"] as const)(
  "leaves core database retirement to the custom runner after %s failure",
  (scenario, context) => {
    const run = withRunnerFixture(
      `core-runner-sqlite-custody-${scenario}`,
      async ({ root, args, env }) => {
        const childTmp = path.join(root, "tmp");
        await fs.mkdir(childTmp);
        const source = (name: string) => JSON.stringify(path.join(repoRoot, "src", name));
        const lifecycleFiles = sqliteLifecycleFixtureFiles();
        const fixtureFiles = {
          "13-a-retained-lease.test.ts": lifecycleFiles["13-a-retained-lease.test.ts"]!.replace(
            'path.join(import.meta.dirname, "retained-agent-state")',
            'path.join(process.env.OPENCLAW_TEST_HOME!, "retained-agent-state")',
          ),
          "13-b-retained-lease-observer.test.ts":
            lifecycleFiles["13-b-retained-lease-observer.test.ts"]!,
          "97-a-cancel-failure.test.ts": `import { expect, it } from "vitest";
import { openOpenClawStateDatabase } from ${source("state/openclaw-state-db.ts")};
import { createEmbeddedRunHandle, registerTestEmbeddedRun, clearTestEmbeddedRun } from ${source("agents/embedded-agent-runner/runs.test-support.ts")};
it("leaves a database owned by a run whose cancellation fails", () => {
  const database = openOpenClawStateDatabase();
  const handle = createEmbeddedRunHandle({
    runId: "core-cancel-failure",
    abort() { throw new Error("Synthetic core run cancellation failed"); },
  });
  expect(database.db.isOpen).toBe(true);
  Reflect.set(globalThis, Symbol.for("fixture.coreCancellation"), { database, handle, clearTestEmbeddedRun });
  registerTestEmbeddedRun("core-cancel-failure", handle);
});
`,
          "97-b-cancel-observer.test.ts": `import { expect, it } from "vitest";
import { closeOpenClawStateDatabaseAsync } from ${source("state/openclaw-state-db.ts")};
it("keeps the run-owned database open after failed cancellation", async () => {
  const key = Symbol.for("fixture.coreCancellation");
  const probe = Reflect.get(globalThis, key);
  try {
    expect(probe.database.db.isOpen).toBe(true);
  } finally {
    probe.clearTestEmbeddedRun("core-cancel-failure", probe.handle);
    await closeOpenClawStateDatabaseAsync();
    Reflect.deleteProperty(globalThis, key);
  }
});
`,
        };
        const names =
          scenario === "lease"
            ? (["13-a-retained-lease.test.ts", "13-b-retained-lease-observer.test.ts"] as const)
            : (["97-a-cancel-failure.test.ts", "97-b-cancel-observer.test.ts"] as const);
        for (const name of names) {
          const content = fixtureFiles[name];
          await fs.writeFile(path.join(root, name), content);
        }
        await fs.writeFile(
          path.join(root, "vitest.config.ts"),
          `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
class Ordered extends BaseSequencer {
  async sort(files) { return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId)); }
}
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: "core-runner-sqlite-custody", pool: "threads", isolate: false,
    maxWorkers: 1, fileParallelism: false,
    runner: ${JSON.stringify(path.join(repoRoot, "test/non-isolated-runner.ts"))},
    setupFiles: [${JSON.stringify(path.join(repoRoot, "test/setup-openclaw-runtime.ts"))}],
    sequence: { sequencer: Ordered },
  },
});
`,
        );
        const reportPath = path.join(root, "report.json");
        const result = await runVitestShutdownCommand({
          bin: process.execPath,
          args: [...args, "--reporter=json", `--outputFile.json=${reportPath}`],
          cwd: repoRoot,
          env: {
            ...env,
            TMPDIR: childTmp,
            TMP: childTmp,
            TEMP: childTmp,
            FORCE_COLOR: undefined,
            NO_COLOR: "1",
          },
          maxBytes: 4 * 1024 * 1024,
          signal: context.signal,
        });
        expect(result.code, result.stdout + result.stderr).toBe(1);
        const report: JsonTestResults = JSON.parse(await fs.readFile(reportPath, "utf8"));
        expect(report, result.stdout + result.stderr).toMatchObject({
          numTotalTests: 2,
          numPassedTests: 2,
          numFailedTests: 0,
        });
        const failed = report.testResults.filter((file) => file.status === "failed");
        expect(failed.map((file) => path.basename(file.name))).toEqual([names[0]]);
        expect(failed[0]?.message).toContain(
          scenario === "lease"
            ? "Synthetic retired lease cleanup refused"
            : "Synthetic core run cancellation failed",
        );
      },
    );
    context.onTestFinished(() => run);
    return run;
  },
);

it.for(["extension", "core", "mocked-core", "extension-core", "aliased-core"] as const)(
  "closes cached SQLite handles before removing the shared %s home",
  (kind, context) => {
    const isCore = kind !== "extension";
    const run = withRunnerFixture(`${kind}-sqlite-home-cleanup`, async ({ root, args, env }) => {
      const evidencePath = path.join(root, "cleanup.json");
      const setupPath = path.join(root, "observe-setup.ts");
      await fs.writeFile(
        setupPath,
        `import { vi } from "vitest";
vi.mock(${JSON.stringify(import.meta.resolve("./setup.shared.ts"))}, async (importOriginal) => {
  const actual = await importOriginal<typeof import(${JSON.stringify(import.meta.resolve("./setup.shared.ts"))})>();
  const fs = await import("node:fs");
  return {
    ...actual,
    async installSharedTestSetup(...options: Parameters<typeof actual.installSharedTestSetup>) {
      const setup = await actual.installSharedTestSetup(...options);
      const cleanup = setup.cleanup;
      setup.cleanup = (...cleanupOptions: Parameters<typeof setup.cleanup>) => {
        const handles = Reflect.get(globalThis, Symbol.for("fixture.extensionSqliteHandles")) as {
          state: { db: { isOpen: boolean } };
          agent: { db: { isOpen: boolean } };
        };
        fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({
          tempHome: setup.tempHome,
          homeExists: fs.existsSync(setup.tempHome),
          stateOpen: handles.state.db.isOpen,
          agentOpen: handles.agent.db.isOpen,
          stateCloses: Reflect.get(globalThis, Symbol.for("fixture.stateCloses")),
        }));
        cleanup(...cleanupOptions);
      };
      return setup;
    },
  };
});
`,
      );
      await fs.writeFile(
        path.join(root, "fixture.test.ts"),
        `import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { openOpenClawStateDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db.ts"))};
import { openOpenClawAgentDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db.ts"))};
import { captureOpenClawStateDatabaseReadAdmission, registerOpenClawStateDatabaseAsyncResource } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db-cache.ts"))};
it("leaves real cached handles for shared extension teardown", () => {
  const home = process.env.OPENCLAW_TEST_HOME!;
  ${
    kind === "aliased-core"
      ? `fs.mkdirSync(path.join(home, "state-source"));
  fs.symlinkSync(path.join(home, "state-source"), path.join(home, "state-alias"), process.platform === "win32" ? "junction" : "dir");`
      : ""
  }
  const state = openOpenClawStateDatabase(${kind === "aliased-core" ? '{ path: path.join(home, "state-alias", "openclaw.sqlite") }' : ""});
  const agent = openOpenClawAgentDatabase({ agentId: "fixture" });
  expect(state.db.isOpen).toBe(true);
  expect(agent.db.isOpen).toBe(true);
  Reflect.set(globalThis, Symbol.for("fixture.extensionSqliteHandles"), { state, agent });
  Reflect.set(globalThis, Symbol.for("fixture.stateCloses"), 0);
  registerOpenClawStateDatabaseAsyncResource({
    admission: captureOpenClawStateDatabaseReadAdmission(state.path),
    async close() {
      const key = Symbol.for("fixture.stateCloses");
      Reflect.set(globalThis, key, Reflect.get(globalThis, key) + 1);
    },
  });
  ${
    kind === "mocked-core"
      ? `vi.doMock(${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db.ts"))}, () => ({}));
  vi.doMock(${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db-cache.ts"))}, () => ({}));`
      : ""
  }
});
`,
      );
      await fs.writeFile(
        path.join(root, "vitest.config.ts"),
        `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: ${JSON.stringify(`${kind}-sqlite-home-cleanup`)}, pool: ${JSON.stringify(isCore ? "forks" : "threads")}, isolate: ${isCore},
    maxWorkers: 1, fileParallelism: false,
    ${kind === "extension" ? `runner: ${JSON.stringify(path.join(repoRoot, "test/non-isolated-runner.ts"))},` : ""}
    setupFiles: [
      ${JSON.stringify(setupPath)},
      ${kind === "extension-core" ? `${JSON.stringify(path.join(repoRoot, "test/setup.extensions.ts"))},` : ""}
      ${JSON.stringify(path.join(repoRoot, isCore ? "test/setup-openclaw-runtime.ts" : "test/setup.extensions.ts"))},
    ],
  },
});
`,
      );
      const result = await runVitestShutdownCommand({
        bin: process.execPath,
        args,
        cwd: repoRoot,
        env: { ...env, FORCE_COLOR: undefined, NO_COLOR: "1" },
        maxBytes: 4 * 1024 * 1024,
        signal: context.signal,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const cleanup: {
        tempHome: string;
        homeExists: boolean;
        stateOpen: boolean;
        agentOpen: boolean;
        stateCloses: number;
      } = JSON.parse(await fs.readFile(evidencePath, "utf8"));
      expect(cleanup).toMatchObject({ homeExists: true, stateOpen: false, agentOpen: false });
      expect(cleanup.stateCloses).toBe(1);
      await expect(fs.stat(cleanup.tempHome)).rejects.toMatchObject({ code: "ENOENT" });
    });
    context.onTestFinished(() => run);
    return run;
  },
);

it("closes state-only registered resources before removing the core home", (context) => {
  const run = withRunnerFixture("core-state-resource-home", async ({ root, args, env }) => {
    const evidencePath = path.join(root, "cleanup.json");
    await fs.writeFile(
      path.join(root, "observe.ts"),
      `import fs from "node:fs";
process.once("exit", () => {
  const home = process.env.OPENCLAW_TEST_HOME!;
  const resource = Reflect.get(globalThis, Symbol.for("fixture.stateResource"));
  fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ home, homeExists: fs.existsSync(home), closes: resource.closes }));
});
`,
    );
    await fs.writeFile(
      path.join(root, "resource.test.ts"),
      `import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { captureSqliteDatabaseAdmissions } from ${JSON.stringify(import.meta.resolve("../src/infra/sqlite-database-admission-context.ts"))};
import { captureOpenClawStateDatabaseReadAdmission, registerOpenClawStateDatabaseAsyncResource } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db-cache.ts"))};
it("registers a state resource without a cached database or low-level admission", () => {
  const pathname = path.join(process.env.OPENCLAW_TEST_HOME!, "resource.sqlite");
  fs.writeFileSync(pathname, "");
  const descriptor = fs.openSync(pathname, "r");
  const resource = { closes: 0 };
  Reflect.set(globalThis, Symbol.for("fixture.stateResource"), resource);
  registerOpenClawStateDatabaseAsyncResource({
    admission: captureOpenClawStateDatabaseReadAdmission(pathname),
    async close() {
      fs.closeSync(descriptor);
      resource.closes++;
    },
  });
  expect(captureSqliteDatabaseAdmissions().some(({ location }) => location === pathname)).toBe(false);
});
`,
    );
    await fs.writeFile(
      path.join(root, "vitest.config.ts"),
      `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: "core-state-resource-home", pool: "forks", isolate: true,
    maxWorkers: 1, fileParallelism: false,
    setupFiles: [${JSON.stringify(path.join(root, "observe.ts"))}, ${JSON.stringify(path.join(repoRoot, "test/setup-openclaw-runtime.ts"))}],
  },
});
`,
    );
    const result = await runVitestShutdownCommand({
      bin: process.execPath,
      args,
      cwd: repoRoot,
      env: { ...env, FORCE_COLOR: undefined, NO_COLOR: "1" },
      maxBytes: 4 * 1024 * 1024,
      signal: context.signal,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const cleanup: { home: string; homeExists: boolean; closes: number } = JSON.parse(
      await fs.readFile(evidencePath, "utf8"),
    );
    expect(cleanup).toMatchObject({ homeExists: true, closes: 1 });
    await expect(fs.stat(cleanup.home)).rejects.toMatchObject({ code: "ENOENT" });
  });
  context.onTestFinished(() => run);
  return run;
});

it("closes a retained agent reader through an outside alias before home removal", (context) => {
  const run = withRunnerFixture("core-reader-home", async ({ root, args, env }) => {
    const { createOpenClawTestState } = await import("../src/test-utils/openclaw-test-state.js");
    const { openOpenClawAgentDatabase } = await import("../src/state/openclaw-agent-db.js");
    const { closeOpenClawAgentDatabaseByPathAsync } =
      await import("../src/state/openclaw-agent-db-lifecycle.js");
    const prepared = await createOpenClawTestState({
      scenario: "minimal",
      applyEnv: false,
      prepareProfileCatalog: false,
    });
    const template = path.join(root, "agent-template.sqlite");
    try {
      const writer = openOpenClawAgentDatabase({ agentId: "reader", env: prepared.env });
      await closeOpenClawAgentDatabaseByPathAsync(writer.path);
      expect(writer.db.isOpen).toBe(false);
      await fs.copyFile(writer.path, template);
    } finally {
      await prepared.cleanup();
    }
    const evidencePath = path.join(root, "cleanup.json");
    await fs.writeFile(
      path.join(root, "observe.ts"),
      `import fs from "node:fs";
process.once("exit", () => {
  const home = process.env.OPENCLAW_TEST_HOME!;
  const reader = Reflect.get(globalThis, Symbol.for("fixture.reader"));
  fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ home, homeExists: fs.existsSync(home), readerOpen: reader.isOpen }));
});
`,
    );
    await fs.writeFile(
      path.join(root, "reader.test.ts"),
      `import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { withOpenClawAgentDatabaseReadOnly } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db-readonly.ts"))};
import { readGlobalSingleton } from ${JSON.stringify(import.meta.resolve("../src/shared/global-singleton.ts"))};
const writerKey = Symbol.for("openclaw.agentDatabaseLifecycle");
const alias = ${JSON.stringify(path.join(root, "alias-home"))};
it("retains a real reader without opening the writer owner", () => {
  const pathname = path.join(process.env.OPENCLAW_TEST_HOME!, "reader.sqlite");
  fs.copyFileSync(${JSON.stringify(template)}, pathname);
  fs.symlinkSync(process.env.OPENCLAW_TEST_HOME!, alias, process.platform === "win32" ? "junction" : "dir");
  expect(readGlobalSingleton(writerKey)).toBeUndefined();
  const result = withOpenClawAgentDatabaseReadOnly(({ db }) => db, { agentId: "reader", path: path.join(alias, "reader.sqlite") });
  expect(result.found).toBe(true);
  if (!result.found) throw new Error("Missing prepared agent reader");
  expect(result.value.isOpen).toBe(true);
  Reflect.set(globalThis, Symbol.for("fixture.reader"), result.value);
});
afterAll(() => {
  expect(readGlobalSingleton(writerKey)).toBeUndefined();
  fs.rmSync(alias, { recursive: true, force: true });
});
`,
    );
    await fs.writeFile(
      path.join(root, "vitest.config.ts"),
      `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: "core-reader-home", pool: "forks", isolate: true,
    maxWorkers: 1, fileParallelism: false,
    setupFiles: [${JSON.stringify(path.join(root, "observe.ts"))}, ${JSON.stringify(path.join(repoRoot, "test/setup-openclaw-runtime.ts"))}],
  },
});
`,
    );
    const result = await runVitestShutdownCommand({
      bin: process.execPath,
      args,
      cwd: repoRoot,
      env: { ...env, FORCE_COLOR: undefined, NO_COLOR: "1" },
      maxBytes: 4 * 1024 * 1024,
      signal: context.signal,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const cleanup: { home: string; homeExists: boolean; readerOpen: boolean } = JSON.parse(
      await fs.readFile(evidencePath, "utf8"),
    );
    expect(cleanup).toMatchObject({ homeExists: true, readerOpen: false });
    await expect(fs.stat(cleanup.home)).rejects.toMatchObject({ code: "ENOENT" });
  });
  context.onTestFinished(() => run);
  return run;
});

it("preserves the core home when database retirement outlasts the hook", (context) => {
  const run = withRunnerFixture("core-pending-home", async ({ root, args, env }) => {
    const evidencePath = path.join(root, "home.txt");
    const reportPath = path.join(root, "report.json");
    const childTmp = path.join(root, "tmp");
    await fs.mkdir(childTmp);
    await fs.writeFile(
      path.join(root, "pending.test.ts"),
      `import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { openOpenClawStateDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db.ts"))};
import { captureOpenClawStateDatabaseReadAdmission, registerOpenClawStateDatabaseAsyncResource } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db-cache.ts"))};
it("leaves a real database resource pending during retirement", () => {
  const home = process.env.OPENCLAW_TEST_HOME!;
  const state = openOpenClawStateDatabase();
  expect(state.db.isOpen).toBe(true);
  fs.writeFileSync(${JSON.stringify(evidencePath)}, home);
  fs.writeFileSync(path.join(home, "retained-marker"), "pending home");
  registerOpenClawStateDatabaseAsyncResource({
    admission: captureOpenClawStateDatabaseReadAdmission(state.path),
    close() {
      fs.writeFileSync(path.join(home, "close-started"), "pending");
      return new Promise<void>(() => {});
    },
  });
});
`,
    );
    await fs.writeFile(
      path.join(root, "vitest.config.ts"),
      `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: "core-pending-home", pool: "forks", isolate: true,
    maxWorkers: 1, fileParallelism: false, hookTimeout: 10000,
    setupFiles: [${JSON.stringify(path.join(repoRoot, "test/setup-openclaw-runtime.ts"))}],
  },
});
`,
    );
    const result = await runVitestShutdownCommand({
      bin: process.execPath,
      args: [...args, "--reporter=json", `--outputFile.json=${reportPath}`],
      cwd: repoRoot,
      env: { ...env, TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp },
      maxBytes: 4 * 1024 * 1024,
      signal: context.signal,
    });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    const report: JsonTestResults = JSON.parse(await fs.readFile(reportPath, "utf8"));
    expect(report.testResults[0]?.message).toContain("Hook timed out");
    const home = await fs.readFile(evidencePath, "utf8");
    expect(await fs.readFile(path.join(home, "close-started"), "utf8")).toBe("pending");
    expect(await fs.readFile(path.join(home, "retained-marker"), "utf8")).toBe("pending home");
  });
  context.onTestFinished(() => run);
  return run;
});

it.for(["extension", "core", "core-state"] as const)(
  "retires a failed %s home without deleting it or reusing it in the next file",
  (kind, context) => {
    const isCore = kind !== "extension";
    const run = withRunnerFixture(`${kind}-sqlite-failed-home`, async ({ root, args, env }) => {
      const evidencePath = path.join(root, "homes.json");
      const setupEvidencePath = path.join(root, "setup.jsonl");
      const setupPath = path.join(root, "observe-setup.ts");
      const reportPath = path.join(root, "report.json");
      const childTmp = path.join(root, "tmp");
      await fs.mkdir(childTmp);
      await fs.writeFile(
        setupPath,
        `import fs from "node:fs";
const shared = Reflect.get(globalThis, Symbol.for("openclaw.sharedTestSetup")) as { tempHome: string } | undefined;
fs.appendFileSync(${JSON.stringify(setupEvidencePath)}, JSON.stringify({
  sharedHome: shared?.tempHome ?? null,
  home: process.env.HOME,
}) + "\\n");
`,
      );
      await fs.writeFile(
        path.join(root, "01-rejected-close.test.ts"),
        `import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { openOpenClawStateDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db.ts"))};
import { openOpenClawAgentDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db.ts"))};
import { captureOpenClawStateDatabaseReadAdmission, registerOpenClawStateDatabaseAsyncResource } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db-cache.ts"))};
it("opens real cached databases in the first home", () => {
  const home = process.env.OPENCLAW_TEST_HOME!;
  const state = openOpenClawStateDatabase();
  const agent = openOpenClawAgentDatabase({ agentId: "failed-home" });
  expect(state.db.isOpen).toBe(true);
  expect(agent.db.isOpen).toBe(true);
  ${
    kind === "core-state"
      ? `let closes = 0;
  registerOpenClawStateDatabaseAsyncResource({
    admission: captureOpenClawStateDatabaseReadAdmission(state.path),
    async close() {
      fs.writeFileSync(path.join(home, "close-attempts"), String(++closes));
      throw new Error("Synthetic shared-home state close refused");
    },
  });`
      : ""
  }
  fs.writeFileSync(path.join(home, "retained-marker"), "first home");
  fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ firstHome: home }));

});
afterAll(async () => {
  ${kind === "core-state" ? "return;" : ""}
  const owner = await vi.importActual<typeof import(${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db-lifecycle.ts"))})>(${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db-lifecycle.ts"))});
  const close = vi.spyOn(owner, "closeOpenClawAgentDatabasesAsync");
  close.mockImplementationOnce(async () => {
    close.mockRestore();
    throw new Error("Synthetic shared-home agent close refused");
  });
});
`,
      );
      await fs.writeFile(
        path.join(root, "02-fresh-home.test.ts"),
        `import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { openOpenClawStateDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db.ts"))};
it("uses a fresh home after the preceding close failed", () => {
  const previous = JSON.parse(fs.readFileSync(${JSON.stringify(evidencePath)}, "utf8"));
  const home = process.env.OPENCLAW_TEST_HOME!;
  fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ ...previous, secondHome: home }));
  expect(home).not.toBe(previous.firstHome);
  expect(fs.readFileSync(path.join(previous.firstHome, "retained-marker"), "utf8")).toBe("first home");
  expect(openOpenClawStateDatabase().db.isOpen).toBe(true);

});
`,
      );
      await fs.writeFile(
        path.join(root, "vitest.config.ts"),
        `import { sharedVitestConfig } from ${JSON.stringify(path.join(repoRoot, "test/vitest/vitest.shared.config.ts"))};
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
class Ordered extends BaseSequencer {
  async sort(files) { return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId)); }
}
export default defineConfig({
  cacheDir: ${JSON.stringify(path.join(root, ".vite"))},
  resolve: sharedVitestConfig.resolve,
  test: {
    name: ${JSON.stringify(`${kind}-sqlite-failed-home`)}, pool: ${JSON.stringify(isCore ? "forks" : "threads")}, isolate: ${isCore},
    maxWorkers: 1, fileParallelism: false,
    ${kind === "extension" ? `runner: ${JSON.stringify(path.join(repoRoot, "test/non-isolated-runner.ts"))},` : ""}
    sequence: { sequencer: Ordered },
    setupFiles: [
      ${JSON.stringify(setupPath)},
      ${JSON.stringify(path.join(repoRoot, isCore ? "test/setup-openclaw-runtime.ts" : "test/setup.extensions.ts"))},
    ],
  },
});
`,
      );
      const result = await runVitestShutdownCommand({
        bin: process.execPath,
        args: [...args, "--reporter=json", `--outputFile.json=${reportPath}`],
        cwd: repoRoot,
        env: { ...env, TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp },
        maxBytes: 4 * 1024 * 1024,
        signal: context.signal,
      });
      expect(result.code, result.stdout + result.stderr).toBe(1);
      const report: JsonTestResults = JSON.parse(await fs.readFile(reportPath, "utf8"));
      const first = report.testResults.find((file) =>
        file.name.endsWith("01-rejected-close.test.ts"),
      );
      const second = report.testResults.find((file) => file.name.endsWith("02-fresh-home.test.ts"));
      expect(first?.message).toContain(
        `Synthetic shared-home ${kind === "core-state" ? "state" : "agent"} close refused`,
      );
      expect(second?.status, result.stdout + result.stderr).toBe("passed");
      const homes: { firstHome: string; secondHome: string } = JSON.parse(
        await fs.readFile(evidencePath, "utf8"),
      );
      expect(homes.secondHome).not.toBe(homes.firstHome);
      expect(await fs.readFile(path.join(homes.firstHome, "retained-marker"), "utf8")).toBe(
        "first home",
      );
      if (kind === "core-state") {
        expect(await fs.readFile(path.join(homes.firstHome, "close-attempts"), "utf8")).toBe("1");
      }
      await expect(fs.stat(homes.secondHome)).rejects.toMatchObject({ code: "ENOENT" });
      const observations = (await fs.readFile(setupEvidencePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { sharedHome: string | null; home: string });
      expect(observations).toHaveLength(2);
      expect(observations[1]).toEqual({ sharedHome: null, home: env.HOME });
    });
    context.onTestFinished(() => run);
    return run;
  },
);
