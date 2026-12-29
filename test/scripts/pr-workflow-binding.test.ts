import { spawnSync } from "node:child_process";
import {
  constants as fsConstants,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const templates = useAutoCleanupTempDirTracker(afterAll);
const copyOptions = { recursive: true, mode: fsConstants.COPYFILE_FICLONE };
let seed: { root: string; source: string } | undefined;
const ref = "refs/openclaw/pr-workflow-bindings/123";
const wrapper = readFileSync("scripts/pr", "utf8");
const inline = wrapper.split("<<'EOF_WRAPPER_GIT'\n")[1]?.split("\nEOF_WRAPPER_GIT")[0];
if (!inline) {
  throw new Error("Missing dependency-free wrapper Git owner");
}

const verificationShell = `GIT_EXEC=$(command -v git)
pr_git() { git "$@"; }
${wrapper.slice(wrapper.indexOf("pr_batch_wrapper_git() {"), wrapper.indexOf("\nEOF_WRAPPER_GIT\n}") + "\nEOF_WRAPPER_GIT\n}".length)}
${wrapper.slice(wrapper.indexOf("verify_pr_workflow_source() {"), wrapper.indexOf("\nadmit_pr_workflow_binding() {"))}
canonical_repo_root=$1`;

function fixture() {
  const root = realpathSync(temps.make("pr-workflow-binding-"));
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "'maintenance.auto=false' 'gc.auto=0'",
    GIT_AUTHOR_NAME: "Workflow Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Workflow Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (args: string[], input?: string) => {
    const result = spawnSync("git", args, { cwd: root, env, input, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  let source: string;
  if (seed) {
    cpSync(seed.root, root, copyOptions);
    source = seed.source;
  } else {
    git(["init", "-q", "-b", "main"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["config", "core.hooksPath", "/dev/null"]);
    git(["remote", "add", "origin", "https://github.com/fixture/repo.git"]);
    git(["commit", "--allow-empty", "-qm", "fixture workflow"]);
    source = git(["rev-parse", "HEAD"]);
    git(["update-ref", "refs/remotes/origin/main", source]);

    const templateRoot = realpathSync(templates.make("pr-workflow-binding-template-"));
    cpSync(root, templateRoot, copyOptions);
    seed = { root: templateRoot, source };
  }
  const record = {
    version: 1,
    repository: "https://github.com/fixture/repo.git",
    owner: realpathSync(join(root, ".git")),
    pr: "123",
    source,
  };
  const run = (operation: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      ["--input-type=module", "-", "git", operation, root, "123", ...args],
      {
        cwd: root,
        env,
        input: inline,
        encoding: "utf8",
      },
    );
  const write = (value: unknown, parents = [source], extra = "") => {
    const blob = git(["hash-object", "-w", "--stdin"], JSON.stringify(value));
    const tree = git(["mktree"], `100644 blob ${blob}\tbinding.json\n${extra}`);
    const commit = git(
      ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent])],
      "binding\n",
    );
    git(["update-ref", ref, commit]);
    return commit;
  };
  return { root, env, git, source, record, run, write };
}

describe.skipIf(process.platform === "win32")("native workflow binding storage", () => {
  it("verifies literal inventory paths and rejects empty components", () => {
    const f = fixture();
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    const component = "scripts/a [1].txt";
    mkdirSync(join(f.root, "scripts/pr-lib"), { recursive: true });
    writeFileSync(join(f.root, "scripts/pr"), wrapper);
    writeFileSync(join(f.root, component), "expected");
    writeFileSync(join(f.root, inventory), `${inventory}\n${component}\n`);
    f.git(["add", "scripts"]);
    f.git(["commit", "-qm", "wrapper components"]);
    writeFileSync(join(f.root, "scripts/a 1.txt"), "glob match");

    const command = `set -euo pipefail
${verificationShell}
original_ifs=$IFS
verify_pr_workflow_source HEAD "$1"
[[ $IFS == "$original_ifs" && $- != *f* ]]`;
    const verify = () =>
      spawnSync("/bin/bash", ["-c", command, "verify", f.root], { cwd: f.root, env: f.env }).status;
    expect(verify()).toBe(0);
    writeFileSync(join(f.root, component), "changed");
    expect(verify()).toBe(1);
    writeFileSync(join(f.root, component), "expected");
    writeFileSync(join(f.root, inventory), `${inventory}\n\n${component}\n`);
    f.git(["commit", "-qm", "empty component", "--", inventory]);
    expect(verify()).toBe(1);
  });

  it("hands off an unlinked read-only selection without prompting on a terminal", () => {
    const f = fixture();
    mkdirSync(join(f.root, "scripts/pr-lib"), { recursive: true });
    writeFileSync(join(f.root, "scripts/pr"), wrapper);
    writeFileSync(
      join(f.root, "scripts/pr-lib/wrapper-components.txt"),
      "scripts/pr-lib/wrapper-components.txt\n",
    );
    f.git(["add", "scripts"]);
    f.git(["commit", "-qm", "wrapper source"]);
    const source = f.git(["rev-parse", "HEAD"]);
    f.git(["update-ref", "refs/remotes/origin/main", source]);
    const binding = f.write({ ...f.record, source }, [source]);
    const tmp = join(f.root, "tmp");
    mkdirSync(tmp);
    const launcher = join(f.root, "selection.sh");
    writeFileSync(
      launcher,
      `set -euo pipefail
${verificationShell}
PR_WORKFLOW_PR=123
PR_WORKFLOW_BINDING_OID=$2
PR_WORKFLOW_BOOTSTRAP=0
PR_WORKFLOW_RECOVERY_OUTCOME=""
PR_WORKFLOW_RECOVERY_HEAD=""
hold_pr_workflow_selection "$3" "$1"
pr_batch_wrapper_git workflow-context-read "$1" 123 "$$" "$PPID"
`,
    );
    const result = spawnSync(
      "python3",
      [
        "-c",
        `
import os, pty, signal, subprocess, sys
master, slave = pty.openpty()
try:
    child = subprocess.Popen(["/bin/bash", *sys.argv[1:]], stdin=slave,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             start_new_session=True, text=True)
    try:
        stdout, stderr = child.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        stdout, stderr = child.communicate()
    sys.stdout.write(stdout)
    sys.stderr.write(stderr)
    sys.exit(child.returncode)
finally:
    os.close(slave)
    os.close(master)
`,
        launcher,
        f.root,
        binding,
        source,
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          TMPDIR: tmp,
          BASH_ENV: "",
          ENV: "",
          OPENCLAW_PR_WORKFLOW_CONTEXT: "",
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${binding}\t${source}\t0\n`);
  });

  it.each(["valid", "review", "tree", "snapshot", "predecessor", "parent order"])(
    "validates successor history including its %s continuation",
    (fault) => {
      const f = fixture();
      const previous = f.write(f.record);
      const source = f.git(
        ["commit-tree", `${f.source}^{tree}`, "-p", f.source],
        "next workflow\n",
      );
      f.git(["update-ref", "refs/remotes/origin/main", source]);
      const review = f.git(["hash-object", "-w", "--stdin"], "review bytes\n");
      const snapshot = f.git(
        ["hash-object", "-w", "--stdin"],
        `.local/correction-review.json ${review}`,
      );
      const record = {
        ...f.record,
        version: 2,
        source,
        predecessor: previous,
        continuation: {
          head: f.source,
          hostedHead: f.source,
          tree: f.git(["rev-parse", `${f.source}^{tree}`]),
          review,
          snapshot,
        },
      };
      if (fault === "review") {
        record.continuation.review = source;
      }
      if (fault === "tree") {
        record.continuation.tree = source;
      }
      if (fault === "snapshot") {
        record.continuation.snapshot = review;
      }
      if (fault === "predecessor") {
        record.predecessor = source;
      }
      const parents = [previous, source, f.source];
      if (fault === "parent order") {
        parents.reverse();
      }
      const next = f.write(record, parents, `100644 blob ${snapshot}\treview-snapshot\n`);
      const result = f.run("workflow-read");
      expect(result.status, result.stderr).toBe(fault === "valid" ? 0 : 1);
      if (fault === "valid") {
        expect(result.stdout).toBe(`${next}\t${source}\n`);
        expect(f.run("workflow-history", previous, f.source).stdout).toBe(f.source);
        expect(f.run("workflow-history", next, source).stdout).toBe(source);
        expect(f.run("workflow-history", next, f.source).status).toBe(1);
      }
      expect(f.git(["rev-parse", ref])).toBe(next);
    },
  );

  it.each([
    "valid",
    "missing",
    "duplicate",
    "extra",
    "required absent",
    "correction present",
    "alias",
    "review kind",
    "review head",
    "evidence omitted",
    "evidence mismatch",
  ])("validates the complete V3 READY inventory: %s", (fault) => {
    const f = fixture();
    const previous = f.write(f.record);
    const source = f.git(["commit-tree", `${f.source}^{tree}`, "-p", f.source], "next workflow\n");
    f.git(["update-ref", "refs/remotes/origin/main", source]);
    const blob = (text: string) => f.git(["hash-object", "-w", "--stdin"], text);
    const env = blob("retained native env\n");
    const review = blob(
      JSON.stringify({
        pr: { number: 123, headSha: fault === "review head" ? source : f.source },
        recommendation: "READY FOR /prepare-pr",
      }),
    );
    const meta = blob(JSON.stringify({ number: 123, headRefOid: f.source, state: "OPEN" }));
    const rows = [
      `.local/prep-context.env ${env}`,
      `.local/pr-meta.json ${meta}`,
      `.local/pr-meta.env ${env}`,
      `.local/review-mode.env ${env}`,
      `.local/review.json ${review}`,
      `.local/prep.env ${env}`,
      ".local/prepare-push-result.env absent",
      ".local/prepare-sync-result.env absent",
      ".local/correction-review.json absent",
      ".local/correction-incoming-review.json absent",
      ".local/pending-proof-acceptance.json absent",
      ".local/prepare-baseline.json absent",
    ];
    if (fault === "missing") {
      rows.splice(3, 1);
    }
    if (fault === "duplicate") {
      rows[3] = rows[0]!;
    }
    if (fault === "extra") {
      rows.push(`.local/unknown.json ${env}`);
    }
    if (fault === "required absent") {
      rows[0] = ".local/prep-context.env absent";
    }
    if (fault === "correction present") {
      rows[8] = `.local/correction-review.json ${review}`;
    }
    const snapshot = blob(rows.join("\n"));
    const evidence = rows
      .filter((row) => !row.endsWith(" absent"))
      .map((row) => {
        const [name, oid] = row.split(" ");
        return `100644 blob ${fault === "evidence mismatch" ? env : oid}\t${name!.slice(7)}\n`;
      });
    const evidenceTree = f.git(["mktree"], [...new Set(evidence)].join(""));
    const record = {
      ...f.record,
      version: 3,
      source,
      predecessor: previous,
      continuation: {
        head: f.source,
        hostedHead: fault === "alias" ? source : f.source,
        tree: f.git(["rev-parse", `${f.source}^{tree}`]),
        review,
        snapshot,
        reviewKind: fault === "review kind" ? "correction" : "ready",
      },
    };
    const next = f.write(
      record,
      [previous, source, f.source],
      `${fault === "evidence omitted" ? "" : `040000 tree ${evidenceTree}\tready-evidence\n`}100644 blob ${snapshot}\treview-snapshot\n`,
    );
    const result = f.run("workflow-read");
    expect(result.status, result.stderr).toBe(fault === "valid" ? 0 : 1);
    if (fault === "valid") {
      expect(result.stdout).toBe(`${next}\t${source}\n`);
    } else {
      expect(result.stdout).toBe("");
    }
    expect(f.git(["rev-parse", ref])).toBe(next);
  });

  it.each([
    ["writer@example.invalid:Org/repo.git", "other@example.invalid:Org/repo.git"],
    ["example.invalid:Org/repo.git", "other.invalid:Org/repo.git"],
    ["example.invalid:Org/repo.git", "example.invalid:org/repo.git"],
    ["example.invalid:Org/repo.git", "example.invalid:/Org/repo.git"],
    [
      "ssh://writer@example.invalid:2222/Org/repo.git",
      "ssh://writer@example.invalid:2223/Org/repo.git",
    ],
    ["https://example.invalid:8443/Org/repo.git", "https://example.invalid:8444/Org/repo.git"],
  ])("binds %s without accepting a different endpoint %s", (remote, changed) => {
    const f = fixture();
    f.git(["remote", "set-url", "origin", remote]);
    const admitted = f.run("workflow-admit", f.source, "");
    expect(admitted.status, admitted.stderr).toBe(0);
    expect(f.run("workflow-read").stdout).toBe(`${admitted.stdout}\t${f.source}\n`);
    f.git(["remote", "set-url", "origin", changed]);
    expect(f.run("workflow-read").status).toBe(1);
    expect(f.git(["rev-parse", ref])).toBe(admitted.stdout);
  });

  it("resolves a bare relative local origin without treating it as a URL", () => {
    const f = fixture();
    f.git(["remote", "set-url", "origin", "."]);
    const admitted = f.run("workflow-admit", f.source, "");
    expect(admitted.status, admitted.stderr).toBe(0);
    expect(JSON.parse(f.git(["show", `${ref}:binding.json`])).repository).toBe(f.root);
  });

  it("refuses a competing initial admission and preserves the winner during stale retirement", () => {
    const f = fixture();
    const winner = f.run("workflow-admit", f.source, "");
    expect(winner.status, winner.stderr).toBe(0);
    const loser = f.run("workflow-admit", f.source, "");
    expect(loser.status).toBe(1);
    expect(loser.stderr).toContain("changed before admission");
    expect(f.run("workflow-retire", f.source).status).toBe(1);
    expect(f.git(["rev-parse", ref])).toBe(winner.stdout);
    expect(f.run("workflow-retire", winner.stdout).status).toBe(0);
    expect(f.run("workflow-read").stdout).toBe("");
  });

  it("does not admit a source outside the trusted main history", () => {
    const f = fixture();
    const unrelated = f.git(["commit-tree", `${f.source}^{tree}`], "unrelated workflow\n");
    expect(f.run("workflow-admit", unrelated, "").status).toBe(1);
    expect(f.run("workflow-read").stdout).toBe("");
  });

  it.each(["owner", "repository", "pr", "version", "source", "extra"])(
    "rejects a mismatched %s without replacing the record",
    (field) => {
      const f = fixture();
      const current = f.write({ ...f.record, [field]: "other" });
      const result = f.run("workflow-read");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("identity mismatch");
      expect(f.run("workflow-admit", f.source, current).status).toBe(1);
      expect(f.git(["rev-parse", ref])).toBe(current);
    },
  );

  it.each([
    "no parent",
    "different parent",
    "extra entry",
    "symbolic ref",
    "dangling symbolic ref",
    "blob ref",
    "source commit",
    "oversized",
  ])("rejects a %s binding before selecting code", (fault) => {
    const f = fixture();
    if (fault === "no parent") {
      f.write(f.record, []);
    } else if (fault === "different parent") {
      const parent = f.git(["commit-tree", `${f.source}^{tree}`, "-p", f.source], "other\n");
      f.write(f.record, [parent]);
    } else if (fault === "extra entry") {
      const blob = f.git(["hash-object", "-w", "--stdin"], "extra");
      f.write(f.record, [f.source], `100644 blob ${blob}\textra\n`);
    } else if (fault === "symbolic ref") {
      const commit = f.write(f.record);
      f.git(["update-ref", "refs/openclaw/other-binding", commit]);
      f.git(["symbolic-ref", ref, "refs/openclaw/other-binding"]);
    } else if (fault === "dangling symbolic ref") {
      f.git(["symbolic-ref", ref, "refs/openclaw/missing-binding"]);
      expect(f.run("workflow-admit", f.source, "").status).toBe(1);
      expect(f.git(["symbolic-ref", ref])).toBe("refs/openclaw/missing-binding");
    } else if (fault === "blob ref") {
      f.git(["update-ref", ref, f.git(["hash-object", "-w", "--stdin"], "not a commit")]);
    } else if (fault === "source commit") {
      f.git(["update-ref", ref, f.source]);
      for (const result of [
        f.run("workflow-read"),
        f.run("workflow-history", f.source, f.source),
      ]) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Invalid workflow binding tree");
      }
      expect(f.git(["rev-parse", ref])).toBe(f.source);
    } else {
      f.write({ ...f.record, extra: "x".repeat(4096) });
    }
    expect(f.run("workflow-read").status).toBe(1);
  });
});
