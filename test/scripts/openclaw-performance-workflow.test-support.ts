import { execFileSync, spawnSync } from "node:child_process";
import {
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";
import { parse } from "yaml";
import { createTempDirTracker } from "../helpers/temp-dir.js";

type PerformanceWorkflowStep = {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: Record<string, string>;
  "continue-on-error"?: boolean | string;
};
type PerformanceWorkflow = {
  env?: Record<string, string>;
  jobs: Record<
    string,
    {
      env?: Record<string, string>;
      if?: string;
      needs?: string | string[];
      outputs?: Record<string, string>;
      permissions?: Record<string, string>;
      "runs-on"?: string;
      steps: PerformanceWorkflowStep[];
      strategy?: { matrix?: { include?: Array<Record<string, string>> } };
    }
  >;
};
const PERFORMANCE_WORKFLOW = ".github/workflows/openclaw-performance.yml";
export function readPerformanceWorkflow(source = readFileSync(PERFORMANCE_WORKFLOW, "utf8")) {
  return parse(source) as PerformanceWorkflow;
}
export function runPerformanceShell(run: string | undefined, env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync("bash", ["-c", run ?? ""], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

type PerformanceTemplate = {
  root: string;
  git: string;
  target: string;
};

const templateDirs = createTempDirTracker();
const performanceTemplates = new Map<"base", PerformanceTemplate>();
afterAll(() => {
  templateDirs.cleanup();
  performanceTemplates.clear();
});

export type PerformanceFixtureOptions = {
  mode: "target" | "record" | "tested" | "harness" | "baseline" | "prepare";
  successfulGitTrees?: boolean;
  baseline?: "absent" | "invalid" | "trailing-newline";
  duplicate?: boolean;
};

export function preparePerformanceFixture(root: string, options: PerformanceFixtureOptions) {
  const workspace = join(root, "workspace");
  const temp = join(workspace, "performance-temp");
  const remote = join(workspace, "reports.git");
  const seed = join(workspace, "seed");
  const reports = join(temp, "reports");
  const input = join(temp, "input");
  const reuseDefault = !options.baseline && !options.duplicate;
  const templateKind = "base";
  const template = reuseDefault ? performanceTemplates.get(templateKind) : undefined;
  const git = template?.git ?? execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gitEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_AUTHOR_NAME: "Performance fixture",
    GIT_AUTHOR_EMAIL: "performance@example.invalid",
    GIT_COMMITTER_NAME: "Performance fixture",
    GIT_COMMITTER_EMAIL: "performance@example.invalid",
  };
  const run = (cwd: string, ...args: string[]) =>
    execFileSync(git, ["-C", cwd, ...args], {
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (file: string, value: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const dest = "openclaw-performance/main/123-1/mock-provider";
  const previous = "openclaw-performance/main/100-1/mock-provider";
  const pointer = "openclaw-performance/main/latest-mock-provider.json";
  const sourceBaselineFiles = [
    "gateway-cpu/gateway-startup-bench.json",
    "cli-startup.json",
    "extension-memory.json",
    "sqlite-perf-smoke.json",
    "mock-hello/run-001/qa-suite-summary.json",
    "mock-hello/run-002/qa-suite-summary.json",
  ];
  const commitReport = (cwd: string, report: string) => {
    write(join(cwd, report, "qa-performance.json"), JSON.stringify({ path: report }));
    write(join(cwd, report, "source/qa-performance.md"), "source fixture\n");
    write(join(cwd, pointer), JSON.stringify({ path: report }));
    run(cwd, "add", ".");
    run(cwd, "commit", "-m", "fixture report");
  };
  const copyOptions = { recursive: true, mode: fsConstants.COPYFILE_FICLONE };
  if (template) {
    cpSync(template.root, workspace, copyOptions);
  } else {
    mkdirSync(temp, { recursive: true });
    mkdirSync(seed);
    run(workspace, "init", "--bare", "--initial-branch=main", remote);
    run(seed, "init", "--initial-branch=main");
    write(join(seed, "README.md"), "fixture\n");
    if (options.baseline !== "absent") {
      commitReport(seed, options.duplicate ? dest : previous);
      if (options.baseline === "invalid") {
        write(join(seed, pointer), "{invalid");
      }
      if (options.baseline === "trailing-newline") {
        write(join(seed, pointer), JSON.stringify({ path: previous + "\n" }));
      }
    }
    run(seed, "add", ".");
    run(seed, "commit", "--allow-empty", "-m", "fixture seed");
    run(seed, "push", remote, "HEAD:main");
    run(workspace, "init", "--initial-branch=main");
    write(join(workspace, "src/config/zod-schema.agent-defaults.ts"), "    mediaModels: z\n");
    run(workspace, "add", "src");
    run(workspace, "commit", "-m", "fixture target");
    mkdirSync(reports);
  }
  const target = template?.target ?? run(workspace, "rev-parse", "HEAD");
  if (!template && reuseDefault) {
    const templateRoot = templateDirs.make(`openclaw-performance-${templateKind}-template-`);
    cpSync(workspace, templateRoot, copyOptions);
    performanceTemplates.set(templateKind, { root: templateRoot, git, target });
  }
  for (const [file, value] of Object.entries({
    "qa-performance/mock-provider/qa-performance.json": "{}\n",
    "qa-performance/mock-provider/qa-performance.md": "summary\n",
    "openclaw-performance-source-123-1/mock-provider/qa-performance.json": "{}\n",
    "openclaw-performance-source-123-1/mock-provider/qa-performance.md": "source fixture\n",
    ...Object.fromEntries(
      sourceBaselineFiles.map((relative) => [
        `openclaw-performance-source-123-1/mock-provider/${relative}`,
        "{}\n",
      ]),
    ),
  })) {
    write(join(input, file), value);
  }
  const env = {
    ...Object.fromEntries(Object.entries(gitEnv).filter(([key]) => key.startsWith("GIT_"))),
    RUNNER_TEMP: temp,
    TARGET_CHECKOUT_DIR: workspace,
    TARGET_REF_INPUT: "main",
    PERFORMANCE_LANE: "runtime",
    PERFORMANCE_HELPER_DIR: join(temp, "harness"),
    WORKFLOW_SHA:
      options.mode === "record" || options.mode === "tested"
        ? target
        : run(workspace, "--git-dir", remote, "rev-parse", "main"),
    TARGET_REF: "main",
    EXPECTED_TESTED_SHA: target,
    TESTED_REF: "main",
    TESTED_SHA: target,
    GITHUB_REF_NAME: "main",
    GITHUB_SHA: target,
    GITHUB_WORKFLOW: "OpenClaw Performance",
    GITHUB_REPOSITORY: "fixture/performance",
    GH_TOKEN: "fixture-performance-read-token",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    ARTIFACT_ID: "42",
    PRODUCER_ATTEMPT: "1",
    SOURCE_PRODUCER_ATTEMPT: "1",
    LANE_ID: "mock-provider",
    INPUT_ROOT: input,
    REPORTS_ROOT: reports,
    DEST_REL: dest,
    REPORT_URL: `https://github.com/openclaw/clawgrit-reports/tree/main/${dest}`,
    REPORT_PUBLISH_REQUIRED: "true",
    PUBLISHED_REPORT_MAX_FILE_BYTES: "50000000",
  };
  const remoteGit = (...args: string[]) => run(workspace, "--git-dir", remote, ...args);
  const configPath = join(reports, ".git/config");
  return {
    env,
    proxy: { git, remote, ...options },
    inspect() {
      return {
        remoteFiles: remoteGit("ls-tree", "-r", "--name-only", "main").split("\n"),
        sourceFiles: ["qa-performance.json", "qa-performance.md", ...sourceBaselineFiles].filter(
          (relative) => existsSync(join(reports, dest, "source", relative)),
        ),
        pointer: options.baseline === "absent" ? "" : remoteGit("show", `main:${pointer}`),
        config: existsSync(configPath) ? readFileSync(configPath, "utf8") : "",
      };
    },
  };
}
