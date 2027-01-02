import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SandboxBackendHandle } from "../agents/sandbox/backend-handle.types.js";
import type { WorktreeGitPolicy } from "../agents/worktrees/checkout-git-config.js";
import { createGitHubPublicationGitError } from "./github-publication-git-error.js";

const PREPARATION_FAILURE =
  "Source integration is saved, but sandbox review-base preparation failed. Resolve the reported Git error, then retry before tests and Auto Review.";

type ReviewSandbox = {
  containerWorkdir: string;
  backend?: Pick<SandboxBackendHandle, "runShellCommand">;
};

async function runReviewCommand(
  sandbox: ReviewSandbox,
  script: string,
  args: string[],
  signal?: AbortSignal,
  stdin?: Buffer,
) {
  const result = await sandbox.backend!.runShellCommand({
    script,
    allowFailure: true,
    args: [sandbox.containerWorkdir, ...args],
    stdin,
    signal,
  });
  if (result.code !== 0) {
    throw createGitHubPublicationGitError(
      PREPARATION_FAILURE,
      "review-base preparation",
      { ...result, signal: null, killed: false, termination: "exit" },
      0,
    );
  }
  return result;
}

export async function readSandboxReviewBase(sandbox: ReviewSandbox, signal?: AbortSignal) {
  const result = await runReviewCommand(sandbox, READ_REVIEW_BASE, [], signal);
  return result.stdout.toString("utf8").trim();
}

export async function beginSandboxReviewBase(sandbox: ReviewSandbox, signal?: AbortSignal) {
  return (await runReviewCommand(sandbox, BEGIN_REVIEW_BASE, [], signal)).stdout;
}

export async function importSandboxReviewBase(params: {
  host: { root: string; git: Pick<WorktreeGitPolicy, "worker"> };
  sandbox: ReviewSandbox;
  reviewCommit: string;
  source?: { paths: ReadonlySet<string>; inventory: Buffer };
  pack: Buffer;
  signal?: AbortSignal;
}) {
  const { host, sandbox, reviewCommit, source, pack, signal } = params;
  const stage = source !== undefined;
  const run = (script: string, stdin?: Buffer) =>
    runReviewCommand(sandbox, script, [reviewCommit, stage ? "stage" : "preserve"], signal, stdin);
  const selected = new Map<string, boolean>();
  let sparseRules: Buffer | undefined;
  let ignoreCase = "false";
  if (source) {
    const inventory = source.inventory;
    const sourcePaths = source.paths;
    const sparseEnd = inventory.indexOf(0);
    const caseEnd = inventory.indexOf(0, sparseEnd + 1);
    const rulesEnd = inventory.indexOf(0, caseEnd + 1);
    const sparse = inventory.toString("utf8", 0, sparseEnd) || "false";
    ignoreCase = inventory.toString("utf8", sparseEnd + 1, caseEnd) || "false";
    if (
      sparseEnd < 0 ||
      caseEnd < 0 ||
      rulesEnd < 0 ||
      !["true", "false"].includes(sparse) ||
      !["true", "false"].includes(ignoreCase)
    ) {
      throw new Error(
        "The sandbox Git source inventory is invalid; saved work was preserved. Retry PR preparation.",
      );
    }
    if (sparse === "true") {
      sparseRules = inventory.subarray(caseEnd + 1, rulesEnd);
    }
    for (const entry of inventory
      .subarray(rulesEnd + 1)
      .toString("utf8")
      .split("\0")) {
      if (!entry || entry.startsWith("# ")) {
        continue;
      }
      let name: string;
      let removed = false;
      if (entry.startsWith("? ")) {
        name = entry.slice(2);
      } else {
        const fields = entry.split(" ");
        const kind = fields[0];
        if (kind !== "1" && kind !== "u") {
          throw new Error(
            "The sandbox Git status is invalid; saved work was preserved. Retry PR preparation.",
          );
        }
        name = fields.slice(kind === "1" ? 8 : 10).join(" ");
        removed = fields[kind === "1" ? 5 : 6] === "000000";
      }
      if (removed || sourcePaths.has(name)) {
        selected.set(name, removed && selected.get(name) !== false);
      }
    }
  }
  let paths: Buffer = Buffer.from(
    [...selected.keys()]
      .toSorted()
      .map((name) => `${name}\0`)
      .join(""),
  );
  if (sparseRules !== undefined && paths.length) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-review-rules-"));
    try {
      const rulesFile = path.join(temporary, "sparse-checkout");
      await fs.writeFile(rulesFile, sparseRules, { mode: 0o600 });
      const result = await host.git.worker.buffered(
        host.root,
        [
          "-c",
          "core.sparseCheckout=true",
          "-c",
          `core.ignoreCase=${ignoreCase}`,
          "sparse-checkout",
          "check-rules",
          "--no-cone",
          "--rules-file",
          rulesFile,
          "-z",
        ],
        {
          input: paths,
          signal,
          timeoutMs: 60_000,
          maxOutputBytes: { stdout: paths.length, stderr: 64 * 1024 },
        },
      );
      if (result.code !== 0 || result.error || result.termination !== "exit") {
        throw createGitHubPublicationGitError(
          PREPARATION_FAILURE,
          "sparse path selection",
          result,
          60_000,
        );
      }
      paths = result.stdout;
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }
  const filtered = paths.toString("utf8").split("\0").filter(Boolean);
  const header = (removed: boolean) =>
    filtered
      .filter((name) => selected.get(name) === removed)
      .map((name) => `${name}\0`)
      .join("")
      .replaceAll("\\", "\\\\")
      .replaceAll("\n", "\\n")
      .replaceAll("\0", "\\0000");
  await run(
    IMPORT_REVIEW_BASE,
    Buffer.concat([Buffer.from(`${header(false)}\n${header(true)}\n`), pack]),
  );
}

const SANDBOX_GIT_WORKSPACE = String.raw`set -eu
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
cd "$1"
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"
`;

const REQUIRE_NO_SANDBOX_MERGE = String.raw`
if git rev-parse --verify --quiet MERGE_HEAD >/dev/null; then
  printf '%s\n' 'Finish the pending sandbox Git merge, then retry PR preparation.' >&2
  exit 1
fi
`;

export const SANDBOX_GIT = SANDBOX_GIT_WORKSPACE + REQUIRE_NO_SANDBOX_MERGE;

const READ_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
git rev-parse --verify --quiet refs/openclaw/review-base || test "$?" = 1
`;

const BEGIN_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
# A retry treats an installed ref as finished staging, so drop it until staging succeeds;
# without it the retry restages.
git update-ref -d refs/openclaw/review-base
sparse=$(git config --bool core.sparseCheckout || test "$?" = 1)
if test "$sparse" = true && ! test -r "$(git rev-parse --git-path info/sparse-checkout)"; then
  sparse=false
fi
ignore_case=$(git config --bool core.ignoreCase || test "$?" = 1)
printf '%s\0%s\0' "$sparse" "$ignore_case"
if test "$sparse" = true; then
  git -c core.sparseCheckoutCone=false sparse-checkout list
fi
printf '\0'
git --no-optional-locks status --porcelain=v2 -z --untracked-files=all --no-renames
`;

const IMPORT_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
base="$2"
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
IFS= read -r paths
printf '%b' "$paths" > "$temporary/paths"
IFS= read -r removed
printf '%b' "$removed" > "$temporary/removed"
git index-pack --stdin --fix-thin >/dev/null
for parent in $(git cat-file -p "$base" | sed -n '/^$/q; s/^parent //p'); do
  if ! git cat-file -e "$parent^{commit}" 2>/dev/null; then
    shallow=$(git rev-parse --git-path shallow)
    grep -Fxqs "$base" "$shallow" || printf '%s\n' "$base" >> "$shallow"
    break
  fi
done
if test "$3" != preserve; then
  if test -s "$temporary/removed"; then
    git update-index --force-remove -z --stdin < "$temporary/removed"
  fi
  if test -s "$temporary/paths"; then
    filters=$(git config --name-only --get-regexp '^filter\..*\.(clean|smudge|process|required)$' || test "$?" = 1)
    set -- -c core.hooksPath=/dev/null -c core.fsmonitor=false
    for key in $filters; do set -- "$@" -c "$key="; done
    git "$@" update-index --add --remove --replace -z --stdin < "$temporary/paths"
  fi
fi
git update-ref refs/openclaw/review-base "$base"
`;
