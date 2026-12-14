import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { runWorkflowShellScript } from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const workflow = parse(fs.readFileSync(".github/workflows/ci.yml", "utf8"), {
  maxAliasCount: 10000,
});
function step(job: string, name: string): string {
  const selected = workflow.jobs[job].steps.find((entry: { name: string }) => entry.name === name);
  if (!selected?.run) {
    throw new Error(`Missing ${job}/${name}`);
  }
  return selected.run;
}

const [expectedBase, expectedCandidate, merge, fork] = ["a", "b", "c", "d"].map((digit) =>
  digit.repeat(40),
);
function compare(gh: string, merged = false) {
  const root = tempDirs.make("openclaw-ci-ratchet-base-");
  const output = path.join(root, "output");
  const apiLog = path.join(root, "api");
  const run = runWorkflowShellScript(
    `${gh}\n${step("preflight", "Resolve checkout comparison base")}`,
    {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        BASE_SHA: expectedBase,
        CHECKOUT_SHA: merged ? merge : expectedCandidate,
        DIFF_HEAD_SHA: merge,
        API_LOG: apiLog,
        FORK_SHA: fork,
      },
    },
  );
  expect(run.error).toBeUndefined();
  return { run, output, apiLog };
}

it.each([false, true])("resolves the actual checkout comparison (merge tree=%s)", (merged) => {
  const { run, output, apiLog } = compare(
    'gh() { printf "%s\\n" "$*" >> "$API_LOG"; printf "%s\\n" "$FORK_SHA"; }',
    merged,
  );
  expect(run.status, run.stderr).toBe(0);
  expect(fs.readFileSync(output, "utf8")).toBe(`sha=${merged ? expectedBase : fork}\n`);
  if (merged) {
    expect(fs.existsSync(apiLog)).toBe(false);
  } else {
    expect(fs.readFileSync(apiLog, "utf8")).toBe(
      `api --method GET repos/openclaw/openclaw/compare/${expectedBase}...${expectedCandidate} --jq .merge_base_commit.sha\n`,
    );
  }
});

it("refuses an unavailable API ancestor without publishing a fallback", () => {
  const { run, output } = compare("gh() { return 1; }");
  expect(run.status, run.stderr).toBe(1);
  expect(fs.existsSync(output)).toBe(false);
});

it.each([
  { name: "aggregate without retired max-lines", aggregate: true, maxLines: false, status: 0 },
  { name: "historical max-lines", aggregate: false, maxLines: true, status: 0 },
  { name: "missing historical max-lines", aggregate: false, maxLines: false, status: 1 },
])("admits the ratchet commands owned by $name", ({ aggregate, maxLines, status }) => {
  const root = tempDirs.make("openclaw-ci-ratchet-commands-");
  const commandLog = path.join(root, "commands");
  const gitOptions = { cwd: root, env: createNestedGitEnv(), encoding: "utf8" as const };
  execFileSync("git", ["init", "-q"], gitOptions);
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    ],
    gitOptions,
  );
  const base = execFileSync("git", ["rev-parse", "HEAD"], gitOptions).trim();
  fs.mkdirSync(path.join(root, ".ci-harness/scripts"), { recursive: true });
  fs.copyFileSync(
    "scripts/ci-collect-checks.sh",
    path.join(root, ".ci-harness/scripts/ci-collect-checks.sh"),
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      scripts: {
        "check:assertion-safety": "",
        "check:database-worker-ratchet": "",
        "check:database-dialect-ratchet": "",
        "check:test-timeout-race-ratchet": "",
        "check:test-mock-exports": "",
        "config:docs:check": "",
        "plugins:inventory:check": "",
        ...(aggregate ? { "check:baseline-ratchets": "" } : {}),
        ...(maxLines ? { "check:max-lines-ratchet": "" } : {}),
      },
    }),
  );
  const run = runWorkflowShellScript(
    `pnpm() { printf '%s\\n' "$1" >> "$COMMAND_LOG"; }
${step("checks-baseline-ratchets", "Run baseline ratchets")}`,
    {
      cwd: root,
      env: {
        ...createNestedGitEnv(),
        COMMAND_LOG: commandLog,
        RATCHET_BASE_REF: base,
        RATCHET_PR_HEAD_SHA: "",
      },
    },
  );
  expect(run.status, run.stderr).toBe(status);
  const commands = fs.existsSync(commandLog)
    ? fs.readFileSync(commandLog, "utf8").trim().split("\n")
    : [];
  if (status !== 0) {
    expect(run.stderr).toContain("check:max-lines-ratchet");
    expect(commands).toEqual([]);
  } else if (aggregate) {
    expect(commands).toEqual(["check:baseline-ratchets"]);
  } else {
    expect(commands[0]).toBe("check:max-lines-ratchet");
    expect(commands).not.toContain("check:baseline-ratchets");
  }
});

it.skipIf(process.platform !== "linux").each([false, true])(
  "admits an ordinary depth-one merge with its target parser (historical=%s)",
  (historical) => {
    const source = tempDirs.make("openclaw-ci-ratchet-history-");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        env: createNestedGitEnv(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git(source, "init", "-b", "main");
    git(source, "commit", "--allow-empty", "-m", "base");
    const base = git(source, "rev-parse", "HEAD");
    git(source, "checkout", "-b", "candidate");
    git(source, "commit", "--allow-empty", "-m", "candidate");
    git(source, "checkout", "main");
    git(source, "merge", "--no-ff", "candidate", "-m", "merge");
    const root = tempDirs.make("openclaw-ci-ratchet-shallow-");
    git(root, "clone", "--depth=1", pathToFileURL(source).href, ".");
    git(root, "fetch", "--depth=1", "origin", `${base}:refs/remotes/origin/ci-ratchet-base`);
    expect(spawnSync("git", ["merge-base", "HEAD", base], { cwd: root }).status).not.toBe(0);
    fs.mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/lib/shrink-ratchet.mts"),
      historical
        ? 'export function parseRatchetArgs(args) { if (args.includes("--no-merge-base")) throw new Error("Unknown argument"); return { base: args[1] }; }\n'
        : fs.readFileSync("scripts/lib/shrink-ratchet.mts", "utf8"),
    );
    const result = runWorkflowShellScript(
      `set -euo pipefail
source '${path.resolve("scripts/ci-collect-checks.sh")}'
prepare_ratchet_base_args '${base}'
printf '%s\\n' "\${ratchet_base_args[@]}"`,
      { cwd: root, env: createNestedGitEnv() },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "--base",
      base,
      ...(historical ? [] : ["--no-merge-base"]),
    ]);
  },
);
