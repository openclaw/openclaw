import fs from "node:fs/promises";
import os from "node:os";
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
  // A caller-supplied transport already carries a Gateway-owned remote and clean metadata.
  // Otherwise the repository's own config is untrusted input: read it through the same filter
  // the fetch transport uses instead of letting Git spawn its command settings.
  const advertised = transport
    ? await runGit(transportRoot, ["ls-remote", "--symref", remote, "HEAD"], {
        ...options,
        timeoutMs: 30_000,
      })
    : await runSanitizedLsRemote(transportRoot, remote, options);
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
  let remoteRef = `refs/remotes/origin/${branch}`;
  const cachedObject =
    advertisedCommit &&
    (await requireGit(
      repoRoot,
      ["-c", "core.commitGraph=false", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
      { ...options, input: `${remoteRef}\n` },
    ));
  const cachedCommit = cachedObject && /^([a-f0-9]{40,64}) commit$/u.exec(cachedObject)?.[1];
  // A matching advertised tip skips fetch; hydration still checks the captured commit.
  let fetchSucceeded = advertisedCommit !== undefined && advertisedCommit === cachedCommit;
  if (!fetchSucceeded) {
    const args = [
      "fetch",
      "--no-auto-maintenance",
      "--no-recurse-submodules",
      "--no-tags",
      "--refmap=",
      ...(transport?.filter ? [`--filter=${transport.filter}`] : []),
      ...(cachedCommit ? [`--negotiation-tip=${cachedCommit}`] : []),
      remote,
      `+refs/heads/${branch}:${remoteRef}`,
    ];
    const fetchOptions = { ...options, timeoutMs: 60_000 };
    const fetched = await fetchDefaultWithIsolatedRefs(
      repoRoot,
      remoteRef,
      cachedCommit,
      args,
      fetchOptions,
      transportRoot,
    );
    if (fetched.cleanup === "uncertain") {
      throw new CommandProcessCleanupError();
    }
    if (options.signal?.aborted) {
      requireGitCommandOutput("git fetch origin default branch", fetched);
      options.signal.throwIfAborted();
    }
    fetchSucceeded = fetched.termination === "exit" && fetched.code === 0;
    if (!fetchSucceeded) {
      warnings.push(commandError("git fetch origin default branch", fetched).message);
      branch = cachedBranch ?? branch;
      remoteRef = `refs/remotes/origin/${branch}`;
    }
  }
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
  if (fetchSucceeded && advertisedBranch && cachedBranch !== branch) {
    await requireGit(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD", remoteRef], options);
  }
  return {
    branch,
    commit: requireGitCommandOutput("git rev-parse remote default", verified).trim(),
    gitOperand: remoteRef,
    recordRef: `origin/${branch}`,
    fetchSucceeded,
    ...(warnings.length ? { warning: redactSensitiveText(warnings.join("\n")) } : {}),
  };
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

/**
 * Repository config can name programs Git runs for transport or authentication. A sandbox that
 * can write `.git/config` controls these keys, so Gateway-run network Git never copies them from
 * repository-controlled scopes. Operator-owned global, system, and command-line scopes stay trusted.
 * Git lowercases section and variable names but keeps subsections, hence the case-insensitive match.
 */
const EXECUTABLE_GIT_CONFIG_KEY =
  /^(?:core\.(?:sshcommand|askpass|gitproxy|alternaterefscommand|fsmonitor|hookspath|pager|editor)|remote\..*\.(?:uploadpack|receivepack|vcs)|credential\..*helper|uploadpack\.packobjectshook|filter\..*|include(?:if)?\..*)$/iu;
const REPOSITORY_CONFIG_SCOPE = /^(?:local|worktree)$/u;

/** Never let repository config re-enable the `ext::` transport, which runs an arbitrary command. */
const TRANSPORT_POLICY_CONFIG = [
  ["protocol.ext.allow", "never"],
  // A local remote's upload-pack reads its own repository config; keep it from running this too.
  ["core.alternateRefsCommand", "true"],
] as const;

/** Resolve the selected remote's settings, minus every key that can make Git run a program. */
async function readTransportConfigEntries(
  transportRoot: string,
  remote: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  tolerateMissingDestination = false,
): Promise<[string, string][]> {
  // Resolve conditional includes against the transport before changing Git metadata.
  const config = await requireGit(
    transportRoot,
    [
      "config",
      "--null",
      "--show-scope",
      "--includes",
      "--get-regexp",
      `^((core|extensions|url|http|credential|protocol|fetch|transfer|ssh|pack|index|fsck)\\.|safe\\.directory$|remote\\.${escapeRegExp(remote)}\\.)`,
    ],
    options,
  );
  const entries: [string, string][] = [];
  // `--show-scope --null` emits `scope NUL key NL value NUL` per entry.
  const fields = config.split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const scope = fields[index]!;
    const field = fields[index + 1]!;
    const separator = field.indexOf("\n");
    const key = separator < 0 ? field : field.slice(0, separator);
    if (/^(?:core\.(?:bare|worktree)|extensions\.refstorage)$/iu.test(key)) {
      continue;
    }
    if (REPOSITORY_CONFIG_SCOPE.test(scope) && EXECUTABLE_GIT_CONFIG_KEY.test(key)) {
      continue;
    }
    entries.push([key, separator < 0 ? "true" : field.slice(separator + 1)]);
  }
  if (!entries.some(([key]) => key === `remote.${remote}.url`)) {
    // Legacy remote files belong to the selected transport's original metadata.
    const resolved = await runGit(transportRoot, ["ls-remote", "--get-url", remote], options);
    if (resolved.cleanup === "uncertain") {
      throw new CommandProcessCleanupError();
    }
    if (resolved.termination === "exit" && resolved.code === 0) {
      entries.push([
        `remote.${remote}.url`,
        requireGitCommandOutput("git ls-remote --get-url", resolved).trim(),
      ]);
    } else if (!tolerateMissingDestination) {
      requireGitCommandOutput("git ls-remote --get-url", resolved);
    }
    // Otherwise the remote has no usable destination and the caller's own command reports it.
  }
  return entries;
}

function serializeTransportConfig(entries: readonly (readonly [string, string])[]): string {
  return entries
    .map(([key, value]) => {
      const [, section, subsection, name] = /^([^.]+)\.(?:(.*)\.)?([^.]+)$/u.exec(key)!;
      return `[${section}${subsection === undefined ? "" : ` ${quoteGitConfig(subsection)}`}]\n${name}=${quoteGitConfig(value)}\n`;
    })
    .join("");
}

/** Ask the remote for its default branch without Git reading the repository's own config. */
async function runSanitizedLsRemote(
  transportRoot: string,
  remote: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
) {
  const entries = await readTransportConfigEntries(transportRoot, remote, options, true);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-ls-remote-"));
  try {
    // A bare skeleton gives Git a valid empty repository; ls-remote reads no local objects.
    await fs.mkdir(path.join(directory, "objects"));
    await fs.mkdir(path.join(directory, "refs"));
    await fs.writeFile(path.join(directory, "HEAD"), "ref: refs/heads/main\n");
    const configPath = path.join(directory, "transport.config");
    await fs.writeFile(configPath, serializeTransportConfig(entries), { mode: 0o600 });
    return await runGit(transportRoot, ["ls-remote", "--symref", remote, "HEAD"], {
      ...options,
      timeoutMs: 30_000,
      env: appendGitConfig(
        {
          ...options.env,
          GIT_DIR: directory,
          GIT_COMMON_DIR: directory,
          GIT_CONFIG_GLOBAL: configPath,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_CONFIG_COUNT: "0",
        },
        [["core.bare", "true"], ...TRANSPORT_POLICY_CONFIG],
      ),
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Preserve the selected remote's configuration without scanning unrelated session refs. */
export async function withIsolatedWorktreeGitTransport<T>(
  transportRoot: string,
  repoRoot: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  run: (transport: NonNullable<Parameters<typeof runGit>[2]>) => Promise<T>,
  remote = "origin",
): Promise<T> {
  const entries = await readTransportConfigEntries(transportRoot, remote, options);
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
        await fs.writeFile(configPath, serializeTransportConfig(entries), { mode: 0o600 });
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
            [["core.bare", "true"], ...TRANSPORT_POLICY_CONFIG],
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
