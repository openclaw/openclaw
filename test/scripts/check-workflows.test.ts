import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import {
  resolveCachedHook,
  runCachedHook,
  goActionlint,
  hasPrekPackage,
  installedPrek,
  prepareConfiguredHook,
  preparePrekConfig,
  pinnedActionlintBuild,
  stageZizmor,
  workflowCacheAclAllowed,
  windowsGoCommandSuffixes,
  zizmorWheel,
} from "../../scripts/lib/workflow-lint-tools.mts";
import { createGatewayTaskSupervisorProbe } from "../../src/daemon/schtasks.task-supervisor.native-test-support.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { evaluateWorkflowExpression } from "./ci-workflow.test-support.js";

const scriptPath = path.resolve("scripts/check-workflows.mts");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const testNodeExecPath = resolveTestNodeExecPath();

type WorkflowStep = {
  name: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string | number | boolean>;
  with?: Record<string, string | number | boolean>;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean | string;
};

type WorkflowJob = {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  "runs-on": string;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean | string;
  steps: WorkflowStep[];
};

function findStep(job: WorkflowJob, value: string, key: "name" | "id" = "name") {
  return job.steps.find((step) => step[key] === value)!;
}
function expectContains(actual: string | undefined, ...expected: string[]) {
  for (const text of expected) {
    expect(actual).toContain(text);
  }
}
function writeCommand(binDir: string, name: string, lines: string[]) {
  writeFileSync(path.join(binDir, name), ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
}

function workflowFixture() {
  const temp = tempDirs.make("check-workflows-");
  const workflowDir = path.join(temp, ".github/workflows");
  mkdirSync(workflowDir, { recursive: true });
  const configPath = path.join(temp, ".pre-commit-config.yaml");
  const config = readFileSync(".pre-commit-config.yaml", "utf8");
  writeFileSync(configPath, config);
  writeFileSync(path.join(workflowDir, "a.yaml"), "");
  return { temp, workflowDir, config, configPath };
}

function readWindowsProbe() {
  const workflow = parse(readFileSync(".github/workflows/windows-testbox-probe.yml", "utf8")) as {
    on: {
      workflow_dispatch: {
        inputs: Record<string, { default: unknown; type: string; description: string }>;
      };
    };
    jobs: Record<string, WorkflowJob>;
  };
  const native = Object.values(workflow.jobs).find((job) =>
    job.steps.some((step) => step.id === "native_schtasks"),
  );
  const probe = workflow.jobs.probe;
  if (!probe || !native) {
    throw new Error("Windows probe must declare both headless CI and native proof jobs");
  }
  return { workflow, probe, native };
}

describe("check-workflows", () => {
  it
    .skipIf(process.platform === "win32")
    .each([
      { actionlint: "pinned", expected: "installed" },
      { actionlint: "hook-build", expected: "installed" },
      { actionlint: "released", go: "pass", expected: "go" },
      { actionlint: "released", go: "wrong-build", expected: "install", status: 1 },
      { actionlint: "released", go: "acquire-fail", expected: "prek" },
      { actionlint: "released", go: "cache-blocked", expected: "go" },
      { actionlint: "released", go: "cache-file", expected: "go", status: 7 },
      { actionlint: "missing", expected: "prek" },
      ...(hasPrekPackage() ? [{ actionlint: "missing", expected: "pnpm", wrongPrek: true }] : []),
      { actionlint: "released", go: "lint-fail", expected: "go", status: 7 },
      { actionlint: "missing", expected: "prek", prekStatus: 3, status: 3 },
      { actionlint: "pinned", expected: "installed", zizmorStatus: 14, status: 1 },
    ])("selects $expected for $actionlint ($go/$status)", (scenario) => {
    const { temp, workflowDir, config, configPath } = workflowFixture();
    const bin = path.join(temp, "bin");
    const marker = path.join(temp, "commands");
    mkdirSync(bin);
    for (const name of ["two & words.yml", "ignore.txt"]) {
      writeFileSync(path.join(workflowDir, name), "");
    }
    mkdirSync(path.join(workflowDir, "directory.yml"));
    symlinkSync("a.yaml", path.join(workflowDir, "symlink.yml"));
    const pin = "v1.7.13-0.20260419144658-011a6d15e749";
    if (scenario.actionlint !== "missing") {
      writeCommand(bin, "actionlint", [
        `if [ "$1" = --version ]; then echo '${scenario.actionlint === "pinned" ? pin : scenario.actionlint === "hook-build" ? "v0.0.0-20260419144658-011a6d15e749" : "1.7.12"}'; exit 0; fi`,
        'echo installed >> "$MARKER"',
        'printf "%s\\n" "$@" > "$MARKER.args"',
      ]);
    }
    if (scenario.go) {
      if (scenario.go === "cache-file") {
        writeFileSync(path.join(temp, "openclaw"), "occupied");
      }
      writeCommand(bin, "go", [
        'if [ "$1" = version ]; then exit 0; fi',
        'echo "$*" >> "$MARKER"',
        ...(scenario.go === "cache-blocked" ? ['echo occupied > "$XDG_CACHE_HOME/openclaw"'] : []),
        scenario.go === "acquire-fail"
          ? "exit 2"
          : '/bin/cp "$TEST_BIN/acquired" "$GOBIN/actionlint" && /bin/chmod 775 "$GOBIN/actionlint"',
      ]);
      writeCommand(bin, "acquired", [
        `if [ "$1" = --version ]; then echo '${scenario.go === "wrong-build" ? "1.7.12" : pin}'; exit 0; fi`,
        'echo "$0" > "$MARKER.binary"',
        'echo go >> "$MARKER"',
        'printf "%s\\n" "$@" > "$MARKER.args"',
        `exit ${scenario.go === "lint-fail" || scenario.go === "cache-file" ? 7 : 0}`,
      ]);
    }
    const shared = path.join(temp, "shared-prek");
    mkdirSync(shared);
    chmodSync(shared, 0o770);
    const checkEnv = 'test -z "$SKIP$PREK_SKIP$PREK_BINARY" || exit 24';
    const recordStore = 'echo "$PREK_HOME" > "$MARKER.home"';
    const initStore = '/bin/mkdir -p "$PREK_HOME/scratch" || exit 25';
    writeCommand(bin, "prek", [
      checkEnv,
      recordStore,
      `if [ "$1" = --version ]; then echo "prek ${scenario.wrongPrek ? "0.6.1" : "0.6.2"}"; exit 0; fi`,
      initStore,
      'echo "prek $*" >> "$MARKER"',
      '/bin/cat "$3" > "$MARKER.config"',
      'echo "$3" > "$MARKER.stage"',
      '/bin/cat > "$MARKER.files"',
      `exit ${scenario.prekStatus ?? 0}`,
    ]);
    writeCommand(bin, "pnpm", [
      checkEnv,
      recordStore,
      initStore,
      'echo "pnpm $*" >> "$MARKER"',
      '/bin/cat "$5" > "$MARKER.config"',
      'echo "$5" > "$MARKER.stage"',
      '/bin/cat > "$MARKER.files"',
    ]);
    writeCommand(bin, "zizmor", [
      'if [ "$1" = --version ]; then echo "zizmor 1.31.1"; exit 0; fi',
      'printf "zizmor arg: %s\\n" "$@" >> "$MARKER"',
      `exit ${scenario.zizmorStatus ?? 0}`,
    ]);
    writeCommand(bin, "node", ['umask > "$MARKER.mask"', 'echo "node $*" >> "$MARKER"']);
    const privateHome = tempDirs.make("workflow-home-");
    const run = (skip = "", userHome = privateHome) =>
      spawnSync("/bin/sh", ["-c", 'umask 0002; exec "$@"', "sh", testNodeExecPath, scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: {
          HOME: userHome,
          XDG_CACHE_HOME: temp,
          PRE_COMMIT_HOME: path.join(temp, "hooks"),
          SKIP: skip,
          PREK_SKIP: "actionlint",
          PREK_BINARY: "ignored",
          PREK_HOME: shared,
          PATH: bin,
          TEST_BIN: bin,
          MARKER: marker,
        },
      });
    const result = run(".:actionlint");
    expect(result.status, result.stderr).toBe(scenario.status ?? 0);
    const commands = readFileSync(marker, "utf8").trimEnd().split("\n");
    expect(commands.some((line) => line.split(" ")[0] === scenario.expected)).toBe(true);
    if (scenario.go) {
      expect(commands.filter((line) => line.startsWith("install "))).toEqual([
        "install github.com/rhysd/actionlint/cmd/actionlint@011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7",
      ]);
    }
    if (scenario.expected === "prek" || scenario.expected === "pnpm") {
      const runner = scenario.expected === "pnpm" ? "pnpm dlx @j178/prek@0.6.2" : "prek";
      const file = readFileSync(`${marker}.stage`, "utf8").trimEnd();
      expect(path.basename(file)).toBe(".pre-commit-config.yaml");
      const home = readFileSync(`${marker}.home`, "utf8").trimEnd();
      expect(home).toBe(path.join(realpathSync(temp), "openclaw", "check-workflows", "prek"));
      expect(readdirSync(shared)).toEqual([]);
      expect(statSync(path.join(home, "scratch")).mode & 0o022).toBe(0);
      if (!scenario.status) {
        expect(Number.parseInt(readFileSync(marker + ".mask", "utf8"), 8)).toBe(0o002);
      }
      expect(path.dirname(path.dirname(file))).toBe(home);
      expect(readFileSync(file, "utf8")).toBe(readFileSync(`${marker}.config`, "utf8"));
      expect(readFileSync(configPath, "utf8")).toBe(config);
      expect(commands.filter((line) => /^(?:prek|pnpm) /u.test(line))).toEqual([
        `${runner} run --config ${file} actionlint --files0-from -`,
      ]);
      expect(readFileSync(`${marker}.files`, "utf8")).toBe(
        ".github/workflows/a.yaml\0.github/workflows/two & words.yml\0",
      );
    } else {
      expect(commands.some((line) => /^(?:prek|pnpm) /u.test(line))).toBe(false);
    }
    if (scenario.go === "cache-file" || scenario.go === "cache-blocked") {
      const executable = readFileSync(`${marker}.binary`, "utf8").trim();
      expect(path.basename(path.dirname(executable))).toMatch(/^openclaw-actionlint-/u);
      expect(existsSync(path.dirname(executable))).toBe(false);
      expect(commands.filter((line) => line === "go")).toHaveLength(1);
      expect(result.stderr).not.toContain("Trying the pinned hook");
    }
    if (scenario.go === "wrong-build") {
      expect(result.stderr).toContain("Expected actionlint 011a6d15e749");
      expect(commands).toHaveLength(1);
    } else if (
      scenario.go !== "lint-fail" &&
      scenario.go !== "cache-file" &&
      !scenario.prekStatus
    ) {
      expect(commands.filter((line) => line.startsWith("zizmor arg:"))).toEqual(
        [
          "--config",
          ".github/zizmor.yml",
          "--persona=regular",
          "--min-severity=medium",
          "--min-confidence=medium",
          ".github/workflows/a.yaml",
          ".github/workflows/two & words.yml",
        ].map((arg) => `zizmor arg: ${arg}`),
      );
    }
    expect(commands.filter((line) => line.startsWith("node "))).toEqual(
      scenario.status
        ? []
        : [
            "node scripts/generate-ci-git-owner.mts --check",
            "node scripts/check-composite-action-input-interpolation.mjs",
            "node scripts/check-no-conflict-markers.mjs",
          ],
    );
    if (scenario.go === "pass") {
      const cached = readFileSync(`${marker}.binary`, "utf8").trimEnd();
      expect(statSync(cached).mode & 0o777).toBe(0o700);
      renameSync(path.join(bin, "go"), path.join(bin, "disabled"));
      writeFileSync(marker, "");
      const offline = run();
      expect(offline.status, offline.stderr).toBe(0);
      expect(readFileSync(marker, "utf8").split("\n")[0]).toBe("go");
      chmodSync(cached, 0o600);
      try {
        writeFileSync(marker, "");
        const fallback = run();
        expect(fallback.status, fallback.stderr).toBe(0);
        expect(readFileSync(marker, "utf8")).toMatch(/^prek run/u);
      } finally {
        chmodSync(cached, 0o700);
      }
      for (const file of [cached, temp]) {
        chmodSync(file, 0o770);
        try {
          writeFileSync(marker, "");
          const fallback = run();
          expect(fallback.status, fallback.stderr).toBe(0);
          expect(readFileSync(marker, "utf8")).toMatch(/^prek run/u);
          expect(statSync(file).mode & 0o777).toBe(0o770);
          if (file === temp) {
            const store = readFileSync(`${marker}.home`, "utf8").trimEnd();
            expect(store).toBe(
              path.join(privateHome, ".cache", "openclaw", "check-workflows", "prek"),
            );
            writeFileSync(marker, "");
            const blocked = run("", temp);
            expect(blocked.status).toBe(1);
            expect(blocked.stderr).toContain("Set PREK_HOME to a private writable directory");
            expect(readFileSync(marker, "utf8")).toBe("");
          }
        } finally {
          chmodSync(file, 0o700);
        }
      }
    }
    if (scenario.wrongPrek || scenario.go === "pass" || scenario.actionlint === "hook-build") {
      writeFileSync(marker, "");
      const skipped = run("zizmor-extra, actionlint ");
      expect(skipped.status, skipped.stderr).toBe(0);
      const afterSkip = readFileSync(marker, "utf8");
      expect(afterSkip).toMatch(/^zizmor arg:/u);
      expect(afterSkip.match(/^node /gmu)).toHaveLength(3);
    }
    if (scenario.expected === "prek" && !scenario.go && !scenario.prekStatus) {
      for (const name of ["a_generated.yml", "e\u0301_generated.yml"]) {
        writeFileSync(path.join(workflowDir, name), "");
      }
      const scoped = config.replace("- id: actionlint\n", () =>
        [
          "- id: actionlint",
          "        files: '_generated\\.yml$'",
          "        exclude: '/\\w+_generated\\.yml$'",
          "        args: ['-verbose']",
          "        pass_filenames: false",
          "        language_version: system",
          "        additional_dependencies: [extra, another]",
          "",
        ].join("\n"),
      );
      writeFileSync(configPath, scoped);
      const filtered = run("zizmor");
      expect(filtered.status, filtered.stderr).toBe(0);
      expect(readFileSync(`${marker}.files`, "utf8")).toBe(
        ".github/workflows/e\u0301_generated.yml\0",
      );
      expect(parse(readFileSync(`${marker}.config`, "utf8"))).toEqual({
        repos: [
          {
            repo: "https://github.com/rhysd/actionlint",
            rev: "011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7",
            hooks: [
              {
                id: "actionlint",
                files: "",
                types: [],
                always_run: true,
                pass_filenames: false,
                language_version: "system",
                additional_dependencies: ["extra", "another"],
                args: ["-verbose"],
              },
            ],
          },
        ],
      });
      expect(readFileSync(configPath, "utf8")).toBe(scoped);
    }
    if (scenario.go === "pass" || scenario.actionlint === "hook-build") {
      for (const name of ["東京_１２", "東京", "東京語", "東京_１２a"]) {
        writeFileSync(path.join(workflowDir, name + ".yml"), "");
      }
      writeFileSync(
        configPath,
        config.replace(
          "- id: actionlint\n",
          [
            "- id: actionlint",
            "        files: |",
            "          (?ix)^\\.github/workflows/ (",
            "            [T#]wo\\ & [ ]words # literal whitespace",
            "            |other\\#file",
            "            |\\b東京(?:\\B_\\w\\d)?\\b",
            "          )\\.yml$",
            "        args: ['-verbose']",
            "",
          ].join("\n"),
        ),
      );
      const filtered = run();
      expect(filtered.status, filtered.stderr).toBe(0);
      expect(readFileSync(marker + ".args", "utf8")).toBe(
        "-verbose\n.github/workflows/two & words.yml\n.github/workflows/東京.yml\n.github/workflows/東京_１２.yml\n",
      );
    }
  });

  it.each([
    ["files: null", "files"],
    ["exclude: [bad]", "exclude"],
    ["- id: zizmor\n        files: 123", "files"],
    ["- id: actionlint\n        exclude: '['", "exclude"],
    ["- id: actionlint\n        args: [false]", "args"],
    ["- id: zizmor\n        alias: [false]", "alias"],
    ["- id: actionlint\n        files: '(?P=unknown)'", "files"],
    ["- id: zizmor\n        files: '(?P<bad-name>test)'", "files"],
    ["- id: zizmor\n        additional_dependencies: [false]", "additional_dependencies"],
  ])("rejects invalid %s even when the hook is skipped", (value, field) => {
    const { temp, config, configPath } = workflowFixture();
    const invalid = value.startsWith("-")
      ? config.replace(value.split("\n")[0]!, value)
      : value + "\n" + config;
    writeFileSync(configPath, invalid);
    const result = spawnSync(testNodeExecPath, [scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: { PATH: temp, HOME: temp, SKIP: "actionlint,zizmor" },
    });
    expect(result.status).toBe(1);
    expectContains(result.stderr, field, "[check-workflows] FAILED (exit 1)");
  });

  it.skipIf(process.platform === "win32").each([
    { override: { entry: "zizmor --offline" }, status: 0 },
    { override: { args: ["--fix"] }, status: 1 },
    { override: { args: ["--fix=safe"] }, status: 1 },
    { override: { additional_dependencies: ["first", "second"] }, status: 0 },
    { override: { entry: "custom-check", language: "system" }, status: 0 },
  ])("delegates only the configured hook $override", ({ override, status }) => {
    const { temp, configPath, config } = workflowFixture();
    const settings = parse(config) as {
      repos: { repo: string; hooks: Record<string, unknown>[] }[];
    };
    const repo = settings.repos.find((item) => item.repo.endsWith("/zizmor-pre-commit"))!;
    repo.hooks = [
      { id: "zizmor", ...override },
      { id: "zizmor", args: ["--no-progress"] },
    ];
    writeFileSync(configPath, stringify(settings));
    writeCommand(temp, "node", ["exit 0"]);
    writeCommand(temp, "zizmor", [
      'if [ "$1" = --version ]; then echo "zizmor 1.31.1"; exit 0; fi',
      'echo "native $*" >> calls',
    ]);
    writeCommand(temp, "pre-commit", [
      'test "$1" = run && test "$2" = --config && test "$4" = zizmor || exit 9',
      'test -z "$SKIP" && test -n "$PRE_COMMIT_HOME" || exit 8',
      'echo "configured $5 $6" >> calls',
      'echo "$PRE_COMMIT_HOME" > home',
      '/bin/cp "$3" selected',
      "exit " + status,
    ]);
    const result = spawnSync(testNodeExecPath, [scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: {
        PATH: temp,
        HOME: temp,
        SKIP: "actionlint",
        PRE_COMMIT_HOME: path.join(temp, "other"),
      },
    });
    expect(result.status, result.stderr).toBe(status);
    expect(readFileSync(path.join(temp, "calls"), "utf8").trim().split("\n")).toEqual([
      "configured --files .github/workflows/a.yaml",
      "native --no-progress .github/workflows/a.yaml",
    ]);
    const selected = parse(readFileSync(path.join(temp, "selected"), "utf8")) as {
      repos: [{ hooks: unknown[] }];
    };
    expect(selected.repos).toHaveLength(1);
    expect(selected.repos[0].hooks).toHaveLength(1);
    expect(selected.repos[0].hooks[0]).toMatchObject({ id: "zizmor", ...override });
    expect(readFileSync(path.join(temp, "home"), "utf8")).toContain("openclaw-");
  });

  it.skipIf(process.platform === "win32").each(["pre-commit", "prek"])(
    "detects untracked workflow changes even when %s reports success",
    (runner) => {
      const { temp, configPath, config } = workflowFixture();
      writeFileSync(
        configPath,
        config.replace("- id: zizmor", "- id: zizmor\n        entry: zizmor --offline --fix"),
      );
      writeCommand(temp, "node", ["echo unexpected > post"]);
      writeCommand(temp, runner, [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        'test "$4" = zizmor || exit 9',
        '/bin/cp "$3" selected',
        "echo fixed >> .github/workflows/a.yaml",
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { HOME: temp, PATH: temp, SKIP: "actionlint" },
      });
      expect(result.status, result.stderr).toBe(1);
      expectContains(
        result.stderr,
        "zizmor changed workflow files",
        "[check-workflows] FAILED (exit 1)",
      );
      expect(readFileSync(path.join(temp, "selected"), "utf8")).toContain("zizmor --offline");
      expect(existsSync(path.join(temp, "post"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps customized workflow stores distinct for comma-colliding dependencies",
    () => {
      const { temp, configPath, config } = workflowFixture();
      writeCommand(temp, "node", ["exit 0"]);
      writeCommand(temp, "pre-commit", ['echo "$PRE_COMMIT_HOME" >> homes']);
      for (const dependencies of [["one", "two"], ["one,two"], ["one", "two"]]) {
        writeFileSync(
          configPath,
          config.replace(
            "- id: zizmor",
            "- id: zizmor\n        additional_dependencies: " + JSON.stringify(dependencies),
          ),
        );
        const result = spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: { HOME: temp, PATH: temp, SKIP: "actionlint" },
        });
        expect(result.status, result.stderr).toBe(0);
      }
      const homes = readFileSync(path.join(temp, "homes"), "utf8").trim().split("\n");
      expect(homes).toHaveLength(3);
      expect(homes[0]).toBe(homes[2]);
      expect(homes[0]).not.toBe(homes[1]);
    },
  );

  it.skipIf(!zizmorWheel()).each([
    [undefined, "deadline 120000"],
    ["50", "deadline 50"],
    ["420000", "deadline 420000"],
    ["1.5", "npm_config_fetch_timeout must be an integer"],
    ["2147483648", "npm_config_fetch_timeout must be at most"],
  ] as const)("passes the configured download timeout %s to the wheel request", (raw, expected) => {
    const { temp } = workflowFixture();
    const probe =
      'data:text/javascript,AbortSignal.timeout=(ms)=>{throw new Error("deadline "+ms)}';
    const result = spawnSync(testNodeExecPath, ["--import", probe, scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: {
        HOME: temp,
        XDG_CACHE_HOME: temp,
        PRE_COMMIT_HOME: path.join(temp, "hooks"),
        SKIP: "actionlint",
        PATH: temp,
        HTTPS_PROXY: "http://127.0.0.1:1",
        npm_config_fetch_timeout: raw,
      },
    });
    expect(result.status).toBe(1);
    expectContains(result.stderr, expected, "[check-workflows] FAILED (exit 1)");
  });

  it.skipIf(!zizmorWheel())(
    "ends a stalled proxy connection at the download deadline",
    async () => {
      const { temp } = workflowFixture();
      const proxy = createServer();
      let tunnel: Duplex | undefined;
      proxy.on("connect", (_request, socket) => {
        tunnel = socket;
      });
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = proxy.address();
        if (!address || typeof address === "string") {
          throw new Error("Missing test proxy address");
        }
        const outcome = await new Promise<{ code: unknown; stderr: string }>((resolve) => {
          execFile(
            testNodeExecPath,
            [scriptPath],
            {
              cwd: temp,
              encoding: "utf8",
              timeout: 4000,
              env: {
                HOME: temp,
                XDG_CACHE_HOME: temp,
                PRE_COMMIT_HOME: path.join(temp, "hooks"),
                SKIP: "actionlint",
                PATH: temp,
                HTTPS_PROXY: "http://127.0.0.1:" + address.port,
                npm_config_fetch_timeout: "400",
              },
            },
            (error, _stdout, stderr) => resolve({ code: error?.code, stderr }),
          );
        });
        expect(tunnel).toBeDefined();
        expect(outcome.code, outcome.stderr).toBe(1);
        expect(outcome.stderr).toContain("[check-workflows] FAILED (exit 1)");
      } finally {
        tunnel?.destroy();
        await new Promise<void>((resolve) => {
          proxy.close(() => resolve());
        });
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([0o555, 0o770])(
    "allows the pinned hook to run when Go cannot use a fresh cache with mode %i",
    (mode) => {
      const home = tempDirs.make("check-workflows-readonly-");
      const cache = path.join(home, "cache");
      mkdirSync(cache);
      chmodSync(cache, mode);
      writeCommand(home, "go", ['test "$1" = version']);
      vi.stubEnv("XDG_CACHE_HOME", cache);
      vi.stubEnv("PATH", home);
      try {
        expect(
          goActionlint(
            "fixture",
            () => true,
            () => "ran",
          ),
        ).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        chmodSync(cache, 0o700);
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["pass", "mismatch", "lint-failure", "shared-stage", "alias", "missing-stage"])(
    "uses a private Go build for a non-private cache, then cleans up after %s",
    (outcome) => {
      const home = tempDirs.make("check-workflows-temp-go-");
      const cache = path.join(home, "cache");
      mkdirSync(cache);
      chmodSync(cache, 0o770);
      writeCommand(home, "go", [
        'if [ "$1" = version ]; then exit 0; fi',
        'printf "%s" "$GOBIN" > "$XDG_CACHE_HOME/stage"',
        '/bin/cp "$XDG_CACHE_HOME/../go" "$GOBIN/actionlint"',
      ]);
      vi.stubEnv("XDG_CACHE_HOME", cache);
      vi.stubEnv("PATH", home);
      const lint = vi.fn((file: string) => {
        expect(statSync(file).mode & 0o777).toBe(0o700);
        return outcome === "lint-failure" ? 7 : 0;
      });
      try {
        const validate = vi.fn(() => outcome !== "mismatch");
        const check = () => goActionlint("fixture", validate, lint);
        const alias = path.join(home, "alias");
        if (outcome === "shared-stage" || outcome === "missing-stage") {
          vi.stubEnv("TMPDIR", outcome === "shared-stage" ? cache : alias);
          expect(check()).toBeUndefined();
          expect(validate).not.toHaveBeenCalled();
          expect(lint).not.toHaveBeenCalled();
          expect(existsSync(path.join(cache, "stage"))).toBe(false);
          expect(readdirSync(cache)).toEqual([]);
          return;
        }
        if (outcome === "alias") {
          symlinkSync(home, alias);
          vi.stubEnv("TMPDIR", alias);
        }
        if (outcome === "mismatch") {
          expect(check).toThrow("Expected actionlint fixture");
          expect(lint).not.toHaveBeenCalled();
        } else {
          expect(check()).toBe(outcome === "lint-failure" ? 7 : 0);
          expect(lint).toHaveBeenCalledOnce();
        }
        const stage = readFileSync(path.join(cache, "stage"), "utf8");
        if (outcome === "alias") {
          expect(path.dirname(stage)).toBe(realpathSync(home));
        }
        expect(path.basename(stage)).toMatch(/^openclaw-actionlint-/u);
        expect(existsSync(stage)).toBe(false);
      } finally {
        chmodSync(cache, 0o700);
        vi.unstubAllEnvs();
      }
    },
  );

  const whitespace = ["\u001c", "\u001f", "\u0085", "\u00a0", "\u2007", "\u3000"];
  const nonWhitespace = ["\u200b", "\ufeff", "🦞"];
  const word = ["x", "_", "東", "²"];
  const nonWord = [
    "!",
    "]",
    "\u0301",
    "\u203f",
    "\u2040",
    "\u2054",
    "\ufe33",
    "\ufe34",
    "\ufe4d",
    "\ufe4e",
    "\ufe4f",
    "\uff3f",
  ];
  const workflowNames = (chars: string[], prefix = "gap") =>
    chars.toSorted().map((char) => prefix + char + ".yml");
  it
    .skipIf(process.platform === "win32")
    .each([
      ...["\\s", "[\\s]", "[^\\S]", "\\S", "[x\\S]", "[^\\s]"].map(
        (token, index) =>
          [
            `files: '/gap${token}\\.yml$'`,
            workflowNames(index < 3 ? whitespace : nonWhitespace),
          ] as const,
      ),
      ["files: '/word[\\W]\\.yml$'", workflowNames(nonWord, "word")],
      ["files: '/word[^]\\W]\\.yml$'", workflowNames(word, "word")],
      ["files: '/word[^\\W]\\.yml$'", workflowNames(word, "word")],
      ["files: '/word[x\\W]\\.yml$'", workflowNames([...nonWord, "x"], "word")],
      ["files: '/(?P<stem>\\w+)-(?P=stem)\\.yml$'", ["東京-東京.yml"]],
      [
        "files: '/(?P<prefix>release-)?build-(?P=prefix)checks\\.yml$'",
        ["release-build-release-checks.yml"],
      ],
      [
        "files: '/(?P<prefix>release-)?build-\\1checks\\.yml$'",
        ["release-build-release-checks.yml"],
      ],
      [
        "files: '/(release-)?(?P<stem>build-)\\1checks\\.yml$'",
        ["release-build-release-checks.yml"],
      ],
      ["files: '/(?:([a-z]+)?\\1run|run)\\.yml$'", ["run.yml"]],
      ["files: '(?i)/(release)-\\1-groß\\.yml$'", ["release-Release-groß.yml"]],
      ["files: '/(?:(release)|nightly)-(?!\\1)[a-z]+-checks\\.yml$'", ["nightly-build-checks.yml"]],
      [
        "files: '(?i)/(?:(?P<stem>release)|nightly)-(?!(?P=stem))[a-z]+-checks\\.yml$'",
        ["nightly-build-checks.yml"],
      ],
      ["files: '/([a-z]*)?\\1run\\.yml$'", ["run.yml"]],
      ["files: '/(?:([a-z]?)x|[yz]){2}(?!\\1)run\\.yml$'", ["yzrun.yml"]],
      ["files: '/(?:([a-z]?)x|[yz]){2}\\1run\\.yml$'", ["xyrun.yml"]],
      ["files: '/run\\.yml()\\1$'", ["run.yml"]],
      ["files: '^()\\1\\.github/workflows/run\\.yml$'", ["run.yml"]],
      ["files: '/(nightly|release)-\\1-checks\\.yml$'", ["release-release-checks.yml"]],
      ["files: '/(?:(?P<tag>x)?(?P=tag)run|run)\\.yml$'", ["run.yml"]],
      ["files: '(?x)/(?P<release>run)\\.yml$ # (?P=ignored)'", ["run.yml"]],
      ["files: '/\\(\\?P<raw>\\)\\.yml$'", ["(?P<raw>).yml"]],
      ["files: '/[(?P<name>)]+\\.yml$'", ["(?)?.yml"]],
      [
        "types: [file, text, yaml]",
        [
          "Dockerfile.yml",
          "README.Dockerfile.yml",
          "a.yaml",
          "dockerfile.yml",
          "foo.Containerfile.yaml",
          "run.yml",
        ],
      ],
      ["types_or: [json, dockerfile]", ["Dockerfile.yml", "foo.Containerfile.yaml"]],
      ["types: [yaml, plain-text]", ["README.Dockerfile.yml"]],
      [
        "types_or: [dockerfile, plain-text]\n        exclude_types: [dockerfile]",
        ["README.Dockerfile.yml"],
      ],
      ["types: [yaml, json]", []],
      ["types: []\n        types_or: [json, executable]", ["run.yml"]],
      ["types: [symlink]", ["link.yml"]],
      ["types: []\n        types_or: [symlink, directory]", ["folder.yaml", "link.yml"]],
      ["types_or: [binary, python]", []],
      ["exclude_types: [yaml]", []],
      ["exclude_types: [non-executable]", ["run.yml"]],
    ] as const)("honors workflow hook filters %s", (filter, expected) => {
    const { temp, workflowDir, config, configPath } = workflowFixture();
    if (filter.includes("symlink")) {
      symlinkSync("a.yaml", path.join(workflowDir, "link.yml"));
      mkdirSync(path.join(workflowDir, "folder.yaml"));
    }
    if (filter.startsWith("files:")) {
      for (const name of [
        ...workflowNames([...whitespace, ...nonWhitespace]),
        ...workflowNames([...word, ...nonWord], "word"),
        "東京-東京.yml",
        "東京-別.yml",
        "build-checks.yml",
        "release-build-release-checks.yml",
        "release-Release-groß.yml",
        "release-release-gross.yml",
        "nightly-build-checks.yml",
        "xyrun.yml",
        "yzrun.yml",
        "release-release-checks.yml",
        "(?P<raw>).yml",
        "(?)?.yml",
      ]) {
        writeFileSync(path.join(workflowDir, name), "");
      }
    }
    for (const name of [
      "Dockerfile.yml",
      "README.Dockerfile.yml",
      "dockerfile.yml",
      "foo.Containerfile.yaml",
    ]) {
      writeFileSync(path.join(workflowDir, name), "");
    }
    writeFileSync(path.join(workflowDir, "run.yml"), "", { mode: 0o755 });
    writeFileSync(
      configPath,
      config.replace(/- id: (?:actionlint|zizmor)\n/gu, (line) => `${line}        ${filter}\n`),
    );
    for (const [tool, version] of [
      ["actionlint", "v1.7.13-0.20260419144658-011a6d15e749"],
      ["zizmor", "zizmor 1.31.1"],
    ] as const) {
      writeCommand(temp, tool, [
        'if [ "$1" = --version ]; then echo "' + version + '"; exit 0; fi',
        'for file in "$@"; do case "$file" in .github/workflows/*) echo "$file" >> "' +
          tool +
          '.inputs" ;; esac; done',
      ]);
    }
    writeCommand(temp, "node", ["exit 0"]);
    const result = spawnSync(testNodeExecPath, [scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: { HOME: temp, PATH: temp },
    });
    expect(result.status, result.stderr).toBe(0);
    for (const tool of ["actionlint", "zizmor"]) {
      const inputs = path.join(temp, tool + ".inputs");
      expect(existsSync(inputs) ? readFileSync(inputs, "utf8").trimEnd().split("\n") : []).toEqual(
        expected.map((name) => ".github/workflows/" + name),
      );
    }
  });

  it.skipIf(process.platform === "win32").each([
    { files: "\\A\\.github/workflows/", always: false, run: true },
    { files: "(?m)\\A\\.github/workflows/a\\.yaml\\Z", always: false, run: true },
    { files: "(?m)\\Aother", always: false, run: false },
    { files: "\\Aother", always: true, run: true },
    { files: "\\Aother", always: true, skip: "actionlint,zizmor", run: false },
    { files: "\\Aother", always: true, skip: " , ci-actionlint ,ci-zizmor ", run: false },
    { files: "\\Aother", always: true, skip: "ci-actionlint-extra,CI-ZIZMOR", run: true },
    { files: "\\A\\.github", always: false, run: true, failure: true },
  ])("selects hooks before omitting filenames for $files ($always/$skip/$failure)", (options) => {
    const { temp, workflowDir, config, configPath } = workflowFixture();
    for (let i = 0; i < 200; i++) {
      writeFileSync(path.join(workflowDir, i + "-" + "x".repeat(140) + ".yml"), "");
    }
    const settings = parse(config) as { repos: { hooks: { id: string }[] }[] };
    for (const [tool, version] of [
      ["actionlint", "v1.7.13-0.20260419144658-011a6d15e749"],
      ["zizmor", "zizmor 1.31.1"],
    ] as const) {
      const hook = settings.repos.flatMap((repo) => repo.hooks).find((entry) => entry.id === tool)!;
      Object.assign(hook, {
        files: options.files,
        alias: "ci-" + tool,
        args: ["--fixture", "two words"],
        pass_filenames: false,
        always_run: options.always,
      });
      writeCommand(temp, tool, [
        'if [ "$1" = --version ]; then echo probe > "' +
          tool +
          '.probe"; echo "' +
          version +
          '"; exit 0; fi',
        'printf "%s\\n" "$@" >> "' + tool + '.args"',
        tool === "zizmor" && options.failure ? "exit 14" : "exit 0",
      ]);
    }
    writeFileSync(configPath, JSON.stringify(settings));
    writeCommand(temp, "node", ["exit 0"]);
    const result = spawnSync(testNodeExecPath, [scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: { HOME: temp, PATH: temp, SKIP: options.skip ?? "" },
    });
    expect(result.status, result.stderr).toBe(options.failure ? 1 : 0);
    for (const tool of ["actionlint", "zizmor"]) {
      expect(existsSync(path.join(temp, tool + ".probe"))).toBe(options.run);
      const marker = path.join(temp, tool + ".args");
      expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe(
        options.run ? "--fixture\ntwo words\n" : "",
      );
    }
  });

  it.skipIf(process.platform === "win32").each(["actionlint", "zizmor"])(
    "runs each configured %s hook in order with its own selection and exit status",
    (tool) => {
      const { temp, workflowDir, config, configPath } = workflowFixture();
      writeFileSync(path.join(workflowDir, "b.yml"), "");
      const settings = parse(config) as {
        repos: { hooks: { id: string }[]; rev?: string }[];
      };
      const repo = settings.repos.find((entry) => entry.hooks.some((hook) => hook.id === tool))!;
      const other = tool === "zizmor" ? "actionlint" : "zizmor";
      const version = tool === "zizmor" ? "zizmor 1.31.1" : "v1.7.13-0.20260419144658-011a6d15e749";
      const marker = path.join(temp, "calls");
      writeCommand(temp, "node", ["exit 0"]);
      writeCommand(temp, tool, [
        'if [ "$1" = --version ]; then echo "' + version + '"; exit 0; fi',
        'echo "$*" >> calls',
        'if [ "$1" = first ]; then exit "$FIRST_STATUS"; fi',
        "exit 0",
      ]);
      const first = { id: tool, alias: "a", args: ["first"], files: "/a[.]yaml$" };
      const second = { id: tool, alias: "b", args: ["second"], files: "/b[.]yml$" };
      const third = { id: tool, args: ["third"], pass_filenames: false, stages: ["commit"] };
      const check = (
        skip: string,
        status = 0,
        options: {
          failFast?: "global" | "hook";
          manualOnly?: boolean;
          defaultManual?: boolean;
          rev?: string;
        } = {},
      ) => {
        const { failFast, manualOnly, defaultManual, rev = repo.rev } = options;
        const sibling = settings.repos.find((entry) =>
          entry.hooks.some((hook) => hook.id === other),
        )!;
        const repos = [
          { ...sibling, hooks: [{ id: other, stages: ["pre-commit"] }] },
          { ...repo, rev: "manual-revision", hooks: [{ id: tool, stages: ["manual"] }] },
          {
            ...repo,
            hooks: [
              { ...first, fail_fast: failFast === "hook" },
              { id: tool, stages: ["manual"] },
              second,
            ],
          },
          { ...repo, rev, hooks: [manualOnly ? { ...third, stages: ["manual"] } : third] },
        ];
        writeFileSync(
          configPath,
          JSON.stringify({
            repos,
            fail_fast: failFast === "global",
            default_stages: defaultManual ? ["manual"] : ["pre-commit"],
          }),
        );
        writeFileSync(marker, "");
        const result = spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: { HOME: temp, PATH: temp, SKIP: other + "," + skip, FIRST_STATUS: String(status) },
        });
        expect(result.status, result.stderr).toBe(
          rev !== repo.rev || manualOnly
            ? 1
            : tool === "actionlint"
              ? status
              : Number(status !== 0),
        );
        if (rev !== repo.rev) {
          expect(result.stderr).toContain("Update the pinned " + tool);
        } else if (manualOnly) {
          expect(result.stderr).toContain("No hook with id " + tool + " in stage pre-commit");
        }
        return readFileSync(marker, "utf8");
      };
      const a = "first .github/workflows/a.yaml\n";
      const b = "second .github/workflows/b.yml\n";
      const c = "third\n";
      expect(check("")).toBe(a + b + c);
      expect(check("a")).toBe(b + c);
      expect(check("b")).toBe(a + c);
      expect(check(tool)).toBe("");
      expect(check("", 0, { defaultManual: true })).toBe(c);
      expect(check("", tool === "actionlint" ? 3 : 14)).toBe(a + b + c);
      expect(check("", 1, { failFast: "hook" })).toBe(a);
      expect(check("", 1, { failFast: "global" })).toBe(a);
      expect(check("", 0, { rev: "other-revision" })).toBe("");
      expect(check("", 0, { manualOnly: true, defaultManual: true })).toBe("");
    },
  );

  it.each(["types", "types_or", "exclude_types"])(
    "rejects unknown %s tags before running hooks",
    (key) => {
      const { temp, config, configPath } = workflowFixture();
      writeFileSync(
        configPath,
        config.replace("- id: zizmor\n", "- id: zizmor\n        " + key + ": [dockefile]\n"),
      );
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { ...process.env, HOME: temp, PATH: temp, SKIP: "actionlint,zizmor" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Type tag 'dockefile' is not recognized");
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["zizmor", 240, 0, 0, 0],
    ["zizmor", 240, 0, 12, 1],
    ["zizmor", 240, 11, 14, 1],
    ["zizmor", 240, 3, 0, 0],
    ["zizmor", 240, 0, 3, 0],
    ["zizmor", 840, 0, 3, 1],
    ["zizmor", 240, 3, 3, 1],
    ["zizmor", 240, 13, 3, 1],
    ["zizmor", 240, 3, 2, 1],
    ["actionlint", 240, 1, 1, 1],
    ["actionlint", 240, 1, 3, 3],
  ] as const)(
    "checks %s on %i long paths with results %i and %i and returns %i",
    (tool, count, first, second, failure) => {
      const { temp, workflowDir } = workflowFixture();
      const files = Array.from(
        { length: count },
        (_, i) => String(i).padStart(3, "0") + "-" + "long-workflow-".repeat(10) + ".yml",
      );
      for (const file of files) {
        writeFileSync(path.join(workflowDir, file), "");
      }
      const marker = path.join(temp, "batches");
      const version = tool === "zizmor" ? "zizmor 1.31.1" : "v1.7.13-0.20260419144658-011a6d15e749";
      writeCommand(temp, tool, [
        `if [ "$1" = --version ]; then echo "${version}"; exit 0; fi`,
        'printf "%s\\n" "$@" >> "$MARKER"',
        'if [ -e "$MARKER.first" ]; then code=$SECOND; else code=$FIRST; : > "$MARKER.first"; fi',
        'if [ "$code" = 13 ]; then printf "%131072s" " " >&2; fi',
        'if [ "$code" = 3 ]; then',
        '  for arg in "$@"; do case "$arg" in .github/workflows/*) echo "WARN skipped $arg" >&2 ;; esac; done',
        '  printf "\\033[31mfatal\\033[0m: no audit was performed\\nerror: no inputs collected\\n" >&2',
        'else echo "tool diagnostic $code" >&2; fi',
        'exit "$code"',
      ]);
      writeCommand(temp, "node", ['echo postcheck >> "$MARKER"']);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: {
          HOME: temp,
          PATH: temp,
          SKIP: tool === "zizmor" ? "actionlint" : "zizmor",
          MARKER: marker,
          FIRST: String(first),
          SECOND: String(second),
        },
      });
      expect(result.status, result.stderr).toBe(failure);
      const args = readFileSync(marker, "utf8").trimEnd().split("\n");
      const batches = count === 840 ? 7 : 2;
      if (tool === "zizmor") {
        const emptyGroups =
          (first === 3 && second === 3) || (count === 840 && second === 3) ? 1 : 0;
        expect(result.stderr.match(/no inputs collected/gu) ?? []).toHaveLength(emptyGroups);
        if (first === 3) {
          expect(result.stderr).toContain("WARN skipped .github/workflows/" + files[0]);
        }
        if (second === 3) {
          expect(result.stderr).toContain("WARN skipped .github/workflows/a.yaml");
        }
        if (first === 3 && second === 3) {
          expect(result.stderr.match(/WARN skipped /gu)).toHaveLength(count + 1);
        }
        for (const code of [first, second]) {
          if (code !== 3) {
            expect(result.stderr).toContain("tool diagnostic " + code);
          }
        }
      }
      if (failure) {
        expect(result.stderr.trimEnd()).toMatch(/\[check-workflows\] FAILED \(exit \d+\)$/u);
      }
      const configs = tool === "zizmor" ? batches : 0;
      expect(args.filter((arg) => arg === "--config")).toHaveLength(configs);
      expect(args.filter((arg) => arg === ".github/zizmor.yml")).toHaveLength(configs);
      expect(args.filter((arg) => arg.startsWith(".github/workflows/"))).toEqual(
        [...files, "a.yaml"].map((file) => ".github/workflows/" + file),
      );
      expect(args.filter((arg) => arg === "postcheck")).toHaveLength(failure ? 0 : 3);
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      { extra: 0, hook: false, status: 0, smallHost: true },
      { extra: 1, hook: false, status: 1, smallHost: true },
      ...(process.platform === "linux"
        ? [{ extra: 1, hook: false, status: 1, smallHost: "no-getconf" }]
        : []),
      { extra: 0, hook: false, status: 0 },
      { extra: 1, hook: false, status: 1 },
      { extra: 1, hook: "legacy", status: 0 },
      { extra: 1, hook: "default", status: 0 },
      { extra: 1, hook: "not-executable", status: 0 },
      ...(zizmorWheel() && process.getuid?.() !== 0
        ? [{ extra: 1, hook: "unreadable", status: 0 }]
        : []),
      { extra: 1, hook: "root", status: 1 },
      { extra: 1, hook: "override", status: 0 },
    ])(
    "uses the same zizmor boundary on PATH and in a deep installation ($extra extra byte, completed hook $hook, limited host $smallHost)",
    ({ extra, hook, status, smallHost }) => {
      const { temp, workflowDir, config, configPath } = workflowFixture();
      const bin = path.join(temp, "bin");
      const cache = path.join(temp, "tool-cache-".repeat(10));
      const hooks = path.join(temp, "hooks");
      const checkout = path.join(hooks, "repo-fixture");
      const generic = path.join(checkout, "py_env-python3", "bin");
      const multiple = hook && hook !== "legacy";
      const installed = hook
        ? path.join(checkout, multiple ? "py_env-python3.14" : "py_env-python3.11", "bin")
        : path.join(
            cache,
            "openclaw",
            "check-workflows",
            "cargo",
            process.platform,
            "s390x",
            "zizmor",
            "1.31.1",
            "bin",
          );
      mkdirSync(bin);
      mkdirSync(installed, { recursive: true, mode: 0o700 });
      const settings = parse(config) as {
        default_language_version?: { python: string };
        repos: {
          repo: string;
          rev: string;
          hooks: { id: string; args?: string[]; language_version?: string }[];
        }[];
      };
      const repo = settings.repos.find((row) => row.hooks.some((entry) => entry.id === "zizmor"))!;
      const zizmor = repo.hooks.find((entry) => entry.id === "zizmor")!;
      const args = zizmor.args!;
      if (multiple) {
        mkdirSync(generic, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(generic, "..", ".install_state_v2"), "");
        if (hook === "root" || hook === "override") {
          settings.default_language_version = { python: "python3" };
          zizmor.language_version = hook === "override" ? "python3.14" : "default";
          writeFileSync(configPath, stringify(settings));
        }
      }
      if (hook) {
        const db = new DatabaseSync(path.join(hooks, "db.db"));
        try {
          db.exec("CREATE TABLE repos (repo TEXT, ref TEXT, path TEXT)");
          db.prepare("INSERT INTO repos VALUES (?, ?, ?)").run(repo.repo, repo.rev, checkout);
        } finally {
          db.close();
        }
        mkdirSync(path.join(checkout, ".git"));
        writeFileSync(path.join(checkout, ".git", "HEAD"), repo.rev + "\n");
        writeCommand(bin, "git", [`echo ${repo.rev}`]);
        writeFileSync(path.join(installed, "..", ".install_state_v2"), "");
      }
      const prefix = ".github/workflows/";
      const size = (arg: string) => Buffer.byteLength(arg) + 1;
      const last = "zz-last.yml";
      const count = 730;
      const executable = multiple ? realpathSync(generic) + "/zizmor" : "zizmor";
      writeCommand(bin, "getconf", [
        'test "$1" = ARG_MAX || exit 1',
        smallHost === "no-getconf" ? "exit 1" : smallHost ? "echo 131072" : "echo 2097152",
      ]);
      const total =
        128 * 1024 -
        (smallHost ? 2048 + 8192 : 0) +
        (multiple ? size(prefix + last) : extra) -
        [executable, ...args, prefix + "a.yaml", prefix + last].reduce(
          (n, arg) => n + size(arg),
          0,
        );
      const files = Array.from({ length: count }, (_, i) => {
        const stem = String(i).padStart(3, "0") + "-é";
        const length = Math.floor(total / count) + (i < total % count ? 1 : 0);
        return stem + "x".repeat(length - size(prefix + stem + ".yml")) + ".yml";
      });
      for (const file of [...files, last]) {
        writeFileSync(path.join(workflowDir, file), "");
      }
      writeCommand(bin, "node", ['echo postcheck >> "$MARKER"']);
      const tool = [
        'if [ "$1" = --version ]; then echo "zizmor 1.31.1"; exit 0; fi',
        'printf "%s\\n" "$@" >> "$MARKER"',
        hook
          ? 'for arg in "$@"; do case "$arg" in .github/workflows/000-*|.github/workflows/a.yaml) exit 0 ;; esac; done'
          : 'for arg in "$@"; do if [ "$arg" = .github/workflows/zz-last.yml ]; then exit 0; fi; done',
        'echo "no inputs collected" >&2',
        "exit 3",
      ];
      if (multiple) {
        writeCommand(generic, "zizmor", tool);
      }
      for (const [index, dir] of [installed, bin].entries()) {
        writeCommand(dir, "zizmor", tool);
        if (hook === "not-executable") {
          chmodSync(path.join(installed, "zizmor"), 0o644);
        } else if (hook === "unreadable") {
          chmodSync(path.join(installed, "zizmor"), 0o020);
        } else if (index === 1 && multiple) {
          for (const cached of [installed, generic]) {
            writeCommand(cached, "zizmor", ['echo probe >> "$MARKER"', "exit 1"]);
          }
        }
        const marker = path.join(temp, "launch-" + index);
        const env: NodeJS.ProcessEnv = {
          HOME: temp,
          XDG_CACHE_HOME: cache,
          PRE_COMMIT_HOME: hooks,
          PATH: bin,
          SKIP: "actionlint",
          MARKER: marker,
        };
        if (smallHost) {
          env.PWD = temp;
          env.PADDING = "東京";
          const used = Object.entries(env).reduce(
            (sum, [key, value]) => sum + Buffer.byteLength(key + (value ?? "")) + 10,
            0,
          );
          env.PADDING += "x".repeat(8192 - used);
        }
        const limited = smallHost === "no-getconf";
        const result = spawnSync(
          limited ? "/bin/sh" : testNodeExecPath,
          [
            ...(limited ? ["-c", 'ulimit -s 512 && exec "$@"', "test", testNodeExecPath] : []),
            ...(hook === "unreadable"
              ? []
              : [
                  "--import",
                  "data:text/javascript,Object.defineProperty(process,'arch',{value:'s390x'})",
                ]),
            scriptPath,
          ],
          {
            cwd: temp,
            encoding: "utf8",
            env,
          },
        );
        expect(result.status, result.stderr).toBe(status);
        expect(result.stderr.match(/no inputs collected/gu) ?? []).toHaveLength(status);
        const logged = readFileSync(marker, "utf8").trimEnd().split("\n");
        expect(logged).not.toContain("probe");
        expect(logged.filter((arg) => arg.startsWith(prefix))).toEqual(
          [...files, "a.yaml", last].map((file) => prefix + file),
        );
        expect(logged.filter((arg) => arg === "postcheck")).toHaveLength(status ? 0 : 3);
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    { tool: "actionlint", language: "system", extras: false, filenames: true },
    { tool: "actionlint", language: "1.27.4", extras: true, filenames: false },
    { tool: "zizmor", language: "python3.14", extras: true, filenames: true },
  ] as const)(
    "keeps the completed $tool hook environment ($language, extras=$extras)",
    ({ tool, language, extras, filenames }) => {
      const { temp, configPath, config } = workflowFixture();
      const settings = parse(config) as {
        repos: { repo: string; rev: string; hooks: { id: string }[] }[];
      };
      const repo = settings.repos.find((row) => row.hooks.some((item) => item.id === tool))!;
      const hook = repo.hooks.find((item) => item.id === tool)!;
      const go = tool === "actionlint";
      const caller = path.join(temp, "caller");
      const home = path.join(temp, "hooks");
      const checkout = path.join(home, "repo");
      const dir = path.join(checkout, (go ? "golangenv-" : "py_env-") + language);
      const bin = path.join(dir, "bin");
      const helperBin = go && language !== "system" ? path.join(dir, ".go/bin") : bin;
      const marker = path.join(temp, "results");
      for (const folder of [caller, bin, helperBin, path.join(checkout, ".git")]) {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
      }
      writeFileSync(path.join(checkout, ".git/HEAD"), repo.rev + "\n");
      writeFileSync(path.join(dir, ".install_state_v2"), "");
      if (extras) {
        writeFileSync(
          path.join(dir, ".install_state_v1"),
          JSON.stringify({ additional_dependencies: ["first", "second"] }),
        );
      }
      const db = new DatabaseSync(path.join(home, "db.db"));
      try {
        db.exec("CREATE TABLE repos (repo TEXT, ref TEXT, path TEXT)");
        db.prepare("INSERT INTO repos VALUES (?, ?, ?)").run(
          repo.repo + (extras ? ":first,second" : ""),
          repo.rev,
          checkout,
        );
      } finally {
        db.close();
      }
      const version = go ? "v1.7.13-0.20260419144658-011a6d15e749" : "zizmor 1.31.1";
      const probe = `if [ "$1" = --version ]; then echo "${version}"; exit 0; fi`;
      writeCommand(caller, "git", [`echo ${repo.rev}`]);
      writeCommand(caller, "node", ['printf "post:%s\\n" "$PATH" >> "$MARKER"']);
      if (extras) {
        writeCommand(caller, tool, [probe, 'echo standalone >> "$MARKER"']);
      }
      writeCommand(helperBin, "custom-check", ['echo checked >> "$MARKER"']);
      writeCommand(bin, tool, [
        probe,
        'printf "%s\\n" "$*" >> "$MARKER"',
        'printf "%s\\n" "$GOROOT|$GOTOOLCHAIN|$VIRTUAL_ENV|$PYTHONHOME|$PIP_DISABLE_PIP_VERSION_CHECK" >> "$MARKER"',
        "custom-check",
      ]);
      const run = (dependencies: string[]) => {
        Object.assign(hook, {
          pass_filenames: filenames,
          language_version: language,
          additional_dependencies: dependencies,
          args: go ? ["-shellcheck", "custom-check"] : ["--no-progress"],
        });
        writeFileSync(configPath, stringify(settings));
        writeFileSync(marker, "");
        return spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: {
            HOME: temp,
            PRE_COMMIT_HOME: home,
            XDG_CACHE_HOME: temp,
            PATH: caller,
            PYTHONHOME: "parent",
            MARKER: marker,
            SKIP: go ? "zizmor" : "actionlint",
          },
        });
      };
      if (!go) {
        const missing = run(["second", "first"]);
        expect(missing.status, missing.stderr).toBe(1);
        expect(missing.stderr).toContain("zizmor additional_dependencies");
        expect(readFileSync(marker, "utf8")).toBe("");
      }
      const result = run(extras ? ["first", "second"] : []);
      expect(result.status, result.stderr).toBe(0);
      const location = realpathSync(dir);
      expect(readFileSync(marker, "utf8").trimEnd().split("\n")).toEqual([
        (go ? "-shellcheck custom-check" : "--no-progress") +
          (filenames ? " .github/workflows/a.yaml" : ""),
        !go
          ? "||" + location + "||1"
          : language === "system"
            ? "|||parent|"
            : path.join(location, ".go") + "|local||parent|",
        "checked",
        ...Array.from({ length: 3 }, () => "post:" + caller),
      ]);
    },
  );

  it.each(["staged", "protected", "findings"])(
    "runs the first usable completed zizmor hook once (%s)",
    (mode) => {
      const lint = vi.fn((command: string) => {
        if (mode === "findings") {
          throw new Error("lint failed in " + command);
        }
      });
      const run = () =>
        runCachedHook(
          {
            hookPath: "first",
            command: "second",
            runPinnedZizmor: (apply) => {
              if (mode === "protected") {
                return false;
              }
              apply("private");
              return true;
            },
          },
          lint,
        );
      if (mode === "findings") {
        expect(run).toThrow("lint failed");
      } else {
        expect(run()).toBe(true);
      }
      expect(lint.mock.calls).toEqual(
        mode === "protected" ? [["second", undefined]] : [["private"]],
      );
    },
  );

  it("checks the lowercase executable suffixes Go searches on Windows", () => {
    expect(windowsGoCommandSuffixes()).toEqual(new Set(["", ".exe", ".com", ".bat", ".cmd"]));
    expect(windowsGoCommandSuffixes("CMD;.EXE;;.Cmd;.ExTra")).toEqual(
      new Set(["", ".exe", ".cmd", ".extra"]),
    );
    expect(windowsGoCommandSuffixes(".cmd;dir\\file")).toBeUndefined();
  });

  it("allows protected Windows tool stores and checks who can replace them", () => {
    const acl = {
      status: "supported" as const,
      ownerSid: "S-1-5-18",
      currentUserSid: "S-1-5-21-1234",
      isLocal: true,
      complete: true,
      daclPresent: true,
      unsupportedAceTypes: [],
      aces: [
        {
          sid: "S-1-5-32-545",
          aceType: "allow" as const,
          mask: 0x1200a9,
          flags: {
            raw: 0,
            objectInherit: false,
            containerInherit: false,
            noPropagateInherit: false,
            inheritOnly: false,
            inherited: false,
            successfulAccess: false,
            failedAccess: false,
          },
        },
      ],
    };
    for (const ownerSid of [acl.currentUserSid, "S-1-5-18", "S-1-5-32-544"]) {
      expect(workflowCacheAclAllowed({ ...acl, ownerSid }, false)).toBe(true);
    }
    expect(workflowCacheAclAllowed({ ...acl, complete: false }, true)).toBe(false);
    expect(workflowCacheAclAllowed({ ...acl, isLocal: false }, true)).toBe(false);
    expect(workflowCacheAclAllowed({ ...acl, ownerSid: "S-1-5-32-545" }, true)).toBe(false);
    const grant = acl.aces[0]!;
    grant.mask = 0x4;
    expect(workflowCacheAclAllowed(acl, true)).toBe(true);
    expect(workflowCacheAclAllowed(acl, false)).toBe(false);
    for (const mask of [0x40, 0x10000, 0x40000, 0x80000]) {
      grant.mask = mask;
      expect(workflowCacheAclAllowed(acl, true)).toBe(false);
      expect(workflowCacheAclAllowed({ ...acl, isVolumeRoot: true }, true)).toBe(mask === 0x10000);
    }
  });

  it("leaves room for a Windows Git pack path inside each configured hook store", () => {
    const cache = realpathSync(tempDirs.make("workflow-hook-"));
    vi.stubEnv("XDG_CACHE_HOME", cache);
    try {
      const config = JSON.stringify({ additional_dependencies: ["first", "second"] });
      const first = prepareConfiguredHook(config);
      expect(prepareConfiguredHook(config)).toEqual(first);
      expect(readFileSync(first.file, "utf8")).toBe(config);
      const reversed = prepareConfiguredHook(
        JSON.stringify({ additional_dependencies: ["second", "first"] }),
      );
      expect(reversed.home).not.toBe(first.home);
      const pack = path.win32.join(
        "C:\\Users\\developer\\AppData\\Local\\Temp\\workflow-check-with-spaces-and-a-long-name\\lint cache",
        path.relative(cache, first.home),
        "scratch",
        ".tmp123456",
        ".git",
        "objects",
        "pack",
        "pack-" + "a".repeat(40) + ".keep",
      );
      expect(pack.length).toBeLessThan(260);
      writeFileSync(first.file, "other config");
      expect(() => prepareConfiguredHook(config)).toThrow("Cannot stage");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("probes and runs the matching Windows npm prek entry with literal arguments", () => {
    const prefix = tempDirs.make("check-workflows-npm prefix-");
    const bin = path.join(prefix, "node_modules", "@j178", "prek", "bin");
    mkdirSync(bin, { recursive: true });
    const entry = path.join(bin, "prek.js");
    writeFileSync(
      entry,
      'console.log(process.argv[2] === "--version" ? process.env.VERSION : process.argv[2]);',
    );
    const env = { PATH: prefix, VERSION: "prek 0.6.2 (8b60ba11d 2026-12-21)" };
    expect(installedPrek(env, "win32")).toBeUndefined();
    writeFileSync(path.join(prefix, "prek.cmd"), "@exit /b 1");
    for (const version of [
      "prek 0.6.1",
      "prek 0.6.2 (abcdef012 2026-12-21)",
      "prek 0.6.2+1 (8b60ba11d 2026-12-21)",
    ]) {
      expect(installedPrek({ ...env, VERSION: version }, "win32")).toBeUndefined();
    }
    const spec = installedPrek(env, "win32");
    expect(spec).toEqual({ command: process.execPath, args: [entry] });
    const file = ".github/workflows/CI & smoke.yml";
    const result = spawnSync(spec!.command, [...spec!.args, file], { encoding: "utf8", env });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(file);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a stable config under a protected prek store",
    () => {
      const base = realpathSync(tempDirs.make("workflow-prek-"));
      const requested = path.join(base, "private", "hooks-store");
      try {
        vi.stubEnv("XDG_CACHE_HOME", path.join(base, "cache"));
        vi.stubEnv("PREK_HOME", requested);
        const pin = { repo: "https://github.com/rhysd/actionlint", revision: "fixture" };
        const prepare = (contents = "one") => preparePrekConfig(contents, pin);
        const first = prepare();
        const link = path.join(base, "current");
        const physical = path.join(base, "private", "linked");
        mkdirSync(physical, { recursive: true });
        symlinkSync(physical, link);
        for (const requestedHome of ["~/current/../hooks-store", requested, "~/unresolved"]) {
          const probe = spawnSync(
            testNodeExecPath,
            [
              "--input-type=module",
              "-e",
              `import os from "node:os";
              import {syncBuiltinESMExports} from "node:module";
              import {preparePrekConfig} from "./scripts/lib/workflow-lint-tools.mts";
              if (!process.env.HOME) {
                os.homedir = () => { throw Object.assign(new Error("no passwd entry"), { code: "ERR_SYSTEM_ERROR" }); };
                syncBuiltinESMExports();
              }
              console.log(JSON.stringify(preparePrekConfig("one", ${JSON.stringify(pin)})));`,
            ],
            {
              encoding: "utf8",
              env: {
                ...process.env,
                HOME: requestedHome === "~/current/../hooks-store" ? base : undefined,
                PREK_HOME: requestedHome,
              },
            },
          );
          expect(probe.status, probe.stderr).toBe(0);
          if (requestedHome === "~/unresolved") {
            expect(JSON.parse(probe.stdout).home).toBe(
              path.join(base, "cache", "openclaw", "check-workflows", "prek"),
            );
          } else {
            expect(JSON.parse(probe.stdout)).toEqual(first);
          }
        }
        expect(existsSync(path.join(base, "hooks-store"))).toBe(false);
        expect(first.home).toBe(requested);
        expect(prepare()).toEqual(first);
        const second = prepare("two");
        expect(second.file).not.toBe(first.file);
        expect(readFileSync(first.file, "utf8")).toBe("one");
        expect(readFileSync(second.file, "utf8")).toBe("two");
        expect(statSync(first.file).mode & 0o077).toBe(0);
        const bin = path.join(requested, "hooks", "fixture", "bin");
        mkdirSync(bin, { recursive: true });
        const scanner = path.join(bin, "actionlint");
        writeFileSync(scanner, "shared");
        chmodSync(scanner, 0o775);
        const other = prepare();
        expect(other.home).not.toBe(first.home);
        expect(readFileSync(scanner, "utf8")).toBe("shared");
        chmodSync(scanner, 0o755);
        if (process.getuid?.() !== 0) {
          for (const name of ["prek.log", "config-tracking.json", ".lock", ".write.lock"]) {
            const file = path.join(requested, name);
            writeFileSync(file, "[]", { mode: 0o400 });
            expect(prepare()).toEqual(other);
            expect(readFileSync(file, "utf8")).toBe("[]");
            chmodSync(file, 0o600);
            expect(prepare()).toEqual(first);
          }
        }
        const repo = path.join(requested, "repos", "fixture");
        mkdirSync(repo, { recursive: true });
        const manifest = path.join(repo, ".pre-commit-hooks.yaml");
        writeFileSync(manifest, "fixture");
        const go = path.join(requested, "tools", "go");
        const version = path.join(go, "1.27.4");
        const goBin = path.join(version, "bin");
        const compiler = path.join(goBin, "go");
        mkdirSync(goBin, { recursive: true });
        writeFileSync(compiler, "fixture");
        const env = path.dirname(bin);
        const marker = path.join(env, ".prek-hook.json");
        const record = (envPath: string, toolchain: string, overrides = {}) =>
          writeFileSync(
            marker,
            JSON.stringify({
              schema_version: 1,
              language: "golang",
              repo: { url: pin.repo, rev: pin.revision },
              dependencies: [],
              env_path: envPath,
              toolchain,
              ...overrides,
            }),
          );
        record(env, compiler);
        expect(prepare()).toEqual(first);
        const interrupted = path.join(requested, "hooks", "interrupted");
        mkdirSync(interrupted);
        writeFileSync(path.join(interrupted, ".prek-hook.json"), "{");
        expect(prepare()).toEqual(first);
        const alias = path.join(base, "aliases", "store");
        mkdirSync(path.dirname(alias));
        symlinkSync(requested, alias);
        record(path.join(alias, "hooks", path.basename(env)), compiler);
        expect(prepare()).toEqual(first);
        chmodSync(path.dirname(alias), 0o770);
        expect(prepare()).toEqual(other);
        chmodSync(path.dirname(alias), 0o700);
        const external = path.join(base, "external", "bin");
        mkdirSync(external, { recursive: true });
        const systemGo = path.join(external, "go");
        record(env, systemGo);
        expect(prepare()).toEqual(first);
        for (const dir of [bin, external]) {
          for (const name of ["shellcheck", "pyflakes"]) {
            const helper = path.join(dir, name);
            writeFileSync(helper, "fixture");
            chmodSync(helper, 0o775);
            expect(prepare()).toEqual(other);
            chmodSync(helper, 0o755);
            expect(prepare()).toEqual(first);
          }
        }
        for (const folder of [bin, external]) {
          const custom = path.join(folder, "custom-check");
          writeFileSync(custom, "fixture");
          chmodSync(custom, 0o775);
          expect(prepare()).toEqual(first);
          for (const args of [
            ["-shellcheck", "custom-check"],
            ["--pyflakes=custom-check"],
            ["-pyflakes", "'custom-check' --lint"],
          ]) {
            expect(preparePrekConfig("one", { ...pin, args })).toEqual(other);
          }
          chmodSync(custom, 0o755);
          expect(preparePrekConfig("one", { ...pin, args: ["--shellcheck=custom-check"] })).toEqual(
            first,
          );
        }
        const savedGo = path.dirname(external) + "//./bin/go";
        record(env, savedGo);
        expect(prepare()).toEqual(first);
        record(env, external + "/../bin/go");
        expect(prepare()).toEqual(other);
        record(env, savedGo);
        chmodSync(external, 0o770);
        expect(prepare()).toEqual(other);
        record(env, systemGo);
        expect(prepare()).toEqual(other);
        chmodSync(external, 0o700);
        renameSync(external, external + "-removed");
        expect(prepare()).toEqual(first);
        chmodSync(path.dirname(external), 0o770);
        expect(prepare()).toEqual(other);
        chmodSync(path.dirname(external), 0o700);
        symlinkSync("bin-removed", external);
        expect(prepare()).toEqual(first);
        chmodSync(external, 0o770);
        expect(prepare()).toEqual(other);
        renameSync(external + "-removed", external + "-gone");
        expect(prepare()).toEqual(first);
        chmodSync(path.dirname(external), 0o770);
        expect(prepare()).toEqual(other);
        for (const unrelated of [
          { repo: { url: "other", rev: pin.revision } },
          { repo: { url: pin.repo, rev: "other" } },
          { dependencies: ["extra"] },
        ]) {
          record(env, systemGo, unrelated);
          expect(prepare()).toEqual(first);
        }
        record(path.join(base, "previous", "hooks", "fixture"), compiler);
        expect(prepare()).toEqual(other);
        record(env, "relative/go");
        expect(prepare()).toEqual(other);
        record(env, compiler);
        const source = path.join(repo, "cmd", "actionlint", "main.go");
        const buildTool = path.join(version, "pkg", "tool", "linux_amd64", "compile");
        const dependency = path.join(
          requested,
          "cache",
          "go",
          "pkg",
          "mod",
          "lib@v1.0.0",
          "lib.go",
        );
        const scratch = path.join(requested, "scratch");
        mkdirSync(scratch);
        const inputs = [source, buildTool, dependency];
        for (const file of inputs) {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, "fixture");
        }
        for (const file of [repo, manifest, scratch, go, version, goBin, compiler, ...inputs]) {
          chmodSync(file, 0o770);
          expect(prepare()).toEqual(other);
          chmodSync(file, 0o700);
        }
        expect(prepare()).toEqual(first);
        writeFileSync(first.file, "unexpected");
        expect(prepare()).toEqual(other);
        expect(readFileSync(first.file, "utf8")).toBe("unexpected");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["actionlint", "zizmor"] as const)(
    "reads only a completed %s hook for the indexed checkout and revision",
    (tool) => {
      const parent = tempDirs.make("check-workflows-cache-");
      const home = path.join(parent, "private");
      mkdirSync(home, { mode: 0o700 });
      const repo = "https://example.invalid/workflow-hook";
      const checkout = path.join(home, "repo-fixture");
      mkdirSync(checkout);
      const git = (args: string[]) => {
        const result = spawnSync("git", ["-C", checkout, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: path.join(home, "no-global-config"),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_NO_LAZY_FETCH: "1",
          },
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      git(["init", "--quiet"]);
      const source = path.join(checkout, "source.go");
      writeFileSync(source, "package main\n");
      git(["add", "source.go"]);
      git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
      ]);
      const revision = git(["rev-parse", "HEAD"]);
      const hook = { repo, revision, tool, home };
      const db = new DatabaseSync(path.join(home, "db.db"));
      try {
        db.exec("CREATE TABLE repos (repo TEXT, ref TEXT, path TEXT, PRIMARY KEY (repo, ref))");
        db.prepare("INSERT INTO repos VALUES (?, ?, ?)").run(repo, revision, checkout);
      } finally {
        db.close();
      }
      const hookDir = path.join(
        checkout,
        tool === "zizmor" ? "py_env-python3.11" : "golangenv-system",
      );
      const bin = path.join(
        hookDir,
        process.platform === "win32" && tool === "zizmor" ? "Scripts" : "bin",
      );
      mkdirSync(bin, { recursive: true });
      const exe = path.join(bin, process.platform === "win32" ? tool + ".exe" : tool);
      writeFileSync(exe, "synthetic hook");
      expect(resolveCachedHook(hook, () => true)).toBeUndefined();
      const expected = {
        command: realpathSync(exe),
        hookPath: realpathSync(exe),
        env: expect.objectContaining(
          tool === "zizmor" ? { VIRTUAL_ENV: realpathSync(hookDir) } : {},
        ),
      };
      const state = path.join(hookDir, ".install_state_v1");
      writeFileSync(state, '{"additional_dependencies":');
      expect(resolveCachedHook(hook, () => true)).toBeUndefined();
      writeFileSync(state, '{"additional_dependencies": []}');
      expect(resolveCachedHook(hook, () => true)).toEqual(expected);
      writeFileSync(state, '{"additional_dependencies":["other"]}');
      expect(resolveCachedHook(hook, () => true)).toBeUndefined();
      const dependencies = ["second", "first", "first"];
      const dependent = { ...hook, dependencies };
      const update = new DatabaseSync(path.join(home, "db.db"));
      try {
        update.prepare("UPDATE repos SET repo = ?").run(repo + ":second,first,first");
        expect(resolveCachedHook(hook, () => true)).toBeUndefined();
        expect(resolveCachedHook(dependent, () => true)).toBeUndefined();
        writeFileSync(state, JSON.stringify({ additional_dependencies: dependencies }));
        expect(resolveCachedHook(dependent, () => true)).toEqual(expected);
        writeFileSync(path.join(hookDir, ".install_state_v2"), "");
        expect(resolveCachedHook(dependent, () => true)).toEqual(expected);
        const rejectProbe = () => {
          throw new Error("Unmatched dependencies reached version probe");
        };
        expect(
          resolveCachedHook({ ...dependent, dependencies: ["second,first", "first"] }, rejectProbe),
        ).toBeUndefined();
        renameSync(state, state + ".saved");
        expect(resolveCachedHook(dependent, rejectProbe)).toBeUndefined();
        renameSync(state + ".saved", state);
        if (process.platform !== "win32") {
          const file = tool === "zizmor" ? exe : path.join(bin, "custom-check");
          if (file !== exe) {
            writeFileSync(file, "fixture");
          }
          const mode = statSync(file).mode & 0o777;
          const probe = vi.fn(() => true);
          try {
            chmodSync(file, 0o775);
            const cached = resolveCachedHook(
              { ...dependent, args: ["--pyflakes=custom-check"] },
              probe,
            );
            expect(cached?.command).toBeUndefined();
            expect(cached?.runPinnedZizmor).toBeUndefined();
            expect(probe).not.toHaveBeenCalled();
          } finally {
            chmodSync(file, mode);
          }
        }
        expect(
          resolveCachedHook({ ...hook, dependencies: ["first", "second"] }, () => true),
        ).toBeUndefined();
        update.prepare("UPDATE repos SET repo = ?").run(repo);
      } finally {
        update.close();
      }
      expect(resolveCachedHook(hook, () => true)).toEqual(expected);
      expect(resolveCachedHook(hook, () => false)).toEqual({ hookPath: expected.hookPath });
      expect(
        resolveCachedHook({ ...hook, languageVersion: "missing" }, () => true),
      ).toBeUndefined();
      if (process.platform !== "win32") {
        git(["checkout", "--detach", "--quiet", revision]);
        const probe = vi.fn(() => true);
        const shared = tool === "zizmor" ? { hookPath: expected.hookPath } : undefined;
        if (process.platform === "darwin") {
          for (const file of [parent, home, path.join(checkout, ".git/config"), exe]) {
            const acl = (...args: string[]) => {
              const result = spawnSync("/bin/chmod", [...args, file], { encoding: "utf8" });
              expect(result.status, result.stderr).toBe(0);
            };
            try {
              acl("+a", "everyone deny delete");
              expect(resolveCachedHook(hook, probe)).toEqual(expected);
              probe.mockClear();
              acl("+a", "everyone allow write");
              expect(resolveCachedHook(hook, probe)).toEqual(shared);
              expect(probe).not.toHaveBeenCalled();
            } finally {
              acl("-N");
            }
          }
        }
        try {
          chmodSync(parent, 0o775);
          expect(resolveCachedHook(hook, probe)).toEqual(shared);
          expect(probe).not.toHaveBeenCalled();
          chmodSync(parent, 0o1777);
          expect(resolveCachedHook(hook, probe)).toEqual(expected);
          expect(probe).toHaveBeenCalledOnce();
          probe.mockClear();
        } finally {
          chmodSync(parent, 0o700);
        }
        for (const entry of [".git", ".git/config", ".git/refs/heads"]) {
          const metadata = path.join(checkout, entry);
          const mode = statSync(metadata).mode & 0o777;
          try {
            chmodSync(metadata, mode | 0o020);
            expect(resolveCachedHook(hook, probe)).toEqual(shared);
            expect(probe).not.toHaveBeenCalled();
          } finally {
            chmodSync(metadata, mode);
          }
        }
        const mode = statSync(home).mode & 0o777;
        chmodSync(home, 0o775);
        try {
          expect(resolveCachedHook(hook, probe)).toEqual(shared);
          expect(readFileSync(exe, "utf8")).toBe("synthetic hook");
          const saved = exe + ".saved";
          renameSync(exe, saved);
          symlinkSync(saved, exe);
          expect(resolveCachedHook(hook, probe)).toBeUndefined();
          renameSync(saved, exe);
          chmodSync(home, 0o777);
          expect(resolveCachedHook(hook, probe)).toBeUndefined();
          expect(probe).not.toHaveBeenCalled();
        } finally {
          chmodSync(home, mode);
        }
      }
      const removed = path.join(home, "removed");
      const removeDuringProbe = (file: string) => {
        renameSync(checkout, removed);
        return readFileSync(file).length > 0;
      };
      expect(resolveCachedHook(hook, removeDuringProbe)).toBeUndefined();
      expect(resolveCachedHook(hook, () => true)).toBeUndefined();
      renameSync(removed, checkout);
      const caller = path.join(home, "caller");
      git(["init", "--quiet", caller]);
      const gitDir = path.join(caller, ".git");
      const callerIndex = path.join(gitDir, "index");
      vi.stubEnv("GIT_DIR", gitDir);
      vi.stubEnv("GIT_WORK_TREE", caller);
      vi.stubEnv("GIT_COMMON_DIR", gitDir);
      vi.stubEnv("GIT_INDEX_FILE", callerIndex);
      vi.stubEnv("GIT_OBJECT_DIRECTORY", path.join(gitDir, "objects"));
      try {
        expect(resolveCachedHook(hook, () => true)).toEqual(expected);
        if (tool === "actionlint") {
          const dirty = `v0.0.0-20260419144658-${revision.slice(0, 12)}+dirty`;
          const acceptBuild = (_file: string, dir?: string) =>
            pinnedActionlintBuild(dirty, revision, dir);
          expect(pinnedActionlintBuild(dirty, revision)).toBe(false);
          const checkTrackedSource = () => {
            const index = path.join(checkout, ".git/index");
            const original = readFileSync(index);
            utimesSync(source, 1, 1);
            expect(resolveCachedHook(hook, acceptBuild)).toEqual(expected);
            expect(readFileSync(index)).toEqual(original);
            writeFileSync(source, "package modified\n");
            expect(resolveCachedHook(hook, acceptBuild)).toEqual({ hookPath: expected.hookPath });
            writeFileSync(source, "package main\n");
          };
          checkTrackedSource();
          vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
          checkTrackedSource();
        }
        expect(existsSync(callerIndex)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(resolveCachedHook({ ...hook, revision: "wrong" }, () => true)).toBeUndefined();
      expect(resolveCachedHook({ ...hook, repo: repo + "-other" }, () => true)).toBeUndefined();
      git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "changed",
      ]);
      expect(resolveCachedHook(hook, () => true)).toBeUndefined();
    },
  );

  it("continues to native installations when the optional hook index is busy or malformed", () => {
    const home = tempDirs.make("check-workflows-index-");
    const db = new DatabaseSync(path.join(home, "db.db"));
    const lookup = () =>
      resolveCachedHook({ repo: "repo", revision: "ref", tool: "zizmor", home }, () => true);
    try {
      db.exec("BEGIN EXCLUSIVE");
      expect(lookup()).toBeUndefined();
      db.exec("ROLLBACK");
      expect(lookup()).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "stages the first verified zizmor installation outside a non-executable cache",
    () => {
      const temp = tempDirs.make("check-workflows-first-install-");
      const result = spawnSync(
        testNodeExecPath,
        [
          "--input-type=module",
          "-e",
          `import assert from "node:assert/strict";
        import { createHash } from "node:crypto";
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import path from "node:path";
        import { installZizmorBinary } from "./scripts/lib/workflow-lint-tools.mts";
        const file = path.join(fs.realpathSync(process.env.XDG_CACHE_HOME), "tools", "zizmor");
        const bytes = Buffer.from("#!/bin/sh\\necho 'zizmor 1.31.1'\\n");
        const access = fs.accessSync;
        fs.accessSync = (name,mode) => {
          if (name === file && mode === fs.constants.X_OK) {
            throw Object.assign(new Error("non-executable cache"), { code:"EACCES" });
          }
          return access(name,mode);
        };
        syncBuiltinESMExports();
        const run = installZizmorBinary(file, bytes, createHash("sha256").update(bytes).digest("hex"));
        let staged;
        assert.equal(run((command) => {
          assert.equal(staged, undefined);
          staged = command;
          assert.notEqual(staged, file);
          assert.deepEqual(fs.readFileSync(command), bytes);
        }), true);
        assert(staged);
        assert(!fs.existsSync(staged));
        assert.deepEqual(fs.readFileSync(file), bytes);`,
        ],
        { encoding: "utf8", env: { ...process.env, XDG_CACHE_HOME: temp, TMPDIR: temp } },
      );
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it("refuses an altered offline wheel before creating an executable", async () => {
    const home = tempDirs.make("check-workflows-wheel-");
    const cache = path.join(home, "openclaw", "check-workflows");
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      path.join(cache, "zizmor-1.31.1-py3-none-win_amd64.whl"),
      "not the published wheel",
    );
    vi.stubEnv("XDG_CACHE_HOME", home);
    try {
      const timeout = vi.fn(() => 120_000);
      await expect(stageZizmor("win_amd64", timeout)).rejects.toThrow("SHA-256 mismatch");
      const installed = path.join(cache, "1.31.1", "win_amd64");
      mkdirSync(installed, { recursive: true });
      writeFileSync(path.join(installed, "zizmor.exe"), "altered published executable");
      await expect(stageZizmor("win_amd64", timeout)).rejects.toThrow(
        "SHA-256 or ownership mismatch",
      );
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("selects the native prek package only where its published ABI is supported", () => {
    const gnu = (glibc: string) => () => ({ glibc });
    const musl = () => ({ musl: "1.2" });
    expect(hasPrekPackage("linux", "riscv64", gnu("2.31"))).toBe(true);
    expect(hasPrekPackage("linux", "riscv64", gnu("2.30"))).toBe(false);
    expect(hasPrekPackage("linux", "riscv64", musl)).toBe(false);
    expect(hasPrekPackage("linux", "arm64", gnu("2.27"))).toBe(false);
    expect(hasPrekPackage("linux", "arm64", gnu("2.28"))).toBe(true);
    expect(hasPrekPackage("linux", "x64", gnu("2.17"))).toBe(true);
    expect(hasPrekPackage("linux", "x64", musl)).toBe(true);
    expect(hasPrekPackage("win32", "arm64")).toBe(true);
    expect(hasPrekPackage("darwin", "x64")).toBe(true);
  });

  it("selects a published wheel only when it supports the host ABI", () => {
    const gnu = () => ({ glibc: "2.39" });
    const musl = () => ({ musl: "1.2" });
    expect(zizmorWheel("win32", "x64")).toBe("win_amd64");
    expect(zizmorWheel("win32", "ia32")).toBe("win32");
    expect(zizmorWheel("win32", "arm64")).toBeUndefined();
    expect(zizmorWheel("darwin", "arm64")).toBe("macosx_11_0_arm64");
    expect(zizmorWheel("darwin", "x64")).toBe("macosx_10_12_x86_64");
    expect(zizmorWheel("linux", "arm", gnu)).toBe("manylinux_2_28_armv7l");
    expect(zizmorWheel("linux", "arm64", gnu)).toBe("manylinux_2_24_aarch64");
    expect(zizmorWheel("linux", "x64", gnu)).toBe("manylinux_2_28_x86_64");
    expect(zizmorWheel("linux", "x64", musl)).toBe("musllinux_1_2_x86_64");
    expect(zizmorWheel("linux", "arm64", musl)).toBe("musllinux_1_2_aarch64");
    expect(zizmorWheel("linux", "arm", musl)).toBe("musllinux_1_2_armv7l");
    expect(zizmorWheel("linux", "x64", () => ({ musl: "1.1.24" }))).toBeUndefined();
    expect(zizmorWheel("linux", "x64", () => ({}))).toBeUndefined();
    expect(zizmorWheel("linux", "x64", () => ({ glibc: "2.17" }))).toBeUndefined();
    expect(zizmorWheel("linux", "s390x", gnu)).toBeUndefined();
    expect(zizmorWheel("linux", "ppc64", gnu)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "builds pinned tools on a host without published packages and reuses them offline",
    () => {
      const home = tempDirs.make("check-workflows-source-");
      const bin = path.join(home, "bin with spaces");
      const marker = path.join(home, "commands");
      mkdirSync(bin);
      mkdirSync(path.join(home, ".github/workflows"), { recursive: true });
      writeFileSync(path.join(home, ".github/workflows/two words.yml"), "");
      writeFileSync(
        path.join(home, ".pre-commit-config.yaml"),
        readFileSync(".pre-commit-config.yaml"),
      );
      writeCommand(bin, "node", ['echo "node $*" >> "$MARKER"']);
      for (const name of ["python", "python3", "pre-commit"]) {
        writeCommand(bin, name, ['echo "unexpected $0" >> "$MARKER"', "exit 42"]);
      }
      const run = (env: NodeJS.ProcessEnv = {}) =>
        spawnSync(
          testNodeExecPath,
          [
            "--import",
            "data:text/javascript,Object.defineProperty(process,'arch',{value:'s390x'})",
            scriptPath,
          ],
          {
            cwd: home,
            env: {
              HOME: home,
              PATH: bin,
              MARKER: marker,
              XDG_CACHE_HOME: path.join(home, "tool cache"),
              ...env,
            },
            encoding: "utf8",
          },
        );
      const missing = run();
      expect(missing.status).toBe(1);
      expectContains(
        missing.stderr,
        "Could not build prek 0.6.2",
        "Rust and Cargo",
        "[check-workflows] FAILED (exit 1)",
      );
      writeCommand(bin, "cargo", [
        'echo "cargo $1 $2 $3 $4 $5 $7" >> "$MARKER"',
        'if [ "$OFFLINE" = yes ]; then exit 12; fi',
        "umask 0002",
        '/bin/mkdir -p "$6/bin"',
        '/bin/cp "$PATH/$7-built" "$6/bin/$7"',
        '/bin/chmod 775 "$6/bin/$7"',
      ]);
      writeCommand(bin, "prek-built", [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        '/bin/cat > "$MARKER.files"',
        'echo "prek $*" >> "$MARKER"',
      ]);
      writeCommand(bin, "zizmor-built", [
        'if [ "$1" = --version ]; then echo "zizmor ${TOOL_VERSION:-1.31.1}"; exit 0; fi',
        'echo "$0" > "$MARKER.binary"',
        'echo "zizmor $*" >> "$MARKER"',
        'exit "${LINT_EXIT:-0}"',
      ]);
      const cold = run();
      expect(cold.status, cold.stderr).toBe(0);
      const binary = readFileSync(`${marker}.binary`, "utf8").trimEnd();
      expect(statSync(binary).mode & 0o777).toBe(0o700);
      const warm = run({ OFFLINE: "yes" });
      expect(warm.status, warm.stderr).toBe(0);
      const lint = run({ OFFLINE: "yes", LINT_EXIT: "14" });
      expect(lint.status).toBe(1);
      expect(lint.stderr).toContain("[check-workflows] FAILED (exit 1)");
      const wrong = run({ OFFLINE: "yes", TOOL_VERSION: "1.30.0" });
      expect(wrong.status).toBe(1);
      expect(wrong.stderr).toContain("Expected zizmor 1.31.1");
      const commands = readFileSync(marker, "utf8").trimEnd().split("\n");
      expect(commands.filter((line) => line.startsWith("cargo "))).toEqual([
        "cargo install --locked --version =0.6.2 --root prek",
        "cargo install --locked --version =1.31.1 --root zizmor",
      ]);
      expect(commands.filter((line) => line.startsWith("zizmor "))).toHaveLength(3);
      expect(commands.filter((line) => line.startsWith("node "))).toHaveLength(6);
      expect(commands.filter((line) => line.startsWith("unexpected "))).toEqual([]);
    },
  );

  it("keeps Windows WSL2 probe output normalized through the shared wrapper", () => {
    const workflow = readFileSync(".github/workflows/windows-testbox-probe.yml", "utf8");

    expectContains(
      workflow,
      '$import = Invoke-WslText -Arguments @("--import", "UbuntuProbe", $wslRoot, $rootfs, "--version", "2")',
      "function Resolve-UbuntuWslRootfsUrl",
      '"x64" { $wslArch = "amd64" }',
      '"arm64" { $wslArch = "arm64" }',
      "ubuntu-noble-wsl-$wslArch-wsl.rootfs.tar.gz",
      "ubuntu_wsl_rootfs_arch=$wslArch",
      "-ConnectionTimeoutSeconds 15",
      "-OperationTimeoutSeconds 120",
      'Write-Host "wsl_import_exit=$($import.Code)"',
      "wsl2_restart_required=true",
      "import_ubuntu_wsl2=skipped_restart_required",
      "wsl_exec_skipped=restart_required",
      '"wsl2_restart_required=$($restartRequired.ToString().ToLowerInvariant())"',
      '$exec = Invoke-WslText -Arguments @("-d", $distro, "--exec", "bash", "-lc"',
      'Write-Host "wsl_exec_exit=$($exec.Code)"',
    );
    expect(workflow).not.toContain("wsl.exe --import UbuntuProbe");
    expect(workflow).not.toContain("Microsoft-Hyper-V-All");
  });

  it("requests independent headless CI and native qualification without allowing either to fail", () => {
    const { workflow, probe, native } = readWindowsProbe();
    expect(workflow.on.workflow_dispatch.inputs.run_windows_ci).toMatchObject({
      description:
        "Run Windows CI and native Tasks, or installed native proof with a package binding",
      default: false,
      type: "boolean",
    });
    expect(workflow.on.workflow_dispatch.inputs.runner_label).toMatchObject({
      default: "windows-2025",
      options: ["blacksmith-16vcpu-windows-2025", "blacksmith-32vcpu-windows-2025", "windows-2025"],
    });
    expect(workflow.on.workflow_dispatch.inputs.keepalive_minutes?.default).toBe("0");
    expect(native).not.toBe(probe);
    expect(native.if).toBe(
      "${{ inputs.run_windows_ci && inputs.installed_startup_package == '' && !inputs.run_private_node_provisioning && !inputs.installed_repair_worker && inputs.windows_ci_replay == '' }}",
    );
    expect(native["runs-on"]).toBe("windows-2025");
    expect(probe.if).toBeUndefined();
    expect(probe["runs-on"]).toBe("${{ inputs.runner_label }}");
    for (const job of [probe, native]) {
      expect(job.needs).toBeUndefined();
      for (const entry of [job, ...job.steps]) {
        expect(entry["continue-on-error"]).toBeUndefined();
      }
    }
    const ci = findStep(probe, "Run Windows CI tests");
    expect(ci.if).toBe("${{ inputs.run_windows_ci && inputs.installed_startup_package == '' }}");
    expect(ci.run).toContain("pnpm test:windows:ci");
    expect(ci.env).toMatchObject({ OPENCLAW_VITEST_MAX_WORKERS: 1 });
    expect(native.steps).not.toContainEqual(ci);
    expect(probe.steps.some((step) => step.id?.startsWith("native_schtasks"))).toBe(false);
    expect(
      probe.steps.find((step) => step.name === "Keep runner alive for SSH inspection")?.if,
    ).toBe(
      "${{ always() && !cancelled() && !inputs.run_private_node_provisioning && inputs.windows_ci_replay == '' }}",
    );
    expectContains(
      findStep(probe, "Keep runner alive for SSH inspection").run,
      "$minutes = 0",
      "$minutes = [int]$env:KEEPALIVE_MINUTES",
      "$minutes = [Math]::Max(0, [Math]::Min($minutes, 60))",
    );
    expect(probe.steps.find((step) => step.name === "Enforce WSL2 requirement")?.if).toBe(
      "${{ always() && !cancelled() && inputs.require_wsl2 }}",
    );

    const isolation = native.steps[0]!;
    expect(isolation.id).toBe("native_isolation");
    expect(isolation.if).toBeUndefined();
    expect(isolation.env).toEqual({
      NATIVE_RUNNER_ENVIRONMENT: "${{ runner.environment }}",
      EXPECTED_HEAD: "${{ inputs.target_ref }}",
      NATIVE_ISOLATION_PROOF_NAME: "windows-schtasks-isolation.json",
    });
    const preflight = native.steps[1]!;
    expect(preflight.name).toBe("Preflight native Scheduled Task session");
    expect(preflight.if).toBe("${{ inputs.run_windows_ci }}");
    expect(preflight.run).toContain(
      'if (-not [Environment]::UserInteractive) {\n  throw "Native Scheduled Task proof requires an interactive Windows runner session."\n}',
    );
    for (const diagnostic of [
      "identity=",
      "session_id=",
      "user_interactive=",
      "administrator=",
      "query user",
    ]) {
      expect(preflight.run).toContain(diagnostic);
    }
    for (const name of [
      "Checkout",
      "Setup pnpm",
      "Runtime versions",
      "Capture node path",
      "Install dependencies",
    ]) {
      const setup = probe.steps.find((step) => step.name === name)!;
      expect(setup).toBeDefined();
      expect(native.steps.find((step) => step.name === name)).toEqual(setup);
    }
    expect(native.steps.find((step) => step.name === "Checkout")?.with).toMatchObject({
      ref: "${{ inputs.target_ref || github.ref }}",
      "persist-credentials": false,
    });
    expect(native.steps.find((step) => step.name === "Setup pnpm")?.with).toMatchObject({
      "node-version":
        "${{ inputs.windows_ci_replay != '' && env.OPENCLAW_WINDOWS_REPLAY_NODE_VERSION || inputs.installed_startup_package != '' && inputs.startup_node_version || '24.24.0' }}",
    });
    expect(native.steps.find((step) => step.name === "Setup pnpm")?.uses).toBe(
      "./.github/actions/setup-pnpm-store-cache",
    );
    expect(native.steps.find((step) => step.name === "Install dependencies")?.run).toContain(
      "pnpm install --frozen-lockfile --prefer-offline",
    );
  });

  it("honors the Defender exclusion opt-out in every Windows proof job", () => {
    const { workflow } = readWindowsProbe();
    expect(workflow.on.workflow_dispatch.inputs.skip_defender_exclusions).toMatchObject({
      default: false,
      type: "boolean",
    });
    const cases = [
      [false, false, "", false],
      [false, true, "", true],
      [false, false, "{}", true],
      [false, true, "{}", true],
      [true, false, "", false],
      [true, true, "", false],
      [true, false, "{}", false],
      [true, true, "{}", false],
    ] as const;
    for (const jobName of ["probe", "native-schtasks", "native-schtasks-package"]) {
      const condition = workflow.jobs[jobName]!.steps.find(
        (step) => step.name === "Try to exclude workspace from Windows Defender (best-effort)",
      )?.if;
      expect(condition).toBeDefined();
      for (const [skipDefenderExclusions, runWindowsCi, windowsCiReplay, expected] of cases) {
        expect(
          evaluateWorkflowExpression(condition, {
            eventName: "workflow_dispatch",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            skipDefenderExclusions,
            runWindowsCi,
            windowsCiReplay,
          }),
          `${jobName}: skip=${skipDefenderExclusions}, ci=${runWindowsCi}, replay=${windowsCiReplay}`,
        ).toBe(expected);
      }
    }
  });

  it("keeps installed startup measurement opt-in and binds the package independently from tooling", () => {
    const { workflow, probe, native } = readWindowsProbe();
    expect(workflow.on.workflow_dispatch.inputs).toMatchObject({
      installed_startup_package: { default: "", type: "string" },
      startup_node_version: { default: "26.15.1" },
      installed_startup_cpu_diagnostic: { default: false, type: "boolean" },
    });
    const validation = findStep(probe, "startup_input", "id");
    expect(validation.env).toMatchObject({
      STARTUP_PACKAGE: "${{ inputs.installed_startup_package }}",
      CPU_DIAGNOSTIC: "${{ inputs.installed_startup_cpu_diagnostic }}",
    });
    expectContains(validation.run, "$producer.run_attempt", "$artifact.digest");
    const install = findStep(probe, "installed_package", "id");
    expectContains(
      install.run,
      "scripts/resolve-openclaw-package-candidate.mts --source artifact",
      "npm install --prefix $installRoot --no-audit --no-fund --ignore-scripts=false",
      "npm rebuild --prefix $installRoot --ignore-scripts=false",
      ".openclaw-lifecycle-pending",
      "dist/openclaw-install-guard",
    );
    const measure = findStep(probe, "Measure installed startup cohort");
    expect(measure.if).toBe(
      "${{ inputs.installed_startup_package != '' && !inputs.installed_repair_worker && !inputs.run_windows_ci }}",
    );
    expect(measure.run).toContain("scripts/bench-gateway-startup.ts --installed-cohort");
    expect(measure.env).toMatchObject({
      CPU_DIAGNOSTIC: "${{ inputs.installed_startup_cpu_diagnostic }}",
    });
    expect(measure.run).toContain('if ($env:CPU_DIAGNOSTIC -eq "true")');
    expect(measure.run).toContain('@("--installed-cpu-diagnostic")');
    expect(native.steps).not.toContainEqual(measure);
    const upload = findStep(probe, "Upload installed startup evidence");
    expect(upload.if).toBe("${{ always() && inputs.installed_startup_package != '' }}");
    expect(upload.with?.path).toBe(
      [
        ".artifacts/windows-installed-startup/*.json",
        "${{ runner.temp }}/windows-repair-isolation.json",
        ".artifacts/windows-installed-startup/*.log",
        ".artifacts/windows-installed-startup/results.json.profiles/*.cpuprofile",
        ".artifacts/windows-installed-startup/results.json.profiles/*.json",
        "",
      ].join("\n"),
    );
    expect(upload.with?.["if-no-files-found"]).toBe("error");
  });

  it("keeps installed native proof on the same owner with a current-run read-only handoff", () => {
    const { workflow, native } = readWindowsProbe();
    const installed = workflow.jobs["native-schtasks-package"]!;
    expect(installed.needs).toBe("probe");
    expect(installed.permissions).toEqual({ contents: "read" });
    expect(installed["runs-on"]).toBe("windows-2025");
    expect(installed.steps).toBe(native.steps);
    expect(installed.if).toContain("inputs.installed_startup_package != ''");
    expect(native.if).toContain("inputs.installed_startup_package == ''");
    expect(installed.env).toMatchObject({
      NATIVE_PACKAGE_ID: "${{ needs.probe.outputs.native_package_id }}",
      NATIVE_PACKAGE_DIGEST: "${{ needs.probe.outputs.native_package_digest }}",
      NATIVE_MANIFEST_SHA256: "${{ needs.probe.outputs.native_manifest_sha256 }}",
    });
    const download = findStep(installed, "Download this run's verified native package");
    expect(download.with).toMatchObject({
      "artifact-ids": "${{ env.NATIVE_PACKAGE_ID }}",
      "skip-decompress": true,
      "digest-mismatch": "error",
    });
    for (const field of ["github-token", "repository", "run-id"]) {
      expect(download.with?.[field]).toBeUndefined();
    }
    for (const entry of [installed, ...installed.steps]) {
      expect(entry["continue-on-error"]).toBeUndefined();
    }
    let previousRetirement: string | undefined;
    for (const suffix of ["fresh", "9_3", "9_4"]) {
      const ids = ["prepare", "schtasks", "cleanup", "cell_proof", "retire"].map(
        (phase) => `native_${phase}_${suffix}`,
      );
      const positions = ids.map((id) => installed.steps.findIndex((step) => step.id === id));
      expect(positions.every((index) => index >= 0)).toBe(true);
      expect(positions).toEqual(positions.toSorted((left, right) => left - right));
      for (const index of positions) {
        expect(installed.steps[index]?.if).toContain("inputs.installed_startup_package != ''");
      }
      const prepare = installed.steps[positions[0]!]!;
      if (previousRetirement) {
        expect(prepare.if).toContain(`steps.${previousRetirement}.outcome == 'success'`);
      }
      const retire = installed.steps[positions[4]!]!;
      expect(retire.if).toContain(`steps.native_schtasks_${suffix}.outcome == 'success'`);
      expect(retire.if).toContain(
        `steps.native_cleanup_${suffix}.outputs.owned_package_cleanup == 'true'`,
      );
      expect(retire.if).toContain(`steps.native_cell_proof_${suffix}.outcome == 'success'`);
      previousRetirement = retire.id;
    }
  });

  it("admits repair workers through the existing native and installed-package owners", () => {
    const { workflow, probe, native } = readWindowsProbe();
    expect(workflow.on.workflow_dispatch.inputs.installed_repair_worker).toMatchObject({
      default: false,
      type: "boolean",
    });
    const isolation = findStep(probe, "repair_isolation", "id");
    const validation = findStep(probe, "startup_input", "id");
    const install = findStep(probe, "installed_package", "id");
    const published = findStep(probe, "Install authenticated published repair controllers");
    const proof = findStep(probe, "Prove installed repair worker compatibility and cleanup");
    for (const step of [isolation, validation, install, published, proof]) {
      expect(step).toBeDefined();
    }
    expect(isolation.if).toBe("${{ inputs.installed_repair_worker }}");
    expect(isolation.run).toBe(native.steps[0]?.run);
    expect(probe.steps.indexOf(isolation)).toBeLessThan(probe.steps.indexOf(validation));
    expect(probe.steps.indexOf(validation)).toBeLessThan(probe.steps.indexOf(install));
    expect(probe.steps.indexOf(install)).toBeLessThan(probe.steps.indexOf(proof));
    expect(validation.env).toMatchObject({
      REPAIR_WORKER: "${{ inputs.installed_repair_worker }}",
      WORKFLOW_SHA: "${{ github.workflow_sha }}",
    });
    expect(validation.run).toContain("$env:WORKFLOW_SHA -cne $toolingSha");
    expect(validation.run).toContain('$env:RUNNER_LABEL -ne "windows-2025"');
    expect(validation.run).toContain('$env:KEEPALIVE_MINUTES -ne "0"');
    expect(published.if).toBe("${{ inputs.installed_repair_worker }}");
    expect(published.run).toMatch(
      /\$integrity -cne \$parent\.integrity[\s\S]*npm install --prefix \$prefix/u,
    );
    expect(proof.if).toBe("${{ inputs.installed_repair_worker }}");
    expectContains(proof.run, "scripts/windows-repair-worker-probe.mjs", "repair-results.json");
    expect(proof["continue-on-error"]).toBeUndefined();
  });

  it("retains exact-source native proof and cleanup evidence even on failure", () => {
    const { native } = readWindowsProbe();
    const prepare = findStep(native, "native_prepare_source", "id");
    const proof = findStep(native, "native_schtasks", "id");
    const cleanup = findStep(native, "native_cleanup", "id");
    const upload = findStep(native, "native_proof_upload", "id");
    const remove = findStep(native, "Remove retained native Scheduled Task evidence");
    expect(native["timeout-minutes"]).toBe(75);
    expect(prepare["timeout-minutes"]).toBe(5);
    expect(proof["timeout-minutes"]).toBe(5);
    expect(prepare.if).toBe(
      "${{ inputs.run_windows_ci && inputs.installed_startup_package == '' }}",
    );
    expect(prepare.env).toMatchObject({
      OPENCLAW_VITEST_WORKER_CACHE: "1",
      CI_WINDOWS_SCHTASKS_INTEGRATION: "1",
      EXPECTED_HEAD: "${{ inputs.target_ref }}",
    });
    expectContains(
      prepare.run,
      "set -euo pipefail",
      '[[ "$EXPECTED_HEAD" =~ ^[0-9a-f]{40}$ ]]',
      'test "$(git rev-parse HEAD)" = "$EXPECTED_HEAD"',
      "node scripts/prepare-vitest-worker-cache.mts",
    );
    for (const outcome of ["success", "failure", "cancelled", "skipped"] as const) {
      expect(
        evaluateWorkflowExpression(proof.if, {
          eventName: "workflow_dispatch",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          inputs: { run_windows_ci: true, installed_startup_package: "" },
          steps: { native_prepare_source: { outputs: {}, outcome } },
        }),
      ).toBe(outcome === "success");
    }
    expect(proof.env).toMatchObject({
      OPENCLAW_VITEST_WORKER_CACHE: "1",
      EXPECTED_HEAD: "${{ inputs.target_ref }}",
      CI_WINDOWS_SCHTASKS_ROOT:
        "${{ runner.temp }}\\openclaw-schtasks-${{ github.run_id }}-${{ github.run_attempt }}",
      CI_WINDOWS_SCHTASKS_TEST_ID: "${{ github.run_id }}-${{ github.run_attempt }}",
      CI_WINDOWS_SCHTASKS_PROOF_PATH:
        "${{ github.workspace }}\\.artifacts\\windows-schtasks\\proof.json",
    });
    expect(proof.run).toContain('if [[ ! "$EXPECTED_HEAD" =~ ^[0-9a-f]{40}$ ]]; then');
    expect(proof.run).toContain('CI_WINDOWS_SCHTASKS_HEAD="$(git rev-parse HEAD)"');
    expect(proof.run).toContain('if [[ "$CI_WINDOWS_SCHTASKS_HEAD" != "$EXPECTED_HEAD" ]]; then');
    expect(proof.run).toContain("export CI_WINDOWS_SCHTASKS_HEAD");
    expect(proof.run).toContain("pnpm test:windows:schtasks:integration");
    const enteredNativeStep = [
      "native_schtasks",
      "native_schtasks_fresh",
      "native_schtasks_9_3",
      "native_schtasks_9_4",
    ]
      .map(
        (name) => `contains(fromJSON('["success","failure","cancelled"]'), steps.${name}.outcome)`,
      )
      .join(" || ");
    expect(cleanup.if).toBe(
      "${{ always() && inputs.run_windows_ci && steps.native_isolation.outcome == 'success' && (" +
        enteredNativeStep +
        ") }}",
    );
    expect(upload.if).toBe("${{ always() && inputs.run_windows_ci }}");
    expect(cleanup.env).toEqual({
      TEST_ID: proof.env?.CI_WINDOWS_SCHTASKS_TEST_ID,
      TEST_ROOT: proof.env?.CI_WINDOWS_SCHTASKS_ROOT,
      INSTALLED_PACKAGE_MODE: "${{ inputs.installed_startup_package != '' }}",
    });
    expect(remove.env).toEqual({
      TEST_ID: proof.env?.CI_WINDOWS_SCHTASKS_TEST_ID,
      TEST_ROOT: proof.env?.CI_WINDOWS_SCHTASKS_ROOT,
    });
    expect(cleanup.run).toContain('"proof_outcome=${{ steps.native_schtasks.outcome }}"');
    expect(cleanup.run).toContain("schtasks.exe /Delete /F /TN $taskName");
    expect(cleanup.run).toContain('$service = New-Object -ComObject "Schedule.Service"');
    expect(cleanup.run).toContain('throw ($cleanupErrors -join " ")');
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u);
    expect(upload.with?.path).toContain(".artifacts/windows-schtasks/proof.json");
    expect(upload.with?.path).toContain("windows-schtasks-isolation.json");
    expect(upload.with?.path).toContain("failure-diagnostics.json");
    expect(upload.with?.path).toContain("cleanup-summary.txt");
    expect(upload.with?.path).not.toContain("task-before-cleanup.xml");
    expect(cleanup.run).not.toContain("Copy-Item -LiteralPath $stateDir");
    expect(remove.if).toBe(
      "${{ always() && inputs.run_windows_ci && inputs.installed_startup_package == '' && steps.native_cleanup.outcome == 'success' && steps.native_proof_upload.outcome == 'success' }}",
    );
    const sourceStepOrder = [prepare, proof, cleanup, upload, remove].map((step) =>
      native.steps.indexOf(step),
    );
    expect(sourceStepOrder).toEqual(sourceStepOrder.toSorted((left, right) => left - right));
  });

  it("identifies the producer's exact native probe before emergency process-tree cleanup", () => {
    const { native } = readWindowsProbe();
    const cleanup = findStep(native, "native_cleanup", "id").run;
    const probe = createGatewayTaskSupervisorProbe("probe-root");
    expect(cleanup).toContain(
      `$probePath = Join-Path $env:TEST_ROOT "${path.basename(probe.probePath)}"`,
    );
    expectContains(
      cleanup,
      '$activePidPath = Join-Path $env:TEST_ROOT "active-pid.txt"',
      '$eventsPath = Join-Path $env:TEST_ROOT "runs.txt"',
      '$process.CommandLine -like "*$probePath*" -and\n        $process.CommandLine -like "*$eventsPath*"',
      'throw "Refusing to kill reused or unverifiable process id $probePid."',
      "taskkill.exe /F /T /PID $probePid",
      "[DateTime]::UtcNow.AddSeconds(30)",
    );
  });
});
