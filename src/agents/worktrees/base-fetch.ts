import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../../infra/errno.js";
import { quoteGitConfig, requireGitCommandOutput } from "../../infra/git-exec.js";
import { appendGitConfig } from "../../infra/git-maintenance-env.js";
import { withGitObjectStoreTransport } from "../../infra/git-object-store-transport.js";
import { redactSensitiveText } from "../../logging/redact.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../../process/exec-result.js";
import { isPidAlive } from "../../shared/pid-alive.js";
import { escapeRegExp } from "../../shared/regexp.js";
import type { ResolvedWorktreeBase } from "./base-ref.types.js";
import { commandError, requireGit, runGit } from "./git.js";

// `ls-remote --symref` names HEAD's branch, then the object id it advertises for that tip.
const ADVERTISED_HEAD = /^ref: refs\/heads\/(.+)\tHEAD\r?$(?:\n([a-f0-9]{40,64})\tHEAD\r?$)?/mu;

export async function fetchRemoteDefault(
  repoRoot: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  transport?: { cwd: string; remote: string; filter?: string },
): Promise<ResolvedWorktreeBase & { branch: string }> {
  const transportRoot = transport?.cwd ?? repoRoot;
  const remote = transport?.remote ?? "origin";
  const cached = await runGit(
    repoRoot,
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    options,
  );
  if (cached.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  const advertised = await runGit(transportRoot, ["ls-remote", "--symref", remote, "HEAD"], {
    ...options,
    timeoutMs: 30_000,
  });
  if (advertised.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  if (options.signal?.aborted) {
    requireGitCommandOutput("git ls-remote origin HEAD", advertised);
    options.signal.throwIfAborted();
  }
  const advertisedOk = advertised.termination === "exit" && advertised.code === 0;
  const [, advertisedBranch, advertisedCommit] =
    (advertisedOk && ADVERTISED_HEAD.exec(advertised.stdout)) || [];
  const cachedBranch =
    cached.termination === "exit" && cached.code === 0
      ? /^refs\/remotes\/origin\/(.+)$/u.exec(cached.stdout.trim())?.[1]
      : undefined;
  let branch = advertisedBranch ?? cachedBranch;
  const warnings: string[] = [];
  if (!advertisedOk) {
    warnings.push(commandError("git ls-remote origin HEAD", advertised).message);
  } else if (!advertisedBranch) {
    warnings.push("origin did not advertise a default branch; using its cached default.");
  }
  if (!branch || branch === "HEAD") {
    throw new Error(
      `Remote default branch is unavailable. Repair origin or choose an explicit worktree base ref. ${redactSensitiveText(warnings.join("\n"))}`,
    );
  }
  const refreshed = await refreshOriginBranch(
    repoRoot,
    options,
    branch,
    advertisedCommit,
    transport,
  );
  if (refreshed.warning) {
    warnings.push(refreshed.warning);
    branch = cachedBranch ?? branch;
  }
  const remoteRef = `refs/remotes/origin/${branch}`;
  const verified = await runGit(
    repoRoot,
    ["rev-parse", "--verify", `${remoteRef}^{commit}`],
    options,
  );
  if (verified.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  if (options.signal?.aborted) {
    requireGitCommandOutput("git rev-parse remote default", verified);
    options.signal.throwIfAborted();
  }
  if (verified.termination !== "exit" || verified.code !== 0) {
    throw new Error(
      `Remote default ${remoteRef} is unavailable. Repair origin or choose an explicit worktree base ref. ${redactSensitiveText(warnings.join("\n"))}`,
    );
  }
  if (!refreshed.warning && advertisedBranch && cachedBranch !== branch) {
    await requireGit(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD", remoteRef], options);
  }
  return {
    branch,
    commit: requireGitCommandOutput("git rev-parse remote default", verified).trim(),
    gitOperand: remoteRef,
    recordRef: `origin/${branch}`,
    fetchSucceeded: !refreshed.warning,
    ...(warnings.length ? { warning: redactSensitiveText(warnings.join("\n")) } : {}),
  };
}

/** Resolve a named branch at origin's current tip; undefined when origin has no such branch. */
export async function fetchRemoteBranch(
  repoRoot: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  branch: string,
): Promise<ResolvedWorktreeBase | undefined> {
  const remoteRef = `refs/remotes/origin/${branch}`;
  const advertised = await runGit(repoRoot, ["ls-remote", "origin", `refs/heads/${branch}`], {
    ...options,
    timeoutMs: 30_000,
  });
  if (advertised.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  if (options.signal?.aborted) {
    requireGitCommandOutput("git ls-remote origin branch", advertised);
    options.signal.throwIfAborted();
  }
  let refreshed: { warning?: string };
  if (advertised.termination === "exit" && advertised.code === 0) {
    const advertisedCommit = advertised.stdout
      .split("\n")
      .map((line) => line.trimEnd().split("\t"))
      .find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
    if (!advertisedCommit) {
      return undefined;
    }
    refreshed = await refreshOriginBranch(repoRoot, options, branch, advertisedCommit);
  } else {
    refreshed = { warning: commandError("git ls-remote origin branch", advertised).message };
  }
  // An unreachable origin leaves its last fetched tip, which is still newer than any local branch.
  const verified = await runGit(
    repoRoot,
    ["rev-parse", "--verify", `${remoteRef}^{commit}`],
    options,
  );
  if (verified.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  options.signal?.throwIfAborted();
  if (verified.termination !== "exit" || verified.code !== 0) {
    return undefined;
  }
  return {
    commit: verified.stdout.trim(),
    gitOperand: remoteRef,
    recordRef: `origin/${branch}`,
    fetchSucceeded: !refreshed.warning,
    ...(refreshed.warning ? { warning: redactSensitiveText(refreshed.warning) } : {}),
  };
}

/** Advance origin's remote-tracking ref for one branch, skipping the fetch when it is current. */
async function refreshOriginBranch(
  repoRoot: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  branch: string,
  advertisedCommit: string | undefined,
  transport?: { cwd: string; remote: string; filter?: string },
): Promise<{ warning?: string }> {
  const remoteRef = `refs/remotes/origin/${branch}`;
  const cachedObject =
    advertisedCommit &&
    (await requireGit(
      repoRoot,
      ["-c", "core.commitGraph=false", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
      { ...options, input: `${remoteRef}\n` },
    ));
  const cachedCommit = cachedObject && /^([a-f0-9]{40,64}) commit$/u.exec(cachedObject)?.[1];
  // A matching advertised tip skips fetch; hydration still checks the captured commit.
  if (advertisedCommit !== undefined && advertisedCommit === cachedCommit) {
    return {};
  }
  const fetched = await fetchDefaultWithIsolatedRefs(
    repoRoot,
    remoteRef,
    cachedCommit,
    [
      "fetch",
      "--no-auto-maintenance",
      "--no-recurse-submodules",
      "--no-tags",
      "--refmap=",
      ...(transport?.filter ? [`--filter=${transport.filter}`] : []),
      ...(cachedCommit ? [`--negotiation-tip=${cachedCommit}`] : []),
      transport?.remote ?? "origin",
      `+refs/heads/${branch}:${remoteRef}`,
    ],
    { ...options, timeoutMs: 60_000 },
    transport?.cwd ?? repoRoot,
  );
  if (fetched.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  if (options.signal?.aborted) {
    requireGitCommandOutput("git fetch origin branch", fetched);
    options.signal.throwIfAborted();
  }
  return fetched.termination === "exit" && fetched.code === 0
    ? {}
    : { warning: commandError("git fetch origin default branch", fetched).message };
}

/** Keep the selected transport policy, publishing through the source ref owner. */
async function fetchDefaultWithIsolatedRefs(
  repoRoot: string,
  remoteRef: string,
  previous: string | undefined,
  args: string[],
  options: NonNullable<Parameters<typeof runGit>[2]>,
  transportRoot: string,
) {
  const fetched = await withIsolatedWorktreeGitTransport(
    transportRoot,
    repoRoot,
    options,
    async (transport) => {
      const result = await runGit(repoRoot, args, transport);
      if (result.cleanup === "uncertain") {
        throw new CommandProcessCleanupError();
      }
      if (result.termination !== "exit" || result.code !== 0) {
        return { result };
      }
      return {
        result,
        commit: await requireGit(repoRoot, ["rev-parse", "--verify", remoteRef], transport),
      };
    },
  );
  if (fetched.commit === undefined) {
    return fetched.result;
  }
  // Fetch may observe a newer tip than ls-remote. Retain CAS when a cached tip was known.
  return await runGit(
    repoRoot,
    ["update-ref", remoteRef, fetched.commit, ...(previous ? [previous] : [])],
    options,
  );
}

/** Preserve the selected remote's configuration without scanning unrelated session refs. */
export async function withIsolatedWorktreeGitTransport<T>(
  transportRoot: string,
  repoRoot: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  run: (transport: NonNullable<Parameters<typeof runGit>[2]>) => Promise<T>,
  remote = "origin",
): Promise<T> {
  // Resolve conditional includes against the transport before changing Git metadata.
  const config = await requireGit(
    transportRoot,
    [
      "config",
      "--null",
      "--includes",
      "--get-regexp",
      `^((core|extensions|url|http|credential|protocol|fetch|transfer|ssh|pack|index|fsck)\\.|safe\\.directory$|remote\\.${escapeRegExp(remote)}\\.)`,
    ],
    options,
  );
  const entries: [string, string][] = [];
  for (const field of config.split("\0").filter(Boolean)) {
    const separator = field.indexOf("\n");
    const key = separator < 0 ? field : field.slice(0, separator);
    if (/^(?:core\.(?:bare|worktree)|extensions\.refstorage)$/iu.test(key)) {
      continue;
    }
    entries.push([key, separator < 0 ? "true" : field.slice(separator + 1)]);
  }
  if (!entries.some(([key]) => key === `remote.${remote}.url`)) {
    // Legacy remote files belong to the selected transport's original metadata.
    entries.push([
      `remote.${remote}.url`,
      await requireGit(transportRoot, ["ls-remote", "--get-url", remote], options),
    ]);
  }
  return await withGitObjectStoreTransport(
    transportRoot,
    (cwd, command) => requireGit(cwd, command, options),
    async (staging, objects) => {
      // A killed process leaves its private directory; finish its publish once that owner is gone.
      for (const name of await fs.readdir(objects)) {
        const dead = /^tmp_objdir-openclaw-fetch-(\d+)-/u.exec(name);
        if (dead && !isPidAlive(Number(dead[1]))) {
          // Claim it under this pid first, so only one fetch moves its files.
          const claimed = path.join(
            objects,
            `tmp_objdir-openclaw-fetch-${process.pid}-${name.slice(dead[0].length)}`,
          );
          if (
            await fs.rename(path.join(objects, name), claimed).then(() => true, ignoreMissingPath)
          ) {
            await publishFetchedObjects(claimed, objects);
            await fs.rm(claimed, { recursive: true, force: true });
          }
        }
      }
      // Git writes this fetch's temporary packs here, so a failed fetch removes only its own files.
      const quarantine = await fs.mkdtemp(
        path.join(objects, `tmp_objdir-openclaw-fetch-${process.pid}-`),
      );
      let retainQuarantine = false;
      try {
        // Keep resolved transport policy in protected config scope, never proportional-size env.
        const configPath = path.join(staging, "transport.config");
        await fs.writeFile(
          configPath,
          entries
            .map(([key, value]) => {
              const [, section, subsection, name] = /^([^.]+)\.(?:(.*)\.)?([^.]+)$/u.exec(key)!;
              return `[${section}${subsection === undefined ? "" : ` ${quoteGitConfig(subsection)}`}]\n${name}=${quoteGitConfig(value)}\n`;
            })
            .join(""),
          { mode: 0o600 },
        );
        const transport = {
          ...options,
          refMutationDirectory: staging,
          env: appendGitConfig(
            {
              ...options.env,
              GIT_DIR: staging,
              GIT_COMMON_DIR: staging,
              GIT_WORK_TREE: repoRoot,
              GIT_OBJECT_DIRECTORY: quarantine,
              GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
              GIT_CONFIG_GLOBAL: configPath,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_PARAMETERS: undefined,
              GIT_CONFIG_COUNT: "0",
            },
            [
              ["core.bare", "true"],
              ["core.alternateRefsCommand", "true"],
            ],
          ),
        };
        const result = await run(transport);
        await publishFetchedObjects(quarantine, objects);
        return result;
      } catch (error) {
        // A Git process that may still run can still write here.
        retainQuarantine =
          hasCommandProcessCleanupError(error) ||
          readCommandProcessFailure(error)?.cleanup === "uncertain";
        throw error;
      } finally {
        if (!retainQuarantine) {
          await fs.rm(quarantine, { recursive: true, force: true });
        }
      }
    },
  );
}

/** Move finished packs and loose objects into the store; temporary files stay behind. */
async function publishFetchedObjects(quarantine: string, objects: string) {
  for (const directory of await fs.readdir(quarantine)) {
    const pack = directory === "pack";
    if (!pack && !/^[0-9a-f]{2}$/u.test(directory)) {
      continue;
    }
    const entries = await fs.readdir(path.join(quarantine, directory));
    const names = entries
      .filter((name) =>
        pack
          ? // index-pack writes the index last, and it moves last here: a pack without one is unfinished.
            /^pack-[0-9a-f]+\.(?!keep$)\w+$/u.test(name) &&
            entries.includes(name.replace(/\.\w+$/u, ".idx"))
          : /^[0-9a-f]+$/u.test(name),
      )
      // Git opens a pack through its index and reads .pack/.promisor/.keep then, so the index goes last.
      .toSorted((left, right) => Number(left.endsWith(".idx")) - Number(right.endsWith(".idx")));
    await fs.mkdir(path.join(objects, directory), { recursive: true });
    for (const name of names) {
      await fs.rename(path.join(quarantine, directory, name), path.join(objects, directory, name));
    }
  }
}
