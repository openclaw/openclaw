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

it("closes cached SQLite handles before removing the shared extension home", (context) => {
  const run = withRunnerFixture("extension-sqlite-home-cleanup", async ({ root, args, env }) => {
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
      return {
        ...setup,
        cleanup() {
          const handles = Reflect.get(globalThis, Symbol.for("fixture.extensionSqliteHandles")) as {
            state: { db: { isOpen: boolean } };
            agent: { db: { isOpen: boolean } };
          };
          fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({
            tempHome: setup.tempHome,
            homeExists: fs.existsSync(setup.tempHome),
            stateOpen: handles.state.db.isOpen,
            agentOpen: handles.agent.db.isOpen,
          }));
          setup.cleanup();
        },
      };
    },
  };
});
`,
    );
    await fs.writeFile(
      path.join(root, "fixture.test.ts"),
      `import { expect, it } from "vitest";
import { openOpenClawStateDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-state-db.ts"))};
import { openOpenClawAgentDatabase } from ${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db.ts"))};
it("leaves real cached handles for shared extension teardown", () => {
  const state = openOpenClawStateDatabase();
  const agent = openOpenClawAgentDatabase({ agentId: "fixture" });
  expect(state.db.isOpen).toBe(true);
  expect(agent.db.isOpen).toBe(true);
  Reflect.set(globalThis, Symbol.for("fixture.extensionSqliteHandles"), { state, agent });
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
    name: "extension-sqlite-home-cleanup", pool: "threads", isolate: false,
    maxWorkers: 1, fileParallelism: false,
    runner: ${JSON.stringify(path.join(repoRoot, "test/non-isolated-runner.ts"))},
    setupFiles: [
      ${JSON.stringify(setupPath)},
      ${JSON.stringify(path.join(repoRoot, "test/setup.extensions.ts"))},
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
    } = JSON.parse(await fs.readFile(evidencePath, "utf8"));
    expect(cleanup).toMatchObject({ homeExists: true, stateOpen: false, agentOpen: false });
    await expect(fs.stat(cleanup.tempHome)).rejects.toMatchObject({ code: "ENOENT" });
  });
  context.onTestFinished(() => run);
  return run;
});

it("retires a failed extension home without deleting it or reusing it in the next file", (context) => {
  const run = withRunnerFixture("extension-sqlite-failed-home", async ({ root, args, env }) => {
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
it("opens real cached databases in the first home", () => {
  const home = process.env.OPENCLAW_TEST_HOME!;
  const state = openOpenClawStateDatabase();
  const agent = openOpenClawAgentDatabase({ agentId: "failed-home" });
  expect(state.db.isOpen).toBe(true);
  expect(agent.db.isOpen).toBe(true);
  fs.writeFileSync(path.join(home, "retained-marker"), "first home");
  fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ firstHome: home }));
});
afterAll(async () => {
  const owner = await vi.importActual<typeof import(${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db-lifecycle.ts"))})>(${JSON.stringify(import.meta.resolve("../src/state/openclaw-agent-db-lifecycle.ts"))});
  const close = vi.spyOn(owner, "closeOpenClawAgentDatabasesAsync");
  close.mockImplementationOnce(async () => {
    close.mockRestore();
    throw new Error("Synthetic extension agent close refused");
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
    name: "extension-sqlite-failed-home", pool: "threads", isolate: false,
    maxWorkers: 1, fileParallelism: false,
    runner: ${JSON.stringify(path.join(repoRoot, "test/non-isolated-runner.ts"))},
    sequence: { sequencer: Ordered },
    setupFiles: [
      ${JSON.stringify(setupPath)},
      ${JSON.stringify(path.join(repoRoot, "test/setup.extensions.ts"))},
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
    expect(first?.message).toContain("Synthetic extension agent close refused");
    expect(second?.status, result.stdout + result.stderr).toBe("passed");
    const homes: { firstHome: string; secondHome: string } = JSON.parse(
      await fs.readFile(evidencePath, "utf8"),
    );
    expect(homes.secondHome).not.toBe(homes.firstHome);
    expect(await fs.readFile(path.join(homes.firstHome, "retained-marker"), "utf8")).toBe(
      "first home",
    );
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
});
