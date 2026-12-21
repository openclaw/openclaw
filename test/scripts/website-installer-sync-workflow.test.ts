import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const workflow = readFileSync(".github/workflows/website-installer-sync.yml", "utf8");
type Step = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: { script?: string };
};
const config = parse(workflow) as {
  concurrency: { "cancel-in-progress": string };
  jobs: Record<string, { if?: string; needs?: string[]; steps: Step[] }>;
};
const scopedJobs = Object.keys(config.jobs).filter(
  (job) => !["scope", "sync-website"].includes(job),
);
const unixJobs = scopedJobs.filter((job) => !["static", "windows-installer"].includes(job));
function stepRun(job: string, name: string) {
  const run = config.jobs[job]?.steps.find((step) => step.name === name)?.run;
  if (!run) {
    throw new Error(`Missing installer step: ${job}/${name}`);
  }
  return run;
}
function shell(root: string, script: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", script], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, BASH_ENV: "", ENV: "", ...env },
  });
}

function publicationFixture() {
  const root = tempDirs.make("installer-publication-");
  const work = path.join(root, "work");
  mkdirSync(work);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), content);
  };
  git("init", "--bare", "--quiet", path.join(root, "remote.git"));
  git("init", "--quiet", "--initial-branch=main");
  git("remote", "add", "origin", path.join(root, "remote.git"));
  write("scripts/install.sh", "old source\n");
  write("public/install.sh", "old installer\n");
  write("README.md", "website\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  git("push", "--quiet", "origin", "HEAD:main");
  return { root: work, git, write, base: git("rev-parse", "HEAD") };
}

describe("website installer sync workflow", () => {
  it.each([
    { job: "static", step: "Shell syntax", prefix: "dist/installers" },
    { job: "sync-website", step: "Verify website with synced installers", prefix: "public" },
  ])("parses both shell artifacts in $job before continuing", ({ job, step, prefix }) => {
    const run = stepRun(job, step);
    const root = tempDirs.make("installer-workflow-syntax-");
    const directory = path.join(root, prefix);
    mkdirSync(directory, { recursive: true });
    const installers = ["install.sh", "install-cli.sh"];
    const verify = () => shell(root, `shellcheck() { exit 0; }\n${run}`);
    for (const installer of installers) {
      writeFileSync(path.join(directory, installer), "#!/bin/bash\ntrue\n");
    }
    const valid = verify();
    expect(valid.status, valid.stderr).toBe(0);
    for (const installer of installers) {
      writeFileSync(path.join(directory, installer), "#!/bin/bash\nif then\n");
      const invalid = verify();
      expect(invalid.status, installer).not.toBe(0);
      expect(invalid.stderr).toContain(installer);
      writeFileSync(path.join(directory, installer), "#!/bin/bash\ntrue\n");
    }
  });

  it.each([
    ["installed", 0, 0, ["create-user"]],
    ["missing", 1, 0, ["install", "create-user"]],
    ["install failure", 1, 42, ["install"]],
  ] as const)("prepares %s Fedora prerequisites", (_, rpmCode, dnfCode, output) => {
    const root = tempDirs.make("fedora-workflow-prerequisites-");
    const result = shell(
      root,
      `timeout() { shift 2; "$@"; }
docker() { /bin/bash -se; }
rpm() { [[ "$*" == "-q sudo shadow-utils" ]] || return 64; return ${rpmCode}; }
dnf() { [[ "$*" == "install -y -q sudo shadow-utils" ]] || return 64; printf 'install\\n'; return ${dnfCode}; }
useradd() { printf 'create-user\\n'; exit 0; }
export -f timeout docker rpm dnf useradd
${stepRun("fedora-installer", "install.sh on Fedora")}`,
      { PATH: root, INSTALL_USER: "non-root" },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(dnfCode);
    expect(result.stdout.trim().split(/\r?\n/u)).toEqual(output);
  });

  it.each(["root", "non-root"])("retains DNF diagnostics for killed %s containers", (user) => {
    const root = tempDirs.make("fedora-workflow-diagnostics-");
    const env = { RUNNER_TEMP: root, INSTALL_USER: user };
    expect(config.jobs["fedora-installer"]?.steps).toContainEqual(
      expect.objectContaining({ name: "Fedora package-manager diagnostics", if: "failure()" }),
    );
    const install = shell(
      root,
      `timeout() { shift 2; "$@"; }
docker() {
  for argument in "$@"; do
    if [[ "$argument" == *:/var/log ]]; then
      directory="\${argument%:/var/log}"
      mkdir -p "$directory"
      printf 'librepo: fixture mirror connection stalled\\n' > "$directory/dnf5.log"
    fi
  done
  return 137
}
${stepRun("fedora-installer", "install.sh on Fedora")}`,
      env,
    );
    expect(install.status, install.stderr).toBe(137);
    const diagnostics = shell(
      root,
      `sudo() { "$@"; }\n${stepRun("fedora-installer", "Fedora package-manager diagnostics")}`,
      env,
    );
    expect(diagnostics.status, diagnostics.stderr).toBe(0);
    expect(diagnostics.stdout).toContain("librepo: fixture mirror connection stalled");
  });

  it("bounds every installer container with a kill-after timeout", () => {
    const runs = Object.values(config.jobs).flatMap((job) =>
      job.steps.flatMap((step) => step.run?.split("\n") ?? []),
    );
    const containers = runs.filter((line) => line.includes("docker run"));
    expect(containers.length).toBeGreaterThan(0);
    for (const line of containers) {
      expect(line.trim()).toMatch(/^timeout --kill-after=\d+s \d+m docker run --rm\b/u);
    }
  });

  it("syncs verified scripts to openclaw.ai only after all installer checks pass", () => {
    expect(config.jobs["sync-website"]?.needs?.toSorted()).toEqual(scopedJobs.toSorted());
    expect(workflow).toContain("OPENCLAW_GH_TOKEN: ${{ secrets.OPENCLAW_GH_TOKEN }}");
    expect(workflow).toContain("token: ${{ env.OPENCLAW_GH_TOKEN }}");
  });

  it("authenticates the website build's GitHub release lookup", () => {
    const build = config.jobs["sync-website"]?.steps.find(
      (step) => step.name === "Verify website with synced installers",
    );
    expect(build?.env?.GITHUB_TOKEN).toBe("${{ github.token }}");
  });
});

describe("installer PR publication", () => {
  it.each(["push", "workflow_dispatch", "pull_request"])(
    "keeps in-flight publication alive for %s events",
    (eventName) => {
      const expression = config.concurrency["cancel-in-progress"].replace(
        /^\$\{\{\s*|\s*\}\}$/gu,
        "",
      );
      const cancel = compileFunction(`return (${expression});`, ["github"])({
        event_name: eventName,
      });
      expect(cancel).toBe(eventName === "pull_request");
    },
  );

  it.each([
    { file: "scripts/install.sh", allowed: false },
    { file: "README.md", allowed: true },
  ])(
    "admits delayed source only when installer inputs stayed current: $file",
    ({ file, allowed }) => {
      const fixture = publicationFixture();
      fixture.write(file, "new source\n");
      fixture.git("add", file);
      fixture.git("commit", "--quiet", "-m", "new main");
      fixture.git("push", "--quiet", "origin", "HEAD:main");
      const result = shell(
        fixture.root,
        stepRun("sync-website", "Admit current installer source"),
        {
          GITHUB_SHA: fixture.base,
        },
      );
      expect(result.status === 0, result.stderr).toBe(allowed);
    },
  );

  it.each(["merged", "uncertain merge", "delayed checks", "pending", "moved", "wrong payload"])(
    "requires the validated tree and an actual merged PR: %s",
    (scenario) => {
      const fixture = publicationFixture();
      fixture.git("checkout", "--quiet", "-b", "automation/installer-sync");
      fixture.write("public/install.sh", "validated installer\n");
      fixture.git("add", ".");
      fixture.git("commit", "--quiet", "-m", "installer update");
      const validatedTree = fixture.git("rev-parse", "HEAD^{tree}");
      if (scenario === "wrong payload") {
        fixture.write("public/install.sh", "unvalidated installer\n");
        fixture.git("add", ".");
        fixture.git("commit", "--quiet", "-m", "changed payload");
      }
      const head = fixture.git("rev-parse", "HEAD");
      fixture.git("push", "--quiet", "origin", "HEAD:automation/installer-sync");
      const result = shell(
        fixture.root,
        `SECONDS=0
sleep() { SECONDS=$((SECONDS + $1)); }
gh() {
  if [[ "$1 $2" == "pr merge" ]]; then
    [[ "$*" == *"--squash --match-head-commit $PR_HEAD" ]] || return 64
    git checkout --quiet main
    git merge --squash "$PR_HEAD"
    git -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit --quiet -m "squash fixture"
    git push --quiet origin HEAD:main
    if [[ "$SCENARIO" == "uncertain merge" ]]; then return 1; fi
  elif [[ "$*" == *"headRefOid,mergeStateStatus,state"* ]]; then
    if [[ "$SCENARIO" == moved ]]; then
      printf 'moved-head\\tCLEAN\\tOPEN\\n'
    elif [[ "$SCENARIO" == pending || ( "$SCENARIO" == "delayed checks" && "$SECONDS" -lt 552 ) ]]; then
      printf '%s\\tBLOCKED\\tOPEN\\n' "$PR_HEAD"
    else
      printf '%s\\tCLEAN\\tOPEN\\n' "$PR_HEAD"
    fi
  elif [[ "$*" == *"headRefOid,state,mergeCommit"* ]]; then
    remote=$(git rev-parse origin/main)
    if [[ "$(git rev-parse "$remote^{tree}")" == "$VALIDATED_TREE" ]]; then
      printf '%s\\tMERGED\\t%s\\n' "$PR_HEAD" "$remote"
    else
      printf '%s\\tOPEN\\t\\n' "$PR_HEAD"
    fi
  else
    return 65
  fi
}
${stepRun("sync-website", "Merge and verify installer sync")}`,
        { PR_NUMBER: "1", PR_HEAD: head, VALIDATED_TREE: validatedTree, SCENARIO: scenario },
      );
      const merged = ["merged", "uncertain merge", "delayed checks"].includes(scenario);
      expect(result.status === 0, result.stderr).toBe(merged);
      if (merged) {
        expect(fixture.git("rev-parse", "origin/main")).not.toBe(head);
        expect(fixture.git("rev-parse", "origin/main^{tree}")).toBe(validatedTree);
        expect(result.stdout).toContain("Verified installer sync:");
      } else {
        expect(fixture.git("rev-parse", "origin/main")).toBe(fixture.base);
      }
    },
  );
});

describe("installer platform admission", () => {
  const script = config.jobs.scope?.steps.find((step) => step.id === "scope")?.with?.script;
  if (!script) {
    throw new Error("Missing installer platform selection");
  }
  const execute = compileFunction(`return (async () => {\n${script}\n})();`, [
    "context",
    "core",
    "exec",
    "process",
  ]) as (...args: unknown[]) => Promise<void>;

  type Selection = { event?: string; cwd?: string; checkout?: string; diffExitCodes?: number[] };
  async function select(options: Selection = {}) {
    const outputs: Record<string, string> = {};
    let diffCalls = 0;
    await execute(
      { eventName: options.event ?? "pull_request" },
      {
        setOutput: (key: string, value: string) => {
          outputs[key] = value;
        },
        info() {},
        warning() {},
      },
      {
        getExecOutput: async (command: string, args: string[]) => {
          const exitCode = options.diffExitCodes?.[diffCalls++];
          return {
            exitCode: exitCode ?? spawnSync(command, args, { cwd: options.cwd }).status ?? 128,
          };
        },
      },
      { env: { INSTALLER_CHECKOUT_OUTCOME: options.checkout ?? "success" } },
    );
    const needs = { scope: { result: "success", outputs } };
    const evaluate = (guard: string, cancelled = false) =>
      compileFunction(`return (${guard.replace(/^\$\{\{\s*|\s*\}\}$/gu, "")});`, [
        "needs",
        "cancelled",
      ])(needs, () => cancelled) as boolean;
    const jobs = Object.fromEntries(
      scopedJobs.map((job) => [job, evaluate(config.jobs[job]!.if!)]),
    );
    const staticSteps = Object.fromEntries(
      config.jobs
        .static!.steps.filter((step) => step.if)
        .map((step) => [step.name, evaluate(step.if!)]),
    );
    return { outputs, jobs, staticSteps, diffCalls, evaluate };
  }

  it.each([
    { file: "scripts/install.ps1", unix: false, windows: true },
    { file: "test/scripts/install-ps1-entrypoint.ps1", unix: false, windows: true },
    { file: "scripts/install.sh", unix: true, windows: false },
    { file: ".github/workflows/website-installer-sync.yml", unix: true, windows: true },
    { file: "scripts/install.ps1", moveTo: "retired.ps1", unix: false, windows: true },
    { file: "retired.ps1", moveTo: "scripts/install.ps1", unix: false, windows: true },
  ])("routes the tested event tree for $file (move: $moveTo)", async (scenario) => {
    const cwd = tempDirs.make("installer-platform-scope-");
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
        {
          cwd,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        },
      );
    const original = path.join(cwd, scenario.file);
    mkdirSync(path.dirname(original), { recursive: true });
    writeFileSync(original, "base\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "base");
    if ("moveTo" in scenario && scenario.moveTo) {
      mkdirSync(path.dirname(path.join(cwd, scenario.moveTo)), { recursive: true });
      git("mv", scenario.file, scenario.moveTo);
    } else {
      writeFileSync(original, "changed\n");
    }
    git("add", ".");
    git("commit", "-qm", "event tree");
    const result = await select({ cwd });
    expect(result.outputs).toEqual({
      unix: String(scenario.unix),
      windows: String(scenario.windows),
    });
    for (const job of unixJobs) {
      expect(result.jobs[job], job).toBe(scenario.unix);
    }
    expect(result.jobs["windows-installer"]).toBe(scenario.windows);
    expect(result.staticSteps["Shell syntax"]).toBe(scenario.unix);
    expect(result.staticSteps["PowerShell syntax"]).toBe(scenario.windows);
    expect(result.jobs.static).toBe(true);
    expect(result.evaluate(config.jobs["windows-installer"]!.if!, true)).toBe(false);
  });

  it.each([
    { event: "push" },
    { checkout: "failure", diffExitCodes: [] },
    { diffExitCodes: [128] },
  ])("keeps full validation for unrestricted or unavailable scope: %j", async (options) => {
    const result = await select(options);
    if ("event" in options) {
      expect(result.diffCalls).toBe(0);
    }
    expect(result.outputs).toEqual({ unix: "true", windows: "true" });
    expect(Object.values(result.jobs).every(Boolean)).toBe(true);
    expect(Object.values(result.staticSteps).every(Boolean)).toBe(true);
  });
});
