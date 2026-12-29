import {
  execFileSync,
  spawn,
  spawnSync,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withNodeRuntimePath } from "../../node-runtime-env.mjs";
import {
  type DependencyInputAudit,
  projectDependencyInputs,
} from "../../scripts/pr-lib/materialize-dependencies.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createIndependentPrFixtureEnv } from "./pr-wrapper.test-support.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const bash = process.platform === "darwin" ? "/bin/bash" : "bash";
const node = requireNodeTool("node");
const helper = path.resolve("scripts/pr-lib/worktree-recovery.mjs");
const common = path.resolve("scripts/pr-lib/common.sh");
const operation = path.resolve("scripts/pr-lib/operation-lock.sh");
// File-backed helpers preserve Bash 3.2's source stack; anonymous -c helpers
// can pop their caller's BASH_SOURCE frame when they return.
const worktreeOwner = path.resolve("scripts/pr-lib/worktree.sh");
const wrapper = readFileSync("scripts/pr", "utf8");
const workflow = wrapper.split("<<'EOF_WRAPPER_GIT'\n")[1]?.split("\nEOF_WRAPPER_GIT")[0];
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Only the holder scan's external transport is replaced. Git, native locks,
// restoration, and other child processes retain their real implementations.
function writeHolderScan(directory: string, scenario: string, target = "/unrelated") {
  const preload = path.join(directory, `holder-${scenario}.cjs`);
  writeFileSync(
    preload,
    `const cp = require('node:child_process');
const original = cp.spawnSync;
cp.spawnSync = function(command, args, ...rest) {
  if (command !== 'lsof' || !Array.isArray(args) ||
      args.length !== 2 || args[0] !== '-nP' || args[1] !== '-Fpcfn0') {
    return original.call(this, command, args, ...rest);
  }
  const scenario = ${JSON.stringify(scenario)};
  const pid = scenario === 'self' ? String(process.pid) : '2147483647';
  const target = ${JSON.stringify(target)};
  const result = {status: 0, signal: null, error: undefined,
    stdout: Buffer.from('p' + pid + '\\x00cfixture\\x00fcwd\\x00n' + target + '\\x00\\n'),
    stderr: Buffer.alloc(0)};
  if (scenario === 'stderr') result.stderr = Buffer.from('inspection incomplete');
  if (scenario === 'nonzero') result.status = 1;
  if (scenario === 'signal') { result.status = null; result.signal = 'SIGTERM'; }
  if (['ENOENT', 'ETIMEDOUT', 'ENOBUFS'].includes(scenario)) {
    result.status = null;
    result.error = Object.assign(new Error(scenario), {code: scenario});
  }
  return result;
};
require('node:module').syncBuiltinESMExports();
`,
  );
  return preload;
}

async function fixture(
  options: {
    relocated?: boolean;
    profile?: "present" | "missing";
    bulk?: boolean;
    comment?: "confirmed" | "uncertain";
    workflowInputs?: boolean;
    liveHolders?: boolean;
  } = {},
) {
  const directory = realpathSync(temps.make("pr-worktree-recovery-"));
  const root = path.join(directory, "repo");
  mkdirSync(root);
  // Bootstrap and shell children run in Node even when Vitest itself uses Bun.
  const env = withNodeRuntimePath(
    {
      ...createIndependentPrFixtureEnv(),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    node,
  );
  // Fixture scans exercise the real recovery parser and guard without requiring
  // a complete host-wide process inspection. The live-holder test opts out.
  const holderScan = options.liveHolders ? "" : writeHolderScan(directory, "complete");
  const githubCalls = path.join(directory, "github-calls.jsonl");
  if (options.comment) {
    const github = path.join(directory, "fixture-gh.cjs");
    // Only the external identity/POST transport is fake; the real comment
    // producer must persist its commenting/commented lifecycle itself.
    writeFileSync(
      github,
      `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(githubCalls)}, JSON.stringify(args) + '\\n');
if (JSON.stringify(args) === JSON.stringify(['api', 'user', '--include'])) {
  process.stdout.write('HTTP/2.0 200 OK\\n\\n{"login":"fixture"}\\n');
} else {
  assert.deepEqual(args, ['api', 'graphql', '--hostname', 'github.com',
    '-f', 'subject=PR_fixture',
    '-f', 'body=Fixture cleanup complete.\\n\\n<!-- openclaw-merge:00000000-0000-4000-8000-000000000042 -->',
    '-f', 'query=mutation($subject:ID!,$body:String!){addComment(input:{subjectId:$subject,body:$body}){commentEdge{node{url}}}}']);
  process.stdout.write(JSON.stringify(${JSON.stringify(
    options.comment === "confirmed"
      ? {
          data: {
            addComment: {
              commentEdge: {
                node: { url: "https://github.com/fixture/repo/pull/42#issuecomment-1" },
              },
            },
          },
        }
      : { errors: [{ message: "Fixture comment outcome uncertain" }] },
  )}));
}
`,
      { mode: 0o755 },
    );
    env.OPENCLAW_GH_BIN = github;
  }
  // The native lock probes -$$, so each fixture shell must own its process group.
  const ownedShellOptions = {
    env,
    encoding: "utf8",
    detached: true,
  } satisfies SpawnOptions & SpawnSyncOptionsWithStringEncoding;
  const git = (args: string[], cwd = root) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const assertOperationReleased = (
    operationName: string,
    result: { status: number | null; signal: NodeJS.Signals | null; stderr: string },
  ) => {
    const lock = spawnSync(
      "git",
      [
        "-C",
        root,
        "for-each-ref",
        "--format=%(objectname) %(symref)",
        "--",
        "refs/openclaw/pr-operation-locks/42",
      ],
      { env, encoding: "utf8" },
    );
    const diagnostic = JSON.stringify({
      operation: operationName,
      ...result,
      lock: lock.stdout,
      lockError: lock.stderr,
    });
    expect(lock.status, diagnostic).toBe(0);
    expect(lock.stderr, diagnostic).toBe("");
    expect(lock.stdout.trim(), diagnostic).toBe("");
  };
  git(["init", "-qb", "main"]);
  git(["config", "user.name", "Recovery Fixture"]);
  git(["config", "user.email", "recovery@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", "/dev/null"]);
  git(["remote", "add", "origin", root]);
  writeFileSync(path.join(root, ".gitignore"), ".local/\n");
  writeFileSync(path.join(root, ".gitattributes"), "*.txt text eol=crlf\n");
  writeFileSync(path.join(root, "survivor.txt"), "keep me\n");
  mkdirSync(path.join(root, "removed"));
  writeFileSync(path.join(root, "removed", "text.txt"), "restored text\n");
  writeFileSync(path.join(root, "removed", "execute.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  symlinkSync("text.txt", path.join(root, "removed", "link"));
  if (options.profile) {
    mkdirSync(path.join(root, ".openclaw/worktree-profiles"), { recursive: true });
    writeFileSync(path.join(root, ".openclaw/worktree-profiles/gateway"), "[profile]\n");
  }
  if (options.bulk) {
    writeFileSync(path.join(root, "removed/bulk.bin"), Buffer.alloc(2 * 1024 * 1024));
  }
  if (options.workflowInputs) {
    // These committed files are input data for the real workflow comparison.
    // Every recovery operation still executes the actual native helper.
    const files = {
      "scripts/pr": "#!/bin/bash\n",
      "scripts/pr-lib/wrapper-components.txt": "scripts/dependency-hook.mjs\n",
      "scripts/pr-lib/dependency-inputs.json": readFileSync(
        "scripts/pr-lib/dependency-inputs.json",
        "utf8",
      ),
      "scripts/pr-lib/owner.mjs": "export const owner = 1;\n",
      "scripts/dependency-hook.mjs": "export const hook = 1;\n",
      "scripts/generate-control-ui-validators.mts": "export const validator = 1;\n",
      "openclaw.mjs": "#!/usr/bin/env node\n",
      "package.json": "{}\n",
      "packages/gateway-protocol/package.json": "{}\n",
      "packages/café/package.json": "{}\n",
      "packages/gateway-protocol/src/native.ts": "export const native = 1;\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "pnpm-workspace.yaml": "packages: []\n",
      ".npmrc": "node-linker=isolated\n",
      "patches/native.patch": "original patch\n",
    };
    for (const [name, contents] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), contents);
    }
  }
  git(["add", "."]);
  git(["commit", "-qm", "recovery source"]);
  const head = git(["rev-parse", "HEAD"]);
  git(["update-ref", "refs/remotes/origin/main", head]);
  const admitted = spawnSync(
    node,
    ["--input-type=module", "-", "git", "workflow-admit", root, "42", head, ""],
    { cwd: root, env, input: workflow, encoding: "utf8" },
  );
  expect(admitted.status, admitted.stderr).toBe(0);
  const binding = admitted.stdout.trim();
  const worktreeParent = options.relocated
    ? path.join(directory, "native-workspaces")
    : path.join(root, ".worktrees");
  mkdirSync(worktreeParent);
  if (options.relocated) {
    symlinkSync(worktreeParent, path.join(root, ".worktrees"));
  }
  const worktree = path.join(worktreeParent, "pr-42");
  git(["worktree", "add", "-qb", "pr-42-prep", worktree, head]);
  const admin = git(["-C", worktree, "rev-parse", "--absolute-git-dir"]);
  const index = path.join(admin, "index");
  const plan = path.join(directory, "plan.json");
  const record = {
    version: 1,
    repo: {
      id: "R_fixture",
      nameWithOwner: "fixture/repo",
      url: "https://github.com/fixture/repo",
    },
    pr: 42,
    prId: "PR_fixture",
    base: "main",
    head,
    localHead: head,
    main: head,
    method: "squash",
    route: "immediate",
    attempt: "00000000-0000-4000-8000-000000000042",
    phase: "merged",
    accepted: true,
    landed: head,
  };
  // The real retained-outcome producer owns the fixture receipt and its parents.
  const produced = spawnSync(
    bash,
    [
      "-c",
      [
        "set -eu",
        'source "$5"',
        'source "$1"',
        'source "$2"',
        'fixture_root="$3"',
        'canonical_repo_root="$fixture_root"',
        'cd "$fixture_root"',
        "acquire_pr_operation_lock 42",
        "trap release_pr_operation_lock EXIT",
        "MERGE_OUTCOME_REF=refs/openclaw/pr-merge-outcomes/42",
        'MERGE_OUTCOME_OID=""',
        'MERGE_OUTCOME_RECORD=""',
        'merge_outcome_write "$4"',
        ...(options.comment
          ? [
              "MERGE_REPO_HOST=github.com",
              "MERGE_TRANSPORT=graphql",
              'merge_outcome_post_comment 42 "Fixture cleanup complete."',
            ]
          : []),
      ].join("\n"),
      "outcome-fixture",
      operation,
      common,
      root,
      JSON.stringify(record),
      worktreeOwner,
    ],
    ownedShellOptions,
  );
  expect(produced.status, produced.stdout + produced.stderr).toBe(
    options.comment === "uncertain" ? 1 : 0,
  );
  assertOperationReleased("outcome producer", produced);
  const outcome = git(["rev-parse", "refs/openclaw/pr-merge-outcomes/42"]);
  const preserved = () => ({
    head: git(["rev-parse", "HEAD"], worktree),
    branch: git(["branch", "--show-current"], worktree),
    index: sha(readFileSync(index)),
    binding: git(["rev-parse", "refs/openclaw/pr-workflow-bindings/42"]),
    outcome: git(["rev-parse", "refs/openclaw/pr-merge-outcomes/42"]),
    survivor: readFileSync(path.join(worktree, "survivor.txt")),
    survivorInode: lstatSync(path.join(worktree, "survivor.txt")).ino,
  });
  const run = async (
    mode: "plan" | "apply",
    selectedSeal = "",
    preload = "",
    releaseLock = false,
    throughAdapter = false,
    selectedWorkflow = head,
    supervised?: "release" | "retain",
  ) => {
    const shellArgs = [
      "-c",
      [
        "set -eu",
        'source "${11}"',
        'source "$1"',
        'source "${10}"',
        'fixture_root="$2"',
        'canonical_repo_root="$fixture_root"',
        'cd "$fixture_root"',
        "acquire_pr_operation_lock 42",
        ...(supervised
          ? ["begin_pr_operation_validation_phase"]
          : ["trap release_pr_operation_lock EXIT"]),
        'lock_ref="$PR_OPERATION_LOCK_REF"',
        'lock_oid="$PR_OPERATION_LOCK_OWNER_OID"',
        'native_state=$(pr_worktree_state "$fixture_root/.worktrees/pr-42" "" entry)',
        ...(releaseLock ? ["release_pr_operation_lock"] : []),
        ...(throughAdapter
          ? [
              'PR_WORKFLOW_SOURCE_REVISION="$7"',
              'PR_WORKFLOW_BINDING_OID="$8"',
              'recover_missing_worktree "$4" 42 "$5" "$6"',
            ]
          : [
              'node "$3" "$4" 42 "$5" "$6" "$fixture_root" "$lock_ref" "$lock_oid" "$7" "$8" "$9" "$native_state"',
            ]),
      ].join("\n"),
      "recovery-fixture",
      operation,
      root,
      helper,
      mode,
      plan,
      selectedSeal,
      selectedWorkflow,
      binding,
      outcome,
      common,
      worktreeOwner,
    ];
    let executable = bash;
    let args = shellArgs;
    if (supervised) {
      const script = path.join(directory, "supervised-recovery.sh");
      writeFileSync(script, "#!/usr/bin/env bash\n" + shellArgs[1], { mode: 0o755 });
      executable = node;
      args = [
        path.resolve("scripts/pr-lib/process-group-runner.mjs"),
        root,
        script,
        ...shellArgs.slice(3),
      ];
    }
    const child = spawn(executable, args, {
      cwd: root,
      env: {
        ...env,
        NODE_OPTIONS: [
          env.NODE_OPTIONS ?? "",
          ...[holderScan, preload]
            .filter(Boolean)
            .map((file) => `--require=${JSON.stringify(file)}`),
        ].join(" "),
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    await once(child, "close");
    if (supervised === "retain") {
      expect(
        git(["for-each-ref", "--format=%(objectname)", "refs/openclaw/pr-operation-locks/42"]),
        stderr,
      ).toMatch(/^[a-f0-9]{40}$/);
      expect(stderr).toContain("Retaining the operation lock");
    } else {
      assertOperationReleased(mode, { status: child.exitCode, signal: child.signalCode, stderr });
    }
    return { status: child.exitCode, stdout, stderr };
  };
  const cleanup = () => {
    const result = spawnSync(
      bash,
      [
        "-c",
        [
          "set -eu",
          'source "$1"',
          'source "$2"',
          'source "$3"',
          'fixture_root="$4"',
          'canonical_repo_root="$fixture_root"',
          'cd "$fixture_root"',
          "acquire_pr_operation_lock 42",
          "trap release_pr_operation_lock EXIT",
          'cleanup_pr_worktree "$5"',
        ].join("\n"),
        "cleanup-fixture",
        worktreeOwner,
        operation,
        common,
        root,
        worktree,
      ],
      ownedShellOptions,
    );
    assertOperationReleased("cleanup", result);
    return result;
  };
  // A real registered checkout loses only this subtree. Its original index,
  // surviving file, gitfile and administrative directory remain in place.
  rmSync(path.join(worktree, "removed"), { recursive: true });
  if (options.profile === "missing") {
    rmSync(path.join(worktree, ".openclaw/worktree-profiles/gateway"));
  }
  const selectCurrent = () =>
    spawnSync(
      node,
      [
        "--input-type=module",
        "-",
        "git",
        "workflow-admission-select",
        root,
        "42",
        "",
        "",
        "refs/remotes/origin/main",
        "",
        "merge",
        "worktree-recovery",
      ],
      { cwd: root, env, input: workflow, encoding: "utf8" },
    );
  return {
    directory,
    root,
    worktree,
    admin,
    plan,
    git,
    run,
    cleanup,
    preserved,
    selectCurrent,
    binding,
    head,
    record,
    outcome,
    githubCalls,
  };
}

type RecoveryFixture = Awaited<ReturnType<typeof fixture>>;
type RecoveryResult = Awaited<ReturnType<RecoveryFixture["run"]>>;

function configureLocalOrigin(f: RecoveryFixture) {
  f.git([
    "config",
    "--add",
    `url.file://${f.root}.insteadOf`,
    "https://github.com/openclaw/openclaw",
  ]);
  f.git(["remote", "set-url", "origin", "https://github.com/openclaw/openclaw"]);
}

function expectRecoverySuccess(result: RecoveryResult) {
  expect(result.status, result.stderr).toBe(0);
}

function expectRecoveryFailure(result: RecoveryResult, message: string) {
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(message);
}

function expectPlanPreserved(
  f: RecoveryFixture,
  plan: Buffer,
  before: ReturnType<RecoveryFixture["preserved"]>,
) {
  expect(readFileSync(f.plan)).toEqual(plan);
  expect(f.preserved()).toEqual(before);
  expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
}

function advanceWorkflow(f: RecoveryFixture, name: string, contents: string) {
  mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true });
  writeFileSync(path.join(f.root, name), contents);
  f.git(["add", "--", name]);
  f.git(["commit", "-qm", "advance current workflow"]);
  const current = f.git(["rev-parse", "HEAD"]);
  f.git(["update-ref", "refs/remotes/origin/main", current]);
  configureLocalOrigin(f);
  const selected = f.selectCurrent();
  expect(selected.status, selected.stderr).toBe(0);
  expect(selected.stdout.trim()).toBe(`${f.binding}\t${current}`);
  return current;
}

describe.skipIf(process.platform === "win32")("interrupted PR cleanup recovery", () => {
  it("releases the supervised lock when planning refuses before staging", async () => {
    const f = await fixture({ comment: "confirmed" });
    const before = f.preserved();
    writeFileSync(f.plan, "preserved plan");
    const result = await f.run("plan", "", "", false, true, f.head, "release");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Plan output already exists");
    expect(f.preserved()).toEqual(before);
    expect(readFileSync(f.plan, "utf8")).toBe("preserved plan");
    expect(existsSync(f.plan + ".files")).toBe(false);
    expect(result.stderr).not.toContain("Retaining the operation lock");
  });

  it("releases the supervised lock when apply refuses an invalid seal", async () => {
    const f = await fixture({ comment: "confirmed" });
    const before = f.preserved();
    expect((await f.run("plan")).status).toBe(0);
    const plan = readFileSync(f.plan);
    const result = await f.run("apply", "0".repeat(64), "", false, true, f.head, "release");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Recovery plan seal differs");
    expect(f.preserved()).toEqual(before);
    expect(readFileSync(f.plan)).toEqual(plan);
    expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
    expect(result.stderr).not.toContain("Retaining the operation lock");
  });

  it("retains the supervised lock when planning is interrupted after staging begins", async () => {
    const f = await fixture({ comment: "confirmed" });
    const before = f.preserved();
    const preload = path.join(f.directory, "fail-after-staging.cjs");
    writeFileSync(
      preload,
      `
const fs = require("node:fs");
const mkdir = fs.mkdirSync;
fs.mkdirSync = function(target, ...args) {
  const result = mkdir.call(this, target, ...args);
  if (target === ${JSON.stringify(f.plan + ".files")}) process.kill(process.pid, "SIGKILL");
  return result;
};
`,
    );
    const result = await f.run("plan", "", preload, false, true, f.head, "retain");
    expect(result.status, result.stderr).toBe(137);
    expect(f.preserved()).toEqual(before);
    expect(existsSync(f.plan + ".files")).toBe(true);
    expect(existsSync(f.plan)).toBe(false);
  });

  it("selects authenticated current recovery without replacing the retained binding", async () => {
    const f = await fixture();
    configureLocalOrigin(f);
    f.git(["commit", "--allow-empty", "-qm", "current recovery tooling"]);
    const current = f.git(["rev-parse", "HEAD"]);
    f.git(["update-ref", "refs/remotes/origin/main", current]);
    const selected = f.selectCurrent();
    expect(selected.status, selected.stderr).toBe(0);
    expect(selected.stdout.trim()).toBe(`${f.binding}\t${current}`);
    expect(f.git(["rev-parse", "refs/openclaw/pr-workflow-bindings/42"])).toBe(f.binding);
    f.git(["update-ref", "refs/openclaw/pr-merge-outcomes/42", f.head]);
    expect(f.selectCurrent().status).not.toBe(0);
  });

  it("restores only missing tracked entries, then permits ordinary native cleanup", async () => {
    const f = await fixture();
    const before = f.preserved();
    const refused = f.cleanup();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("local changes");
    expect(existsSync(f.admin)).toBe(true);
    expectRecoverySuccess(await f.run("plan"));
    const seal = sha(readFileSync(f.plan));
    expect(f.preserved()).toEqual(before);
    expectRecoverySuccess(await f.run("apply", seal));
    expect(f.preserved()).toEqual(before);
    expect(readFileSync(path.join(f.worktree, "removed/text.txt"), "utf8")).toBe(
      "restored text\r\n",
    );
    expect(statSync(path.join(f.worktree, "removed/text.txt")).mode & 0o777).toBe(0o644);
    expect(statSync(path.join(f.worktree, "removed/execute.sh")).mode & 0o100).toBe(0o100);
    expect(readlinkSync(path.join(f.worktree, "removed/link"))).toBe("text.txt");
    const receipts = readFileSync(
      path.join(f.worktree, `.local/worktree-recovery.${seal}/published.jsonl`),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    for (const receipt of receipts) {
      const actual = lstatSync(path.join(f.worktree, receipt.path), { bigint: true });
      expect(receipt.identity.mode).toBe(String(actual.mode));
      expect(receipt.identity.ctime).toBe(String(actual.ctimeNs));
    }
    expect(f.git(["status", "--porcelain", "--untracked-files=no"], f.worktree)).toBe("");
    const cleaned = f.cleanup();
    expect(cleaned.status, cleaned.stdout + cleaned.stderr).toBe(0);
    expect(existsSync(f.worktree)).toBe(false);
    expect(existsSync(f.admin)).toBe(false);
  });

  it.each(["confirmed", "uncertain"] as const)(
    "admits only a confirmed completion comment through every recovery gate (%s)",
    async (comment) => {
      const f = await fixture({ comment });
      const phase = comment === "confirmed" ? "commented" : "commenting";
      const outcome = JSON.parse(f.git(["show", `${f.outcome}:outcome.json`]));
      expect(outcome).toEqual({ ...f.record, phase });
      const calls: string[][] = readFileSync(f.githubCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const postCalls = calls.filter((args) => args.includes("subject=PR_fixture"));
      expect(postCalls).toHaveLength(1);
      configureLocalOrigin(f);
      const before = f.preserved();
      const selected = f.selectCurrent();
      const planned = await f.run("plan", "", "", false, true);
      if (comment === "uncertain") {
        expect(selected.status).not.toBe(0);
        expect(planned.status, planned.stderr).not.toBe(0);
        const direct = await f.run("plan");
        expect(direct.status, direct.stderr).not.toBe(0);
        expect(existsSync(f.plan)).toBe(false);
        expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
        expect(f.preserved()).toEqual(before);
        return;
      }
      expect(selected.status, selected.stderr).toBe(0);
      expect(selected.stdout.trim()).toBe(`${f.binding}\t${f.head}`);
      expect(planned.status, planned.stderr).toBe(0);
      expectRecoverySuccess(await f.run("apply", sha(readFileSync(f.plan)), "", false, true));
      expect(f.preserved()).toEqual(before);
      expect(f.git(["status", "--porcelain", "--untracked-files=no"], f.worktree)).toBe("");
      const cleaned = f.cleanup();
      expect(cleaned.status, cleaned.stdout + cleaned.stderr).toBe(0);
      expect(existsSync(f.worktree)).toBe(false);
      expect(existsSync(f.admin)).toBe(false);
    },
  );

  it.each(["present", "missing"] as const)(
    "preserves accepted tracked source configuration (%s)",
    async (profile) => {
      const f = await fixture({ profile });
      const source = path.join(f.worktree, ".openclaw/worktree-profiles/gateway");
      const original = profile === "present" ? lstatSync(source).ino : undefined;
      expectRecoverySuccess(await f.run("plan"));
      expectRecoverySuccess(await f.run("apply", sha(readFileSync(f.plan))));
      expect(readFileSync(source, "utf8")).toBe("[profile]\n");
      if (original !== undefined) {
        expect(lstatSync(source).ino).toBe(original);
      }
    },
  );

  it("uses native physical placement through a symlinked worktree parent", async () => {
    const f = await fixture({ relocated: true });
    const before = f.preserved();
    expectRecoverySuccess(await f.run("plan"));
    expectRecoverySuccess(await f.run("apply", sha(readFileSync(f.plan))));
    expect(f.preserved()).toEqual(before);
    expect(f.git(["status", "--porcelain", "--untracked-files=no"], f.worktree)).toBe("");
  });

  it.each([
    "survivor",
    "index",
    "head",
    "binding",
    "outcome",
    "collision",
    "ancestor",
    "stage",
    "seal",
  ])("refuses changed %s without overwriting surviving contents", async (fault) => {
    const f = await fixture();
    expectRecoverySuccess(await f.run("plan"));
    const seal = sha(readFileSync(f.plan));
    if (fault === "survivor") {
      writeFileSync(path.join(f.worktree, "survivor.txt"), "new operator work\n");
    }
    if (fault === "index") {
      f.git(["update-index", "--assume-unchanged", "survivor.txt"], f.worktree);
    }
    if (fault === "head") {
      f.git(["checkout", "--detach"], f.worktree);
    }
    if (fault === "binding") {
      f.git([
        "update-ref",
        "refs/openclaw/pr-workflow-bindings/42",
        f.git(["rev-parse", "HEAD"], f.worktree),
      ]);
    }
    if (fault === "outcome") {
      f.git([
        "update-ref",
        "refs/openclaw/pr-merge-outcomes/42",
        f.git(["rev-parse", "HEAD"], f.worktree),
      ]);
    }
    if (fault === "collision") {
      mkdirSync(path.join(f.worktree, "removed"));
      writeFileSync(path.join(f.worktree, "removed/text.txt"), "foreign\n");
    }
    if (fault === "ancestor") {
      symlinkSync(f.directory, path.join(f.worktree, "removed"));
    }
    if (fault === "stage") {
      writeFileSync(path.join(f.plan + ".files", "files/removed/text.txt"), "changed stage\n");
    }
    const before = f.preserved();
    const result = await f.run("apply", fault === "seal" ? "0".repeat(64) : seal);
    expect(result.status, result.stderr).not.toBe(0);
    expect(f.preserved()).toEqual(before);
    expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
  });

  it("refuses selected filters before creating a plan or staging files", async () => {
    const f = await fixture();
    writeFileSync(path.join(f.root, ".git/info/attributes"), "removed/** filter=private\n");
    const before = f.preserved();
    expectRecoveryFailure(await f.run("plan"), "selected external filters");
    expect(existsSync(f.plan)).toBe(false);
    expect(existsSync(f.plan + ".files")).toBe(false);
    expect(f.preserved()).toEqual(before);
  });

  it("requires resident objects without fetching them", async () => {
    const f = await fixture();
    const blob = f.git(["rev-parse", "HEAD:removed/text.txt"]);
    rmSync(path.join(f.root, ".git/objects", blob.slice(0, 2), blob.slice(2)));
    expectRecoveryFailure(await f.run("plan"), "not resident");
    expect(existsSync(f.plan)).toBe(false);
    expect(existsSync(f.plan + ".files")).toBe(false);
  });

  it("requires the live native operation owner before restoration", async () => {
    const f = await fixture();
    expect((await f.run("plan")).status).toBe(0);
    const before = f.preserved();
    expectRecoveryFailure(
      await f.run("apply", sha(readFileSync(f.plan)), "", true),
      "native PR operation lock",
    );
    expect(f.preserved()).toEqual(before);
    expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
  });

  it("refuses insufficient space before creating staging or target files", async () => {
    const f = await fixture();
    const preload = path.join(f.directory, "capacity.cjs");
    writeFileSync(preload, "require('node:fs').statfsSync=()=>({bavail:0n,bsize:4096n});\n");
    const before = f.preserved();
    expectRecoveryFailure(await f.run("plan", "", preload), "Insufficient capacity");
    expect(existsSync(f.plan + ".files")).toBe(false);
    expect(f.preserved()).toEqual(before);
  });

  it("checks the selected staging filesystem before creating staging", async () => {
    const f = await fixture();
    const preload = path.join(f.directory, "stage-capacity.cjs");
    writeFileSync(
      preload,
      `const fs=require('node:fs'); const inspect=fs.statfsSync;
fs.statfsSync=(target,options)=>{const value=inspect(target,options); return String(target)===${JSON.stringify(f.directory)} ? {...value,bavail:0n} : value;};`,
    );
    expectRecoveryFailure(
      await f.run("plan", "", preload),
      "Insufficient capacity for recovery staging",
    );
    expect(existsSync(f.plan + ".files")).toBe(false);
    expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
  });

  it("charges the destination for actual remaining bytes after external staging", async () => {
    const f = await fixture({ bulk: true });
    const preload = path.join(f.directory, "separate-capacity.cjs");
    writeFileSync(
      preload,
      `const fs=require('node:fs'); const inspect=fs.statfsSync;
fs.statfsSync=(target,options)=>{const value=inspect(target,options); if(!options?.bigint) return value;
const bytes=String(target)===${JSON.stringify(f.worktree)} ? 70n*1024n*1024n : 128n*1024n*1024n;
return {...value,bavail:bytes/value.bsize};};`,
    );
    expectRecoverySuccess(await f.run("plan", "", preload));
    expectRecoverySuccess(await f.run("apply", sha(readFileSync(f.plan)), preload));
    expect(statSync(path.join(f.worktree, "removed/bulk.bin")).size).toBe(2 * 1024 * 1024);
  });

  it.each(["complete", "self"])("accepts a complete %s holder scan", async (scenario) => {
    const f = await fixture();
    // A complete scan has only an unrelated holder; a self scan may name the
    // actual worktree and admin directory without blocking its own recovery.
    const preload = writeHolderScan(
      f.directory,
      scenario,
      scenario === "self" ? f.worktree : "/unrelated",
    );
    expectRecoverySuccess(await f.run("plan", "", preload));
    const seal = sha(readFileSync(f.plan));
    const before = f.preserved();
    expectRecoverySuccess(
      await f.run(
        "apply",
        seal,
        writeHolderScan(
          f.directory,
          scenario,
          scenario === "self" ? path.join(f.admin, "index") : "/unrelated",
        ),
      ),
    );
    expect(f.preserved()).toEqual(before);
    expect(f.git(["status", "--porcelain", "--untracked-files=no"], f.worktree)).toBe("");
  });

  it.each(["plan", "apply"] as const)(
    "refuses foreign worktree/admin holders at %s without mutation",
    async (mode) => {
      const f = await fixture();
      if (mode === "apply") {
        expect((await f.run("plan")).status).toBe(0);
      }
      const plan = mode === "apply" ? readFileSync(f.plan) : undefined;
      const before = f.preserved();
      for (const target of [f.worktree, path.join(f.admin, "index")]) {
        expectRecoveryFailure(
          await f.run(mode, plan ? sha(plan) : "", writeHolderScan(f.directory, "foreign", target)),
          "holder PID 2147483647",
        );
        expect(f.preserved()).toEqual(before);
        expect(existsSync(path.join(f.worktree, "removed"))).toBe(false);
        expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
        if (plan) {
          expect(readFileSync(f.plan)).toEqual(plan);
        } else {
          expect(existsSync(f.plan)).toBe(false);
          expect(existsSync(f.plan + ".files")).toBe(false);
        }
      }
    },
  );

  it.each(["stderr", "ENOENT", "nonzero", "signal", "ETIMEDOUT", "ENOBUFS"])(
    "rejects an incomplete holder scan (%s) before plan/apply mutation",
    async (scenario) => {
      const f = await fixture();
      const preload = writeHolderScan(f.directory, scenario);
      const before = f.preserved();
      for (const mode of ["plan", "apply"] as const) {
        const plan = mode === "apply" ? readFileSync(f.plan) : undefined;
        expectRecoveryFailure(
          await f.run(mode, plan ? sha(plan) : "", preload),
          "Recovery holder inspection incomplete",
        );
        expect(f.preserved()).toEqual(before);
        expect(existsSync(path.join(f.worktree, "removed"))).toBe(false);
        expect(existsSync(path.join(f.worktree, ".local"))).toBe(false);
        if (plan) {
          expect(readFileSync(f.plan)).toEqual(plan);
        } else {
          expect(existsSync(f.plan)).toBe(false);
          expect(existsSync(f.plan + ".files")).toBe(false);
          expect((await f.run("plan")).status).toBe(0);
        }
      }
    },
  );

  it("preserves a checkout held by a live process (real lsof integration)", async (context) => {
    const f = await fixture({ liveHolders: true });
    const holder = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      cwd: f.worktree,
      stdio: ["pipe", "ignore", "ignore"],
    });
    await once(holder, "spawn");
    try {
      const scan = spawnSync("lsof", ["-nP", "-Fpcfn0"], {
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (scan.error || scan.signal || scan.status !== 0 || scan.stderr.length) {
        context.skip(
          `Environment-blocked real holder proof: ${scan.error?.message ?? scan.signal ?? scan.status}; ${scan.stderr?.toString()}`,
        );
      }
      const before = f.preserved();
      const result = await f.run("plan");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`holder PID ${holder.pid}`);
      expect(existsSync(f.plan)).toBe(false);
      expect(existsSync(f.plan + ".files")).toBe(false);
      expect(f.preserved()).toEqual(before);
    } finally {
      holder.stdin.end();
      await once(holder, "close");
    }
  });

  it("does not adopt an unreceipted publication after interruption", async () => {
    const f = await fixture();
    expect((await f.run("plan")).status).toBe(0);
    const seal = sha(readFileSync(f.plan));
    const preload = path.join(f.directory, "before-receipt.cjs");
    writeFileSync(
      preload,
      `const fs=require('node:fs'); const write=fs.writeFileSync;
fs.writeFileSync=(fd,data,...args)=>{if(typeof fd==='number' && String(data).includes('"identity"') && String(data).includes('"path"')) throw new Error('fixture unreceipted publication'); return write(fd,data,...args);};`,
    );
    expectRecoveryFailure(await f.run("apply", seal, preload), "fixture unreceipted publication");
    const published = path.join(f.worktree, "removed/execute.sh");
    const before = { bytes: readFileSync(published), inode: statSync(published).ino };
    expectRecoveryFailure(await f.run("apply", seal), "Unreceipted recovery destination appeared");
    expect({ bytes: readFileSync(published), inode: statSync(published).ino }).toEqual(before);
  });

  it("resumes only durably receipted publications and rejects a torn receipt", async () => {
    const f = await fixture();
    expect((await f.run("plan")).status).toBe(0);
    const seal = sha(readFileSync(f.plan));
    const preload = path.join(f.directory, "interrupt.cjs");
    writeFileSync(
      preload,
      `const fs=require('node:fs'); const sync=fs.fsyncSync; let written=false;
const write=fs.writeFileSync; fs.writeFileSync=(fd,data,...args)=>{const result=write(fd,data,...args); if(typeof fd==='number' && String(data).includes('"identity"') && String(data).includes('"path"')) written=true; return result;};
fs.fsyncSync=(fd)=>{sync(fd); if(written) throw new Error('fixture post-receipt interruption');};`,
    );
    expectRecoveryFailure(await f.run("apply", seal, preload), "fixture post-receipt interruption");
    const journal = path.join(f.worktree, `.local/worktree-recovery.${seal}/published.jsonl`);
    expect(readFileSync(journal, "utf8").trim().split("\n")).toHaveLength(1);
    expectRecoverySuccess(await f.run("apply", seal));
    writeFileSync(journal, readFileSync(journal, "utf8") + "{");
    expectRecoveryFailure(await f.run("apply", seal), "Torn recovery publication receipt");
  });

  it("resumes the same sealed partial recovery after an unrelated main advance", async () => {
    const f = await fixture({ workflowInputs: true });
    expectRecoverySuccess(await f.run("plan"));
    const plan = readFileSync(f.plan);
    const seal = sha(plan);
    expect(JSON.parse(plan.toString()).workflow).toBe(f.head);
    const preload = path.join(f.directory, "workflow-interruption.cjs");
    writeFileSync(
      preload,
      `const fs=require('node:fs'); const sync=fs.fsyncSync; let written=false;
const write=fs.writeFileSync; fs.writeFileSync=(fd,data,...args)=>{const result=write(fd,data,...args); if(typeof fd==='number' && String(data).includes('"identity"') && String(data).includes('"path"')) written=true; return result;};
fs.fsyncSync=(fd)=>{sync(fd); if(written) throw new Error('fixture workflow interruption');};`,
    );
    expectRecoveryFailure(await f.run("apply", seal, preload), "fixture workflow interruption");
    const journal = path.join(f.worktree, `.local/worktree-recovery.${seal}/published.jsonl`);
    const receipt = readFileSync(journal);
    expect(receipt.toString().trim().split("\n")).toHaveLength(1);
    const first = JSON.parse(receipt.toString());
    const published = lstatSync(path.join(f.worktree, first.path));
    const current = advanceWorkflow(f, "unrelated.md", "unrelated main change\n");
    expect(current).not.toBe(f.head);
    expectRecoverySuccess(await f.run("apply", seal, "", false, false, current));
    expect(readFileSync(f.plan)).toEqual(plan);
    expect(readFileSync(journal).subarray(0, receipt.length)).toEqual(receipt);
    expect(lstatSync(path.join(f.worktree, first.path)).ino).toBe(published.ino);
    expect(f.git(["status", "--porcelain", "--untracked-files=no"], f.worktree)).toBe("");
  });

  function pinAudit(f: RecoveryFixture, manifestRevision?: string) {
    const baseline = manifestRevision ?? f.head;
    const file = "scripts/pr-lib/dependency-inputs.json";
    const audit = JSON.parse(f.git(["show", `${f.head}:${file}`])) as DependencyInputAudit;
    const rows = f.git(["ls-tree", "-r", "-z", baseline]).split("\0").filter(Boolean);
    const { inputs } = projectDependencyInputs(rows, audit);
    const auditSha256 = sha(Buffer.from(inputs.join("\0")));
    const manifestMetadata = manifestRevision
      ? {
          "package.json": {
            blob: f.git(["rev-parse", `${baseline}:package.json`]),
            field: "testCommands",
          },
        }
      : undefined;
    return advanceWorkflow(f, file, JSON.stringify({ ...audit, auditSha256, manifestMetadata }));
  }

  it("resumes after a patch documentation change with a matching audit", async () => {
    const f = await fixture({ workflowInputs: true });
    const source = pinAudit(f);
    expectRecoverySuccess(await f.run("plan", "", "", false, false, source));
    const plan = readFileSync(f.plan);
    const current = advanceWorkflow(f, "patches/README.md", "Updated patch notes\n");
    expectRecoverySuccess(await f.run("apply", sha(plan), "", false, false, current));
    expect(readFileSync(f.plan)).toEqual(plan);
  });

  it("keeps audited manifest edits distinct but resumes across patch documentation", async () => {
    const f = await fixture({ workflowInputs: true });
    const manifest = (test: string) => `${JSON.stringify({ scripts: { test } }, null, 2)}\n`;
    pinAudit(f, advanceWorkflow(f, "package.json", manifest("node --test a")));
    const command = manifest("node --test b");
    const source = advanceWorkflow(f, "package.json", command);
    expectRecoverySuccess(await f.run("plan", "", "", false, false, source));
    const plan = readFileSync(f.plan);
    const before = f.preserved();
    const changed = advanceWorkflow(f, "package.json", manifest("node --test c"));
    expectRecoveryFailure(
      await f.run("apply", sha(plan), "", false, false, changed),
      "Recovery workflow dependencies changed since planning",
    );
    expectPlanPreserved(f, plan, before);
    advanceWorkflow(f, "package.json", command);
    const current = advanceWorkflow(f, "patches/README.md", "Updated patch notes\n");
    expectRecoverySuccess(await f.run("apply", sha(plan), "", false, false, current));
    expect(readFileSync(f.plan)).toEqual(plan);
  });

  it.each([
    "scripts/pr-lib/owner.mjs",
    "scripts/dependency-hook.mjs",
    "scripts/generate-control-ui-validators.mts",
    "scripts/protocol-gen-swift.js",
    "scripts/runtime-postbuild-shared.mts",
    "openclaw.mjs",
    ".pr-dependency-check",
    ".PR-BIN",
    "ui/node_modules",
    "package.json",
    "packages/café/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".npmrc",
    "patches/native.patch",
    "patches/custom.diff",
    "patches/README.md",
    "packages/gateway-protocol/src/native.ts",
    "packages/gateway-protocol/src/new.ts/README.md",
    "git-hooks/presence.txt",
  ])("refuses a sealed plan after current workflow input changes: %s", async (name) => {
    const f = await fixture({ workflowInputs: true });
    expect((await f.run("plan")).status).toBe(0);
    const plan = readFileSync(f.plan);
    const before = f.preserved();
    // Keep manifests loadable so the preload reaches the workflow-change guard.
    const contents = name.endsWith("package.json") ? '{"changed":true}\n' : "changed input\n";
    const current = advanceWorkflow(f, name, contents);
    const result = await f.run("apply", sha(plan), "", false, false, current);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Recovery workflow (code|dependencies) changed since planning/);
    expectPlanPreserved(f, plan, before);
  });

  it("refuses a changed target behind an unchanged selected dependency symlink", async () => {
    const f = await fixture({ workflowInputs: true });
    const name = "packages/gateway-protocol/src/native.ts";
    const input = path.join(f.root, name);
    rmSync(input);
    symlinkSync("../../../unselected.ts", input);
    f.git(["add", "--", name]);
    const source = advanceWorkflow(f, "unselected.ts", "export const input = 1;\n");
    expectRecoverySuccess(await f.run("plan", "", "", false, false, source));
    const plan = readFileSync(f.plan);
    const before = f.preserved();
    const link = f.git(["rev-parse", `${source}:${name}`]);
    const current = advanceWorkflow(f, "unselected.ts", "export const input = 2;\n");
    expect(f.git(["rev-parse", `${current}:${name}`])).toBe(link);
    expectRecoveryFailure(
      await f.run("apply", sha(plan), "", false, false, current),
      "Recovery workflow indirect inputs changed since planning",
    );
    expectPlanPreserved(f, plan, before);
  });

  it("refuses a workflow outside the sealed plan's ancestry", async () => {
    const f = await fixture({ workflowInputs: true });
    expect((await f.run("plan")).status).toBe(0);
    const plan = readFileSync(f.plan);
    const before = f.preserved();
    f.git(["checkout", "--orphan", "unrelated-workflow"]);
    f.git(["commit", "-qm", "unrelated workflow root"]);
    const unrelated = f.git(["rev-parse", "HEAD"]);
    const result = await f.run("apply", sha(plan), "", false, false, unrelated);
    expect(result.status).not.toBe(0);
    expectPlanPreserved(f, plan, before);
  });

  it.each(["unavailable", "non-commit"] as const)(
    "refuses a sealed workflow that is %s",
    async (kind) => {
      const f = await fixture({ workflowInputs: true });
      expect((await f.run("plan")).status).toBe(0);
      const before = f.preserved();
      const plan = JSON.parse(readFileSync(f.plan, "utf8"));
      plan.workflow =
        kind === "unavailable" ? "0".repeat(40) : f.git(["rev-parse", "HEAD:package.json"]);
      const bytes = Buffer.from(JSON.stringify(plan) + "\n");
      writeFileSync(f.plan, bytes);
      const result = await f.run("apply", sha(bytes));
      expect(result.status).not.toBe(0);
      expectPlanPreserved(f, bytes, before);
    },
  );
});
