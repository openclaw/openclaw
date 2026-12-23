import type { SandboxBackendHandle } from "../agents/sandbox/backend-handle.types.js";
import { createGitHubPublicationGitError } from "./github-publication-git-error.js";

export async function importSandboxReviewBase(params: {
  sandbox: {
    containerWorkdir: string;
    backend?: Pick<SandboxBackendHandle, "runShellCommand">;
  };
  reviewCommit: string;
  sourcePaths?: ReadonlySet<string>;
  pack: Buffer;
  signal?: AbortSignal;
}) {
  const { sandbox, reviewCommit, sourcePaths, pack, signal } = params;
  const stage = sourcePaths !== undefined;
  const run = async (script: string, mode: string, stdin?: Buffer) => {
    const result = await sandbox.backend!.runShellCommand({
      script,
      allowFailure: true,
      args: [sandbox.containerWorkdir, reviewCommit, mode],
      stdin,
      signal,
    });
    if (result.code !== 0) {
      throw createGitHubPublicationGitError(
        "Source integration is saved, but sandbox review-base preparation failed. Resolve the reported Git error, then retry before tests and Auto Review.",
        "review-base preparation",
        { ...result, signal: null, killed: false, termination: "exit" },
        0,
      );
    }
    return result;
  };
  const imported = await run(IMPORT_REVIEW_BASE, stage ? "stage" : "preserve", pack);
  const selected: string[] = [];
  if (sourcePaths) {
    for (const entry of imported.stdout.toString("utf8").split("\0")) {
      if (entry[1] === " " && entry[0] !== "S") {
        const name = entry.slice(2);
        if (sourcePaths.has(name)) {
          selected.push(name);
        }
      }
    }
  }
  await run(
    STAGE_REVIEW_BASE,
    selected.length ? "stage" : "preserve",
    Buffer.from(selected.map((name) => `:(literal)${name}\0`).join("")),
  );
}

export const SANDBOX_GIT = String.raw`set -eu
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
cd "$1"
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"
if git rev-parse --verify --quiet MERGE_HEAD >/dev/null; then
  exit 1
fi
`;

const IMPORT_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
base="$2"
git index-pack --stdin --fix-thin >/dev/null
for parent in $(git cat-file -p "$base" | sed -n '/^$/q; s/^parent //p'); do
  if ! git cat-file -e "$parent^{commit}" 2>/dev/null; then
    shallow=$(git rev-parse --git-path shallow)
    grep -Fxqs "$base" "$shallow" || printf '%s\n' "$base" >> "$shallow"
    break
  fi
done
# A retry treats an installed ref as finished staging, so drop it until staging succeeds;
# without it the retry restages.
if test "$3" != preserve; then
  git update-ref -d refs/openclaw/review-base
  git ls-files --cached --others --exclude-standard -t -z
fi
`;

const STAGE_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
base="$2"
if test "$3" != preserve; then
  filters=$(git config --name-only --get-regexp '^filter\..*\.(clean|smudge|process|required)$' || test "$?" = 1)
  set -- -c core.hooksPath=/dev/null -c core.fsmonitor=false
  for key in $filters; do set -- "$@" -c "$key="; done
  git "$@" add -A --pathspec-from-file=- --pathspec-file-nul
fi
git update-ref refs/openclaw/review-base "$base"
`;
