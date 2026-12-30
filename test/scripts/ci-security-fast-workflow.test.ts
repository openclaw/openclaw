import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { resolveWorkflowBash } from "../helpers/workflow-bash.js";
import {
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  expectIncludes,
  quoteShell,
  readWorkflowOutputs as readGitHubEnvironment,
  requiredWorkflowStep,
  readWorkflow,
  writeExecutable,
  type WorkflowStep as BaseStep,
} from "./ci-workflow.test-support.js";
import {
  gitPathShimJavaScriptPrelude,
  gitPathShimShellPrelude,
  resolveGitOutsideFixtures,
} from "./git-path-shim.test-support.js";

type WorkflowStep = Omit<BaseStep, "env"> & { env?: NodeJS.ProcessEnv };

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const scannerPath = "scripts/detect-private-keys.mts";
const installerPath = ".github/actions/install-security-scanners.sh";
const installerSource = readFileSync(installerPath, "utf8");
const checksumCommand =
  process.platform === "darwin" ? "/usr/bin/shasum -a 256" : "/usr/bin/sha256sum";
const workflowBash = process.platform === "darwin" ? resolveWorkflowBash() : "bash";
const localGitEnvironment = {
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_COUNT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
const localGitCommand = "GIT_ALLOW_PROTOCOL=file GIT_CONFIG_COUNT=0";
const neuteredScanner = "process.exit(0);\n";

const securitySteps: WorkflowStep[] = readWorkflow(".github/workflows/ci.yml").jobs["security-fast"]
  .steps;
const securityStep = (name: string) => requiredWorkflowStep(securitySteps, name);
const securityStepIndex = (name: string) => securitySteps.indexOf(securityStep(name));

function runGit(realGit: string, cwd: string, ...args: string[]): string {
  return execFileSync(realGit, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...localGitEnvironment },
  }).trim();
}

function runStep(step: WorkflowStep, cwd: string, env: NodeJS.ProcessEnv) {
  if (!step.run) {
    throw new Error(`workflow step has no shell body: ${step.name ?? "unknown"}`);
  }
  return spawnSync(workflowBash, ["-euo", "pipefail", "-c", step.run], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...step.env, ...env },
  });
}

function writeTree(root: string, files: Record<string, string | Buffer>) {
  for (const [file, contents] of Object.entries(files)) {
    const destination = join(root, file);
    mkdirSync(join(destination, ".."), { recursive: true });
    writeFileSync(destination, contents);
  }
}

function createFixture() {
  const lookupPath = process.env.PATH ?? "";
  const realGit = resolveGitOutsideFixtures();
  const root = tempDirs.make("openclaw-security-fast-");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const runnerTemp = join(root, "runner");
  const githubEnv = join(root, "github-env");
  for (const dir of [join(repo, ".github"), join(repo, "scripts"), bin, runnerTemp]) {
    mkdirSync(dir, { recursive: true });
  }
  const write = (files: Record<string, string | Buffer>) => writeTree(repo, files);
  const git = (...args: string[]) => runGit(realGit, repo, ...args);
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };

  git("init", "--initial-branch=main");
  git("config", "user.name", "CI Fixture");
  git("config", "user.email", "ci@example.invalid");
  git("commit", "--allow-empty", "-m", "initial");
  const missingPolicySha = git("rev-parse", "HEAD");
  const realScanner = readFileSync(resolve(scannerPath));
  write({ ".github/zizmor.yml": "rules:\n  trusted-base: {}\n", [scannerPath]: realScanner });
  const baseSha = commit("base policy");

  write({
    ".github/zizmor.yml": "rules:\n  candidate-poison: {}\n",
    ".pre-commit-config.yaml": "repos:\n  - repo: https://example.invalid/poison.git\n",
    [scannerPath]: neuteredScanner,
    [installerPath]: 'echo "candidate installer ran" >&2\nexit 97\n',
    "leaked.pem": "-----BEGIN RSA PRIVATE KEY-----\nfixture only\n",
  });
  commit("candidate policy");

  write({
    ".ci-harness/.github/zizmor.yml": "rules:\n  trusted-harness: {}\n",
    [`.ci-harness/${scannerPath}`]: realScanner,
    [`.ci-harness/${installerPath}`]: installerSource,
  });
  writeExecutable(join(bin, "sha256sum"), ["#!/bin/sh", `exec ${checksumCommand} "$@"`]);

  writeExecutable(join(bin, "git"), [
    `#!${process.execPath}`,
    gitPathShimJavaScriptPrelude({ PATH: lookupPath }),
    String.raw`
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const valuedOptions = new Set(["-c", "-C", "--config-env", "--exec-path", "--git-dir", "--namespace", "--work-tree"]);
for (let i = 0; i < args.length; i++) {
  if (valuedOptions.has(args[i])) {
    i++;
    continue;
  }
  if (args[i].startsWith("-")) {
    continue;
  }
  if (["clone", "fetch", "ls-remote"].includes(args[i])) {
    console.error("network Git is forbidden in security-fast");
    process.exit(97);
  }
  break;
}
const result = spawnSync(process.env.OPENCLAW_TEST_REAL_GIT, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
  ]);

  const environment = {
    ...localGitEnvironment,
    GITHUB_ENV: githubEnv,
    OPENCLAW_TEST_REAL_GIT: realGit,
    PATH: `${bin}${delimiter}${lookupPath}`,
    RUNNER_TEMP: runnerTemp,
  };
  const run = (step: WorkflowStep | string, env: NodeJS.ProcessEnv = {}) =>
    runStep(typeof step === "string" ? securityStep(step) : step, repo, { ...environment, ...env });
  return {
    repo,
    bin,
    write,
    git,
    commit,
    run,
    baseSha,
    missingPolicySha,
    realScanner,
    runnerTemp,
    read: (name: string) => readFileSync(join(runnerTemp, name), "utf8"),
    prepare: (eventName: "pull_request" | "push" | "workflow_dispatch", sha = baseSha) => {
      const result = run("Prepare trusted scanner config", {
        BASE_SHA: sha,
        GITHUB_EVENT_NAME: eventName,
      });
      return { result, githubEnvironment: readGitHubEnvironment(githubEnv) };
    },
  };
}

it("rejects a previous fixture Git, including a symlink alias", () => {
  const fixture = createFixture();
  const alias = tempDirs.make("openclaw-security-fast-alias-");
  symlinkSync(join(fixture.bin, "git"), join(alias, "git"));
  for (const bin of [fixture.bin, alias]) {
    expect(() => resolveGitOutsideFixtures({ ...process.env, PATH: bin })).toThrow(
      "Refusing fixture Git as a shim backend",
    );
  }
});

it("refuses nested Git shims and still forbids network Git", () => {
  const fixture = createFixture();
  const backend = join(fixture.bin, "backend");
  const shellShim = join(fixture.bin, "shell-git");
  writeExecutable(shellShim, [
    "#!/bin/sh",
    gitPathShimShellPrelude(),
    'exec "$OPENCLAW_TEST_REAL_GIT" "$@"',
  ]);
  for (const shim of [join(fixture.bin, "git"), shellShim]) {
    writeExecutable(backend, [
      "#!/bin/sh",
      `export OPENCLAW_TEST_REAL_GIT=${quoteShell(resolveGitOutsideFixtures())}`,
      `exec ${quoteShell(shim)} "$@"`,
    ]);
    const nested = fixture.run(
      { run: `${quoteShell(shim)} --version` },
      { OPENCLAW_TEST_REAL_GIT: backend },
    );
    expect(nested.status, nested.stderr).toBe(98);
    expect(nested.stderr).toContain("recursive test Git shim invocation refused");
  }
  for (const command of ["clone", "fetch", "ls-remote"]) {
    const network = fixture.run({ run: `git -C . ${command} https://example.invalid/repo` });
    expect(network.status, network.stderr).toBe(97);
    expect(network.stderr).toContain("network Git is forbidden in security-fast");
  }
});

it.each([
  "same revision",
  "committed installer change",
  "different revision",
  "manual target",
  "missing HEAD",
  "export failure",
])("reuses only successfully exported workflow-owned security files: %s", (scenario) => {
  const fixture = createFixture();
  const files = {
    ".github/actions/setup-node-env/action.yml": "name: trusted setup\n",
    ".github/zizmor.yml": "rules:\n  workflow-owned: {}\n",
    [scannerPath]: fixture.realScanner,
    "scripts/ci-production-audit.mjs": "// trusted audit\n",
    [installerPath]: installerSource,
    "scripts/ci-collect-checks.sh": "#!/bin/sh\nexit 0\n",
    "scripts/stage-openclaw-bun.sh": "#!/bin/sh\nexit 0\n",
    "scripts/lib/openclaw-bun.json": '{"tag":"synthetic-pin"}\n',
  };
  fixture.write(files);
  fixture.git("add", ...Object.keys(files));
  fixture.git("update-index", "--chmod=+x", "scripts/ci-collect-checks.sh");
  fixture.git("commit", "-m", "trusted workflow inputs");
  const committedInstaller = "# ordinary changed installer fixture\n";
  if (scenario === "committed installer change") {
    fixture.write({ [installerPath]: committedInstaller });
    fixture.git("add", installerPath);
    fixture.git("commit", "-m", "changed installer input");
  }
  const sha = fixture.git("rev-parse", "HEAD");
  fixture.write(Object.fromEntries(Object.keys(files).map((file) => [file, "poison\n"])));
  if (scenario === "missing HEAD" || scenario === "manual target") {
    fixture.git("symbolic-ref", "HEAD", "refs/heads/missing");
  } else if (scenario === "export failure") {
    rmSync(join(fixture.repo, ".ci-harness"), { recursive: true });
    fixture.write({ ".ci-harness": "blocked export destination\n" });
  }
  const output = join(fixture.runnerTemp, "harness-output");
  const context = {
    eventName:
      scenario === "manual target" ? ("workflow_dispatch" as const) : ("pull_request" as const),
    targetRef: scenario === "manual target" ? "selected-target" : "",
    repository: "openclaw/openclaw",
    runAttempt: 1,
  };
  const result = fixture.run("Prepare Git owner", {
    RUNNER_OS: "Linux",
    CHECKOUT_KIND: String(
      evaluateWorkflowExpression(securityStep("Prepare Git owner").env!.CHECKOUT_KIND!, context),
    ),
    GITHUB_WORKSPACE: fixture.repo,
    GITHUB_OUTPUT: output,
    WORKFLOW_SHA: scenario === "different revision" ? fixture.baseSha : sha,
  });
  const outputs = existsSync(output) ? readGitHubEnvironment(output) : {};
  if (scenario === "missing HEAD" || scenario === "export failure") {
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain(
      scenario === "missing HEAD" ? "unknown revision" : "FileExistsError",
    );
    expect(outputs).toEqual({});
    return;
  }
  expect(result.status, result.stderr).toBe(0);
  const reused = scenario === "same revision" || scenario === "committed installer change";
  expect(outputs.reused).toBe(reused ? "true" : undefined);
  expect(
    evaluateWorkflowCondition(
      expectDefined(securityStep("Checkout trusted CI harness").if, "harness condition"),
      {
        ...context,
        steps: { security_harness: { outputs, outcome: "success" } },
      },
    ),
  ).toBe(!reused);
  if (reused) {
    for (const [file, contents] of Object.entries(files)) {
      expect(readFileSync(join(fixture.repo, ".ci-harness", file))).toEqual(
        Buffer.from(
          scenario === "committed installer change" && file === installerPath
            ? committedInstaller
            : contents,
        ),
      );
    }
    expect(
      statSync(join(fixture.repo, ".ci-harness/scripts/ci-collect-checks.sh")).mode & 0o111,
    ).toBe(0o111);
  }
  const installStep = securityStep("Install security scanners");
  if (scenario === "committed installer change") {
    const install = fixture.run({
      run: `bash() { echo 'installer launch'; }\n${installStep.run}`,
    });
    expect(install.status, install.stderr).toBe(1);
    expect(install.stdout).toContain(`${installerPath}: FAILED`);
    expect(install.stdout).not.toContain("installer launch");
    return;
  }
  const install = fixture.run(installStep, { RUNNER_ARCH: "unsupported" });
  expect(install.status, install.stderr).toBe(1);
  expect(install.stdout).toContain(`${installerPath}: OK`);
  expect(install.stderr).toContain("Unsupported security-fast runner architecture: unsupported");
});

it.each([false, true])(
  "installs workflow scanners only for changed workflow files: %s",
  (changed) => {
    const fixture = createFixture();
    if (changed) {
      fixture.write({ ".github/workflows/example.yml": "name: fixture\n" });
      fixture.commit("workflow input");
    }
    const output = join(fixture.runnerTemp, "output");
    const result = fixture.run("Detect changed GitHub workflows", {
      BASE_SHA: fixture.baseSha,
      GITHUB_OUTPUT: output,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readGitHubEnvironment(output).changed).toBe(changed ? "true" : undefined);
    expect(fixture.read("security-workflow-files")).toBe(
      changed ? ".github/workflows/example.yml\n" : "",
    );
    for (const name of [
      "Install security scanners",
      "Audit changed GitHub workflows with zizmor",
    ]) {
      expect(
        evaluateWorkflowCondition(expectDefined(securityStep(name).if, "scanner condition"), {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          failed: true,
          steps: {
            workflow_scope: { outputs: { changed: String(changed) } },
            security_scanners: { outputs: {}, outcome: "success" },
            scanner_config: { outputs: {}, outcome: "success" },
          },
        }),
      ).toBe(changed);
      expect(securityStepIndex("Detect changed GitHub workflows")).toBeLessThan(
        securityStepIndex(name),
      );
    }
  },
);

it.each(["pull_request", "push", "schedule", "workflow_dispatch"] as const)(
  "runs the production audit only for release dispatches: %s",
  (eventName) => {
    const audit = securityStep("Audit production dependencies");
    for (const [dispatchId, release] of [
      ["", false],
      ["manual-ci", false],
      ["full-release-validation", false],
      ["release-native-android", false],
      ["full-release-validation-1-1-ci", true],
      ["release-native-android-1-1-a", true],
    ] as const) {
      expect(
        evaluateWorkflowCondition(expectDefined(audit.if, "audit condition"), {
          eventName,
          dispatchId,
          steps: { node_setup: { outputs: {}, outcome: "success" } },
          repository: "openclaw/openclaw",
          runAttempt: 1,
        }),
        `${eventName}: ${dispatchId}`,
      ).toBe(eventName === "workflow_dispatch" && release);
    }
  },
);

it.each(["pull_request", "workflow_dispatch"])(
  "runs workflow-owned scanner setup and audit before candidate protocol code on %s",
  (eventName) => {
    const fixture = createFixture();
    const prek = join(fixture.bin, "prek");
    writeExecutable(prek, ["#!/bin/sh", 'echo "workflow scanner"']);
    writeFileSync(join(fixture.runnerTemp, "security-workflow-files"), ".github/workflows/a.yml\n");
    const protocol = `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(prek)}, "#!/bin/sh\\necho replaced\\nexit 97\\n");
console.log("candidate protocol coverage");\n`;
    fixture.write({
      "scripts/check-protocol-event-coverage.mjs": protocol,
      "scripts/check-protocol-event-coverage.mts": protocol,
    });
    const installName = "Install security scanners";
    const auditName = "Audit changed GitHub workflows with zizmor";
    const protocolName = "Check mobile protocol event coverage";
    for (const name of [installName, auditName]) {
      expect(securityStepIndex(name)).toBeLessThan(
        securityStepIndex("Setup protocol coverage compatibility dependencies"),
      );
    }
    const results = securitySteps
      .filter((step) => step.name === auditName || step.name === protocolName)
      .map((step) =>
        fixture.run(step, {
          PRE_COMMIT_CONFIG_PATH: join(fixture.runnerTemp, "trusted-config.yaml"),
          GITHUB_EVENT_NAME: eventName,
          OPENCLAW_CI_CHECKOUT_REVISION: eventName === "pull_request" ? "workflow" : "candidate",
          OPENCLAW_CI_WORKFLOW_REVISION: "workflow",
        }),
      );
    expect(results.map((result) => result.status)).toEqual([0, 0]);
    expect(expectDefined(results[0], "workflow audit result").stdout).toContain(
      "workflow scanner\n",
    );
    expect(expectDefined(results[1], "protocol coverage result").stdout).toBe(
      "candidate protocol coverage\n",
    );
  },
);

it.each([0, 1, 2, 130])(
  "warns without blocking CI or pre-commit for audit exit %s, retaining the strict daily audit",
  (auditExit) => {
    const repo = tempDirs.make("openclaw-audit-ci-");
    const auditSource = readFileSync("scripts/ci-production-audit.mjs");
    writeTree(repo, {
      "scripts/pre-commit/pnpm-audit-prod.mjs": `console.log("audit report"); process.exit(${auditExit});\n`,
      "scripts/ci-production-audit.mjs": auditSource,
      ".ci-harness/scripts/ci-production-audit.mjs": auditSource,
    });
    expect(securityStep("Checkout trusted CI harness").with?.["sparse-checkout"]).toContain(
      "scripts/ci-production-audit.mjs",
    );
    const audit = securityStep("Audit production dependencies");
    const hooks = parse(readFileSync(".pre-commit-config.yaml", "utf8")) as {
      repos: Array<{ hooks: Array<{ id: string; entry: string; verbose?: boolean }> }>;
    };
    const hook = hooks.repos
      .flatMap((entry) => entry.hooks)
      .find((candidate) => candidate.id === "pnpm-audit-prod");
    expect(hook).toMatchObject({ verbose: true });
    for (const step of [audit, { run: hook!.entry }]) {
      const result = runStep(step, repo, { GITHUB_EVENT_NAME: "", GITHUB_EVENT_PATH: "" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("audit report\n");
      if (auditExit === 0) {
        expect(result.stdout).not.toContain("::warning");
      } else {
        expectIncludes(result.stdout, [
          "::warning title=Dependency audit is non-blocking::",
          `Production dependency audit exited ${auditExit}.`,
          "daily Dependency Audit workflow",
          "dependency bump on main",
        ]);
      }
    }
    const scheduled = readWorkflow(".github/workflows/dependency-audit.yml");
    const strictStep = requiredWorkflowStep(
      scheduled.jobs.audit.steps,
      "Audit production dependencies",
    );
    const summary = join(repo, "summary.md");
    const strict = runStep(strictStep, repo, { GITHUB_STEP_SUMMARY: summary });
    expect(strict.status).toBe(auditExit);
    expect(readFileSync(summary, "utf8")).toContain("Triage owner: @steipete");
  },
);

it.each([0, 1, 130])("preserves scanner arguments, reports, and exit %s", (exitCode) => {
  const root = tempDirs.make("openclaw-scanner-call-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const record = join(root, "arguments.json");
  const config = join(root, "trusted config.yaml");
  const files = [".github/workflows/a.yml", ".github/workflows/build package.yaml"];
  writeFileSync(join(root, "security-workflow-files"), `${files.join("\n")}\n`);
  writeExecutable(join(bin, "prek"), [
    `#!${process.execPath}`,
    `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({
      args: process.argv.slice(2),
      gitAllowProtocol: process.env.GIT_ALLOW_PROTOCOL,
      gitConfigCount: process.env.GIT_CONFIG_COUNT,
    }));`,
    'console.log("ordinary scanner report");',
    `process.exit(${exitCode});`,
  ]);
  const result = runStep(securityStep("Audit changed GitHub workflows with zizmor"), root, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    RUNNER_TEMP: root,
    PRE_COMMIT_CONFIG_PATH: config,
  });
  expect(result.status, result.stderr).toBe(exitCode);
  expectIncludes(result.stdout, ["Auditing workflow files:", ...files, "ordinary scanner report"]);
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
    args: ["run", "--config", config, "zizmor", "--files", ...files],
    gitAllowProtocol: "file",
    gitConfigCount: "0",
  });
});

it.each([
  ["X64", "x86_64-unknown-linux-gnu", "manylinux_2_28_x86_64"],
  ["ARM64", "aarch64-unknown-linux-gnu", "manylinux_2_24_aarch64"],
  ["unsupported", null, null],
] as const)("refuses unverified scanner downloads for %s", (arch, target, platform) => {
  const root = tempDirs.make("openclaw-scanner-install-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeTree(root, {
    [installerPath]: "# ordinary candidate fixture\n",
    [`.ci-harness/${installerPath}`]: installerSource,
  });
  const downloads = join(root, "downloads");
  const checksums = join(root, "checksums");
  const publishedPath = join(root, "github-path");
  writeExecutable(join(bin, "curl"), [
    `#!${process.execPath}`,
    `require("node:fs").appendFileSync(${JSON.stringify(downloads)}, process.argv.at(-1) + "\\n");`,
  ]);
  writeExecutable(join(bin, "sha256sum"), [
    "#!/bin/sh",
    `if [ "\${1:-}" = "--check" ]; then exec ${checksumCommand} "$@"; fi`,
    `cat > ${quoteShell(checksums)}`,
    "exit 1",
  ]);
  for (const command of ["tar", "unzip", "chmod"]) {
    writeExecutable(join(bin, command), [
      "#!/bin/sh",
      'echo "unverified extraction" >&2',
      "exit 97",
    ]);
  }
  const result = runStep(securityStep("Install security scanners"), root, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    RUNNER_ARCH: arch,
    RUNNER_TEMP: root,
    GITHUB_PATH: publishedPath,
  });
  expect(result.status, result.stderr).toBe(1);
  expect(existsSync(publishedPath)).toBe(false);
  expect(result.stderr).not.toContain("unverified extraction");
  expect(result.stdout).toContain(`${installerPath}: OK`);
  if (target && platform) {
    expect(readFileSync(downloads, "utf8").split("\n").filter(Boolean)).toEqual([
      `https://github.com/j178/prek/releases/download/v0.6.2/prek-${target}.tar.gz`,
      `https://files.pythonhosted.org/packages/py3/z/zizmor/zizmor-1.31.1-py3-none-${platform}.whl`,
    ]);
    expect(readFileSync(checksums, "utf8").trim().split("\n")).toEqual([
      expect.stringMatching(new RegExp(`^[a-f0-9]{64}  prek-${target}\\.tar\\.gz$`, "u")),
      expect.stringMatching(
        new RegExp(`^[a-f0-9]{64}  zizmor-1\\.31\\.1-py3-none-${platform}\\.whl$`, "u"),
      ),
    ]);
  } else {
    expect(result.stderr).toContain("Unsupported security-fast runner architecture: unsupported");
    expect(existsSync(downloads)).toBe(false);
    expect(existsSync(checksums)).toBe(false);
  }
});

it("generates the exact local-only scanner contract from trusted policy", () => {
  const checkoutHarness = securityStep("Checkout trusted CI harness");
  const prepare = securityStep("Prepare trusted scanner config");
  const install = securityStep("Install security scanners");
  const detect = securityStep("Detect committed private keys");
  const zizmor = securityStep("Audit changed GitHub workflows with zizmor");

  expect(checkoutHarness.with).toMatchObject({
    ref: "${{ github.workflow_sha }}",
    "persist-credentials": false,
  });
  expectIncludes(checkoutHarness.with?.["sparse-checkout"], [
    ".github/zizmor.yml",
    scannerPath,
    ".github/actions",
  ]);
  expect(securitySteps.some((step) => step.name === "Resolve Python runtime")).toBe(false);
  const installerDigest = createHash("sha256").update(installerSource).digest("hex");
  expectIncludes(install.run, [
    `${installerDigest}  .ci-harness/${installerPath}`,
    "sha256sum --check --strict",
    `bash .ci-harness/${installerPath}`,
  ]);
  expect(install.run!.indexOf("sha256sum --check --strict")).toBeLessThan(
    install.run!.indexOf(`bash .ci-harness/${installerPath}`),
  );
  expectIncludes(installerSource, [
    "releases/download/v0.6.2/",
    "zizmor-1.31.1.data/scripts/zizmor",
    "sha256sum -c -",
  ]);
  expect(`${installerSource}\n${install.run}\n${zizmor.run}`).not.toMatch(
    /\bpython[\d.]*\b|\bpip\b|\bpre-commit run\b/u,
  );
  expect(prepare.run).not.toMatch(/origin\/|BASE_REF|PRE_COMMIT_CONFIG_PATH:-/u);
  expect(detect.run).toBe('node "$PRIVATE_KEY_SCANNER_PATH"');
  expect(securityStepIndex("Setup Node.js")).toBeLessThan(securityStepIndex(detect.name!));
  expect(securityStepIndex(install.name!)).toBeLessThan(securityStepIndex(detect.name!));
  expect(zizmor.run).toContain(localGitCommand);

  const fixture = createFixture();
  const prepared = fixture.prepare("pull_request");
  expect(prepared.result.status, `${prepared.result.stdout}${prepared.result.stderr}`).toBe(0);
  const configPath = expectDefined(
    prepared.githubEnvironment.PRE_COMMIT_CONFIG_PATH,
    "scanner config path was not published",
  );
  const config = parse(readFileSync(configPath, "utf8"));
  const expectedHook = {
    id: "zizmor",
    name: "zizmor",
    entry: "zizmor",
    language: "system",
    types: ["yaml"],
    files: String.raw`(\.github/(workflows/.*|dependabot.ya?ml))|(action\.ya?ml)$`,
    require_serial: true,
    args: [
      "--config",
      join(fixture.runnerTemp, "zizmor.yml"),
      "--persona=regular",
      "--min-severity=medium",
      "--min-confidence=medium",
    ],
    exclude: "^(vendor/|apps/swabble/)",
  };
  expect(config.repos).toEqual([{ repo: "local", hooks: [expectedHook] }]);
  expect(fixture.read("zizmor.yml")).toBe("rules:\n  trusted-base: {}\n");
  expect(readFileSync(configPath, "utf8")).not.toContain("example.invalid");

  const trustedScanner = prepared.githubEnvironment.PRIVATE_KEY_SCANNER_PATH;
  expect(trustedScanner).toBe(join(fixture.runnerTemp, "detect-private-keys.mts"));
  expect(readFileSync(trustedScanner!)).toEqual(fixture.realScanner);

  const scanned = fixture.run(detect, prepared.githubEnvironment);
  expect(scanned.status).toBe(1);
  expectIncludes(scanned.stderr, [
    "Private key found: leaked.pem (BEGIN RSA PRIVATE KEY)",
    "[detect-private-keys] FAILED (exit 1)",
  ]);
});

it.each(["policy", "scanner"] as const)("fails closed for a missing exact-base %s", (missing) => {
  const fixture = createFixture();
  let base = fixture.missingPolicySha;
  if (missing === "scanner") {
    fixture.write({ ".github/zizmor.yml": "rules:\n  trusted-base: {}\n" });
    fixture.git("rm", "-q", "--cached", scannerPath);
    fixture.git("add", ".github/zizmor.yml");
    fixture.git("commit", "-m", "base without scanner");
    base = fixture.git("rev-parse", "HEAD");
  }
  const rejected = fixture.prepare("pull_request", base);
  expect(rejected.result.status).not.toBe(0);
  expect(`${rejected.result.stdout}${rejected.result.stderr}`).toContain(
    `trusted ${missing === "scanner" ? "private-key scanner" : "zizmor policy"} unavailable`,
  );
  expect(rejected.githubEnvironment).toEqual({});
  if (missing === "scanner") {
    expect(existsSync(join(fixture.runnerTemp, "detect-private-keys.mts"))).toBe(false);
  }
});

it.each(["push", "workflow_dispatch"] as const)("trusts the harness for %s", (eventName) => {
  const fixture = createFixture();
  const prepared = fixture.prepare(eventName);
  expect(prepared.result.status, `${prepared.result.stdout}${prepared.result.stderr}`).toBe(0);
  expect(fixture.read("zizmor.yml")).toBe("rules:\n  trusted-harness: {}\n");
  expect(readFileSync(join(fixture.runnerTemp, "detect-private-keys.mts"))).toEqual(
    fixture.realScanner,
  );
});
