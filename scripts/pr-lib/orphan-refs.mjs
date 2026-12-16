import { spawn, spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [root, pr, outcome, dryRun, lockRef, lockOid, ...selected] = process.argv.slice(2);
const gitBin = process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git";
const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
const helperDirectory = dirname(fileURLToPath(import.meta.url));
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, env, encoding: "utf8" });
  if (result.error || result.status !== 0 || result.stderr) {
    throw new Error(result.stderr || result.error?.message || `${command} exited ${result.status}`);
  }
  return result.stdout;
}
const git = (...args) => run(gitBin, ["-C", root, ...args]);

function readDirectRef(ref, format) {
  // for-each-ref can omit a dangling symbolic ref without a diagnostic.
  const symbolic = spawnSync(gitBin, ["-C", root, "symbolic-ref", "-q", ref], {
    env,
    encoding: "utf8",
  });
  if (symbolic.error || symbolic.status !== 1) {
    throw new Error(`symbolic or unreadable ref: ${ref}`);
  }
  return git("for-each-ref", `--format=${format}`, "--", ref).trimEnd();
}

function operationBranches(common) {
  const stat = (file) => lstatSync(file, { throwIfNoEntry: false });
  const read = (file) => {
    if (!stat(file)?.isFile()) {
      throw new Error(`unreadable Git operation metadata: ${file}`);
    }
    return readFileSync(file, "utf8").trimEnd();
  };
  const linked = join(common, "worktrees");
  const admins = [
    common,
    ...(stat(linked) ? readdirSync(linked).map((name) => join(linked, name)) : []),
  ];
  const branches = new Set();
  // Match branch_checked_out in Git's branch.c: HEAD alone (including the
  // worktreepath format atom) misses detached rebase/bisect and --update-refs.
  for (const admin of admins) {
    for (const kind of ["rebase-apply", "rebase-merge"]) {
      const directory = join(admin, kind);
      const entry = stat(directory);
      if (!entry) {
        continue;
      }
      if (!entry.isDirectory()) {
        throw new Error(`ambiguous Git operation metadata: ${directory}`);
      }
      if (kind !== "rebase-apply" || !stat(join(directory, "applying"))) {
        branches.add(read(join(directory, "head-name")));
      }
      const updates = join(directory, "update-refs");
      if (kind === "rebase-merge" && stat(updates)) {
        const content = read(updates);
        const lines = content ? content.split("\n") : [];
        if (
          lines.length % 3 ||
          lines.some((line, index) =>
            index % 3 ? !/^[0-9a-f]{40}$/.test(line) : !line.startsWith("refs/heads/"),
          )
        ) {
          throw new Error(`ambiguous Git update-refs metadata: ${updates}`);
        }
        for (let index = 0; index < lines.length; index += 3) {
          branches.add(lines[index]);
        }
      }
    }
    if (stat(join(admin, "BISECT_LOG"))) {
      branches.add(`refs/heads/${read(join(admin, "BISECT_START")).replace(/^refs\/heads\//, "")}`);
    }
  }
  return branches;
}

function inspect() {
  // Reuse the complete native metadata scan, including admin entries Git omits.
  // The callback is anchored source, not a command supplied by the selection.
  const state = JSON.parse(
    run(process.platform === "darwin" ? "/bin/bash" : "bash", [
      "-c",
      'set -euo pipefail; canonical_repo_root="$1"; source "$2/common.sh"; source "$2/worktree.sh"; pr_worktree_state "$1/.worktrees/pr-$3"',
      "orphan-ref-inspect",
      root,
      helperDirectory,
      pr,
    ]),
  );
  if (state.present || state.admin || state.previousAdminPresent) {
    throw new Error("native checkout or registration is present");
  }
  if (lstatSync(join(state.common, "info/grafts"), { throwIfNoEntry: false })) {
    throw new Error("legacy graft metadata is present");
  }
  const directRef = (ref, oid) => {
    if (readDirectRef(ref, "%(refname) %(objectname) %(symref)") !== `${ref} ${oid}`) {
      throw new Error(`retained ref changed: ${ref}`);
    }
  };
  directRef(`refs/openclaw/pr-merge-outcomes/${pr}`, outcome);
  if (dryRun === "true") {
    if (readDirectRef(`refs/openclaw/pr-operation-locks/${pr}`, "%(refname)")) {
      throw new Error("native PR operation requires recovery or release");
    }
  } else {
    directRef(lockRef, lockOid);
  }
  const worktrees = git("worktree", "list", "--porcelain", "-z").split("\0");
  const operations = operationBranches(state.common);
  for (const entry of worktrees) {
    if (!entry.startsWith("worktree ")) {
      continue;
    }
    // Query only ownership keys; never duplicate shared config values per worktree.
    const config = spawnSync(
      gitBin,
      [
        "-C",
        entry.slice("worktree ".length),
        "config",
        "--name-only",
        "--get-regexp",
        `^branch\\.(pr-${pr}(-prep)?|temp/pr-${pr})\\.[^.]+$`,
      ],
      { env, encoding: "utf8" },
    );
    if (config.error || ![0, 1].includes(config.status) || config.stderr) {
      throw new Error("cannot inspect branch configuration for a registered worktree");
    }
    if (config.status === 0) {
      throw new Error("selected branch has configuration");
    }
  }
  return selected.map((selection) => {
    const [ref, expected] = selection.split("=");
    if (
      worktrees.includes(`worktree ${state.path}`) ||
      worktrees.includes(`branch ${ref}`) ||
      operations.has(ref)
    ) {
      throw new Error(`selected branch or native checkout is registered: ${ref}`);
    }
    const current = readDirectRef(ref, "%(refname) %(objectname) %(objecttype) %(symref)");
    if (current && current !== `${ref} ${expected} commit`) {
      throw new Error(`selected ref is changed, symbolic, or not a direct commit: ${ref}`);
    }
    // The selected tip must remain available through the retained receipt even
    // after deletion; this check does not establish historical ref ownership.
    git("merge-base", "--is-ancestor", expected, outcome);
    return { ref, oid: current ? expected : "" };
  });
}

let commitRequested = false;
async function remove(refs) {
  const child = spawn(gitBin, ["-C", root, "update-ref", "--no-deref", "--stdin"], {
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const completed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function send(command, expected) {
    child.stdin.write(command + "\n");
    const line = await lines.next();
    if (line.done || line.value !== expected) {
      throw new Error(`atomic ref transaction did not acknowledge ${expected}`);
    }
  }
  let exitCode;
  try {
    await send("start", "start: ok");
    for (const { ref, oid } of refs) {
      child.stdin.write(oid ? `delete ${ref} ${oid}\n` : `verify ${ref} ${"0".repeat(40)}\n`);
    }
    await send("prepare", "prepare: ok");
    // All selected names, including absent retries, are locked before the
    // final receipt, operation, checkout, configuration and ancestry checks.
    inspect();
    commitRequested = true;
    await send("commit", "commit: ok");
  } finally {
    // EOF aborts a prepared transaction on refusal; always join its Git child.
    child.stdin.end();
    exitCode = await completed;
  }
  if (exitCode !== 0) {
    throw new Error("atomic ref transaction failed");
  }
}

try {
  const refs = inspect();
  if (dryRun !== "true") {
    await remove(refs);
  }
  for (const { ref, oid } of refs) {
    console.log(
      `${oid ? (dryRun === "true" ? "would remove" : "removed") : "already absent"} ${ref}${oid ? ` (${oid})` : ""}`,
    );
  }
} catch (error) {
  console.error(
    `${commitRequested ? "Orphan-ref outcome is uncertain; inspect the selected refs before retrying" : "Preserving orphan refs"}: ${error.message}`,
  );
  process.exitCode = 1;
}
