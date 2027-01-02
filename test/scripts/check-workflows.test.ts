import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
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
  probeCachedPrek,
  resolveCachedHook,
  runCachedHook,
  goActionlint,
  hasPrekPackage,
  installedPrek,
  isWindowsVenvLauncherLink,
  withConfiguredHook,
  preparePrekConfig,
  pinnedActionlintBuild,
  probePythonRuntime,
  stageZizmor,
  workflowCacheAclAllowed,
  workflowHookEnv,
  windowsGoCommandSuffixes,
  windowsPreCommitConfigFits,
  windowsPreCommitPython,
  sameWindowsVolume,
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

function installNodeCompanion(prefix: string, dependencies: string[], version = "system") {
  const root = path.join(prefix, "node_env-" + version);
  const bin = path.join(root, "bin");
  const modules = path.join(root, "lib/node_modules");
  const cli = path.join(modules, "companion");
  const nested = path.join(cli, "node_modules/.bin");
  const command = path.join(bin, "companion");
  const script = path.join(cli, "cli.js");
  for (const folder of [bin, nested, path.join(cli, "node_modules/nested")]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  writeCommand(bin, "node", ["exit 1"]);
  symlinkSync("node", path.join(bin, "nodejs"));
  writeCommand(cli, "cli.js", ["exit 1"]);
  symlinkSync(path.relative(bin, script), command);
  writeCommand(path.join(cli, "node_modules/nested"), "tool.js", ["exit 1"]);
  symlinkSync("../nested/tool.js", path.join(nested, "tool"));
  writeFileSync(
    path.join(root, ".install_state_v1"),
    JSON.stringify({ additional_dependencies: dependencies }),
  );
  return { root, bin, command, script };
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

const incompletePrekRecords: Record<string, Record<string, unknown>> = {
  "missing-version": { language_version: undefined },
  "invalid-version": { language_version: "1.27.04" },
  "padded-version": { language_version: "1.27.4 " },
  "version-prefix": { language_version: "v1.27.4" },
  "missing-extra": { extra: undefined },
  "null-extra": { extra: null },
  "array-extra": { extra: [] },
  "invalid-extra": { extra: { invalid: 2 } },
};

describe("check-workflows", () => {
  it.skipIf(process.platform === "win32")(
    "treats rejected Windows pnpm probes as unavailable without weakening argument checks",
    () => {
      const bin = tempDirs.make("workflow-probes-");
      const calls = path.join(bin, "calls");
      const env = {
        PATH: bin,
        SystemRoot: "C:\\Windows",
        MARKER: calls,
        npm_execpath: "C:\\tools\\pnpm.cmd",
      };
      const script = [
        'case "$*" in',
        '  *--version*) echo probe >> "$MARKER"; echo "prek 0.6.2";;',
        '  *validate-config*) echo checkout >> "$MARKER"; echo "success: All configs are valid" >&2;;',
        "  *) exit 12;;",
        "esac",
      ];
      writeCommand(bin, "C:\\Windows\\System32\\cmd.exe", script);
      writeCommand(bin, "pnpm.exe", script);
      const home = "C:\\Tests & Tools";
      const config = { home, file: home + "\\hook.yaml" };
      expect(probeCachedPrek({ ...env, npm_execpath: home + "\\pnpm.cmd" }, config, "win32")).toBe(
        "unavailable",
      );
      expect(existsSync(calls)).toBe(false);
      expect(probeCachedPrek(env, config, "win32")).toBe("unavailable");
      expect(readFileSync(calls, "utf8")).toBe("probe\n");
      expect(probeCachedPrek({ ...env, npm_execpath: "pnpm.exe" }, config, "win32")).toBe("ready");
      expect(readFileSync(calls, "utf8")).toBe("probe\nprobe\ncheckout\n");
    },
  );
  it.skipIf(process.platform === "win32" || !hasPrekPackage()).each([
    { store: "ready", expected: ["probe", "checkout", "offline"], status: 7 },
    { store: "installed-default", expected: ["probe", "checkout", "offline"], status: 7 },
    { store: "installed-rejected", expected: ["probe", "checkout", "offline"], status: 7 },
    { store: "installed-private-ready", expected: ["probe", "checkout", "offline"], status: 7 },
    {
      store: "installed-private-rejected",
      expected: ["probe", "checkout", "retained"],
      status: 13,
    },
    {
      store: "installed-private-partial-rejected",
      expected: ["probe", "checkout", "offline"],
      status: 7,
    },
    { store: "installed-private-empty", expected: ["probe", "retained"], status: 13 },
    {
      store: "installed-private-inactive-rejected",
      expected: ["probe", "checkout", "offline"],
      status: 7,
    },
    { store: "installed-misplaced", expected: ["probe", "checkout", "offline"], status: 7 },
    {
      store: "npm-acquired-rejected",
      expected: ["probe", "acquire", "probe", "checkout", "offline"],
      status: 7,
    },
    { store: "installed-secondary", expected: ["probe", "checkout", "offline"], status: 7 },
    {
      store: "npm-acquired",
      expected: ["probe", "acquire", "probe", "checkout", "offline"],
      status: 7,
    },
    {
      store: "installed-secondary-misplaced",
      expected: ["probe", "checkout", "offline"],
      status: 7,
    },
    { store: "installed-secondary-stale", expected: ["probe", "offline"], status: 7 },
    {
      store: "installed-no-links",
      expected: ["probe", "no-link", "checkout", "offline"],
      status: 7,
    },
    { store: "npm-no-links", expected: ["no-link", "probe", "checkout", "offline"], status: 7 },
    {
      store: "installed-same-no-links",
      expected: ["probe", "no-link", "checkout", "offline"],
      status: 7,
    },
    {
      store: "npm-same-no-links",
      expected: ["no-link", "probe", "checkout", "offline"],
      status: 7,
    },
    { store: "misplaced", expected: ["probe", "checkout", "fallback"], status: 0 },
    { store: "unverified", expected: ["probe", "checkout", "fallback"], status: 0 },
    { store: "missing-runner", expected: ["probe", "fallback"], status: 0 },
    ...Object.keys(incompletePrekRecords).map((store) => ({
      store,
      expected: ["fallback"],
      status: 0,
    })),
    { store: "different-revision", expected: ["fallback"], status: 0 },
    { store: "missing-hook", expected: ["fallback"], status: 0 },
    { store: "no-repos", expected: ["fallback"], status: 0 },
    { store: "missing-checkout-marker", expected: ["fallback"], status: 0 },
    { store: "partial-checkout-marker", expected: ["fallback"], status: 0 },
    { store: "wrong-checkout", expected: ["fallback"], status: 0 },
    { store: "wrong-repository", expected: ["fallback"], status: 0 },
    { store: "missing-manifest", expected: ["fallback"], status: 0 },
    { store: "shared", expected: ["fallback"], status: 0 },
  ])(
    "chooses the offline prek runner only with a matching protected hook ($store)",
    ({ store, expected, status }) => {
      const { temp, config } = workflowFixture();
      const base = realpathSync(temp);
      const bin = path.join(base, "bin");
      const acquire = store.startsWith("npm-acquired");
      const rejected = store.endsWith("-rejected");
      const secondary = store === "npm-acquired" || store.startsWith("installed-secondary");
      const fallback = path.join(base, ".cache", "openclaw", "check-workflows", "prek");
      const home =
        store === "installed-default"
          ? path.join(base, ".cache", "prek")
          : secondary || store.includes("-same-")
            ? fallback
            : path.join(base, "prek");
      const repo = "https://github.com/rhysd/actionlint";
      const rev = "011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7";
      if (store !== "no-repos") {
        const checkout = path.join(
          home,
          "repos",
          store.endsWith("misplaced") ? "moved" : "990497df645efd94",
        );
        mkdirSync(checkout, { recursive: true });
        if (store !== "missing-checkout-marker") {
          writeFileSync(
            path.join(checkout, ".prek-repo.json"),
            store === "partial-checkout-marker"
              ? "{"
              : JSON.stringify({
                  repo: store === "wrong-repository" ? "https://example.org/another" : repo,
                  rev: store === "wrong-checkout" ? "previous" : rev,
                }),
          );
        }
        if (store !== "missing-manifest") {
          writeFileSync(path.join(checkout, ".pre-commit-hooks.yaml"), "- id: actionlint\n");
        }
      }
      const hook = path.join(home, "hooks", "go-hook");
      const tools = path.join(hook, "bin");
      mkdirSync(bin);
      mkdirSync(tools, { recursive: true });
      writeCommand(bin, "node", ["exit 0"]);
      let retained: string | undefined;
      if (store.startsWith("installed-private-")) {
        const repos = (parse(config) as { repos: { repo: string }[] }).repos.filter(
          (item) => item.repo === repo,
        );
        vi.stubEnv("XDG_CACHE_HOME", path.join(base, ".cache"));
        try {
          retained = withConfiguredHook(
            JSON.stringify({ repos }),
            undefined,
            (entry) => entry.home,
          );
        } finally {
          vi.unstubAllEnvs();
        }
        const checkout = path.join(retained, "repo-private");
        const systemGo = store === "installed-private-rejected";
        if (systemGo) {
          writeCommand(bin, "go", ["exit 1"]);
        }
        const systemInstall = systemGo || store === "installed-private-inactive-rejected";
        const dir = path.join(checkout, systemInstall ? "golangenv-system" : "golangenv-default");
        if (!systemInstall) {
          mkdirSync(path.join(dir, ".go/bin"), { recursive: true });
        }
        mkdirSync(path.join(checkout, ".git"), { recursive: true });
        writeFileSync(path.join(checkout, ".git/HEAD"), rev + "\n");
        writeFileSync(path.join(checkout, ".pre-commit-hooks.yaml"), "- id: actionlint\n");
        writeCommand(bin, "git", ['/bin/cat "$4/.git/HEAD"']);
        mkdirSync(path.join(dir, "bin"), { recursive: true });
        writeCommand(path.join(dir, "bin"), "actionlint", [
          "echo v1.7.13-0.20260419144658-011a6d15e749",
        ]);
        if (!store.includes("partial")) {
          writeFileSync(path.join(dir, ".install_state_v2"), "");
        }
        const index = new DatabaseSync(path.join(retained, "db.db"));
        try {
          index.exec("CREATE TABLE repos (repo TEXT, ref TEXT, path TEXT)");
          index.prepare("INSERT INTO repos VALUES (?, ?, ?)").run(repo, rev, checkout);
        } finally {
          index.close();
        }
      }
      if (!acquire) {
        writeCommand(bin, "pre-commit", [
          'if [ "$1" = "--version" ]; then exit 0; fi',
          'if [ -n "$RETAINED" ] && [ "$PRE_COMMIT_HOME" = "$RETAINED" ]; then echo retained >> calls; exit 13; fi',
          "echo fallback >> calls",
        ]);
      }
      writeCommand(bin, "pnpm", [
        ...(acquire
          ? [
              'if [ "$1 $2 $3" = "dlx @j178/prek@0.6.2 --version" ]; then',
              "  echo acquire >> calls",
              '  echo "prek 0.6.2" > cached',
              "  /bin/cat cached",
              "  exit 0",
              "fi",
            ]
          : []),
        'test "$1 $2 $3" = "--offline dlx @j178/prek@0.6.2" || exit 21',
        'if [ "$4" = --version ]; then',
        "  echo probe >> calls",
        acquire
          ? "  exec /bin/cat cached"
          : store === "missing-runner"
            ? "  exit 1"
            : "  echo 'prek 0.6.2'",
        "  exit 0",
        "fi",
        'if [ "$4" = validate-config ]; then',
        '  test "$PREK_HOME" = "$PROBED_STORE" && test "$PREK_QUIET" = 0 && test "$#" = 5 && test -f "$5" || exit 25',
        '  if [ "$PREK_HOME" = "$EXPECTED_STORE" ]; then echo "$5" > validated; fi',
        "  echo checkout >> calls",
        ...(rejected ? ["  exit 1"] : []),
        '  test -f "$PREK_HOME/repos/990497df645efd94/.prek-repo.json" || echo "warning: Skipped hooks from 1 uncached repository" >&2',
        store === "unverified" ? "  exit 0" : "  echo 'success: All configs are valid' >&2",
        "  exit 0",
        "fi",
        'test "$4 $5" = "run --config" && test -f "$6" || exit 22',
        'test "$7 $8 $9" = "actionlint --files0-from -" || exit 23',
        'test "$PREK_HOME" = "$EXPECTED_STORE" || exit 24',
        'if [ -f validated ]; then test "$6" = "$(/bin/cat validated)" || exit 26; fi',
        'echo "$6" > checked',
        "echo offline >> calls",
        "/bin/cat > selected",
        "exit 7",
      ]);
      writeFileSync(
        path.join(hook, ".prek-hook.json"),
        JSON.stringify({
          schema_version: 1,
          language: "golang",
          language_version: "1.27.4",
          extra: {},
          ...incompletePrekRecords[store],
          repo: {
            url: repo,
            rev:
              store === "different-revision" || store === "installed-secondary-stale"
                ? "previous"
                : rev,
          },
          dependencies: [],
          env_path: hook,
          toolchain: path.join(bin, "go"),
        }),
      );
      if (store !== "missing-hook" && store !== "installed-private-empty") {
        writeCommand(tools, "actionlint", ["exit 33"]);
      }
      if (store === "shared") {
        chmodSync(tools, 0o775);
      }
      const args = [scriptPath];
      if (store.endsWith("-no-links")) {
        const repos = (parse(config) as { repos: { repo: string }[] }).repos.filter(
          (item) => item.repo === repo,
        );
        vi.stubEnv("PREK_HOME", home);
        try {
          const location = preparePrekConfig(JSON.stringify({ repos }), { repo, revision: rev })!;
          expect(location.home).toBe(home);
          rmSync(location.file);
        } finally {
          vi.unstubAllEnvs();
        }

        const inject = path.join(base, "unsupported-links.mjs");
        writeFileSync(
          inject,
          `
          import fs from "node:fs";
          import {syncBuiltinESMExports} from "node:module";
          fs.linkSync=()=>{
            fs.appendFileSync("calls","no-link\\n");
            throw Object.assign(new Error("no links"), {code: "ENOTSUP"});
          };
          syncBuiltinESMExports();
        `,
        );
        args.unshift("--import", inject);
      }
      if (store.startsWith("installed-")) {
        writeCommand(bin, "prek", ['exec pnpm --offline dlx @j178/prek@0.6.2 "$@"']);
      }
      const configured =
        secondary || store === "installed-default" ? path.join(base, "empty") : home;
      if (configured !== home) {
        mkdirSync(configured, { mode: 0o700 });
      }
      const result = spawnSync(testNodeExecPath, args, {
        cwd: base,
        encoding: "utf8",
        env: {
          PATH: bin,
          HOME: store === "installed-private-rejected" ? path.join(base, "runner-home") : base,
          XDG_CACHE_HOME: path.join(base, ".cache"),
          PROBED_STORE: home,
          RETAINED: retained,
          EXPECTED_STORE: rejected
            ? fallback
            : store.startsWith("installed-secondary-")
              ? configured
              : home,
          PREK_HOME: configured,
          PREK_QUIET: "1",
          SKIP: "zizmor",
        },
      });
      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(path.join(base, "calls"), "utf8").trimEnd().split("\n")).toEqual(
        expected,
      );
      if (store === "installed-secondary" || store === "installed-default") {
        expect(readdirSync(configured)).toEqual([]);
      }
      if (expected.includes("offline")) {
        const checked = readFileSync(path.join(base, "checked"), "utf8").trimEnd();
        expect(readFileSync(checked, "utf8")).toContain(repo);
        expect(readFileSync(path.join(base, "selected"), "utf8")).toBe(
          ".github/workflows/a.yaml\0",
        );
      }
    },
  );

  it.skipIf(process.platform === "win32" || !hasPrekPackage())(
    "bounds pre-commit argv without dropping a stock workflow",
    () => {
      const { temp, workflowDir } = workflowFixture();
      const bin = path.join(temp, "bin");
      mkdirSync(bin);
      const expected = [".github/workflows/a.yaml"];
      for (let i = 0; i < 175; i++) {
        const name = `${i} ${"x".repeat(185)}.yml`;
        writeFileSync(path.join(workflowDir, name), "");
        expected.push(".github/workflows/" + name);
      }
      writeCommand(bin, "node", ["exit 0"]);
      writeCommand(bin, "pre-commit", [
        'if [ "$1" = --version ]; then exit 0; fi',
        'test "$1 $2 $4 $5" = "run --config actionlint --files" || exit 21',
        'test "$#" -gt 5 || exit 22',
        'line="$*"',
        'test "${#line}" -lt 24576 || exit 23',
        'echo "$3" >> batches',
        "shift 5",
        'printf "%s\\n" "$@" >> selected',
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: bin, HOME: temp, SKIP: "zizmor" },
      });
      expect(result.status, result.stderr).toBe(0);
      const batches = readFileSync(path.join(temp, "batches"), "utf8").trimEnd().split("\n");
      expect(batches.length).toBeGreaterThan(1);
      expect(new Set(batches).size).toBe(1);
      const names = readFileSync(path.join(temp, "selected"), "utf8").trimEnd().split("\n");
      expect(names.toSorted()).toEqual(expected.toSorted());
    },
  );

  it.skipIf(process.platform === "win32" || !hasPrekPackage()).each([
    { command: "pre-commit", status: 0 },
    { command: "python3", status: 13 },
  ])("runs stock actionlint once via installed $command before npm", ({ command, status }) => {
    const { temp, workflowDir } = workflowFixture();
    const bin = path.join(temp, "bin");
    mkdirSync(bin);
    mkdirSync(path.join(workflowDir, "directory.yml"));
    symlinkSync("a.yaml", path.join(workflowDir, "symlink.yml"));
    writeFileSync(path.join(workflowDir, "b c.yml"), "");
    writeCommand(bin, "pnpm", ["echo npm >> commands", "exit 41"]);
    writeCommand(bin, "node", ["echo check >> commands"]);
    writeCommand(bin, command, [
      ...(command === "python3" ? ['test "$1 $2" = "-m pre_commit" || exit 22', "shift 2"] : []),
      'test -z "$SKIP$PREK_SKIP$PREK_BINARY" || exit 23',
      'if [ "$1" = --version ]; then echo probe >> commands; exit 0; fi',
      'test "$1 $2" = "run --config" && test -f "$3" && test -d "$PRE_COMMIT_HOME" || exit 24',
      "shift 3",
      'printf "%s\\n" "$@" >> commands',
      `exit ${status}`,
    ]);
    const result = spawnSync(testNodeExecPath, [scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: {
        PATH: bin,
        HOME: temp,
        SKIP: "zizmor",
        PREK_SKIP: "actionlint",
        PREK_BINARY: "ignored",
      },
    });
    expect(result.status, result.stderr).toBe(status);
    expect(readFileSync(path.join(temp, "commands"), "utf8").trimEnd().split("\n")).toEqual([
      "probe",
      "actionlint",
      "--files",
      ".github/workflows/a.yaml",
      ".github/workflows/b c.yml",
      ...(status ? [] : ["check", "check", "check"]),
    ]);
  });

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
    if (scenario.expected === "prek" || scenario.expected === "pnpm") {
      mkdirSync(path.join(workflowDir, "directory.yml"));
    }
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
      'if [ "$1 $2 $3" = "dlx @j178/prek@0.6.2 --version" ]; then echo "prek 0.6.2"; exit 0; fi',
      'echo "pnpm $*" >> "$MARKER"',
      '/bin/cat "$6" > "$MARKER.config"',
      'echo "$6" > "$MARKER.stage"',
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
    if (scenario.expected === "installed" || scenario.expected === "go") {
      expect(
        readFileSync(marker + ".args", "utf8")
          .trimEnd()
          .split("\n"),
      ).toEqual([
        ".github/workflows/a.yaml",
        ".github/workflows/symlink.yml",
        ".github/workflows/two & words.yml",
      ]);
    }
    if (scenario.expected === "prek" || scenario.expected === "pnpm") {
      const runner = scenario.expected === "pnpm" ? "pnpm --offline dlx @j178/prek@0.6.2" : "prek";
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
    if (scenario.actionlint === "pinned" && !scenario.status) {
      for (const host of ["https://github.com/", "git@github.com:", "ssh://git@github.com:22/"]) {
        writeFileSync(
          configPath,
          config.replace(/repo: https:\/\/github\.com\/(\S+)/gu, "repo: " + host + "$1.git/"),
        );
        writeFileSync(marker, "");
        const equivalent = run();
        expect(equivalent.status, equivalent.stderr).toBe(0);
        expect(readFileSync(marker, "utf8").trimEnd().split("\n")).toEqual(commands);
      }
      writeFileSync(configPath, config.replace("github.com/rhysd/", "github.com/other/rhysd/"));
      writeFileSync(marker, "");
      const wrong = run();
      expect(wrong.status).toBe(1);
      expect(wrong.stderr).toContain("No hook with id actionlint");
      expect(readFileSync(marker, "utf8")).toBe("");
    }
    if (scenario.go === "pass") {
      expect(existsSync(readFileSync(`${marker}.binary`, "utf8").trimEnd())).toBe(false);
      renameSync(path.join(bin, "go"), path.join(bin, "disabled"));
      writeFileSync(marker, "");
      const offline = run();
      expect(offline.status, offline.stderr).toBe(0);
      expect(readFileSync(marker, "utf8").split("\n")[0]).toBe("go");
      const cached = readFileSync(`${marker}.binary`, "utf8").trimEnd();
      expect(statSync(cached).mode & 0o777).toBe(0o700);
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
  });

  it.each([
    ["- id: actionlint\n        args: [false]", "args"],
    ["- id: zizmor\n        language_version: [false]", "language_version"],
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

  it.skipIf(process.platform === "win32")(
    "preserves the hook runner's scalar spellings after filtering anchor owners",
    () => {
      const { temp, config, configPath } = workflowFixture();
      writeFileSync(
        configPath,
        (
          'ci: {!!str <<: "literal", 0123: plain, &digits "0123": &label "no", *label : "0123"}\n' +
          config
        )
          .replace(
            "- id: actionlint",
            "- id: actionlint\n        &merge <<: {files: &selector 0129, pass_filenames: &count 0o2}",
          )
          .replace(
            "- id: zizmor",
            '- name: *label\n        *merge : {id: zizmor, files: *selector, always_run: !!bool "yes", ! name: inherited}\n        pass_filenames: !!bool NO\n        alias: *digits\n        description: "<<"\n      - id: zizmor\n        pass_filenames: *count\n        name: "0o2"',
          ),
      );
      writeCommand(temp, "node", ["exit 0"]);
      writeCommand(temp, "pre-commit", [
        'if [ "$1" = --version ] || [ "$4" = actionlint ]; then exit 0; fi',
        'test "$4" = zizmor && /bin/cp "$3" selected',
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { HOME: temp, PATH: temp, SKIP: "actionlint" },
      });
      expect(result.status, result.stderr).toBe(0);
      const selected = readFileSync(path.join(temp, "selected"), "utf8");
      expect(selected).not.toContain("actionlint");
      expect(selected).not.toMatch(/\*(?:merge|selector|digits|label)/u);
      expect(selected).toMatch(/"files": 0129$/mu);
      expect(selected).toMatch(/"pass_filenames": 0o2$/mu);
      expect(selected).toMatch(/"name": "0o2"$/mu);
      expect(selected).toContain('"description": "<<"');
      expect(selected).toContain('"<<": "literal"');
      expect(parse(selected, { schema: "yaml-1.1" })).toMatchObject({
        ci: { "<<": "literal", "83": "plain", "0123": "no", no: "0123" },
        repos: [
          {
            hooks: [
              { id: "zizmor", always_run: true, pass_filenames: false, alias: "0123", name: "no" },
              { id: "zizmor", pass_filenames: "0o2", name: "0o2" },
            ],
          },
        ],
      });
    },
  );

  it.skipIf(process.platform === "win32").each(["installed", "go"])(
    "rejects YAML directories before running %s actionlint",
    (source) => {
      const { temp, workflowDir } = workflowFixture();
      const stage = path.join(temp, "stage");
      mkdirSync(stage, { mode: 0o700 });
      const invalid = path.join(workflowDir, "stale.yml");
      mkdirSync(invalid);
      writeCommand(temp, source === "go" ? "built" : "actionlint", [
        'if [ "$1" = --version ]; then echo v1.7.13-0.20260419144658-011a6d15e749; exit 0; fi',
        "echo unexpected > scanned",
      ]);
      if (source === "go") {
        writeCommand(temp, "go", [
          'if [ "$1" = version ]; then exit 0; fi',
          '/bin/cp built "$GOBIN/actionlint"',
        ]);
      }
      writeCommand(temp, "prek", ["echo unexpected > fallback", "exit 8"]);
      writeCommand(temp, "node", ["echo post >> post"]);
      const run = (skip = "zizmor") =>
        spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: { HOME: temp, PATH: temp, XDG_CACHE_HOME: temp, TMPDIR: stage, SKIP: skip },
        });
      const rejected = () => {
        const result = run();
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain(
          "Expected a regular workflow file at .github/workflows/stale.yml",
        );
        expect(readdirSync(stage)).toEqual([]);
        for (const marker of ["scanned", "fallback", "post"]) {
          expect(existsSync(path.join(temp, marker))).toBe(false);
        }
      };
      rejected();
      rmSync(path.join(workflowDir, "a.yaml"));
      rejected();
      renameSync(invalid, path.join(temp, "directory"));
      symlinkSync("../../directory", invalid);
      rejected();
      expect(run("actionlint,zizmor").status).toBe(0);
      expect(existsSync(path.join(temp, "post"))).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes a link-only workflow error through native actionlint",
    () => {
      const { temp, workflowDir } = workflowFixture();
      const workflow = path.join(workflowDir, "a.yaml");
      renameSync(workflow, path.join(temp, "invalid.yml"));
      symlinkSync("../../invalid.yml", workflow);
      writeCommand(temp, "actionlint", [
        'if [ "$1" = --version ]; then echo v1.7.13-0.20260419144658-011a6d15e749; exit 0; fi',
        'test "$#" = 1 && test "$1" = .github/workflows/a.yaml && test -f "$1" || exit 22',
        "exit 7",
      ]);
      writeCommand(temp, "zizmor", ["echo unexpected > scanned", "exit 42"]);
      writeCommand(temp, "node", ["exit 0"]);
      const run = (skip = "") =>
        spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: { HOME: temp, PATH: temp, SKIP: skip },
        });
      expect(run().status).toBe(7);
      expect(run("actionlint").status).toBe(0);
      expect(existsSync(path.join(temp, "scanned"))).toBe(false);
    },
  );

  it.each(["actionlint", "zizmor"])(
    "rejects a second, unpinned %s hook before either scanner starts",
    (id) => {
      const { temp, config, configPath } = workflowFixture();
      const settings = parse(config) as {
        repos: { repo: string; rev: string; hooks: { id: string }[] }[];
      };
      const repo = settings.repos.find((entry) => entry.hooks.some((hook) => hook.id === id))!;
      const ssh = repo.repo.replace("https://github.com/", "ssh://git@github.com/");
      settings.repos.push({ ...repo, repo: ssh + ".git", rev: "unpinned" });
      writeFileSync(configPath, stringify(settings));
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { HOME: temp, PATH: temp },
      });
      expect(result.status).toBe(1);
      expectContains(
        result.stderr,
        "Update the pinned " + id + " runtime",
        "[check-workflows] FAILED (exit 1)",
      );
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["actionlint", "pre-commit", 0],
    ["actionlint", "prek", 3],
    ["zizmor", "pre-commit", 3],
    ["zizmor", "prek", 0],
  ] as const)(
    "delegates repeated %s hooks and all selectors together to %s (exit %s)",
    (tool, runner, status) => {
      const { temp, workflowDir, config, configPath } = workflowFixture();
      const settings = parse(config) as {
        repos: { repo: string; rev: string; hooks: Record<string, unknown>[] }[];
      };
      const repo = settings.repos.find((row) => row.hooks.some((hook) => hook.id === tool))!;
      const excluded = tool === "actionlint" ? "zizmor" : "actionlint";
      const selectors = {
        files: "(?u)workflows/",
        exclude: "^vendor/",
        fail_fast: true,
        default_stages: runner === "prek" ? null : ["pre-commit"],
        ...(runner === "prek"
          ? {
              default_language_version:
                tool === "actionlint"
                  ? null
                  : { python: { request: "3.12", preference: "system" } },
            }
          : {}),
      };
      const hooks = [
        {
          id: tool,
          files: "(?a)/\\w+\\.yml$",
          alias: "ignored",
          args: runner === "prek" ? null : ["--first"],
          ...(runner === "prek" ? { language: null, additional_dependencies: null } : {}),
          types: ["file", "yaml"],
        },
        {
          id: tool,
          ...(runner === "prek" ? { alias: null, stages: null, language_version: null } : {}),
          ...(runner === "prek" && tool === "zizmor"
            ? {
                language_version: { request: "3.12", preference: "system" },
              }
            : {}),
          exclude: "/cafe\\.yml$",
          types_or: ["symlink", "directory", "executable"],
          exclude_types: ["binary"],
          pass_filenames: false,
          always_run: true,
          args: ["--second"],
        },
      ];
      repo.repo = repo.repo.replace("https://github.com/", "git@github.com:") + ".git";
      repo.hooks = [hooks[0]!, { id: "unrelated", stages: null }, hooks[1]!];
      const inherited = stringify({ ...settings, ...selectors }).replace(
        "alias: ignored",
        "alias: ignored\n        <<: {always_run: true}",
      );
      expect(inherited).toContain("<<:");
      writeFileSync(configPath, inherited);
      Object.assign(hooks[0]!, { always_run: true });
      for (const name of ["cafe.yml", "café.yml", "skip.txt"]) {
        writeFileSync(path.join(workflowDir, name), "");
      }
      chmodSync(path.join(workflowDir, "cafe.yml"), 0o700);
      mkdirSync(path.join(workflowDir, "dir.yml"));
      symlinkSync("a.yaml", path.join(workflowDir, "link.yml"));
      const skip = excluded + ",ignored";
      writeCommand(temp, "node", ["echo post >> post"]);
      writeCommand(temp, tool, ["echo unexpected >> native", "exit 41"]);
      writeCommand(temp, runner, [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        runner === "pre-commit"
          ? 'if [ "$1" = run ] && [ "$4" = ' +
            excluded +
            ' ]; then /bin/cp "$3" checked; exit $?; fi'
          : 'if [ "$1" = list ]; then test -z "$SKIP$PREK_SKIP$PREK_BINARY" && /bin/cp "$3" checked && echo "[{}]"; exit $?; fi',
        'test -z "$PREK_SKIP$PREK_BINARY" && test "$SKIP" = "' + skip + '" || exit 8',
        'test "$1" = run && test "$2" = --config && test "$4" = ' + tool + " || exit 9",
        "echo run >> count",
        '/bin/cp "$3" selected',
        "shift 4",
        ...(runner === "pre-commit"
          ? ['test "$1" = --files || exit 6', "shift", 'printf "%s\\0" "$@" > files']
          : ['test "$*" = "--stage pre-commit --files0-from -" || exit 6', "/bin/cat > files"]),
        "exit " + status,
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: {
          PATH: temp,
          HOME: temp,
          SKIP: skip,
          PREK_SKIP: tool,
          PREK_BINARY: "ignored",
        },
      });
      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(path.join(temp, "count"), "utf8")).toBe("run\n");
      expect(existsSync(path.join(temp, "native"))).toBe(false);
      expect(existsSync(path.join(temp, "post"))).toBe(!status);
      const checked = path.join(temp, "checked");
      if (!status || excluded === "actionlint") {
        expect(parse(readFileSync(checked, "utf8"))).toEqual({
          ...selectors,
          repos: settings.repos.filter((row) => row.hooks.some((hook) => hook.id === excluded)),
        });
      } else {
        expect(existsSync(checked)).toBe(false);
      }
      expect(parse(readFileSync(path.join(temp, "selected"), "utf8"))).toEqual({
        ...selectors,
        repos: [{ ...repo, hooks }],
      });
      expect(readFileSync(path.join(temp, "files"), "utf8").split("\0")).toEqual([
        ".github/workflows/a.yaml",
        ".github/workflows/cafe.yml",
        ".github/workflows/café.yml",
        ".github/workflows/dir.yml",
        ".github/workflows/link.yml",
        "",
      ]);
      if (status) {
        expect(result.stderr).toContain("[check-workflows] FAILED (exit " + status + ")");
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["pre-commit", "actionlint", "run"],
    ["pre-commit", "lint:ci", "run"],
    ["prek", "actionlint", "list"],
    ["prek", "\x1cactionlint", "run"],
    ["prek", "\u0085actionlint", "list"],
    ["prek", "\uFEFFactionlint", "run"],
    ["prek", "lint:ci", "run"],
  ] as const)("preserves %s validation for SKIP=%s using %s", (runner, skip, command) => {
    const { temp, config, configPath } = workflowFixture();
    writeFileSync(
      configPath,
      config.replace(
        "- id: actionlint",
        "- id: actionlint\n        alias: lint:ci\n        stages:",
      ),
    );
    writeCommand(temp, "node", ["echo unexpected > post"]);
    writeCommand(temp, runner, [
      'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
      'test "$1" = ' + command + " || exit 9",
      'test "$PREK_QUIET" = ' + (command === "list" ? "0" : "1") + " || exit 11",
      'if [ "$1" = list ]; then test -z "$SKIP" && test "$5 $6 $7 $8" = "--hook-stage pre-commit --output-format json" || exit 10; fi',
      '/bin/cp "$3" checked',
      "exit 7",
    ]);
    const result = spawnSync(testNodeExecPath, [scriptPath], {
      cwd: temp,
      encoding: "utf8",
      env: { PATH: temp, HOME: temp, PREK_QUIET: "1", SKIP: "zizmor," + skip },
    });
    expect(result.status, result.stderr).toBe(7);
    expect(result.stderr).toContain("[check-workflows] FAILED (exit 7)");
    expect(parse(readFileSync(path.join(temp, "checked"), "utf8"))).toMatchObject({
      repos: [{ hooks: [{ id: "actionlint", alias: "lint:ci", stages: null }] }],
    });
    expect(existsSync(path.join(temp, "post"))).toBe(false);
  });

  it.skipIf(process.platform === "win32").each([
    ["", "[]", 1],
    [", alias: actionlint", "[]", 1],
    [", alias: actionlint", '[{"id":"other","alias":"actionlint"}]', 0],
  ] as const)(
    "checks the effective commit stage for a skipped remote hook (%s, %s)",
    (alias, rows, status) => {
      const { temp, config, configPath } = workflowFixture();
      writeFileSync(
        configPath,
        config.replace("- id: actionlint", "- id: actionlint\n        stages: [pre-push]") +
          `\n  - repo: https://example.com/other\n    rev: v1\n    hooks: [{id: other${alias}}]\n`,
      );
      writeCommand(temp, "node", ["echo post >> post"]);
      writeCommand(temp, "prek", [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        'if [ "$PREK_QUIET" != 0 ]; then exit 0; fi',
        'if [ "$1 $4" = "list zizmor" ]; then echo "[{}]"; exit 0; fi',
        'test "$1 $4" = "list actionlint" && test -z "$SKIP" || exit 9',
        'test "$5 $6 $7 $8" = "--hook-stage pre-commit --output-format json" || exit 10',
        '/bin/cp "$3" projected',
        "echo '" + rows + "'",
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: temp, HOME: temp, PREK_QUIET: "1", SKIP: "actionlint,zizmor" },
      });
      expect(result.status, result.stderr).toBe(status);
      if (status) {
        expect(result.stderr).toContain("No matching actionlint hooks");
      }
      expect(parse(readFileSync(path.join(temp, "projected"), "utf8"))).toMatchObject({
        repos: [
          { hooks: [{ id: "actionlint", stages: ["pre-push"] }] },
          { hooks: [{ id: "other" }] },
        ],
      });
      expect(existsSync(path.join(temp, "post"))).toBe(!status);
    },
  );

  it.skipIf(process.platform === "win32").each(["pre-commit", "prek"])(
    "keeps an empty workflow list separate from staged files with %s",
    (runner) => {
      const { temp, workflowDir, config, configPath } = workflowFixture();
      rmSync(path.join(workflowDir, "a.yaml"));
      writeFileSync(
        configPath,
        config.replace(
          "- id: zizmor",
          "- id: zizmor\n        always_run: true\n        pass_filenames: false",
        ),
      );
      writeCommand(temp, "node", ["exit 0"]);
      writeCommand(temp, runner, [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        'test "$4" = zizmor || exit 8',
        runner === "pre-commit"
          ? 'test "$5" = --files && test "$#" = 6 && test ! -e "$6" && echo "$6" > files'
          : "/bin/cat > files",
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: temp, HOME: temp, SKIP: "actionlint" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(path.join(temp, "files"), "utf8")).toBe(
        ".github/workflows/.no-workflows.yml" + (runner === "pre-commit" ? "\n" : "\0"),
      );
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["actionlint", "pre-commit", 13],
    ["actionlint", "prek", 0],
    ["zizmor", "pre-commit", 0],
    ["zizmor", "prek", 13],
  ] as const)("runs every ID and alias for %s together via %s", (tool, runner, status) => {
    const { temp, config, configPath } = workflowFixture();
    const settings = parse(config) as {
      repos: { repo: string; rev?: string; hooks: Record<string, unknown>[] }[];
    };
    const pin = settings.repos.find((entry) => entry.hooks.some((hook) => hook.id === tool))!;
    const local = { name: "check", language: "system", entry: "check" };
    const before = { ...local, id: "check-name", alias: tool };
    const after = { ...local, id: tool, alias: tool, stages: ["manual"] };
    const sibling = {
      repo: "https://example.com/hooks",
      rev: "v1",
      hooks: [{ id: tool }, { id: "inherited" }],
    };
    settings.repos.unshift({
      repo: "local",
      hooks: [before, { ...local, id: "other", alias: tool + "-extra" }],
    });
    settings.repos.push(sibling, { repo: "local", hooks: [after] });
    writeFileSync(configPath, stringify(settings));
    writeCommand(temp, "node", ["echo post >> post"]);
    writeCommand(temp, tool, ['if [ "$1" = --version ]; then exit 1; fi', "exit 41"]);
    const other = tool === "zizmor" ? "actionlint" : "zizmor";
    const skip = other + ",check-name";
    writeCommand(temp, runner, [
      'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
      runner === "pre-commit"
        ? 'if [ "$1 $4" = "run ' + other + '" ]; then exit 0; fi'
        : 'if [ "$1" = list ] && [ -z "$SKIP" ]; then echo "[{}]"; exit 0; fi',
      'test "$1 $2 $4" = "run --config ' + tool + '" && test "$SKIP" = "' + skip + '" || exit 8',
      ...(runner === "prek" ? ["/bin/cat > files"] : []),
      "echo run >> count",
      '/bin/cp "$3" selected',
      "exit " + status,
    ]);
    const run = () =>
      spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: temp, HOME: temp, SKIP: skip },
      });
    const result = run();
    expect(result.status, result.stderr).toBe(status);
    expect(existsSync(path.join(temp, "post"))).toBe(!status);
    expect(parse(readFileSync(path.join(temp, "selected"), "utf8"))).toEqual({
      repos: [{ repo: "local", hooks: [before] }, pin, sibling, { repo: "local", hooks: [after] }],
    });
    pin.hooks = [{ id: "renamed", alias: tool }];
    writeFileSync(configPath, stringify(settings));
    expect(run().stderr).toContain("No hook with id " + tool);
    expect(readFileSync(path.join(temp, "count"), "utf8")).toBe("run\n");
  });

  it.skipIf(process.platform === "win32").each(["pre-commit", "prek"])(
    "detects untracked workflow changes even when %s reports success",
    (runner) => {
      const { temp, workflowDir, configPath, config } = workflowFixture();
      writeFileSync(
        configPath,
        config.replace("- id: zizmor", "- id: zizmor\n        entry: zizmor --offline --fix"),
      );
      writeCommand(temp, "node", ["echo unexpected > post"]);
      writeCommand(temp, runner, [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        'test "$4" = zizmor || exit 9',
        '/bin/cp "$3" selected',
        'echo fixed >> ".github/workflows/$WORKFLOW"',
      ]);
      symlinkSync("../../other", path.join(workflowDir, "link.yml"));
      writeFileSync(path.join(temp, "other"), "original");
      for (const workflow of ["a.yaml", "link.yml"]) {
        const result = spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: { HOME: temp, PATH: temp, SKIP: "actionlint", WORKFLOW: workflow },
        });
        expect(result.status, result.stderr).toBe(1);
        expectContains(
          result.stderr,
          "zizmor changed workflow files",
          "[check-workflows] FAILED (exit 1)",
        );
        expect(readFileSync(path.join(temp, "selected"), "utf8")).toContain("zizmor --offline");
        expect(existsSync(path.join(temp, "post"))).toBe(false);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps customized workflow stores distinct for comma-colliding dependencies",
    () => {
      const { temp, configPath, config } = workflowFixture();
      writeCommand(temp, "node", ["exit 0"]);
      writeCommand(temp, "pre-commit", [
        'if [ "$1" = --version ]; then exit 0; fi',
        'echo "$PRE_COMMIT_HOME" >> homes',
      ]);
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

  it.skipIf(process.platform === "win32" || !zizmorWheel())(
    "does not invoke a hook after a bad timeout or a wheel or executable integrity failure",
    () => {
      const { temp } = workflowFixture();
      const cache = path.join(temp, "openclaw", "check-workflows");
      const platform = zizmorWheel()!;
      const dir = path.join(cache, "1.31.1", platform);
      mkdirSync(dir, { recursive: true });
      writeCommand(temp, "pre-commit", ["echo invoked >> calls"]);
      const check = (expected: string, timeout?: string) => {
        const result = spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: {
            HOME: temp,
            XDG_CACHE_HOME: temp,
            PATH: temp,
            SKIP: "actionlint",
            HTTPS_PROXY: "http://127.0.0.1:1",
            npm_config_fetch_timeout: timeout,
          },
        });
        expect(result.status).toBe(1);
        expectContains(result.stderr, expected, "[check-workflows] FAILED (exit 1)");
        expect(existsSync(path.join(temp, "calls"))).toBe(false);
      };
      check("npm_config_fetch_timeout must be an integer", "1.5");
      writeFileSync(path.join(cache, `zizmor-1.31.1-py3-none-${platform}.whl`), "invalid");
      check("SHA-256 mismatch");
      writeFileSync(path.join(dir, "zizmor"), "invalid");
      check("SHA-256 or ownership mismatch");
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

  it.skipIf(!zizmorWheel()).each([undefined, ...(process.platform === "win32" ? [] : [0, 9])])(
    "ends a stalled wheel request at its deadline and honors the installed hook (exit %s)",
    async (status) => {
      const { temp, config } = workflowFixture();
      if (status !== undefined) {
        writeCommand(temp, "pre-commit", [
          'if [ "$1" = --version ]; then echo "pre-commit 4.7.0"; exit 0; fi',
          'test "$PIP_INDEX_URL" = "https://packages.example.invalid/simple" || exit 92',
          'test -z "$SKIP" || exit 93',
          'echo "$1 $2 $4 $5 $6" >> calls',
          '/bin/cat "$3" > selected.json',
          "exit " + status,
        ]);
        writeCommand(temp, "node", ["echo post >> calls"]);
      }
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
                PIP_INDEX_URL: "https://packages.example.invalid/simple",
              },
            },
            (error, _stdout, stderr) => resolve({ code: error?.code, stderr }),
          );
        });
        expect(tunnel).toBeDefined();
        if (status === undefined) {
          expect(outcome.code, outcome.stderr).toBe(1);
          expect(outcome.stderr).toContain("[check-workflows] FAILED (exit 1)");
        } else {
          expect(outcome.code, outcome.stderr).toBe(status === 0 ? undefined : status);
          const calls = readFileSync(path.join(temp, "calls"), "utf8").trimEnd().split("\n");
          expect(calls).toEqual([
            "run --config zizmor --files .github/workflows/a.yaml",
            ...(status === 0 ? ["post", "post", "post"] : []),
          ]);
          const settings = parse(config) as { repos: { repo: string }[] };
          expect(JSON.parse(readFileSync(path.join(temp, "selected.json"), "utf8"))).toEqual({
            repos: settings.repos.filter((item) => item.repo.includes("zizmor-pre-commit")),
          });
          expectContains(outcome.stderr, "Trying the pinned hook");
        }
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

  it.skipIf(process.platform === "win32").each(["fresh", "warm", "temporary", "mismatch"] as const)(
    "preserves a verified private Go build on cache denial (%s)",
    (kind) => {
      const home = tempDirs.make("check-workflows-denied-");
      const cache = path.join(home, "cache");
      const bin = path.join(
        cache,
        "openclaw",
        "check-workflows",
        "go",
        process.platform,
        process.arch,
        "actionlint",
        "fixture",
        "bin",
      );
      mkdirSync(bin, { recursive: true, mode: 0o700 });
      if (kind === "warm") {
        writeCommand(bin, "actionlint", ["exit 12"]);
      }
      writeCommand(home, "go", [
        'test "$1" != version || exit 0',
        '/bin/cp "$PATH/go" "$GOBIN/actionlint"',
      ]);
      vi.stubEnv("PATH", home);
      vi.stubEnv("TMPDIR", home);
      vi.stubEnv("XDG_CACHE_HOME", cache);
      const lint = vi.fn((file: string) => {
        expect(statSync(file).mode & 0o777).toBe(0o700);
        return 17;
      });
      const seen: string[] = [];
      const validate = (file: string) => {
        seen.push(file);
        if (file.startsWith(realpathSync(cache) + path.sep)) {
          return kind === "mismatch" ? false : ("denied" as const);
        }
        return kind === "temporary" ? ("denied" as const) : true;
      };
      try {
        const check = () => goActionlint("fixture", validate, lint);
        if (kind === "mismatch") {
          expect(check).toThrow("Expected actionlint fixture");
        } else {
          expect(check()).toBe(kind === "temporary" ? undefined : 17);
        }
        expect(seen).toHaveLength(kind === "temporary" ? 1 : 2);
        const executable = seen[kind === "warm" ? 1 : 0]!;
        expect(lint).toHaveBeenCalledTimes(kind === "fresh" || kind === "warm" ? 1 : 0);
        if (lint.mock.calls.length) {
          expect(lint).toHaveBeenCalledWith(executable);
        }
        expect(existsSync(path.dirname(executable))).toBe(false);
        expect(readdirSync(bin)).toEqual(kind === "warm" ? ["actionlint"] : []);
      } finally {
        vi.unstubAllEnvs();
      }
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
    ])(
    "uses the same zizmor boundary on PATH and in a deep installation ($extra extra byte, completed hook $hook, limited host $smallHost)",
    ({ extra, hook, status, smallHost }) => {
      const { temp, workflowDir, config } = workflowFixture();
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
        repos: {
          repo: string;
          rev: string;
          hooks: { id: string; args?: string[] }[];
        }[];
      };
      const repo = settings.repos.find((row) => row.hooks.some((entry) => entry.id === "zizmor"))!;
      const zizmor = repo.hooks.find((entry) => entry.id === "zizmor")!;
      const args = zizmor.args!;
      if (multiple) {
        mkdirSync(generic, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(generic, "..", ".install_state_v2"), "");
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
    { tool: "actionlint", language: "system", extras: false },
    { tool: "actionlint", language: "1.27.4", extras: true },
    { tool: "zizmor", language: "python3.14", extras: true },
    { tool: "zizmor", language: "python3", extras: false },
  ])(
    "uses the protected pre-commit store for configured $tool ($language, extras=$extras)",
    ({ tool, language, extras }) => {
      const { temp, configPath, config } = workflowFixture();
      const settings = parse(config) as {
        repos: { repo: string; rev: string; hooks: { id: string }[] }[];
      };
      const repo = settings.repos.find((item) => item.hooks.some((hook) => hook.id === tool))!;
      const hook = repo.hooks.find((item) => item.id === tool)!;
      const go = tool === "actionlint";
      const caller = path.join(temp, "caller");
      const home = path.join(temp, "hooks");
      const base = path.join(home, "repo-base");
      const checkout = extras ? path.join(home, "repo-extra") : base;
      const dir = path.join(checkout, (go ? "golangenv-" : "py_env-") + language);
      const bin = path.join(dir, "bin");
      for (const folder of [caller, bin, path.join(base, ".git"), path.join(checkout, ".git")]) {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
      }
      if (go && language !== "system") {
        mkdirSync(path.join(dir, ".go/bin"), { recursive: true, mode: 0o700 });
      }
      for (const folder of [base, checkout]) {
        writeFileSync(path.join(folder, ".git/HEAD"), repo.rev + "\n");
      }
      const manifest = path.join(base, ".pre-commit-hooks.yaml");
      writeFileSync(manifest, stringify([{ id: tool }]));
      const state = path.join(dir, ".install_state_v1");
      writeFileSync(path.join(dir, ".install_state_v2"), "");
      const dependencies = extras ? ["first", "second"] : [];
      if (extras) {
        writeFileSync(state, JSON.stringify({ additional_dependencies: dependencies }));
      }
      const db = new DatabaseSync(path.join(home, "db.db"));
      try {
        db.exec("CREATE TABLE repos (repo TEXT,ref TEXT,path TEXT)");
        const add = db.prepare("INSERT INTO repos VALUES (?, ?, ?)");
        add.run(repo.repo, repo.rev, base);
        if (extras) {
          add.run(repo.repo + ":first,second", repo.rev, checkout);
        }
      } finally {
        db.close();
      }
      writeCommand(bin, tool, ["echo unexpected > native", "exit 41"]);
      writeCommand(caller, "git", [
        'if [ "$5" = --literal-pathspecs ]; then',
        '  test "$6 $7 $8 $9 ${10}" = "ls-files --cached --with-tree=HEAD -z --" || exit 2',
        '  if [ -f "$4/${11}/tracked" ]; then echo tracked; fi',
        "  exit 0",
        "fi",
        '/bin/cat "$4/.git/HEAD"',
      ]);
      writeCommand(caller, "node", ["exit 0"]);
      writeCommand(caller, "prek", [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        "exit 17",
      ]);
      writeCommand(caller, "pre-commit", [
        'if [ "$1" = --version ]; then echo "pre-commit 4.7.0"; exit 0; fi',
        'test -f "$3" || exit 8',
        'test "$4" = ' + tool + " || exit 0",
        'if [ "$PRE_COMMIT_HOME" = "$WARM_HOME" ]; then echo "warmed $PRE_COMMIT_HOME" > runner; else echo "private $PRE_COMMIT_HOME" > runner; fi',
      ]);
      const selector = path.join(temp, "runner");
      let localHook: Record<string, unknown> | undefined;
      let secondLocal: Record<string, unknown> | undefined;
      let defaultStages: string[] | undefined;
      let pythonDefault: string | undefined;
      let nodeDefault: string | undefined;
      let runnerHome = temp;
      let runnerPath = caller;
      const run = (
        deps = dependencies,
        version = language,
        extra?: Record<string, unknown>,
        cache?: string,
        skip = `${go ? "zizmor" : "actionlint"}, skipped-alias `,
        extraFirst = false,
      ) => {
        repo.hooks = extra ? [hook, { id: tool, ...extra }] : [hook];
        if (extraFirst) {
          repo.hooks.reverse();
        }
        const rootVersion = go
          ? { golang: "system" }
          : { python: version === "default" ? "default" : "python3" };
        Object.assign(hook, {
          entry: go ? "actionlint -verbose" : "zizmor --offline",
          language_version: version === "python3" ? "default" : version,
          additional_dependencies: deps,
        });
        writeFileSync(
          configPath,
          stringify({
            ...settings,
            repos: localHook
              ? [
                  ...settings.repos,
                  { repo: "local", hooks: secondLocal ? [localHook, secondLocal] : [localHook] },
                ]
              : settings.repos,
            default_stages: defaultStages,
            default_language_version: {
              ...rootVersion,
              ...(pythonDefault && { python: pythonDefault }),
              node: nodeDefault,
            },
          }),
        );
        writeFileSync(selector, "");
        const result = spawnSync(testNodeExecPath, [scriptPath], {
          cwd: temp,
          encoding: "utf8",
          env: {
            HOME: runnerHome,
            PRE_COMMIT_HOME: home,
            WARM_HOME: realpathSync(home),
            XDG_CACHE_HOME: cache,
            PATH: runnerPath,
            SKIP: skip,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(existsSync(path.join(temp, "native"))).toBe(false);
        return readFileSync(selector, "utf8").trimEnd();
      };
      expect(run()).toBe("warmed " + realpathSync(home));
      expect(run(dependencies, language, undefined, selector)).toBe("warmed " + realpathSync(home));
      if (go && !extras) {
        const companion = {
          repo: "https://example.com/companion",
          rev: "a".repeat(40),
          hooks: [{ id: "lint-other" }],
        };
        const root = path.join(home, "repo-companion");
        const installation = path.join(home, "repo-companion-deps");
        const environment = path.join(installation, "py_env-python3.14");
        const tools = path.join(environment, "bin");
        for (const location of [root, installation]) {
          mkdirSync(path.join(location, ".git"), { recursive: true, mode: 0o700 });
          writeFileSync(path.join(location, ".git/HEAD"), companion.rev + "\n");
        }
        mkdirSync(tools, { recursive: true, mode: 0o700 });
        const script = path.join(tools, "lint-other");
        writeCommand(tools, "lint-other", ["exit 17"]);
        const companionState = path.join(environment, ".install_state_v1");
        const extraDeps = ["one", "two"];
        writeFileSync(companionState, JSON.stringify({ additional_dependencies: extraDeps }));
        const definition = path.join(root, ".pre-commit-hooks.yaml");
        writeFileSync(
          definition,
          stringify([
            {
              id: "lint-other",
              alias: tool,
              language: "python",
              entry: "lint-other",
              additional_dependencies: extraDeps,
            },
          ]),
        );
        settings.repos.push(companion);
        const index = new DatabaseSync(path.join(home, "db.db"));
        const warmed = "warmed " + realpathSync(home);
        try {
          const add = index.prepare("INSERT INTO repos VALUES (?, ?, ?)");
          add.run(companion.repo, companion.rev, root);
          expect(run()).toMatch(/^private /u);
          add.run(companion.repo + ":one,two", companion.rev, installation);
          expect(run()).toBe(warmed);
          chmodSync(script, 0o770);
          expect(run()).toMatch(/^private /u);
          const overrides = (values: Record<string, unknown>) => {
            companion.hooks = [{ id: "lint-other", ...values }];
            return run();
          };
          expect(overrides({ stages: ["manual"] })).toBe(warmed);
          expect(overrides({ alias: "elsewhere" })).toBe(warmed);
          expect(overrides({})).toMatch(/^private /u);
          expect(run(dependencies, language, undefined, undefined, "zizmor,lint-other")).toBe(
            warmed,
          );
          chmodSync(script, 0o700);
          const nodeHook = { language: "node", language_version: "system" };
          const node = installNodeCompanion(installation, extraDeps);
          const inactive = installNodeCompanion(installation, extraDeps, "22.14.0");
          rmSync(inactive.script);
          expect(overrides(nodeHook)).toBe(warmed);
          writeFileSync(path.join(installation, "docker-compose.yml"), "services: {}");
          const broken = path.join(tools, "python");
          symlinkSync("gone", broken);
          expect(overrides(nodeHook)).toBe(warmed);
          companion.hooks.push({ id: "lint-other" });
          expect(run()).toMatch(/^private /u);
          const companionScript = path.join(installation, "companion");
          writeCommand(installation, "companion", ["exit 19"]);
          for (const scriptLanguage of ["script", "unsupported_script"]) {
            const relativeScript = { language: scriptLanguage, entry: '"./companion" --check' };
            expect(overrides(relativeScript)).toBe(warmed);
            for (const pair of [
              [{ id: "lint-other", ...relativeScript }, { id: "lint-other" }],
              [{ id: "lint-other" }, { id: "lint-other", ...relativeScript }],
            ]) {
              companion.hooks = pair;
              expect(run()).toMatch(/^private /u);
            }
            expect(
              overrides({ ...relativeScript, entry: "py_env-python3.14/bin/lint-other" }),
            ).toMatch(/^private /u);
            expect(
              overrides({ ...relativeScript, entry: "'py_env-'python3.14/bin/lint-other" }),
            ).toMatch(/^private /u);
            chmodSync(companionScript, 0o770);
            expect(overrides(relativeScript)).toMatch(/^private /u);
            chmodSync(companionScript, 0o700);
          }
          const tracked = path.join(environment, "tracked");
          writeFileSync(tracked, "");
          expect(overrides({ language: "script", entry: "companion" })).toMatch(/^private /u);
          expect(overrides(nodeHook)).toMatch(/^private /u);
          rmSync(tracked);
          rmSync(companionState);
          expect(overrides(nodeHook)).toMatch(/^private /u);
          writeFileSync(
            companionState,
            JSON.stringify({ additional_dependencies: extraDeps.toReversed() }),
          );
          expect(overrides(nodeHook)).toMatch(/^private /u);
          writeFileSync(companionState, JSON.stringify({ additional_dependencies: extraDeps }));
          expect(overrides(nodeHook)).toBe(warmed);
          rmSync(broken);
          const goHook = { language: "golang" };
          const otherGo = path.join(installation, "golangenv-default");
          mkdirSync(otherGo, { mode: 0o700 });
          symlinkSync("gone", path.join(otherGo, "unrelated"));
          expect(overrides(goHook)).toMatch(/^private /u);
          writeFileSync(
            path.join(otherGo, ".install_state_v1"),
            JSON.stringify({ additional_dependencies: extraDeps }),
          );
          expect(overrides(goHook)).toBe(warmed);
          rmSync(otherGo, { recursive: true });
          const pinned = { language: "node", language_version: "22.14.0" };
          expect(overrides(pinned)).toMatch(/^private /u);
          nodeDefault = "system";
          expect(overrides({ language: "node" })).toBe(warmed);
          expect(overrides(pinned)).toMatch(/^private /u);
          nodeDefault = undefined;
          const prior = readFileSync(definition);
          writeFileSync(
            definition,
            stringify([
              { id: "lint-other", alias: tool, ...nodeHook, additional_dependencies: extraDeps },
            ]),
          );
          expect(overrides({})).toBe(warmed);
          expect(overrides(pinned)).toMatch(/^private /u);
          writeFileSync(definition, prior);
          rmSync(inactive.command);
          writeFileSync(path.join(inactive.root, ".install_state_v1"), "{");
          expect(overrides(nodeHook)).toBe(warmed);
          expect(overrides(pinned)).toMatch(/^private /u);
          rmSync(inactive.root, { recursive: true });
          mkdirSync(inactive.bin, { recursive: true, mode: 0o700 });
          symlinkSync(readlinkSync(node.command), inactive.command);
          expect(overrides(nodeHook)).toBe(warmed);
          symlinkSync("../lib/node_modules/other", path.join(inactive.bin, "other"));
          expect(overrides(nodeHook)).toMatch(/^private /u);
          rmSync(inactive.root, { recursive: true });
          chmodSync(node.script, 0o770);
          expect(overrides(nodeHook)).toMatch(/^private /u);
          chmodSync(node.script, 0o700);
          rmSync(node.command);
          for (const target of [
            node.script,
            "nodejs",
            "../lib/node_modules/absent",
            path.relative(node.bin, script),
            "../lib/../lib/node_modules/companion/cli.js",
          ]) {
            symlinkSync(target, node.command);
            expect(overrides(nodeHook)).toMatch(/^private /u);
            rmSync(node.command);
          }
          symlinkSync("bin/node", path.join(node.root, "unexpected"));
          expect(overrides(nodeHook)).toMatch(/^private /u);
          rmSync(node.root, { recursive: true });
          const stale = path.join(installation, "py_env-python3.13", "bin");
          mkdirSync(stale, { recursive: true, mode: 0o700 });
          symlinkSync(path.join(caller, "removed"), path.join(stale, "python"));
          expect(overrides({ language_version: "python3.14" })).toBe(warmed);
          expect(overrides({ language_version: "python3.13" })).toMatch(/^private /u);
          const inactiveAlias = path.join(stale, "python3");
          symlinkSync("python3.13", inactiveAlias);
          expect(overrides({ language_version: "python3.14" })).toBe(warmed);
          rmSync(inactiveAlias);
          symlinkSync("missing-tool", inactiveAlias);
          expect(overrides({ language_version: "python3.14" })).toMatch(/^private /u);
          rmSync(inactiveAlias);
          const unknownBin = path.join(stale, "other");
          symlinkSync("gone", unknownBin);
          expect(overrides({ language_version: "python3.14" })).toMatch(/^private /u);
          rmSync(unknownBin);
          const unrelated = path.join(stale, "..", "unexpected");
          symlinkSync("gone", unrelated);
          expect(overrides({ language_version: "python3.14" })).toMatch(/^private /u);
          rmSync(unrelated);
          writeFileSync(unrelated, "");
          chmodSync(unrelated, 0o770);
          expect(overrides({ language_version: "python3.14" })).toMatch(/^private /u);
          rmSync(unrelated);
          pythonDefault = "python3.14";
          expect(overrides({})).toBe(warmed);
          pythonDefault = undefined;
          const [inherited] = parse(readFileSync(definition, "utf8")) as Record<string, unknown>[];
          writeFileSync(definition, stringify([{ ...inherited, language_version: "python3.14" }]));
          expect(overrides({})).toBe(warmed);
          expect(overrides({ language_version: "python3.13" })).toMatch(/^private /u);
          chmodSync(script, 0o770);
          expect(overrides({})).toMatch(/^private /u);
          chmodSync(script, 0o700);
          expect(overrides({ additional_dependencies: [] })).toBe(warmed);
          expect(overrides({ additional_dependencies: ["two", "one"] })).toMatch(/^private /u);
          writeFileSync(
            companionState,
            JSON.stringify({ additional_dependencies: ["two", "one"] }),
          );
          expect(overrides({})).toMatch(/^private /u);
          expect(overrides({ stages: ["manual"] })).toBe(warmed);
          const valid = readFileSync(definition);
          for (const invalid of ["[", "- id: *missing", "- id: other"]) {
            writeFileSync(definition, invalid);
            expect(run()).toMatch(/^private /u);
          }
          writeFileSync(definition, valid);
          chmodSync(definition, 0o664);
          expect(run()).toMatch(/^private /u);
        } finally {
          index.close();
          settings.repos.pop();
        }
      }
      if (!extras) {
        const local = {
          id: "local-check",
          name: "local check",
          alias: tool,
          language: "python",
          entry: "run",
        };
        const retained = "warmed " + realpathSync(home);
        const select = (overrides: Record<string, unknown>) => {
          localHook = { ...local, ...overrides };
          return run();
        };
        expect(select({ stages: ["pre-push"] })).toBe(retained);
        expect(select({ id: "skipped-alias" })).toBe(retained);
        expect(
          run(dependencies, language, undefined, undefined, go ? "zizmor" : "actionlint"),
        ).toBe(retained);
        expect(select({ language: "script" })).toBe(retained);
        expect(select({ language: "unsupported_script" })).toBe(retained);
        expect(select({ stages: ["commit"] })).toBe(retained);
        expect(select({ files: "^never$" })).toBe(retained);
        const store = new DatabaseSync(path.join(home, "db.db"));
        try {
          const prefix = path.join(realpathSync(home), "repo-local");
          const env = path.join(prefix, "py_env-python3.14");
          mkdirSync(env, { recursive: true, mode: 0o700 });
          const add = store.prepare("INSERT INTO repos VALUES (?, ?, ?)");
          add.run("local", "1", prefix);
          writeFileSync(path.join(env, ".install_state_v2"), "");
          const version = { language_version: "python3.14" };
          expect(select(version)).toBe(retained);
          const node = installNodeCompanion(prefix, []);
          expect(select(version)).toBe(retained);
          const fallback = installNodeCompanion(prefix, [], "default");
          rmSync(fallback.script);
          expect(select({ language: "node", language_version: "system" })).toBe(retained);
          expect(select({ language: "node" })).toMatch(/^private /u);
          writeCommand(caller, "npm", ["exit 1"]);
          expect(select({ language: "node" })).toMatch(/^private /u);
          runnerHome = temp + "/.";
          expect(select({ language: "node" })).toBe(retained);
          runnerHome = temp + "//";
          expect(select({ language: "node" })).toMatch(/^private /u);
          runnerHome = caller;
          runnerPath = home + "/../caller";
          expect(select({ language: "node" })).toBe(retained);
          runnerPath = caller;
          runnerHome = path.join(temp, "runner-home");
          mkdirSync(runnerHome, { mode: 0o700 });
          expect(select({ language: "node", language_version: "default" })).toBe(retained);
          runnerPath = caller + path.delimiter + ".";
          expect(select({ language: "node" })).toBe(retained);
          runnerPath = path.delimiter + caller;
          expect(select({ language: "node" })).toBe(retained);
          runnerHome = temp;
          runnerPath = "caller" + path.delimiter + caller;
          expect(select({ language: "node" })).toBe(retained);
          runnerPath = caller + path.delimiter + "caller";
          expect(select({ language: "node" })).toMatch(/^private /u);
          runnerHome = path.join(temp, "runner-home");
          const shims = path.join(caller, "shims");
          mkdirSync(shims, { mode: 0o700 });
          writeCommand(shims, "npm", ["exit 1"]);
          runnerPath = shims + path.delimiter + caller;
          expect(select({ language: "node" })).toMatch(/^private /u);
          runnerPath = caller;
          rmSync(path.join(caller, "npm"));
          expect(select({ language: "node" })).toMatch(/^private /u);
          runnerHome = temp;
          rmSync(fallback.root, { recursive: true });
          if (!go) {
            runnerHome = path.join(temp, "runner-home");
            const goDefault = path.join(prefix, "golangenv-default");
            mkdirSync(goDefault, { mode: 0o700 });
            symlinkSync("missing", path.join(goDefault, "go"));
            expect(select({ language: "golang" })).toMatch(/^private /u);
            writeCommand(caller, "go", ["exit 1"]);
            const goSystem = path.join(prefix, "golangenv-system");
            mkdirSync(goSystem, { mode: 0o700 });
            writeFileSync(path.join(goSystem, ".install_state_v2"), "");
            expect(select({ language: "golang" })).toBe(retained);
            writeCommand(shims, "go", ["exit 0"]);
            runnerPath = shims + path.delimiter + caller;
            expect(select({ language: "golang" })).toMatch(/^private /u);
            expect(select({ language: "golang", language_version: "system" })).toBe(retained);
            runnerPath = caller;
            runnerHome = temp;
            expect(select({ language: "golang" })).toMatch(/^private /u);
            rmSync(goDefault, { recursive: true });
            rmSync(goSystem, { recursive: true });
            rmSync(path.join(caller, "go"));
          }
          const useNode = { language: "node", language_version: "system" };
          const obsolete = path.join(env, "bin");
          mkdirSync(obsolete, { mode: 0o700 });
          symlinkSync(path.join(caller, "missing"), path.join(obsolete, "python"));
          expect(select(useNode)).toBe(retained);
          secondLocal = { ...local, id: "second", ...version };
          expect(select(useNode)).toMatch(/^private /u);
          rmSync(path.join(obsolete, "python"));
          expect(select(useNode)).toBe(retained);
          secondLocal = undefined;
          const stale = path.join(prefix, "rustenv-default");
          mkdirSync(stale, { mode: 0o700 });
          symlinkSync("missing", path.join(stale, "tool"));
          expect(select(useNode)).toBe(retained);
          expect(select({ language: "rust" })).toMatch(/^private /u);
          if (!go) {
            writeCommand(caller, "cargo", ["exit 1"]);
            expect(select({ language: "rust" })).toMatch(/^private /u);
            writeCommand(caller, "cargo", ['test "$PWD" = / && test "$*" = --version']);
            expect(select({ language: "rust" })).toBe(retained);
            const ruby = path.join(prefix, "rbenv-default");
            mkdirSync(ruby, { mode: 0o700 });
            symlinkSync("missing", path.join(ruby, "ruby"));
            runnerHome = path.join(temp, "runner-home");
            writeCommand(caller, "ruby", ["exit 1"]);
            expect(select({ language: "ruby" })).toMatch(/^private /u);
            writeCommand(caller, "gem", ["exit 1"]);
            expect(select({ language: "ruby" })).toBe(retained);
            runnerHome = temp;
            rmSync(ruby, { recursive: true });
            const other = path.join(prefix, "swift_env-system");
            mkdirSync(other, { mode: 0o700 });
            symlinkSync("missing", path.join(other, "swift"));
            expect(select({ language: "swift" })).toBe(retained);
            expect(select({ language: "swift", language_version: "system" })).toMatch(/^private /u);
            rmSync(other, { recursive: true });
          }
          rmSync(stale, { recursive: true });
          symlinkSync(env, stale, "dir");
          expect(select(useNode)).toMatch(/^private /u);
          rmSync(stale);
          for (const name of ["renv", "py_env-", "node_env-", "unrecognized-old"]) {
            const ordinary = path.join(prefix, name);
            mkdirSync(ordinary, { mode: 0o700 });
            symlinkSync("missing", path.join(ordinary, "ordinary"));
            expect(select(useNode)).toMatch(/^private /u);
            rmSync(ordinary, { recursive: true });
          }
          rmSync(node.root, { recursive: true });
          chmodSync(env, 0o770);
          expect(select(version)).toMatch(/^private /u);
          expect(select({ ...version, files: "^never$" })).toMatch(/^private /u);
          expect(select({ ...version, stages: ["pre-push"] })).toBe(retained);
          expect(select({ ...version, id: "skipped-alias" })).toBe(retained);
          const extra = path.join(realpathSync(home), "repo-local-deps");
          const deps = ["one", "two"];
          mkdirSync(path.join(extra, "py_env-python3.14"), { recursive: true, mode: 0o700 });
          const marker = path.join(extra, "py_env-python3.14", ".install_state_v1");
          add.run("local:one,two", "1", extra);
          add.run("local:two,one", "1", realpathSync(caller));
          writeFileSync(marker, JSON.stringify({ additional_dependencies: deps }));
          expect(select({ ...version, additional_dependencies: deps })).toBe(retained);
          expect(select({ ...version, additional_dependencies: deps.toReversed() })).toMatch(
            /^private /u,
          );
          writeFileSync(marker, JSON.stringify({ additional_dependencies: [] }));
          expect(select({ ...version, additional_dependencies: deps })).toMatch(/^private /u);
        } finally {
          store.close();
        }
        Object.assign(hook, { stages: ["pre-commit"] });
        for (const stages of [[], ["manual"]]) {
          defaultStages = stages;
          expect(select({ stages: [] })).toBe(retained);
        }
        defaultStages = undefined;
        Reflect.deleteProperty(hook, "stages");
        localHook = undefined;
      }
      if (extras) {
        const ssh = repo.repo.replace("https://github.com/", "git@github.com:");
        const other = { ...repo, repo: ssh + ".git", hooks: [hook] };
        settings.repos.push(other);
        const store = new DatabaseSync(path.join(home, "db.db"));
        try {
          const add = store.prepare("INSERT INTO repos VALUES (?, ?, ?)");
          expect(run()).toMatch(/^private /u);
          add.run(other.repo + ":first,second", other.rev, checkout);
          expect(run()).toMatch(/^private /u);
          add.run(other.repo, other.rev, base);
          expect(run()).toBe("warmed " + realpathSync(home));
          store.prepare("DELETE FROM repos WHERE repo = ?").run(other.repo + ":first,second");
          expect(run()).toMatch(/^private /u);
        } finally {
          store.close();
          settings.repos.pop();
        }
      }
      if (!go && extras) {
        const obsolete = path.join(checkout, "py_env-python3.10", "bin");
        mkdirSync(obsolete, { recursive: true, mode: 0o700 });
        symlinkSync(path.join(caller, "removed"), path.join(obsolete, "python"));
        const entry = path.join(caller, "pre-commit");
        const saved = readFileSync(entry, "utf8");
        const python = path.join(caller, language);
        writeCommand(caller, language, ["shift 2", saved]);
        symlinkSync(python, path.join(caller, "python3"));
        writeCommand(caller, "python3.10", ["exit 91"]);
        expect(run(dependencies, "default")).toMatch(/^private /u);
        rmSync(entry);
        expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
        const threaded = python + "t";
        renameSync(python, threaded);
        symlinkSync(threaded, python);
        expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
        chmodSync(dir, 0o770);
        expect(run(dependencies, "default")).toMatch(/^private /u);
        chmodSync(dir, 0o700);
        const build = path.join(checkout, "pyproject.toml");
        writeFileSync(build, "");
        chmodSync(build, 0o770);
        expect(run(dependencies, "default")).toMatch(/^private /u);
        chmodSync(build, 0o600);
        const hidden = path.join(temp, "hidden");
        mkdirSync(hidden);
        rmSync(python);
        writeCommand(hidden, language, ["shift", saved]);
        rmSync(path.join(caller, "python3"));
        writeCommand(caller, language + "t", ["shift", saved]);
        writeFileSync(entry, "#!" + threaded + "\n" + saved, { mode: 0o755 });
        renameSync(dir, dir + "t");
        expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
        renameSync(dir + "t", dir);
        rmSync(threaded);
        writeCommand(caller, language, ["shift", saved]);
        const spaced = path.join(temp, "pip environment");
        const long = path.join(temp, "a".repeat(128), "b".repeat(128));
        const literal = path.join(long, "archive,équipe");
        const launcher = (interpreter: string) =>
          writeCommand(caller, "pre-commit", [`'''exec' ${interpreter} "$0" "$@"`, "' '''"]);
        for (const folder of [spaced, long, literal]) {
          mkdirSync(folder, { recursive: true });
          writeCommand(folder, language, ["shift", saved]);
          symlinkSync(language, path.join(folder, "python"));
          const executable = path.join(folder, "python");
          launcher(folder === spaced ? `"${executable}"` : executable);
          expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
        }
        const copies = path.join(temp, "copied environment");
        mkdirSync(copies);
        for (const name of ["python", "python3"]) {
          const copy = path.join(copies, name);
          launcher(`"${copy}"`);
          const probe = path.join(temp, "probe-version");
          const copied = (reply: string) =>
            writeCommand(copies, name, [
              'if [ "$*" = "-I -S --version" ]; then',
              "  echo probe >> probe-version",
              "  " + reply,
              "  exit 0",
              "fi",
              "shift",
              saved,
            ]);
          copied("echo Python 3.14.4");
          expect(run()).toBe("warmed " + realpathSync(home));
          expect(existsSync(probe)).toBe(false);
          expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
          expect(readFileSync(probe, "utf8")).toBe("probe\n");
          chmodSync(dir, 0o770);
          expect(run(dependencies, "default")).toMatch(/^private /u);
          chmodSync(dir, 0o700);
          copied("exit 1");
          expect(run(dependencies, "default")).toMatch(/^private /u);
          rmSync(probe);
        }
        const pypy = path.join(temp, "pypy");
        const runtimeBin = path.join(pypy, "bin");
        const hostLib = path.join(pypy, "lib");
        const active = path.join(checkout, "py_env-pypy3.11");
        renameSync(dir, active);
        const launchers = path.join(active, "bin");
        const lib = path.join(active, "lib");
        for (const location of [runtimeBin, hostLib, lib]) {
          mkdirSync(location, { recursive: true, mode: 0o700 });
        }
        const runtime = path.join(runtimeBin, "pypy3.11");
        writeCommand(runtimeBin, "pypy3.11", ["shift", saved]);
        symlinkSync(runtime, path.join(caller, "pypy3.11"));
        symlinkSync(runtime, path.join(launchers, "pypy"));
        for (const alias of ["python", "python3.11", "pypy3"]) {
          symlinkSync("pypy", path.join(launchers, alias));
        }
        for (const target of ["bin/libpypy3.11-c.so", "lib/libz.so.1"]) {
          writeFileSync(path.join(pypy, target), "");
          symlinkSync(path.join(pypy, target), path.join(active, target));
        }
        const tk = path.join(hostLib, "tk8.6");
        mkdirSync(tk);
        symlinkSync(tk, path.join(lib, "tk8.6"));
        const choose = () => run(dependencies, "default");
        const ready = "warmed " + realpathSync(home);
        writeFileSync(entry, "#!/usr/bin/env pypy3.11\n" + saved);
        expect(choose()).toBe(ready);
        writeFileSync(entry, "#!" + path.join(launchers, "python") + "\n" + saved);
        expect(choose()).toBe(ready);
        const child = path.join(tk, "init.tcl");
        writeFileSync(child, "", { mode: 0o600 });
        chmodSync(child, 0o660);
        expect(choose()).toMatch(/^private /u);
        chmodSync(child, 0o600);
        const wrong = path.join(active, "lib/libz.so.1");
        rmSync(wrong);
        const foreign = path.join(temp, "libz.so.1");
        writeFileSync(foreign, "");
        symlinkSync(foreign, wrong);
        expect(choose()).toMatch(/^private /u);
        rmSync(wrong);
        rmSync(path.join(caller, "pypy3.11"));
        symlinkSync(runtime, path.join(caller, "pypy3"));
        renameSync(active, path.join(checkout, "py_env-pypy3"));
        writeFileSync(entry, "#!/usr/bin/env pypy3\n" + saved);
        expect(choose()).toBe(ready);
        rmSync(path.join(caller, "pypy3"));
        renameSync(path.join(checkout, "py_env-pypy3"), dir);
        const pattern = path.join(long, "glob?");
        symlinkSync(literal, pattern);
        launcher(path.join(pattern, "python"));
        expect(run(dependencies, "default")).toMatch(/^private /u);
        launcher(`"${spaced}/python" "$HOME"`);
        writeCommand(spaced, language, ["shift 2", saved]);
        expect(run(dependencies, "default")).toMatch(/^private /u);
        writeFileSync(entry, "#!/usr/bin/env " + language + "\n" + saved);
        expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
        rmSync(python);
        symlinkSync(language, path.join(hidden, "python"));
        writeFileSync(entry, "#!" + path.join(hidden, "python") + "\n" + saved, { mode: 0o755 });
        const defaultEnv = path.join(checkout, "py_env-default");
        renameSync(dir, defaultEnv);
        expect(run(dependencies, "default")).toBe("warmed " + realpathSync(home));
        expect(run()).toBe("warmed " + realpathSync(home));
        chmodSync(defaultEnv, 0o770);
        expect(run(dependencies, "default")).toMatch(/^private /u);
        chmodSync(defaultEnv, 0o700);
        renameSync(defaultEnv, dir);
        writeFileSync(entry, saved);
      }
      if (!go && !extras) {
        const obsolete = path.join(checkout, "py_env-python3.10", "bin");
        mkdirSync(obsolete, { recursive: true, mode: 0o700 });
        symlinkSync(path.join(caller, "removed"), path.join(obsolete, "python"));
        const python = path.join(caller, "python3");
        writeFileSync(python, "", { mode: 0o700 });
        const launcher = path.join(bin, "python");
        const runtime = path.join(realpathSync(temp), "runtime");
        mkdirSync(runtime, { mode: 0o700 });
        const aliasPath = path.join(runtime, "python");
        const interpreter = path.join(runtime, "python3.14");
        writeFileSync(interpreter, "", { mode: 0o700 });
        symlinkSync(aliasPath, launcher);
        symlinkSync("python", path.join(bin, "python3"));
        symlinkSync("python3.14", aliasPath);
        expect(run()).toBe("warmed " + realpathSync(home));
        for (const file of [runtime, interpreter]) {
          chmodSync(file, 0o770);
          expect(run()).toMatch(/^private /u);
          chmodSync(file, 0o700);
        }
        symlinkSync("python3.14", path.join(runtime, "python3"));
        for (const indirect of ["../runtime/python3.14", "python3"]) {
          rmSync(aliasPath);
          symlinkSync(indirect, aliasPath);
          expect(run()).toMatch(/^private /u);
        }
        rmSync(launcher);
        symlinkSync(python, launcher);
        expect(run()).toBe("warmed " + realpathSync(home));
        for (const helper of [
          python,
          path.join(bin, "alternate"),
          path.join(checkout, "pyproject.toml"),
        ]) {
          writeFileSync(helper, "");
          chmodSync(helper, 0o770);
          expect(run()).toMatch(/^private /u);
          chmodSync(helper, 0o700);
        }
        const alias = path.join(temp, "previous-checkout");
        symlinkSync(base, alias);
        const index = new DatabaseSync(path.join(home, "db.db"));
        try {
          const move = index.prepare("UPDATE repos SET path = ? WHERE repo = ?");
          move.run(alias, repo.repo);
          expect(run()).toMatch(/^private /u);
          move.run(base, repo.repo);
        } finally {
          index.close();
        }
        expect(run()).toBe("warmed " + realpathSync(home));
      }
      expect(run(dependencies, "uninstalled")).toBe("warmed " + realpathSync(home));
      const cold = () => run(["not-indexed"], "uninstalled").replace(/^private /u, "");
      const fallback = cold();
      expect(fallback).not.toContain("warmed ");
      expect(cold()).toBe(fallback);
      writeFileSync(path.join(fallback, "db.db"), readFileSync(path.join(home, "db.db")));
      const fresh = cold();
      expect(fresh).not.toBe(fallback);
      expect(existsSync(fresh)).toBe(false);
      expect(existsSync(path.join(fallback, "db.db"))).toBe(true);
      if (!go && extras) {
        const repeat = (extra: Record<string, unknown>) => run(dependencies, language, extra);
        const inactive = { alias: "skipped-alias", additional_dependencies: ["other"] };
        expect(repeat(inactive)).toMatch(/^private /u);
        const other = path.join(home, "repo-other");
        mkdirSync(path.join(other, ".git"), { recursive: true, mode: 0o700 });
        const head = path.join(other, ".git/HEAD");
        writeFileSync(head, repo.rev + "\n");
        const index = new DatabaseSync(path.join(home, "db.db"));
        try {
          index
            .prepare("INSERT INTO repos VALUES (?, ?, ?)")
            .run(repo.repo + ":other", repo.rev, other);
        } finally {
          index.close();
        }
        const warmed = "warmed " + realpathSync(home);
        expect(repeat(inactive)).toBe(warmed);
        expect(repeat({ ...inactive, alias: "other", stages: ["manual"] })).toBe(warmed);
        for (const hookLanguage of [
          "system",
          "unsupported",
          "script",
          "unsupported_script",
          "pygrep",
          "fail",
          "docker_image",
        ]) {
          expect(repeat({ language: hookLanguage }), hookLanguage).toBe(warmed);
        }
        const scripts = path.join(base, "hook scripts");
        mkdirSync(scripts, { mode: 0o700 });
        const script = path.join(scripts, "scanner");
        writeFileSync(script, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
        for (const hookLanguage of ["script", "unsupported_script"]) {
          const command = { language: hookLanguage, entry: '"hook scripts/scanner" --offline' };
          expect(repeat(command)).toBe(warmed);
          for (const target of [script, scripts]) {
            chmodSync(target, 0o770);
            try {
              expect(repeat(command)).toMatch(/^private /u);
              expect(repeat({ ...command, stages: ["manual"] })).toBe(warmed);
              if (target === script && hookLanguage === "script") {
                const byAlias = (skip: string) =>
                  run(
                    dependencies,
                    language,
                    { ...command, alias: "alias" },
                    undefined,
                    "actionlint," + skip,
                  );
                expect(byAlias("\uFEFFalias")).toMatch(/^private /u);
                expect(byAlias("\x1Calias\u0085")).toBe(warmed);
              }
            } finally {
              chmodSync(target, 0o700);
            }
          }
        }
        const filtered = {
          ...inactive,
          alias: "other",
          files: "^never$",
          language_version: language,
        };
        expect(repeat(filtered)).toBe(warmed);
        expect(run(dependencies, language, filtered, undefined, undefined, true)).toBe(warmed);
        const missing = path.join(other, "py_env-" + language);
        writeFileSync(missing, "");
        expect(repeat(filtered)).toMatch(/^private /u);
        rmSync(missing);
        mkdirSync(missing, { mode: 0o700 });
        expect(repeat(filtered)).toBe(warmed);
        const staging = path.join(missing, ".install_state_v1staging");
        writeFileSync(staging, "partial", { mode: 0o600 });
        expect(repeat(filtered)).toBe(warmed);
        chmodSync(staging, 0o770);
        expect(repeat(filtered)).toMatch(/^private /u);
        rmSync(staging);
        symlinkSync(head, staging);
        expect(repeat(filtered)).toMatch(/^private /u);
        rmSync(staging);
        writeFileSync(path.join(missing, ".install_state_v1"), "{}");
        expect(repeat(filtered)).toMatch(/^private /u);
        rmSync(missing, { recursive: true });
        expect(repeat(filtered)).toBe(warmed);
        writeFileSync(head, "0".repeat(40));
        expect(repeat(inactive)).toMatch(/^private /u);
      }
      if (extras) {
        expect(run(["first,second"])).toMatch(/^private /u);
        expect(run(["second", "first"])).toMatch(/^private /u);
        renameSync(state, state + ".saved");
        expect(run()).toMatch(/^private /u);
        renameSync(state + ".saved", state);
      }
      writeFileSync(path.join(base, ".git/HEAD"), "0".repeat(40));
      expect(run()).toMatch(/^private /u);
      writeFileSync(path.join(base, ".git/HEAD"), repo.rev + "\n");
      renameSync(manifest, manifest + ".saved");
      expect(run()).toMatch(/^private /u);
      if (go && !extras) {
        const skipped = run(dependencies, language, undefined, undefined, "actionlint,zizmor");
        const store = skipped.replace(/^private /u, "");
        const pinned = path.join(store, "repo-pinned");
        mkdirSync(path.join(pinned, ".git"), { recursive: true, mode: 0o700 });
        writeFileSync(path.join(pinned, ".git/HEAD"), repo.rev + "\n");
        writeFileSync(path.join(pinned, ".pre-commit-hooks.yaml"), stringify([{ id: tool }]));
        const index = new DatabaseSync(path.join(store, "db.db"));
        try {
          index.exec("CREATE TABLE repos (repo TEXT,ref TEXT,path TEXT)");
          expect(run()).toBe(skipped);
          index.prepare("INSERT INTO repos VALUES (?, ?, ?)").run(repo.repo, repo.rev, pinned);
        } finally {
          index.close();
        }
        expect(run()).toBe(skipped);
        const partial = path.join(pinned, "golangenv-system");
        mkdirSync(partial, { mode: 0o700 });
        expect(run()).toBe(skipped);
        writeFileSync(path.join(partial, ".install_state_v2"), "");
        expect(run()).not.toBe(skipped);
      }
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

  it.skipIf(process.platform === "win32")(
    "uses the runner's Python version before the Windows launcher and never guesses another minor",
    () => {
      const dir = tempDirs.make("hook runner ");
      const env = { PATH: dir, PATHEXT: ".EXE" };
      const resolve = () => windowsPreCommitPython("python3", env);
      writeCommand(dir, "python3", ['test "$*" = "-I -S --version" && echo Python 3.14.4']);
      writeCommand(dir, "python3.13.exe", ["exit 1"]);
      expect(resolve()).toBe("default");
      writeCommand(dir, "py.exe", ["exit 103"]);
      expect(resolve()).toBe("default");
      writeCommand(dir, "py.exe", ["echo ' '"]);
      expect(resolve()).toBe("default");
      writeCommand(dir, "py.exe", [
        'test "$PYTHONIOENCODING" = UTF-8 || exit 1',
        'test "$*" = "-3.14 -c import sys; print(sys.executable)" && echo "C:/Python314/python.exe"',
      ]);
      expect(resolve()).toBe("python3.14");
      writeCommand(dir, "python3.exe", ["exit 1"]);
      expect(resolve()).toBe("python3");
      writeCommand(dir, "python3.14.exe", ["exit 1"]);
      expect(resolve()).toBe("python3.14");
      writeCommand(dir, "python3", [
        "echo 'Python 3.11.17 (build)'",
        "echo '[PyPy 8.0.1 with GCC]'",
      ]);
      writeCommand(dir, "pypy3.exe", ["exit 1"]);
      expect(resolve()).toBe("pypy3");
      writeCommand(dir, "pypy3.11.exe", ["exit 1"]);
      expect(resolve()).toBe("pypy3.11");
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads a UTF-8 template and checks the resolved Python name before py",
    () => {
      const dir = realpathSync(tempDirs.make("équipe "));
      const executable = path.join(dir, "python.exe");
      writeCommand(dir, "pre-commit", [
        'test "$PYTHONUTF8" = 1 || exit 1',
        'command -p mkdir "$4/hooks" || exit 1',
        'echo "INSTALL_PYTHON=$RUNNER" > "$4/hooks/pre-commit"',
      ]);
      const env = { PATH: dir, PATHEXT: ".EXE", PYTHONUTF8: "0", RUNNER: executable };
      writeCommand(dir, "python.exe", ["exit 1"]);
      expect(windowsPreCommitPython("pre-commit", env)).toBeUndefined();
      writeCommand(dir, "python.exe", ["echo Python 3.14.4"]);
      expect(windowsPreCommitPython("pre-commit", env)).toBe("default");
      rmSync(executable);
      writeCommand(dir, "py.exe", ["echo Python 3.14.4"]);
      writeCommand(dir, "python3.14t.exe", ["echo Python 3.14.4"]);
      symlinkSync("python3.14t.exe", executable);
      expect(windowsPreCommitPython("pre-commit", env)).toBe("python3.14t");
      expect(env.PYTHONUTF8).toBe("0");
      const venv = path.join(dir, "venv");
      mkdirSync(venv);
      for (const [file, expected] of [
        ["python3.14t.exe", "python3.14t"],
        ["python.exe", "python3.14"],
      ] as const) {
        writeCommand(venv, file, ['command -p rm "$0" || exit 1', "echo Python 3.14.4"]);
        const runner = path.join(venv, file);
        expect(windowsPreCommitPython("pre-commit", { ...env, RUNNER: runner })).toBe(expected);
        expect(existsSync(runner)).toBe(false);
      }
      writeCommand(dir, "python3.14.exe", ["exit 1"]);
      expect(windowsPreCommitPython("pre-commit", env)).toBe("python3.14");
    },
  );

  it("checks the lowercase executable suffixes Go searches on Windows", () => {
    expect(windowsGoCommandSuffixes()).toEqual(new Set(["", ".exe", ".com", ".bat", ".cmd"]));
    expect(windowsGoCommandSuffixes("CMD;.EXE;;.Cmd;.ExTra")).toEqual(
      new Set(["", ".exe", ".cmd", ".extra"]),
    );
    expect(windowsGoCommandSuffixes(".cmd;dir\\file")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "accepts only direct local virtualenv windowed launcher links",
    () => {
      const dir = path.join(realpathSync(tempDirs.make("windows-venv-")), "Scripts");
      mkdirSync(dir);
      const launcher = path.join(dir, "pythonw.exe");
      const alias = path.join(dir, "pythonw3.exe");
      writeFileSync(launcher, "");
      for (const target of ["pythonw.exe", "../pythonw.exe", launcher, "other.exe"]) {
        symlinkSync(target, alias);
        expect(isWindowsVenvLauncherLink(alias)).toBe(target === "pythonw.exe");
        rmSync(alias);
      }
      symlinkSync("pythonw.exe", alias);
      rmSync(launcher);
      expect(isWindowsVenvLauncherLink(alias)).toBe(false);
      writeFileSync(path.join(dir, "other.exe"), "");
      symlinkSync("other.exe", launcher);
      expect(isWindowsVenvLauncherLink(alias)).toBe(false);
    },
  );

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
    const ownerAccess = { ...grant, sid: "S-1-3-4", mask: 0x1f01ff };
    const pythonStore = { ...acl, aces: [ownerAccess] };
    for (const ancestor of [false, true]) {
      expect(workflowCacheAclAllowed(pythonStore, ancestor)).toBe(true);
      for (const ownerSid of ["S-1-5-32-545", ownerAccess.sid]) {
        expect(workflowCacheAclAllowed({ ...pythonStore, ownerSid }, ancestor)).toBe(false);
      }
      const extraWriter = { ...ownerAccess, sid: grant.sid };
      expect(workflowCacheAclAllowed({ ...acl, aces: [ownerAccess, extraWriter] }, ancestor)).toBe(
        false,
      );
    }
    grant.mask = 0x4;
    expect(workflowCacheAclAllowed(acl, true)).toBe(true);
    expect(workflowCacheAclAllowed(acl, false)).toBe(false);
    for (const mask of [0x40, 0x10000, 0x40000, 0x80000]) {
      grant.mask = mask;
      expect(workflowCacheAclAllowed(acl, true)).toBe(false);
      expect(workflowCacheAclAllowed({ ...acl, isVolumeRoot: true }, true)).toBe(mask === 0x10000);
    }
  });

  it.skipIf(process.platform === "win32").each([
    { phase: "old", status: 1, calls: [] },
    { phase: "venv", status: 12, calls: ["venv"] },
    { phase: "pip", status: 14, calls: ["venv", "pip"] },
    { phase: "hook", status: 13, calls: ["venv", "pip", "hook"] },
    { phase: "python310", status: 0, calls: ["venv", "pip", "hook"] },
    { phase: "stock-actionlint", status: 0, calls: ["venv", "pip", "hook"] },
    { phase: "stock-zizmor", status: 13, calls: ["venv", "pip", "hook"] },
    { phase: "stock-build-error", status: 0, calls: ["venv", "pip", "hook"] },
    { phase: "stock-cargo-actionlint", status: 0, calls: ["venv", "pip", "hook"] },
    { phase: "stock-build-signal", status: 1, calls: [] },
    ...(process.getuid?.() === 0
      ? []
      : [
          {
            phase: "stock-prek-actionlint",
            status: 0,
            calls: ["version", "venv", "pip", "hook"],
          },
          { phase: "stock-prek-no-python", status: 0, calls: ["version", "scan"] },
          { phase: "stock-prek-no-store", status: 7, calls: ["version", "scan"] },
          { phase: "stock-prek-empty", status: 0, calls: ["version", "scan"] },
          { phase: "stock-prek-private", status: 0, calls: ["version", "venv", "pip", "hook"] },
          { phase: "stock-prek-private-empty", status: 0, calls: ["version", "scan"] },
          { phase: "stock-prek-private-interrupted", status: 0, calls: ["version", "scan"] },
          { phase: "stock-prek-config-missing", status: 0, calls: ["version", "scan"] },
          {
            phase: "stock-prek-config-readonly",
            status: 0,
            calls: ["version", "venv", "pip", "hook"],
          },
          { phase: "stock-prek-config-mismatch", status: 1, calls: ["version"] },
          { phase: "stock-prek-private-mismatch", status: 1, calls: ["version", "venv", "pip"] },
          {
            phase: "stock-prek-private-readonly",
            status: 0,
            calls: ["version", "venv", "pip", "hook"],
          },
          { phase: "stock-prek-stale", status: 0, calls: ["version", "scan"] },
          { phase: "stock-prek-venv", status: 0, calls: ["version", "venv", "scan"] },
          { phase: "stock-prek-pip", status: 0, calls: ["version", "venv", "pip", "scan"] },
          { phase: "stock-prek-signal", status: 1, calls: ["version", "venv", "pip"] },
          { phase: "stock-prek-hook", status: 13, calls: ["version", "venv", "pip", "hook"] },
        ]),
    ...(hasPrekPackage()
      ? [
          ...(process.getuid?.() === 0
            ? []
            : [{ phase: "stock-npm-readonly", status: 0, calls: ["venv", "pip", "hook"] }]),
          { phase: "stock-npm-error", status: 0, calls: ["venv", "pip", "hook"] },
          { phase: "stock-npm-signal", status: 1, calls: [] },
          { phase: "stock-npm-version", status: 1, calls: [] },
          { phase: "stock-npm-scan", status: 13, calls: ["scan"] },
        ]
      : []),
    { phase: "stock-broken-launcher", status: 1, calls: [] },
    { phase: "stock-verify-denied", status: 1, calls: [] },
    { phase: "stock-symlink", status: 0, calls: ["venv", "pip", "hook"] },
    { phase: "success", status: 0, calls: ["venv", "pip", "hook"] },
  ])("cleans up the pre-commit bootstrap after $phase", ({ phase, status, calls }) => {
    const { temp, config, configPath } = workflowFixture();
    const stage = path.join(temp, "temporary files");
    mkdirSync(stage, { mode: 0o700 });
    const stock = phase.startsWith("stock-");
    const npm = phase.startsWith("stock-npm-");
    const readOnly = phase === "stock-npm-readonly" || phase.startsWith("stock-prek-");
    const tool = npm || readOnly || phase.endsWith("-actionlint") ? "actionlint" : "zizmor";
    if (!stock) {
      writeFileSync(
        configPath,
        config.replace("- id: zizmor", "- id: zizmor\n        entry: zizmor --offline"),
      );
    }
    let search = temp;
    let privateHome: string | undefined;
    let prekConfig: { home: string; file: string; contents: string } | undefined;
    if (phase === "stock-symlink") {
      const target = path.join(temp, "tools", "current");
      mkdirSync(target, { recursive: true });
      symlinkSync(target, path.join(temp, "active"));
      mkdirSync(path.join(temp, "bin"));
      writeCommand(path.join(temp, "bin"), "cargo", ["exit 101"]);
      search = `${temp}/active/../bin:${temp}`;
    } else if (phase === "stock-build-error" || phase === "stock-cargo-actionlint") {
      writeCommand(temp, "cargo", ["exit 101"]);
    } else if (phase === "stock-build-signal") {
      writeCommand(temp, "cargo", ["kill -TERM $$"]);
    } else if (readOnly) {
      if (!npm) {
        writeCommand(temp, "prek", [
          'if [ "$1" = --version ]; then echo version >> calls; echo "prek 0.6.2"; exit 0; fi',
          'test "$1 $2" = "run --config" && test -f "$3" && test "$4" = actionlint || exit 91',
          'case "$PREK_HOME" in "$TMPDIR"/*|"$PRIVATE_HOME") ;; *) exit 92;; esac',
          "/bin/cat > selected",
          "echo scan >> calls",
          'if [ "$PHASE" = stock-prek-no-store ]; then exit 7; fi',
          "exit 0",
        ]);
      }
      const cache = path.join(temp, ".cache");
      const settings = parse(config) as {
        repos: { repo: string; rev: string; hooks: { id: string }[] }[];
      };
      const repo = settings.repos.find((item) => item.hooks.some((hook) => hook.id === tool))!;
      mkdirSync(cache, { mode: 0o700 });
      if (phase.startsWith("stock-prek-config-")) {
        vi.stubEnv("PREK_HOME", path.join(temp, "prek-store"));
        try {
          const contents = JSON.stringify({ repos: [repo] });
          prekConfig = {
            ...preparePrekConfig(contents, { repo: repo.repo, revision: repo.rev })!,
            contents,
          };
          if (phase.endsWith("-mismatch")) {
            writeFileSync(prekConfig.file, "changed");
          } else {
            rmSync(prekConfig.file);
            if (phase.endsWith("-readonly")) {
              chmodSync(path.dirname(prekConfig.file), 0o500);
            }
          }
        } finally {
          vi.unstubAllEnvs();
        }
      }
      if (phase.startsWith("stock-prek-private")) {
        vi.stubEnv("XDG_CACHE_HOME", cache);
        try {
          const location = withConfiguredHook(
            JSON.stringify({ repos: [repo] }),
            undefined,
            (entry) => entry,
          );
          privateHome = location.home;
          if (phase === "stock-prek-private-readonly") {
            rmSync(location.file);
          } else if (phase === "stock-prek-private-mismatch") {
            writeFileSync(location.file, "changed");
          }
        } finally {
          vi.unstubAllEnvs();
        }
        chmodSync(path.join(cache, "openclaw"), 0o500);
      }
      const home = privateHome ?? path.join(temp, "pre-commit");
      mkdirSync(home, { recursive: true, mode: 0o700 });
      chmodSync(cache, 0o500);
      if (phase !== "stock-prek-no-store") {
        const index = new DatabaseSync(path.join(home, "db.db"));
        try {
          index.exec("CREATE TABLE repos (repo TEXT, ref TEXT, path TEXT)");
          if (!phase.endsWith("-empty")) {
            const checkout = path.join(realpathSync(home), "repo-actionlint");
            mkdirSync(path.join(checkout, ".git"), { recursive: true, mode: 0o700 });
            writeFileSync(path.join(checkout, ".git/HEAD"), repo.rev + "\n");
            writeFileSync(path.join(checkout, ".pre-commit-hooks.yaml"), stringify([{ id: tool }]));
            writeCommand(temp, "git", ['/bin/cat "$4/.git/HEAD"']);
            if (phase === "stock-prek-private-interrupted") {
              chmodSync(checkout, 0o500);
            }
            index
              .prepare("INSERT INTO repos VALUES (?, ?, ?)")
              .run(repo.repo, phase === "stock-prek-stale" ? "older" : repo.rev, checkout);
          }
        } finally {
          index.close();
        }
      }
      if (phase === "stock-prek-private-readonly") {
        chmodSync(home, 0o500);
      }
      writeCommand(temp, "pnpm", ["echo unexpected >> calls", "exit 99"]);
    } else if (npm) {
      writeCommand(temp, "pnpm", [
        'if [ "$1 $2 $3" = "dlx @j178/prek@0.6.2 --version" ]; then',
        '  case "$PHASE" in',
        "    stock-npm-error) exit 1;;",
        "    stock-npm-signal) kill -TERM $$;;",
        '    stock-npm-version) echo "prek 0.6.1"; exit 0;;',
        '    *) echo "prek 0.6.2"; exit 0;;',
        "  esac",
        "fi",
        'test "$1 $2 $3 $4" = "--offline dlx @j178/prek@0.6.2 run" || exit 15',
        "/bin/cat > selected",
        "echo scan >> calls",
        "exit 13",
      ]);
    } else if (phase === "stock-broken-launcher") {
      writeFileSync(path.join(temp, "cargo"), "#!/missing-interpreter\n", { mode: 0o755 });
    } else if (phase === "stock-verify-denied") {
      writeCommand(temp, "cargo", ['echo "#!/dev/null" > "$6/bin/$7"']);
    }
    writeCommand(temp, "node", ["echo post >> post"]);
    writeCommand(temp, "python3", [
      'if [ "$*" = "-m pre_commit --version" ]; then exit 1; fi',
      'if [ "$1" = --version ]; then echo "Python $VERSION" >&2; exit 0; fi',
      'if [ "$1 $2" = "-m venv" ]; then',
      "  echo venv >> calls",
      '  if [ "$PHASE" = venv ] || [ "$PHASE" = stock-prek-venv ]; then exit 12; fi',
      '  /bin/mkdir "$3/bin" && /bin/cp "$0" "$3/bin/python"',
      "  exit $?",
      "fi",
      'if [ "$*" = "-m pip install --disable-pip-version-check pre-commit==$PIN" ]; then',
      "  echo pip >> calls",
      '  if [ "$PHASE" = pip ] || [ "$PHASE" = stock-prek-pip ]; then exit 14; fi',
      '  if [ "$PHASE" = stock-prek-signal ]; then kill -TERM $$; fi',
      "  exit 0",
      "fi",
      'test "$1 $2 $3 $4" = "-m pre_commit run --config" && test -f "$5" || exit 20',
      'test "$6 $7 $8" = "$TOOL --files .github/workflows/a.yaml" || exit 21',
      'case "$PHASE" in stock-prek-private*) test "$PRE_COMMIT_HOME" = "$PRIVATE_HOME" || exit 24;; esac',
      'if [ "$PHASE" = stock-prek-private-readonly ]; then case "$5" in "$TMPDIR"/*) ;; *) exit 25;; esac; fi',
      'test -d "$PRE_COMMIT_HOME" && test "$SKIP" = "' +
        (stock ? "" : "actionlint") +
        '" && test -z "$PREK_BINARY" || exit 22',
      ...(stock ? [] : ['command -p grep -q "zizmor --offline" "$5" || exit 23']),
      "echo hook >> calls",
      'if [ "$PHASE" = hook ] || [ "$PHASE" = stock-zizmor ] || [ "$PHASE" = stock-prek-hook ]; then exit 13; fi',
      "exit 0",
    ]);
    if (phase === "stock-prek-no-python") {
      rmSync(path.join(temp, "python3"));
    }
    const marker = path.join(temp, "calls");
    writeFileSync(marker, "");
    const result = spawnSync(
      testNodeExecPath,
      stock && !npm
        ? [
            "--import",
            "data:text/javascript,Object.defineProperty(process,'arch',{value:'s390x'})",
            scriptPath,
          ]
        : [scriptPath],
      {
        cwd: temp,
        encoding: "utf8",
        env: {
          HOME: realpathSync(temp),
          PATH: search,
          TMPDIR: realpathSync(stage),
          SKIP: tool === "zizmor" ? "actionlint" : "zizmor",
          TOOL: tool,
          PRE_COMMIT_HOME: readOnly ? path.join(temp, "pre-commit") : undefined,
          PREK_BINARY: "ignored",
          PREK_HOME: prekConfig?.home,
          PHASE: phase,
          PRIVATE_HOME: privateHome ?? prekConfig?.home,
          VERSION: phase === "old" ? "3.9.20" : phase === "python310" ? "3.10.20" : "3.11.0",
          PIN: phase === "python310" ? "4.6.2" : "4.7.0",
        },
      },
    );
    if (prekConfig) {
      chmodSync(path.dirname(prekConfig.file), 0o700);
      if (phase.endsWith("-readonly")) {
        expect(existsSync(prekConfig.file)).toBe(false);
      } else {
        expect(readFileSync(prekConfig.file, "utf8")).toBe(
          phase.endsWith("-mismatch") ? "changed" : prekConfig.contents,
        );
      }
    }
    if (privateHome) {
      chmodSync(path.join(temp, ".cache"), 0o700);
      chmodSync(path.join(temp, ".cache", "openclaw"), 0o700);
      chmodSync(privateHome, 0o700);
      if (phase === "stock-prek-private-interrupted") {
        chmodSync(path.join(privateHome, "repo-actionlint"), 0o700);
      }
    }
    expect(result.status, result.stderr).toBe(status);
    expect(readFileSync(marker, "utf8").trim().split("\n").filter(Boolean)).toEqual(calls);
    if (calls.includes("scan")) {
      expect(readFileSync(path.join(temp, "selected"), "utf8")).toBe(".github/workflows/a.yaml\0");
    }
    if (phase === "stock-build-error") {
      expect(result.stderr).toContain("Could not build zizmor 1.31.1 (101)");
    } else if (phase === "stock-broken-launcher") {
      expect(result.stderr).toContain("Could not build zizmor 1.31.1");
      expect(result.stderr).toContain("ENOENT");
    }
    if (phase === "old" || phase === "venv") {
      expect(result.stderr).toContain("Python 3.10+ with venv support");
    }
    expect(readdirSync(stage)).toEqual([]);
    expect(existsSync(path.join(temp, "post"))).toBe(status === 0);
  });

  it.skipIf(process.platform === "win32").each([
    ["pre-commit", 0],
    ["python3", 7],
    ["prek", 0],
    ["prek", 7],
  ] as const)(
    "uses %s once and cleans the temporary hook store after exit %s",
    (runner, status) => {
      const { temp, config, configPath } = workflowFixture();
      const blocked = path.join(temp, "blocked-cache");
      const stage = path.join(temp, "stage");
      mkdirSync(stage, { mode: 0o700 });
      writeFileSync(blocked, "");
      writeFileSync(
        configPath,
        config.replace("- id: zizmor", "- id: zizmor\n        entry: zizmor --offline"),
      );
      writeCommand(temp, "node", ["echo post >> post"]);
      if (runner !== "prek") {
        writeCommand(temp, "prek", [
          'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
          "exit 17",
        ]);
      }
      writeCommand(temp, runner, [
        ...(runner === "python3" ? ['test "$1 $2" = "-m pre_commit" || exit 8', "shift 2"] : []),
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        'test "$1" = run && test "$2" = --config && test -f "$3" && test "$4" = zizmor || exit 9',
        runner === "prek"
          ? 'test -d "$PREK_HOME" || exit 11'
          : 'test -d "$PRE_COMMIT_HOME" || exit 11',
        ...(runner === "prek" ? ["/bin/cat > files"] : []),
        'echo "$3" >> calls',
        "exit " + status,
      ]);
      const result = spawnSync(testNodeExecPath, [scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: temp, HOME: temp, SKIP: "actionlint", TMPDIR: stage, XDG_CACHE_HOME: blocked },
      });
      expect(result.status, result.stderr).toBe(status);
      const calls = readFileSync(path.join(temp, "calls"), "utf8").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/^.+\/openclaw-prek-/u);
      expect(readdirSync(stage)).toEqual([]);
      expect(existsSync(path.join(temp, "post"))).toBe(status === 0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails when prek closes its input before receiving the workflow list despite exiting zero",
    () => {
      const { temp } = workflowFixture();
      writeCommand(temp, "node", ["echo unexpected > post"]);
      writeCommand(temp, "prek", [
        'if [ "$1" = --version ]; then echo "prek 0.6.2"; exit 0; fi',
        'test "$1" = run || exit 9',
      ]);
      const inject = path.join(temp, "pipe.mjs");
      writeFileSync(
        inject,
        `
        import child from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        const spawn = child.spawnSync;
        child.spawnSync = (file, args, options) => {
          const result = spawn(file, args, options);
          if (args.includes("--files0-from") && result.status === 0) {
            result.error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          }
          return result;
        };
        syncBuiltinESMExports();
      `,
      );
      const result = spawnSync(testNodeExecPath, ["--import", inject, scriptPath], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: temp, HOME: temp, SKIP: "zizmor" },
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("write EPIPE");
      expect(result.stderr.trimEnd()).toMatch(/\[check-workflows\] FAILED \(exit 1\)$/u);
      expect(existsSync(path.join(temp, "post"))).toBe(false);
    },
  );

  it("leaves room for a Windows Git pack path inside each configured hook store", () => {
    const cache = realpathSync(tempDirs.make("workflow-hook-"));
    vi.stubEnv("XDG_CACHE_HOME", cache);
    try {
      const config = JSON.stringify({ additional_dependencies: ["first", "second"] });
      const prepareConfiguredHook = (contents: string) =>
        withConfiguredHook(contents, undefined, (location) => location);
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

  it("keeps the installed probe timeout case-insensitive in copied Windows hook environments", () => {
    const caller = Object.freeze({ OpenClaw_Install_Probe_Timeout_Seconds: "0.5" });
    const env = workflowHookEnv(caller, "configured", "win32");
    expect(env.OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS).toBe("0.5");
    expect(env).not.toHaveProperty("OpenClaw_Install_Probe_Timeout_Seconds");
    expect(workflowHookEnv(caller, "configured", "linux")).toEqual(caller);
  });

  it("lets Git check out deep actionlint fixtures only in the Windows hook process", () => {
    const caller = Object.freeze({
      Git_Config_Count: "1",
      GIT_CONFIG_KEY_0: "fetch.prune",
      GIT_CONFIG_VALUE_0: "false",
      SKIP: "actionlint",
    });
    expect(workflowHookEnv(caller, "configured", "win32")).toEqual({
      ...caller,
      Git_Config_Count: "2",
      GIT_CONFIG_KEY_1: "core.longpaths",
      GIT_CONFIG_VALUE_1: "true",
    });
    expect(workflowHookEnv({ SKIP: "zizmor" }, "stock", "win32")).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.longpaths",
      GIT_CONFIG_VALUE_0: "true",
    });
    expect(workflowHookEnv(caller, "configured", "linux")).toEqual(caller);
  });

  it("keeps pre-commit configs on the same drive or UNC share as the checkout", () => {
    expect(sameWindowsVolume("C:/work", "c:\\cache")).toBe(true);
    expect(sameWindowsVolume("C:/work", "D:/cache")).toBe(false);
    expect(sameWindowsVolume("//host/share/work", "\\\\HOST\\share\\cache")).toBe(true);
    expect(sameWindowsVolume("//host/work/repo", "//host/cache/hooks")).toBe(false);
  });

  it("counts the checkout and parent traversals before pre-commit resolves its config", () => {
    const cwd = "C:\\project\\deep\\checkout";
    const relative = "..\\..\\..\\cache\\";
    const pathFor = (length: number) =>
      "C:\\cache\\" + "x".repeat(length - cwd.length - 1 - relative.length);
    expect(windowsPreCommitConfigFits(cwd, pathFor(259))).toBe(true);
    expect(windowsPreCommitConfigFits(cwd, pathFor(260))).toBe(false);
    expect(windowsPreCommitConfigFits(cwd, "D:\\cache\\config.yaml")).toBe(false);
    expect(windowsPreCommitConfigFits("C:\\", "C:\\" + "x".repeat(256))).toBe(true);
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
    "publishes complete repairs without replacing a concurrent hook config",
    () => {
      const base = realpathSync(tempDirs.make("workflow-repair-"));
      const result = spawnSync(
        testNodeExecPath,
        [
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import {syncBuiltinESMExports} from "node:module";
      import {preparePrekConfig} from "./scripts/lib/workflow-lint-tools.mts";
      const prepare = () => preparePrekConfig("complete", { repo:"https://github.com/rhysd/actionlint",revision:"fixture" });
      const {file,home}=prepare();
      assert.equal(home,process.env.PREK_HOME);
      const directory=path.dirname(file);
      const {writeFileSync,linkSync}=fs;
      for(const failure of ["ENOSPC","ENOTSUP","complete","mismatch"]) {
        fs.unlinkSync(file);
        let injected = false;
        fs.writeFileSync=(name,data,opts)=>{
          if(failure==="ENOSPC" && !injected && path.basename(name)===path.basename(file)){
            injected=true;
            writeFileSync(name,"part",opts);
            throw Object.assign(new Error("short write"),{code:failure});
          }
          return writeFileSync(name,data,opts);
        };
        fs.linkSync=(source,dest)=>{
          assert.equal(dest,file);
          assert.equal(fs.readFileSync(source,"utf8"),"complete");
          assert(!fs.existsSync(file));
          injected=true;
          if(failure==="ENOTSUP")throw Object.assign(new Error("no links"),{code:failure});
          writeFileSync(file,failure,{flag:"wx",mode:0o600});
          return linkSync(source,dest);
        };
        syncBuiltinESMExports();
        const location=prepare();
        assert(injected);
        fs.writeFileSync=writeFileSync;
        fs.linkSync=linkSync;
        syncBuiltinESMExports();
        if(failure.startsWith("E")){
          assert.notEqual(location.home,home);
          assert.deepEqual(fs.readdirSync(directory),[]);
          assert.equal(prepare().file,file);
          assert.equal(fs.readFileSync(file,"utf8"),"complete");
        } else {
          assert.equal(location.home===home,failure==="complete");
          assert.equal(fs.readFileSync(file,"utf8"),failure);
        }
        assert.deepEqual(fs.readdirSync(directory),[path.basename(file)]);
      }
    `,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: base,
            PREK_HOME: path.join(base, "private"),
            XDG_CACHE_HOME: path.join(base, "fallback"),
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a stable config under a protected prek store",
    () => {
      const base = realpathSync(tempDirs.make("workflow-prek-"));
      const requested = path.join(base, "private", "hooks-store");
      try {
        vi.stubEnv("XDG_CACHE_HOME", path.join(base, "cache"));
        vi.stubEnv("PREK_HOME", requested);
        const pin = { repo: "https://github.com/rhysd/actionlint", revision: "fixture" };
        const prepare = (contents = "one") => preparePrekConfig(contents, pin)!;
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
              language_version: "1.27.4",
              extra: {},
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

  it.skipIf(process.platform === "win32")(
    "uses the installed tool probe budget for copied interpreters",
    () => {
      const bin = tempDirs.make("check-workflows-probe-");
      writeCommand(bin, "python", [
        'test "$*" = "-I -S --version" || exit 1',
        `exec "$NODE" -e 'setTimeout(() => console.log("Python 3.14.4"), 80)'`,
      ]);
      const probe = (seconds?: string) =>
        probePythonRuntime(path.join(bin, "python"), {
          NODE: testNodeExecPath,
          OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS: seconds,
        })?.minor;
      expect(probe()).toBe("3.14");
      expect(probe("0.01")).toBeUndefined();
      expect(probe("10")).toBe("3.14");
      for (const seconds of ["0.5000", "0.50001", "1.", "1e0", "1.001"]) {
        expect(probe(seconds)).toBe("3.14");
      }
      for (const invalid of ["no", "0", "-1", "0.0001", "0.00099", "2147483.6471"]) {
        expect(() => probe(invalid)).toThrow("OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS");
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
      try {
        vi.stubEnv("OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS", "-2");
        expect(() => resolveCachedHook(hook)).toThrow("OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS");
      } finally {
        vi.unstubAllEnvs();
      }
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
        if (tool === "actionlint") {
          const tagged = { ...hook, revision: "v1.0.0" };
          const lookup = () => resolveCachedHook(tagged, () => true);
          update.prepare("UPDATE repos SET ref = ?").run(tagged.revision);
          writeFileSync(state, '{"additional_dependencies": []}');
          const fetched = path.join(checkout, ".git", "FETCH_HEAD");
          expect(lookup()).toBeUndefined();
          for (const record of [
            revision + "\t\ttag 'v1.0.1' of fixture",
            revision + "\t\tbranch 'v1.0.0' of fixture",
            revision + "\tnot-for-merge\ttag 'v1.0.0' of fixture",
            "0".repeat(40) + "\t\ttag 'v1.0.0' of fixture",
          ]) {
            writeFileSync(fetched, record + "\n");
            expect(lookup()).toBeUndefined();
          }
          writeFileSync(fetched, revision + "\t\ttag 'v1.0.0' of fixture\n");
          expect(lookup()).toEqual(expected);
          git(["-c", "tag.gpgSign=false", "tag", tagged.revision]);
          rmSync(fetched);
          expect(lookup()).toEqual(expected);
          tagged.revision = "refs/tags/v1.0.0";
          expect(lookup()).toBeUndefined();
          update.prepare("UPDATE repos SET ref = ?").run(tagged.revision);
          expect(lookup()).toEqual(expected);
          tagged.revision = "refs/tags/releases/v1.2.3";
          update.prepare("UPDATE repos SET ref = ?").run(tagged.revision);
          for (const wrong of ["branch 'releases/v1.2.3'", "tag 'refs/tags/releases/v1.2.3'"]) {
            writeFileSync(fetched, revision + "\t\t" + wrong + " of fixture\n");
            expect(lookup()).toBeUndefined();
          }
          writeFileSync(fetched, revision + "\t\ttag 'releases/v1.2.3' of fixture\n");
          expect(lookup()).toEqual(expected);
          const different = git([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            revision,
            "-m",
            "other",
          ]);
          git(["-c", "tag.gpgSign=false", "tag", "releases/v1.2.3", different]);
          expect(lookup()).toBeUndefined();
          rmSync(fetched);
          const abbreviated = revision.slice(0, 12);
          for (const ref of [abbreviated, abbreviated.toUpperCase()]) {
            update.prepare("UPDATE repos SET ref = ?").run(ref);
            expect(resolveCachedHook({ ...hook, revision: ref }, () => true)).toEqual(expected);
          }
          const other = git(["rev-parse", "HEAD^{tree}"]);
          git(["-c", "tag.gpgSign=false", "tag", abbreviated, other]);
          const probe = vi.fn(() => true);
          for (const ref of [abbreviated, revision.slice(0, 3), other.slice(0, 12)]) {
            update.prepare("UPDATE repos SET ref = ?").run(ref);
            expect(resolveCachedHook({ ...hook, revision: ref }, probe)).toBeUndefined();
          }
          expect(probe).not.toHaveBeenCalled();
          git(["tag", "-d", abbreviated]);
          git(["-c", "tag.gpgSign=false", "tag", abbreviated]);
          update.prepare("UPDATE repos SET ref = ?").run(abbreviated);
          expect(resolveCachedHook({ ...hook, revision: abbreviated }, () => true)).toEqual(
            expected,
          );
          update.prepare("UPDATE repos SET ref = ?").run(revision);
          writeFileSync(state, '{"additional_dependencies":["other"]}');
        }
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

  it("distinguishes refused scanner launches from processes that ran", () => {
    const result = spawnSync(
      testNodeExecPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import childProcess from "node:child_process";
      import {syncBuiltinESMExports} from "node:module";
      import {probeCachedZizmor,probeVersion} from "./scripts/lib/workflow-lint-tools.mts";
      let response;
      childProcess.spawnSync=(file,args)=>{
        assert.equal(file,"cached-zizmor.exe");
        assert.deepEqual(args,["--version"]);
        return response;
      };
      syncBuiltinESMExports();
      for (const code of ["EPERM","EACCES","ENOENT"]){
        response={status:null,signal:null,error:Object.assign(new Error("invalid launch"),{code})};
        for(const check of [probeCachedZizmor,file=>probeVersion(file,()=>assert.fail("no output"))]){
          assert.equal(check("cached-zizmor.exe"),code==="ENOENT"?false:"denied");
        }
      }
      for(const value of [{signal:"SIGTERM"},{status:1},{status:0,stdout:"zizmor 0.1"}]){
        response={status:null,signal:null,error:{code:"EPERM"},...value};
        assert.equal(probeCachedZizmor("cached-zizmor.exe"),false);
        assert.equal(probeVersion("cached-zizmor.exe",()=>true),false);
      }
      response={status:0,signal:null,stdout:"zizmor 1.31.1"};
      assert.equal(probeCachedZizmor("cached-zizmor.exe"),true);
    `,
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  });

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

  it.skipIf(process.platform === "win32").each(["pre-commit", "python3"])(
    "uses installed %s before compiling missing packages and stops on scan failure",
    (runner) => {
      const { temp } = workflowFixture();
      const bin = path.join(temp, "bin");
      mkdirSync(bin);
      writeCommand(bin, "node", ["echo post >> calls"]);
      writeCommand(bin, runner, [
        ...(runner === "python3" ? ['test "$1 $2" = "-m pre_commit" || exit 21', "shift 2"] : []),
        'if [ "$1" = "--version" ]; then exit 0; fi',
        'test "$1 $2" = "run --config" && test -f "$3" || exit 22',
        'test "$5 $6" = "--files .github/workflows/a.yaml" && test "$#" = 6 || exit 23',
        'echo "$4" >> calls',
        'if [ "$4" = zizmor ]; then exit 13; fi',
        'test "$4" = actionlint',
      ]);
      const result = spawnSync(
        testNodeExecPath,
        [
          "--import",
          "data:text/javascript,Object.defineProperty(process,'arch',{value:'s390x'})",
          scriptPath,
        ],
        {
          cwd: temp,
          env: { HOME: temp, PATH: bin, XDG_CACHE_HOME: path.join(temp, "cache") },
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(13);
      expect(readFileSync(path.join(temp, "calls"), "utf8")).toBe("actionlint\nzizmor\n");
      expect(result.stderr).toContain("[check-workflows] FAILED (exit 13)");
    },
  );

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
        writeCommand(bin, name, [
          'case "$*" in *--version) exit 1;; esac',
          'echo "unexpected $0" >> "$MARKER"',
          "exit 42",
        ]);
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
      expect(existsSync(readFileSync(`${marker}.binary`, "utf8").trimEnd())).toBe(false);
      writeCommand(bin, "pre-commit", ['echo "unexpected $0" >> "$MARKER"', "exit 0"]);
      const warm = run({ OFFLINE: "yes" });
      expect(warm.status, warm.stderr).toBe(0);
      const binary = readFileSync(`${marker}.binary`, "utf8").trimEnd();
      expect(statSync(binary).mode & 0o777).toBe(0o700);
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
