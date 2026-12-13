import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectFailures,
  formatCommand,
  formatFailures,
  parseArgs,
  parseTarget,
  rerunArgs,
  resolveRun,
} from "../../scripts/ci-failed-tests.mts";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
  resolveRuntimeWorkerUrl,
} from "../../src/infra/runtime-worker-url.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { testRunnerFixtureEnv } from "./prepared-script-wrapper.test-support.js";
import { toolingProbeRuntimeEntrypoints } from "./tooling-probe-runtime.test-support.mts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const run = {
  id: 100,
  run_attempt: 1,
  head_sha: "a".repeat(40),
  path: ".github/workflows/ci.yml",
  status: "completed",
  run_number: 10,
  html_url: "https://github.com/openclaw/openclaw/actions/runs/100",
};
const failure = (file: string, tests: string[] = [], classification = "new") => ({
  job: "checks-node",
  class: classification,
  files: [{ file, tests }],
  url: "job-url",
  failedSteps: [],
  reason: "Matching main job passed",
});
const file = "src/gateway/server.sessions.abort-authorization.test.ts";
const repo = "openclaw/openclaw";
const job = (id: number, name: string, conclusion = "failure", checkRun?: number) => ({
  id,
  name,
  run_id: run.id,
  run_attempt: run.run_attempt,
  status: "completed",
  conclusion,
  html_url: `job-${id}`,
  check_run_url: checkRun
    ? `https://api.github.com/repos/${repo}/check-runs/${checkRun}`
    : undefined,
});
const jobPage = (jobs: ReturnType<typeof job>[]) => ({ total_count: jobs.length, jobs });
function failureApi(
  runs: Record<number, ReturnType<typeof job>[]>,
  workflowRuns: unknown[] = [],
  logs: (route: string) => string | Promise<string> = () => "build failed",
) {
  return vi.fn(async (route: string) => {
    if (route.startsWith("/actions/workflows/")) {
      return { workflow_runs: workflowRuns };
    }
    if (route.endsWith("/logs")) {
      return logs(route);
    }
    for (const [id, jobs] of Object.entries(runs)) {
      if (route.startsWith(`/actions/runs/${id}/`)) {
        return jobPage(jobs);
      }
    }
    throw new Error(`Unexpected route ${route}`);
  });
}

it.each(["modern", "legacy"])(
  "reads current failures and colored logs through the CLI (%s)",
  (mode) => {
    const directory = tempDirs.make("openclaw-ci-failures-");
    const executable = path.join(directory, "gh");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const modern = ${JSON.stringify(mode === "modern")};
if (args[1] === "--help") {
  console.log(modern ? "--allow-escape-sequences" : "API help");
  process.exit(0);
}
const endpoint = new URL(args[1], "https://api.github.com/");
const route = endpoint.pathname;
const fresh = args.includes("Cache-Control: max-age=0");
const run = id => ({ ...${JSON.stringify(run)}, id, run_number: id,
  status: id === 200 ? "queued" : "completed" });
if (route.endsWith("/pulls/42")) {
  console.log(JSON.stringify({ head: { sha: ${JSON.stringify(run.head_sha)} } }));
} else if (route.includes("/workflows/")) {
  console.log(JSON.stringify({ workflow_runs: endpoint.searchParams.get("event") === "pull_request"
    ? [run(100), ...(fresh ? [run(200)] : [])] : [] }));
} else if (route.endsWith("/jobs")) {
  const id = Number(route.match(/\\/runs\\/(\\d+)/)[1]);
  const jobs = fresh && id === 200 ? [{ id: 300, run_id: id, run_attempt: 1,
    name: "checks-ui (2/3)", status: "completed", conclusion: "failure", html_url: "job-300" }] : [];
  console.log(JSON.stringify({ total_count: jobs.length, jobs }));
} else if (route.endsWith("/logs")) {
  if (modern !== args.includes("--allow-escape-sequences")) {
    console.error("Unsupported ANSI output options");
    process.exit(1);
  }
  console.log("\\u001b[31mFAIL chromium src/pages/chat/composer.test.ts > renders the error frame\\u001b[0m");
} else {
  console.error("Unexpected API route", route);
  process.exit(2);
}
`,
    );
    chmodSync(executable, 0o755);
    const url = resolveRuntimeWorkerUrl(toolingProbeRuntimeEntrypoints.ciFailedTests);
    const result = spawnSync(
      process.execPath,
      [...resolveRuntimeWorkerArgv(url), "42", "--repo", repo, "--json"],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        encoding: "utf8",
        timeout: 10_000,
        env: testRunnerFixtureEnv(
          { PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}` },
          resolveRuntimeWorkerEnv(url, process.env),
        ),
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.run.id).toBe(200);
    expect(output.failures).toHaveLength(1);
    expect(output.failures[0].files).toEqual([
      { file: "ui/src/pages/chat/composer.test.ts", tests: ["renders the error frame"] },
    ]);
    expect(output.failures[0].reason).not.toContain("job log unavailable");
    expect(output.command).toBe(
      "pnpm test ui/src/pages/chat/composer.test.ts -- -t 'renders the error frame'",
    );
  },
);

it("replays annotated failures when oversized logs are unavailable outside CI", async () => {
  const invoked = Promise.withResolvers<{
    command: string;
    args: string[];
    options: SpawnSyncOptions;
  }>();
  const argv = process.argv;
  const exitCode = process.exitCode;
  const fixtureEnv = testRunnerFixtureEnv({ OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE: "0" });
  for (const key of ["CI", "GITHUB_ACTIONS", "OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE"]) {
    vi.stubEnv(key, fixtureEnv[key]);
  }
  const reported = Promise.withResolvers<string>();
  const output = vi
    .spyOn(console, "log")
    .mockImplementation((value: string) => reported.resolve(value));
  vi.resetModules();
  vi.doMock("node:child_process", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:child_process")>()),
    spawnSync: (command: string, args: string[], options: SpawnSyncOptions) => {
      invoked.resolve({ command, args, options });
      return { status: 1 };
    },
  }));
  const api = failureApi(
    {
      100: [job(1, "checks-node", "failure", 501)],
    },
    [],
    () => {
      throw new Error("job log exceeds the transport size limit");
    },
  );
  vi.doMock("../../scripts/lib/plain-gh.mjs", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../scripts/lib/plain-gh.mjs")>()),
    execGhReadAsync: async (args: string[]) => {
      if (args[1] === "--help") {
        return "--allow-escape-sequences";
      }
      if (args[1] === "repos/openclaw/openclaw/actions/runs/100") {
        return JSON.stringify(run);
      }
      if (args[1] === `repos/${repo}/check-runs/501/annotations?per_page=100&page=1`) {
        return JSON.stringify([
          { annotation_level: "failure", message: "Process completed with exit code 1." },
          {
            annotation_level: "failure",
            title: `[gateway-server] ${file} > native session > denies`,
          },
        ]);
      }
      const result = await api(args[1]!.replace(/^repos\/openclaw\/openclaw/, ""));
      return typeof result === "string" ? result : JSON.stringify(result);
    },
  }));
  try {
    process.argv = [
      process.execPath,
      fileURLToPath(new URL("../../scripts/ci-failed-tests.mts", import.meta.url)),
      run.html_url,
      "--run",
    ];
    await import("../../scripts/ci-failed-tests.mts");
    expect(await reported.promise).toContain(file);
    const child = await invoked.promise;
    expect(api.mock.calls.filter(([route]) => route.endsWith("/logs"))).toHaveLength(1);
    expect(child).toMatchObject({
      command: "pnpm",
      args: ["test", file, "--", "-t", "native session > denies"],
      options: { env: { OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE: "1" } },
    });
    expect(child.options.env?.CI).toBeUndefined();
    expect(child.options.env?.GITHUB_ACTIONS).toBeUndefined();
    expect(process.exitCode).toBe(1);
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    output.mockRestore();
    vi.unstubAllEnvs();
    vi.doUnmock("node:child_process");
    vi.doUnmock("../../scripts/lib/plain-gh.mjs");
    vi.resetModules();
  }
});

it("resolves the latest PR head run even while it is queued", async () => {
  const api = vi.fn(async (route: string) =>
    route.startsWith("/pulls/")
      ? { head: { sha: run.head_sha } }
      : {
          workflow_runs: [
            { ...run, id: 103, run_number: 13, status: "queued" },
            { ...run, id: 102, run_number: 12, head_sha: "b".repeat(40) },
            { ...run, id: 101, run_number: 11, status: "in_progress" },
            run,
          ],
        },
  );
  expect(await resolveRun("169647", repo, api)).toMatchObject({ id: 103, status: "queued" });
  expect(api.mock.calls[1]?.[0]).toContain(`head_sha=${run.head_sha}`);
});

it("distinguishes unfinished runs without selected failures from completed runs", () => {
  expect(formatFailures({ ...run, status: "queued" }, [], null)).toContain(
    "No selected Vitest failures yet; CI is queued.",
  );
  expect(formatFailures(run, [], null)).toContain("No selected Vitest failures to rerun.");
});

it("resolves explicit run URLs and rejects other workflows/repositories", async () => {
  expect(parseTarget("38343026274", repo)).toEqual({
    kind: "run",
    id: 38343026274,
  });
  expect(parseTarget(`https://github.com/${repo}/pull/42`, repo)).toEqual({ kind: "pr", id: 42 });
  expect(await resolveRun(run.html_url, repo, async () => run)).toEqual(run);
  await expect(
    resolveRun(run.html_url, repo, async () => ({ ...run, path: "other.yml" })),
  ).rejects.toThrow("not ci.yml");
  expect(() => parseTarget("https://github.com/other/repo/pull/42", repo)).toThrow("differs");
  expect(() => parseTarget("0", repo)).toThrow("Usage");
  expect(
    parseArgs(["42", "--repo=other/repo", "--json", "--run", "--include-pre-existing"]),
  ).toMatchObject({ repo: "other/repo", json: true, run: true, includePreExisting: true });
  expect(() => parseArgs(["42", "--bad"])).toThrow("Usage");
});

it("selects new/unknown files, deduplicates, and optionally includes inherited failures", () => {
  const failures = [
    failure(file, ["session > denies"], "unknown"),
    failure(file, ["session > denies"]),
    failure("test/old.test.ts", [], "pre-existing"),
  ];
  expect(formatCommand(rerunArgs(failures))).toBe(`pnpm test ${file} -- -t 'session > denies'`);
  expect(formatCommand(rerunArgs(failures, true))).toBe(`pnpm test ${file} test/old.test.ts`);
  expect(rerunArgs([failure(file, [], "pre-existing")])).toEqual([]);
});

it.each([
  [[], false],
  [["one", "two", "three", "four"], false],
  [['unsafe "$HOME"'], false],
  [["native s…"], false],
  [["a (literal)", "b.test"], true],
])("uses whole files unless short names are safe: %j", (names, filtered) => {
  const args = rerunArgs([failure(file, names)]);
  expect(args.includes("-t")).toBe(filtered);
  if (filtered) {
    expect(args.at(-1)).toBe("a \\(literal\\)|b\\.test");
  }
  expect(rerunArgs([failure(file, names), failure(file)])).toEqual(["test", file]);
});

it("quotes displayed patterns for zsh/bash without quoting execution arguments", () => {
  const args = rerunArgs([failure(file, ["session > denies!"])]);
  expect(args.at(-1)).toBe("session > denies!");
  expect(formatCommand(args)).toBe(`pnpm test ${file} -- -t 'session > denies!'`);
  expect(formatCommand(["test", file, "--", "-t", "owner's session!"])).toBe(
    `pnpm test ${file} -- -t 'owner'\\''s session!'`,
  );
});

it("starts failed-job log reads together and sorts results by job name", async () => {
  const logs = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const requestedLogs: string[] = [];
  const jobs = ["zulu", "alpha", "bravo"].map((name, index) => job(index + 1, name));
  const api = failureApi({ 100: jobs }, [], (route) => {
    requestedLogs.push(route);
    started.resolve();
    return logs.promise;
  });
  const pending = collectFailures(run, repo, api);
  await started.promise;
  const beforeRelease = [...requestedLogs];
  logs.resolve("build failed");
  const failures = await pending;
  expect(beforeRelease).toHaveLength(3);
  expect(failures.map((entry) => entry.job)).toEqual(["alpha", "bravo", "zulu"]);
});

it("shares classifier evidence, excludes control jobs, and explains non-Vitest failures", async () => {
  const steppedJob = (id: number, name: string, conclusion = "failure") => ({
    ...job(id, name, conclusion),
    steps: (name === "check-docs"
      ? ["Check docs", "Upload report"]
      : [name === "custom-e2e" ? "Run browser E2E" : "Run Node test shard"]
    ).map((stepName) => ({ name: stepName, conclusion })),
  });
  const jobs = [
    steppedJob(1, "checks-node-new"),
    steppedJob(2, "check-docs"),
    steppedJob(3, "custom-e2e", "timed_out"),
    steppedJob(4, "pr-failure-report"),
    steppedJob(5, "openclaw/ci-gate"),
    steppedJob(6, "checks-node-old"),
  ];
  const main = {
    ...run,
    id: 200,
    event: "schedule",
    head_branch: "main",
    repository: { full_name: repo },
    head_repository: { full_name: repo },
  };
  const api = failureApi(
    {
      100: jobs,
      200: [
        steppedJob(10, "checks-node-new", "success"),
        steppedJob(20, "check-docs"),
        steppedJob(30, "checks-node-old", "success"),
      ].map((entry) => Object.assign(entry, { run_id: 200 })),
    },
    [main],
    (route) =>
      route.includes("/1/") || route.includes("/6/")
        ? `2026-10-12T08:00:00Z [shard:gateway]  FAIL gateway-server (gateway-server-parallel) ${file} > native session > denies`
        : "build failed",
  );
  const failures = await collectFailures(run, repo, api);
  expect(failures.map((entry) => [entry.job, entry.class])).toEqual([
    ["checks-node-new", "new"],
    ["checks-node-old", "new"],
    ["custom-e2e", "unknown"],
    ["check-docs", "pre-existing"],
  ]);
  expect(failures[0]?.files).toEqual([{ file, tests: ["native session > denies"] }]);
  expect(api.mock.calls.filter(([route]) => route === "/actions/jobs/1/logs")).toHaveLength(1);
  const output = formatFailures(run, failures, formatCommand(rerunArgs(failures)));
  expect(output).toContain("no Vitest rerun; read log job-3");
  expect(output).toContain("failed step: Run browser E2E");
  expect(output).toContain("failed step: Check docs");
  expect(output).toContain("failed step: Upload report");
  expect(output).toContain("Pre-existing failures");
  expect(failures.find((entry) => entry.job === "check-docs")).toEqual({
    job: "check-docs",
    class: "pre-existing",
    files: [],
    url: "job-2",
    failedSteps: ["Check docs", "Upload report"],
    reason: expect.any(String),
  });
});

it("paginates UI annotations and selects the test entry point when the error points into a helper", async () => {
  const selected = job(1, "checks-ui (3/3)", "failure", 501);
  const annotation = {
    annotation_level: "failure",
    path: "ui/src/components/board/board-view.test-support.ts",
    title: "[unit] src/components/board/board-view.test.ts > board > reports a failed rejection",
  };
  const transport = failureApi({ 100: [selected] });
  const api = vi.fn(async (route: string) => {
    if (route === "/check-runs/501/annotations?per_page=100&page=1") {
      return [
        annotation,
        ...Array.from({ length: 99 }, () => ({ annotation_level: "warning", title: "lint" })),
      ];
    }
    if (route === "/check-runs/501/annotations?per_page=100&page=2") {
      return [
        annotation,
        {
          ...annotation,
          title:
            "[unit] src/components/board/board-view.test.ts > board > reports a failed approval",
        },
      ];
    }
    return transport(route);
  });
  const failures = await collectFailures(run, repo, api);
  expect(failures[0]?.files).toEqual([
    {
      file: "ui/src/components/board/board-view.test.ts",
      tests: ["board > reports a failed approval", "board > reports a failed rejection"],
    },
  ]);
  expect(rerunArgs(failures)).toEqual([
    "test",
    "ui/src/components/board/board-view.test.ts",
    "--",
    "-t",
    "board > reports a failed approval|board > reports a failed rejection",
  ]);
  expect(api.mock.calls.filter(([route]) => route.includes("/annotations?"))).toHaveLength(2);
  expect(transport.mock.calls.filter(([route]) => route.endsWith("/logs"))).toHaveLength(1);
});

it.each([false, true])(
  "reports unavailable logs when annotations are empty or unavailable: %s",
  async (unavailable) => {
    const selected = job(1, "checks-node", "failure", 501);
    const transport = failureApi({ 100: [selected] }, [], () => {
      throw new Error("oversized log");
    });
    const api = async (route: string) => {
      if (route.startsWith("/check-runs/")) {
        if (unavailable) {
          throw new Error("annotations unavailable");
        }
        return [];
      }
      return transport(route);
    };
    const failures = await collectFailures(run, repo, api);
    expect(failures[0]?.files).toEqual([]);
    expect(failures[0]?.reason).toContain("job log unavailable");
    expect(transport.mock.calls.filter(([route]) => route === "/actions/jobs/1/logs")).toHaveLength(
      1,
    );
  },
);

it.each([false, true])(
  "keeps full-log UI failures and recovers annotated cases when logs are unavailable: %s",
  async (unavailable) => {
    const selectedFile = "ui/src/components/board/board-settings.test.ts";
    const other = "ui/src/components/board/board-view.test.ts";
    const transport = failureApi(
      {
        100: [job(1, "checks-ui (3/3)", "failure", 501)],
      },
      [],
      () => {
        if (unavailable) {
          throw new Error("oversized log");
        }
        return `FAIL unit ${selectedFile.slice(3)} > native session > denies\nUnhandled Errors\n${other.slice(3)}:12`;
      },
    );
    const api = async (route: string) =>
      route.startsWith("/check-runs/")
        ? [
            {
              annotation_level: "failure",
              title: `${selectedFile.slice(3)} > native session > denies`,
            },
            { annotation_level: "failure", message: `[vitest] UNHANDLED ERRORS (1): ${other}` },
          ]
        : transport(route);
    const failures = await collectFailures(run, repo, api);
    expect(failures[0]?.files).toEqual(
      unavailable
        ? [{ file: selectedFile, tests: ["native session > denies"] }]
        : [
            { file: selectedFile, tests: ["native session > denies"] },
            { file: other, tests: [] },
          ],
    );
    expect(failures[0]?.reason.includes("additional failures may be missing")).toBe(unavailable);
    expect(transport.mock.calls.filter(([route]) => route.endsWith("/logs"))).toHaveLength(1);
  },
);
