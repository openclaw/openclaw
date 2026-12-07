import { randomBytes } from "node:crypto";
import path from "node:path";
import { requireGitCommandOutput } from "../../infra/git-exec.js";
import { removeTemporaryArtifacts } from "../../infra/temp-artifact-cleanup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../../process/exec-result.js";
import * as git from "./git.js";

const log = createSubsystemLogger("agents/worktrees");
const memoryConfig = [
  "core.bigFileThreshold=16m",
  "core.deltaBaseCacheLimit=8m",
  "core.packedGitWindowSize=16m",
  "core.packedGitLimit=64m",
  "pack.deltaCacheSize=8m",
  "pack.windowMemory=8m",
  "pack.threads=1",
].flatMap((value) => ["-c", value]);

export async function runBoundedPackGit(
  cwd: string,
  args: string[],
  options: NonNullable<Parameters<typeof git.runGit>[2]>,
) {
  // Bound writable data on Linux while allowing Git to map whole read-only indexes.
  const limit =
    process.platform === "linux"
      ? [
          "-c",
          'alias.openclaw-pack-limit=!f() { ulimit -d 524288 || { echo "Cannot set Git pack memory limit" >&2; return 1; }; exec git "$@"; }; f',
          "openclaw-pack-limit",
        ]
      : [];
  const result = await git.runGit(cwd, [...memoryConfig, ...limit, ...args], {
    ...options,
    env: { ...options.env, LC_ALL: "C", GIT_ALLOC_LIMIT: "33554432" },
  });
  if (
    result.cleanup !== "uncertain" &&
    result.termination === "exit" &&
    result.code !== 0 &&
    /out of memory|cannot allocate memory|attempting to allocate \d+ over limit|cannot set git pack memory limit/i.test(
      result.stderr,
    )
  ) {
    log.warn(
      `Skipped Git pack consolidation in ${cwd}: Git memory limit reached or unavailable; inputs retained.`,
    );
    return undefined;
  }
  return result;
}

/** Bound the union before native Git publication; never retire inputs for a rejected fold. */
export async function writeConsolidatedPack(
  repoRoot: string,
  directory: string,
  selected: string[],
  bytes: number,
  promisor: boolean,
  options: NonNullable<Parameters<typeof git.runGit>[2]>,
): Promise<string | undefined> {
  // This owned prefix also participates in the existing abandoned-pack cleanup after a crash.
  const nonce = randomBytes(20).toString("hex");
  const staging = path.join(directory, `.tmp-${process.pid}-pack-${nonce}.pack`);
  const index = path.join(directory, `tmp_idx_${nonce}`);
  const objects = `${index}-objects`;
  let retainStaging = false;
  try {
    // index-pack leaves partial files on rejection. Give it a known private name,
    // then publish only the bounded union through Git's existing atomic pack writer.
    // Feed exact IDs in pack-offset order so Git can reuse compact delta chains
    // without the ancestry walk that --stdin-packs uses to find delta hints.
    const alias = `!f() {
      if command -v ionice >/dev/null 2>&1; then ionice -c 3 -p $$ >/dev/null 2>&1; fi
      format=$(git rev-parse --show-object-format) || return
      : > "$2" || return
      while IFS= read -r name; do
        printf '\\n' >> "$2" || return
        git show-index --object-format="$format" < "$4/\${name%.pack}.idx" >> "$2" || return
      done
      awk 'NF == 0 { pack++; next } { print pack, $1, $2 }' "$2" > "$3" || return
      sort -k1,1n -k2,2n -o "$3" "$3" && cut -d ' ' -f 3 "$3" > "$2" && rm "$3" || return
      git pack-objects --stdout --delta-base-offset --window=10 < "$2" |
        git index-pack --stdin --threads=1 --no-rev-index --max-input-size=${bytes} -o "$3" "$1" >/dev/null || return
      git index-pack --stdin --threads=1${promisor ? " --promisor" : ""} < "$1"
    }; f`;
    const result = await runBoundedPackGit(
      repoRoot,
      [
        "-c",
        `alias.openclaw-consolidate=${alias}`,
        "openclaw-consolidate",
        staging,
        objects,
        index,
        directory,
      ],
      {
        ...options,
        input: `${selected.join("\n")}\n`,
      },
    );
    if (!result) {
      throw new Error("Git pack writer reached its memory limit or could not set it");
    }
    retainStaging = result.cleanup === "uncertain";
    if (
      !retainStaging &&
      result.termination === "exit" &&
      result.code === 128 &&
      result.stderr.includes("fatal: pack exceeds maximum allowed size (")
    ) {
      log.warn(
        `Skipped Git pack consolidation in ${repoRoot}: output exceeds ${bytes} input bytes; inputs retained.`,
      );
      return undefined;
    }
    const hash = /^pack\s+([a-f0-9]{40}|[a-f0-9]{64})$/.exec(
      requireGitCommandOutput("git pack consolidation", result).trim(),
    )?.[1];
    if (!hash) {
      throw new Error("Git pack consolidation returned an invalid pack identity");
    }
    return hash;
  } catch (error) {
    retainStaging ||=
      hasCommandProcessCleanupError(error) ||
      readCommandProcessFailure(error)?.cleanup === "uncertain";
    throw error;
  } finally {
    if (!retainStaging) {
      await Promise.all(
        [staging, index, objects].map((file) =>
          removeTemporaryArtifacts(file, "Git consolidation"),
        ),
      );
    }
  }
}
