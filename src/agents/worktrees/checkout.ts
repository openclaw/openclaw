import fs from "node:fs/promises";
import path from "node:path";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { requireGitCommandOutput, type GitCommandOptions } from "../../infra/git-exec.js";
import { readGitMetadataDirectories } from "../../infra/git-root.js";
import {
  lstatIfExists,
  resolveIdentityPathViaExistingAncestor,
} from "../../infra/path-existence.js";
import { mergeProcessEnv } from "../../infra/process-env.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { OpenClawStateLeaseError } from "../../state/openclaw-state-lease-error.js";
import { estimateWorktreeCheckoutTransitionBytes } from "./capacity.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { prepareWorktreePromptFiles } from "./checkout-inputs.js";
import {
  advanceManagedWorktreeCheckout,
  estimateTemplateCloneBytes,
  materializeManagedWorktree,
  prepareClonedWorktreeIndex,
} from "./checkout-materialize.js";
import {
  resolveWorktreeCheckoutKey,
  validateWorktreeTemplateStatus,
} from "./checkout-policy-key.js";
import type { WorktreeSourceProfile } from "./checkout-profiles.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import type { WorktreeFilesystemOptions } from "./filesystem-backend.types.js";
import { nativeWorktreeFilesystem } from "./filesystem-native.js";
import { lockWorktreeForClone } from "./git-lock.js";
import {
  commandError,
  listGitWorktrees,
  worktreePathExists,
  requireGit,
  resolveGitMetadataPath,
  runGit,
  WORKTREE_CHECKOUT_TIMEOUT_MS,
  type GitResult,
} from "./git.js";
import {
  recordWorktreeTemplateProbeFailure,
  setWorktreePreparationTemplate,
  timeWorktreePreparationPhase,
} from "./preparation-timing.js";
import { prepareWorktreeTemplate, retainWorktreeTemplate } from "./template-cache.js";
import { readTemplateAsync } from "./template-registry-async.js";
import {
  managedWorktreeTemplateCacheKey,
  type ManagedTemplateRequest,
} from "./template-registry.js";
import type { WorktreeWaitBudget } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

type CheckoutOptions = WorktreeFilesystemOptions & {
  waitBudget?: WorktreeWaitBudget;
  env: NodeJS.ProcessEnv;
  now: () => number;
  enabled: boolean;
  backgroundUsedAt?: number;
  repoRoot: string;
  commonDir: string;
  worktreeRoot: string;
  destination: string;
  base: string;
  branch?: string | { mode: "existing"; name: string };
  sourceProfile?: WorktreeSourceProfile;
  prepareCommit?: (commit: string) => Promise<number | undefined>;
  prepareRecipe?: (recipe: ManagedTemplateRequest, commit: string) => Promise<void>;
  onPromptReady?: (commit: string) => Promise<void>;
  rollbackGuard?: () => void;
  deferGitCheckout?: boolean;
  sourceOnly?: boolean;
  checkoutBudget?: Pick<GitCommandOptions, "timeoutMs" | "killGraceMs">;
  requireSpace: (cloneBytes?: number) => Promise<void>;
  readyTemplate?: Awaited<ReturnType<typeof readReadyManagedTemplate>>;
  onColdTemplate?: (request: ManagedTemplateRequest) => Promise<boolean>;
};

type CheckoutResult = GitResult & { templateCloned?: true; recipe?: ManagedTemplateRequest };

function assertOwned(options: WorktreeFilesystemOptions) {
  options.signal?.throwIfAborted();
  options.commitGuard();
}

function gitOptions(options: WorktreeFilesystemOptions) {
  return {
    idleIoPriority: options.idleIoPriority,
    signal: options.signal,
    beforeRun: composeSessionSourceAssertion([options.commitGuard], (assertSource) => {
      options.signal?.throwIfAborted();
      assertSource();
    }),
    stateOwnerPath: options.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  };
}

function checkoutGitOptions(options: CheckoutOptions, cloneBytes?: number): GitCommandOptions {
  return {
    ...gitOptions(options),
    env: { GIT_NO_LAZY_FETCH: "1" },
    refMutationDirectory: options.commonDir,
    startRun: async <T>(run: () => T): Promise<Awaited<T>> => {
      assertOwned(options);
      await options.requireSpace(cloneBytes);
      assertOwned(options);
      return await run();
    },
    timeoutMs: resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS),
    ...options.checkoutBudget,
  };
}

// Templates are Gateway-owned, read-only snapshot sources. Accepted: a template modified on
// disk outside OpenClaw produces a wrong checkout until background refresh replaces it.
export async function readReadyManagedTemplate(
  options: Pick<
    CheckoutOptions,
    "env" | "commonDir" | "worktreeRoot" | "sourceOnly" | "commitGuard" | "signal"
  >,
) {
  const record = await readTemplateAsync(
    options.env,
    managedWorktreeTemplateCacheKey(options),
    options.commitGuard,
  );
  if (!record) {
    return null;
  }
  if (record.status !== "ready") {
    return undefined;
  }
  // A failed probe is a template miss: the ordinary checkout path probes again and falls
  // back to Git.
  const backend = await detectWorktreeFilesystemBackend(options.worktreeRoot, options).catch(
    (error: unknown) => {
      if (hasWorktreeUnknownOutcome(error) || options.signal?.aborted) {
        throw error;
      }
      return undefined;
    },
  );
  return record.backend === backend?.id ? { record, backend } : undefined;
}

export async function prepareManagedWorktreeTemplate(options: CheckoutOptions) {
  const ready = options.readyTemplate;
  // The background refresh validated this template's contents. Its checkout policy can still
  // change without a new commit (for example core.autocrlf), so the create compares the current
  // key and otherwise rebuilds through the path below.
  if (
    ready?.record.sourceCommit === options.base &&
    (await withWorktreeGitConfig(
      options.destination,
      options.sourceOnly === true,
      gitOptions(options),
      (git) =>
        resolveWorktreeCheckoutKey({
          commonDir: options.commonDir,
          destination: options.destination,
          commit: options.base,
          expectedContentKey: ready.record.contentKey,
          gitOptions: gitOptions(options),
          git,
        }),
    )) === ready.record.contentKey
  ) {
    const record = await retainWorktreeTemplate(
      options.env,
      {
        cacheKey: managedWorktreeTemplateCacheKey(options),
        contentKey: ready.record.contentKey,
        backend: ready.backend.id,
        now: options.now(),
      },
      () => {
        options.signal?.throwIfAborted();
        options.commitGuard?.();
      },
      undefined,
      options.workerAuthority,
    );
    const gitDir = record && readGitMetadataDirectories(record.path)?.gitDir;
    if (record && gitDir) {
      setWorktreePreparationTemplate("warm", { reason: "ready" });
      const { release: _release, ...template } = record;
      return {
        record,
        backend: ready.backend,
        template,
        sourceIndex: path.join(gitDir, "index"),
      };
    }
    await record?.release();
  }
  const backend = await detectWorktreeFilesystemBackend(
    options.backgroundUsedAt === undefined
      ? path.dirname(options.destination)
      : options.worktreeRoot,
    options,
  );
  if (!backend) {
    return undefined;
  }
  const commit = options.base;
  const cacheKey = managedWorktreeTemplateCacheKey(options);
  const { repoRoot, commonDir, worktreeRoot, onColdTemplate } = options;
  if (
    backend.id === "btrfs" &&
    (await onColdTemplate?.({
      template: { cacheKey, repoRoot, commonDir, worktreeRoot, sourceCommit: commit },
      initialBuild: true,
      sourceOnly: false,
    }))
  ) {
    setWorktreePreparationTemplate("unavailable", { reason: "background-check" });
    return undefined;
  }
  return await withWorktreeGitConfig(
    options.destination,
    options.sourceOnly === true,
    gitOptions(options),
    async (git) => {
      setWorktreePreparationTemplate("unavailable", { reason: "checkout-policy" });
      const contentKey = await resolveWorktreeCheckoutKey({
        commonDir: options.commonDir,
        destination: options.destination,
        commit,
        gitOptions: gitOptions(options),
        git,
      });
      if (!contentKey) {
        return undefined;
      }
      const registerTemplate = async (
        destination: string,
        base: string,
        templateOptions: WorktreeFilesystemOptions,
      ) => {
        await git.require(
          options.repoRoot,
          ["worktree", "add", "--detach", "--no-checkout", "--", destination, base],
          checkoutGitOptions({ ...options, ...templateOptions }),
        );
        if (
          (await resolveWorktreeCheckoutKey({
            ...options,
            ...templateOptions,
            destination,
            commit,
            expectedContentKey: contentKey,
            git,
            gitOptions: gitOptions(templateOptions),
          })) !== contentKey
        ) {
          throw new Error("Template and target checkout configurations differ");
        }
      };
      const record = await prepareWorktreeTemplate({
        env: options.env,
        now: options.now,
        options,
        cacheKey,
        contentKey,
        repoRoot,
        commonDir,
        worktreeRoot,
        sourceCommit: commit,
        backgroundUsedAt: options.backgroundUsedAt,
        backend: backend.id,
        reuseOnly: options.deferGitCheckout,
        requireSpace: () => options.requireSpace(),
        validate: async (existing, templateOptions) => {
          if (
            (await resolveWorktreeCheckoutKey({
              ...options,
              ...templateOptions,
              destination: existing.path,
              commit: existing.sourceCommit,
              expectedContentKey: existing.contentKey,
              git,
              gitOptions: gitOptions({ ...options, ...templateOptions }),
            })) !== existing.contentKey
          ) {
            setWorktreePreparationTemplate(undefined, { validationFailure: "checkout-policy" });
            return false;
          }
          return await validateWorktreeTemplateStatus(existing, git, {
            ...gitOptions(templateOptions),
            env: { GIT_OPTIONAL_LOCKS: "0" },
          });
        },
        advance: {
          inPlace: options.backgroundUsedAt !== undefined,
          compatible: async (existing, templateOptions, validated) => {
            const attributes = await git.run(
              existing.path,
              [
                "diff-tree",
                "--quiet",
                "-r",
                existing.sourceCommit,
                commit,
                "--",
                ":(glob)**/.gitattributes",
              ],
              gitOptions(templateOptions),
            );
            if (attributes.code !== 0 || attributes.termination !== "exit") {
              if (attributes.termination === "exit" && attributes.code === 1) {
                setWorktreePreparationTemplate(undefined, {
                  refreshRejectReason: "attributes-changed",
                });
              } else {
                recordWorktreeTemplateProbeFailure("diff-probe-failed", attributes);
              }
              return false;
            }
            const keyAt = (target: string, expectedContentKey: string) =>
              resolveWorktreeCheckoutKey({
                ...options,
                destination: existing.path,
                commit: target,
                expectedContentKey,
                git,
                gitOptions: gitOptions(templateOptions),
              });
            if (
              (!validated &&
                (await keyAt(existing.sourceCommit, existing.contentKey)) !==
                  existing.contentKey) ||
              (await keyAt(commit, contentKey)) !== contentKey
            ) {
              setWorktreePreparationTemplate(undefined, {
                refreshRejectReason: "checkout-policy-mismatch",
              });
              return false;
            }
            return true;
          },
          checkout: (existing, templateOptions) =>
            advanceManagedWorktreeCheckout(
              {
                source: existing,
                target: { path: existing.path, sourceCommit: commit },
                backend,
                git,
                moveHead: true,
                checkoutBudget: options.checkoutBudget,
              },
              templateOptions,
              checkoutGitOptions({ ...options, ...templateOptions }),
            ),
        },
        prepare: async (preparing, templateOptions) => {
          await options.requireSpace();
          setWorktreePreparationTemplate("cold", { reason: "template-create" });
          await backend.createTemplate(preparing.path, templateOptions);
          await registerTemplate(preparing.path, commit, templateOptions);
          setWorktreePreparationTemplate("cold", { reason: "template-checkout" });
          const materialized = await materializeManagedWorktree(
            {
              destination: preparing.path,
              commit,
              preparedGit: git,
              executionTimeoutMs: options.checkoutBudget?.timeoutMs,
            },
            checkoutGitOptions({ ...options, ...templateOptions }),
          );
          requireGitCommandOutput("git read-tree", materialized);
          if (
            process.platform === "linux" &&
            backend.id === "btrfs" &&
            options.backgroundUsedAt !== undefined
          ) {
            await using directory = await fs.open(preparing.path, "r");
            await directory.sync();
          }
        },
      });
      if (!record) {
        return undefined;
      }
      try {
        const { release: _release, ...template } = record;
        return {
          record,
          backend,
          template,
          sourceIndex: await resolveGitMetadataPath(record.path, "index", gitOptions(options)),
        };
      } catch (error) {
        await record.release(error);
        throw error;
      }
    },
  );
}

// A clone can fail its final checks after copying the template's Git marker.
async function hasCopiedTemplateMarker(destination: string, source: string) {
  const directory = await lstatIfExists(destination, "ENOENT");
  if (!directory) {
    return false;
  }
  if (directory.isDirectory()) {
    const marker = path.join(destination, ".git");
    const copied = await lstatIfExists(marker, "ENOENT");
    if (!copied) {
      return false;
    }
    if (copied.isFile() && copied.nlink === 1) {
      const expected = await fs.readFile(path.join(source, ".git"));
      if (copied.size === expected.length && expected.equals(await fs.readFile(marker))) {
        return true;
      }
    }
  }
  throw new Error("Worktree clone marker changed; preserve the checkout for recovery.");
}

const CONFIG_LOCK_CONTENTION = /^error: could not lock config file .*: File exists$/mu;

function keptBranchRefusal(input: CheckoutOptions, branch: string, reason: string) {
  const config = path.join(input.commonDir, "config");
  return `Managed worktree branch ${branch} was created and kept, but not attached because ${reason}. Retry with a different worktree name, or omit the name to generate one; ${config}.lock was left in place.`;
}

async function savedBranchSettings(
  cwd: string,
  branch: string,
  options: Parameters<typeof runGit>[2],
): Promise<string | undefined> {
  const baseEnv = mergeProcessEnv([process.env, { GIT_CONFIG: undefined }]);
  const keys = await runGit(cwd, ["config", "--name-only", "--get-regexp", "^branch\\."], {
    ...options,
    baseEnv,
  });
  options?.signal?.throwIfAborted();
  if (
    keys.termination !== "exit" ||
    (keys.code !== 0 && keys.code !== 1) ||
    keys.stdoutTruncatedBytes
  ) {
    return "its saved branch settings could not be read";
  }
  const prefix = `branch.${branch}.`;
  const saved = keys.stdout
    .split("\n")
    .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("."));
  return saved.length > 0 ? `it has saved settings (${[...new Set(saved)].join(", ")})` : undefined;
}

async function attachConfigLockedBranch(
  input: CheckoutOptions,
  branch: string,
): Promise<{ result: GitResult; commit: string } | { refusal: string } | undefined> {
  const options = gitOptions(input);
  const baseOperand = input.base === "-" ? "@{-1}" : input.base;
  const tip = await runGit(
    input.repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    options,
  );
  const base = await runGit(
    input.repoRoot,
    ["rev-parse", "--verify", "--quiet", `${baseOperand}^{commit}`],
    options,
  );
  const commit = tip.stdout.trim();
  if (tip.code !== 0 || base.code !== 0) {
    return undefined;
  }
  const reason =
    commit !== base.stdout.trim()
      ? "it no longer points at the requested base"
      : await savedBranchSettings(input.repoRoot, branch, options);
  if (reason) {
    return { refusal: keptBranchRefusal(input, branch, reason) };
  }
  const result = await timeWorktreePreparationPhase("registration", () =>
    runGit(
      input.repoRoot,
      ["worktree", "add", "--no-checkout", "--", input.destination, branch],
      checkoutGitOptions(input, 0),
    ),
  );
  return { result, commit };
}

export async function addManagedWorktree(input: CheckoutOptions): Promise<CheckoutResult> {
  const existingBranch = typeof input.branch === "object" ? input.branch.name : undefined;
  const createdBranch = typeof input.branch === "string" ? input.branch : undefined;
  const expectedRef = existingBranch ? `refs/heads/${existingBranch}` : undefined;
  const expectedCommit = expectedRef
    ? await requireGit(
        input.repoRoot,
        ["rev-parse", "--verify", `${input.base}^{commit}`],
        gitOptions(input),
      )
    : undefined;
  const assertExistingSeed = async () => {
    if (!expectedRef) {
      return;
    }
    await requireGit(input.repoRoot, ["check-ref-format", expectedRef], gitOptions(input));
    const actual = await requireGit(
      input.repoRoot,
      ["rev-parse", "--verify", expectedRef],
      gitOptions(input),
    );
    const worktrees = await requireGit(
      input.repoRoot,
      ["worktree", "list", "--porcelain", "-z"],
      gitOptions(input),
    );
    if (actual !== expectedCommit || worktrees.split("\0").includes(`branch ${expectedRef}`)) {
      throw new Error("Caller-owned worktree branch moved or is in use; preserve it for recovery.");
    }
  };
  await assertExistingSeed();
  const profile = input.sourceProfile;
  if (input.sourceOnly && profile) {
    throw new Error("Source-only session checkouts do not support repository source profiles");
  }
  if (profile) {
    if (input.deferGitCheckout || (await worktreePathExists(input.destination))) {
      throw new Error(
        "Source profiles require a fresh destination; preserve existing work and choose a new path.",
      );
    }
    const commit = await requireGit(
      input.repoRoot,
      ["rev-parse", "--verify", `${input.base}^{commit}`],
      gitOptions(input),
    );
    if (commit !== profile.commit) {
      throw new Error("Worktree source profile does not match the checkout commit.");
    }
  }
  await assertExistingSeed();
  const registrationOptions = checkoutGitOptions(input, 0);
  if (createdBranch) {
    registrationOptions.env = { ...registrationOptions.env, LC_ALL: "C" };
  }
  let added = await timeWorktreePreparationPhase("registration", () =>
    runGit(
      input.repoRoot,
      [
        "worktree",
        "add",
        "--no-checkout",
        ...(existingBranch ? [] : createdBranch ? ["-b", createdBranch] : ["--detach"]),
        "--",
        input.destination,
        existingBranch ?? input.base,
      ],
      registrationOptions,
    ),
  );
  let attachedCommit: string | undefined;
  const lockFailure = added;
  if (added.code !== 0 && createdBranch && CONFIG_LOCK_CONTENTION.test(added.stderr)) {
    const attached = await attachConfigLockedBranch(input, createdBranch);
    if (attached && "refusal" in attached) {
      added = { ...added, stderr: `${added.stderr.trimEnd()}\n${attached.refusal}\n` };
    } else if (attached) {
      if (attached.result.code !== 0) {
        return {
          ...attached.result,
          stderr: [
            lockFailure.stderr.trimEnd(),
            attached.result.stderr.trimEnd(),
            `Check the worktree registration and branch ${createdBranch} before retrying. If the branch still exists, use a different worktree name or omit the name to generate one.`,
          ]
            .filter(Boolean)
            .join("\n"),
        };
      }
      added = attached.result;
      attachedCommit = attached.commit;
    }
  }
  if (added.code !== 0) {
    return added;
  }
  const rollbackGuard = input.rollbackGuard ?? input.commitGuard;
  const rollbackOptions = { beforeRun: rollbackGuard, killProcessTree: true };
  const absolute = readGitMetadataDirectories(input.destination)?.gitDir;
  if (!absolute) {
    throw new Error("Worktree registration has no Git metadata; preserve it for recovery.");
  }
  const relative = path.relative(input.repoRoot, absolute);
  const gitDir = Buffer.byteLength(relative) < Buffer.byteLength(absolute) ? relative : absolute;
  const attachedDestination = attachedCommit ? await fs.realpath(input.destination) : undefined;
  const readAttachedRegistration = async (commandOptions: Parameters<typeof requireGit>[2]) => {
    for (const entry of await listGitWorktrees(input.repoRoot, commandOptions)) {
      if ((await resolveIdentityPathViaExistingAncestor(entry.path)) === attachedDestination) {
        return `${entry.head ?? ""}\n${entry.branch ?? "HEAD"}`;
      }
    }
    throw new Error("Worktree registration changed during creation; preserve it for recovery.");
  };
  const readRegistration = (commandOptions: Parameters<typeof requireGit>[2]) =>
    timeWorktreePreparationPhase("registrationInspect", () =>
      attachedCommit
        ? readAttachedRegistration(commandOptions)
        : requireGit(
            input.repoRoot,
            ["--git-dir", gitDir, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD"],
            commandOptions,
          ),
    );
  const registration = await readRegistration(rollbackOptions);
  const [commit, headRef] = registration.split("\n");
  const expectedHeadRef = expectedRef ?? (createdBranch ? `refs/heads/${createdBranch}` : "HEAD");
  const registeredCommit = expectedCommit ?? attachedCommit;
  if (!commit || headRef !== expectedHeadRef || (registeredCommit && commit !== registeredCommit)) {
    throw new Error("Worktree registration changed during creation; preserve it for recovery.");
  }
  const options = { ...input, base: commit, destination: attachedDestination ?? input.destination };
  let preserve = false;
  let keepBranch = false;
  let materializationStarted = false;
  const assertRegistration = async (
    commandOptions: Parameters<typeof requireGit>[2] = gitOptions(options),
  ) => {
    if ((await readRegistration(commandOptions)) !== registration) {
      preserve = true;
      throw new Error("Worktree HEAD changed during preparation; preserve it for recovery.");
    }
  };
  const assertUnprepared = async (commandOptions: Parameters<typeof requireGit>[2]) => {
    const entries = await fs.readdir(options.destination);
    if (entries.length !== 1 || entries[0] !== ".git") {
      preserve = true;
      throw new Error(
        "Worktree target is no longer unprepared; preserve it and choose a new path.",
      );
    }
    await assertRegistration(commandOptions);
  };
  const checkout = async (): Promise<CheckoutResult> => {
    await assertRegistration();
    materializationStarted = true;
    const result = await materializeManagedWorktree(
      {
        destination: options.destination,
        commit,
        sourceOnly: options.sourceOnly,
        executionTimeoutMs: options.checkoutBudget?.timeoutMs,
      },
      checkoutGitOptions(options),
    );
    if (result.code === 0) {
      await assertRegistration();
    }
    return result.code === 0 ? added : result;
  };
  let retainedTemplate: Awaited<ReturnType<typeof prepareManagedWorktreeTemplate>>;
  const prepare = async (): Promise<CheckoutResult> => {
    if (attachedCommit && createdBranch) {
      const reason = await savedBranchSettings(
        options.destination,
        createdBranch,
        gitOptions(options),
      );
      const config = path.join(options.commonDir, "config");
      if (reason) {
        keepBranch = true;
        const refusal = keptBranchRefusal(options, createdBranch, reason);
        return { ...lockFailure, stderr: `${lockFailure.stderr.trimEnd()}\n${refusal}\n` };
      }
      log.warn(
        `Managed worktree branch ${createdBranch} was created while ${config} was locked, so it has no upstream; ${config}.lock was left in place.`,
      );
    }
    if (profile && commit !== profile.commit) {
      preserve = true;
      throw new Error(
        "Worktree source commit changed before sparse materialization; preserve it for recovery.",
      );
    }
    const checkoutBytes = await timeWorktreePreparationPhase("commitPrepare", async () =>
      options.prepareCommit?.(commit),
    );
    let template: Awaited<ReturnType<typeof prepareManagedWorktreeTemplate>>;
    let cloneBytes: number | undefined;
    setWorktreePreparationTemplate("unavailable", {
      reason: !options.enabled
        ? "disabled"
        : checkoutBytes === 0
          ? "empty-checkout"
          : profile
            ? "source-profile"
            : "template-prepare",
    });
    if (options.enabled && checkoutBytes !== 0 && !profile) {
      try {
        template = retainedTemplate = await timeWorktreePreparationPhase("templatePrepare", () =>
          prepareManagedWorktreeTemplate(options),
        );
        const preparedTemplate = template;
        cloneBytes = preparedTemplate
          ? await timeWorktreePreparationPhase("cloneEstimate", async () => {
              const exact = preparedTemplate.record.sourceCommit === commit;
              if (exact && preparedTemplate.backend.id === "btrfs") {
                // A snapshot shares the template's extents; its metadata and index copy fit in
                // the statfs reserve, so it reserves no bytes.
                return 0;
              }
              const bytes = await estimateTemplateCloneBytes(preparedTemplate);
              if (bytes === undefined || exact) {
                return bytes;
              }
              const transition = await estimateWorktreeCheckoutTransitionBytes(
                options.repoRoot,
                preparedTemplate.record.sourceCommit,
                commit,
                { signal: options.signal, assertCurrent: options.commitGuard },
              );
              return transition.requiresFullCheckout ? undefined : bytes + transition.changedBytes;
            })
          : undefined;
        if (template) {
          setWorktreePreparationTemplate(undefined, { reason: "ready", cloneBytes });
        }
      } catch (error) {
        if (hasWorktreeUnknownOutcome(error)) {
          throw error;
        }
        assertOwned(options);
        setWorktreePreparationTemplate("unavailable", {
          errorCode: error instanceof Error && "code" in error ? String(error.code) : "unknown",
        });
        log.warn(`worktree acceleration unavailable; using Git checkout: ${String(error)}`);
      }
    }
    assertOwned(options);
    try {
      await options.requireSpace(cloneBytes);
    } catch (error) {
      if (!template) {
        throw error;
      }
      await options.requireSpace();
      setWorktreePreparationTemplate("unavailable", { reason: "clone-disk-admission", cloneBytes });
      template = undefined;
      cloneBytes = undefined;
    }
    await assertUnprepared(gitOptions(options));
    if (profile) {
      preserve = true;
      await requireGit(
        options.destination,
        ["sparse-checkout", "set", "--cone", "--no-sparse-index", "--stdin"],
        {
          ...checkoutGitOptions(options),
          input: `${profile.directories.join("\n")}\n`,
        },
      );
      const result = await checkout();
      if (result.code !== 0) {
        throw commandError("git read-tree", result);
      }
      return result;
    }
    if (!template) {
      if (
        !options.deferGitCheckout &&
        options.onPromptReady &&
        (await withWorktreeGitConfig(
          options.destination,
          options.sourceOnly === true,
          gitOptions(options),
          (git) =>
            prepareWorktreePromptFiles({
              repoRoot: options.repoRoot,
              commonDir: options.commonDir,
              commit,
              destination: options.destination,
              git,
              gitOptions: gitOptions(options),
              checkoutOptions: checkoutGitOptions(options),
              onMaterializationStart: () => {
                materializationStarted = true;
              },
            }),
        ))
      ) {
        await assertRegistration();
        assertOwned(options);
        await options.onPromptReady(commit);
        assertOwned(options);
      }
      const result = options.deferGitCheckout ? added : await checkout();
      return result;
    }
    const recipe = options.deferGitCheckout
      ? undefined
      : { template: template.template, sourceOnly: options.sourceOnly === true };
    if (recipe && options.prepareRecipe) {
      await options.prepareRecipe(recipe, commit);
      assertOwned(options);
    }
    const destinationIndex = path.join(absolute, "index");
    const markerPath = path.join(options.destination, ".git");
    const marker = await timeWorktreePreparationPhase("checkoutMarker", () =>
      fs.readFile(markerPath),
    );
    // Git may prune the registration whenever the clone or its fallback replaces the marker.
    const unlock = await lockWorktreeForClone(
      { repoRoot: options.repoRoot, path: options.destination },
      absolute,
      gitOptions(options),
      rollbackGuard,
    );
    let locked = true;
    const release = async () => {
      if (!locked) {
        return;
      }
      locked = false;
      try {
        await unlock();
      } catch (error) {
        preserve = true;
        throw error;
      }
    };
    await using _ = { [Symbol.asyncDispose]: release };
    let destinationRemoved = false;
    let promptPublished = false;
    try {
      assertOwned(options);
      await timeWorktreePreparationPhase("checkoutDestination", async () => {
        await fs.unlink(markerPath);
        assertOwned(options);
        await fs.rmdir(options.destination);
      });
      destinationRemoved = true;
      materializationStarted = true;
      await options.requireSpace(cloneBytes);
      const { backend, record } = template;
      const restoreMarker = async (guard: () => void) => {
        guard();
        try {
          if (!(await hasCopiedTemplateMarker(options.destination, record.path))) {
            return false;
          }
          guard();
          await fs.unlink(markerPath);
          guard();
          await fs.writeFile(markerPath, marker, { flag: "wx" });
          return true;
        } catch (error) {
          preserve = true;
          throw error;
        }
      };
      let cloneCompletedAtMs: number;
      try {
        await timeWorktreePreparationPhase("templateApply", () => {
          assertOwned(options);
          return backend.cloneTemplate(record.path, options.destination, options);
        });
        cloneCompletedAtMs = Date.now();
        await assertRegistration();
      } catch (error) {
        if (!hasWorktreeUnknownOutcome(error)) {
          await restoreMarker(rollbackGuard);
        }
        throw error;
      }
      const restored = await timeWorktreePreparationPhase("checkoutMarker", () =>
        restoreMarker(() => assertOwned(options)),
      );
      if (!restored) {
        throw new Error("Worktree clone did not produce a Git marker.");
      }
      const publishPrompt = async () => {
        if (!options.deferGitCheckout && options.onPromptReady) {
          promptPublished = true;
          await release();
          assertOwned(options);
          await timeWorktreePreparationPhase("promptReady", () => options.onPromptReady!(commit));
          assertOwned(options);
        }
      };
      const advancing = record.sourceCommit !== commit;
      if (!advancing) {
        await publishPrompt();
      }
      await prepareClonedWorktreeIndex(
        {
          source: record.path,
          sourceIndex: template.sourceIndex,
          destination: options.destination,
          destinationIndex,
          apfsCloneCompletedAtMs: backend.id === "apfs" ? cloneCompletedAtMs : undefined,
          sourceOnly: options.sourceOnly,
          checkoutBudget: options.checkoutBudget,
          // A Btrfs snapshot keeps inode numbers and timestamps, so the template index's stat
          // data stays valid; Git rechecks racily clean entries itself.
          refresh: advancing || backend.id !== "btrfs",
        },
        options,
      );
      if (advancing) {
        await assertRegistration();
        await timeWorktreePreparationPhase("templateAdvance", () =>
          withWorktreeGitConfig(
            options.destination,
            options.sourceOnly === true,
            gitOptions(options),
            (git) =>
              advanceManagedWorktreeCheckout(
                {
                  source: record,
                  target: { path: options.destination, sourceCommit: commit },
                  backend,
                  git,
                  moveHead: false,
                  checkoutBudget: options.checkoutBudget,
                },
                options,
                checkoutGitOptions(options, cloneBytes),
              ),
          ),
        );
        await assertRegistration();
        await publishPrompt();
      }
    } catch (error) {
      if (promptPublished || preserve || hasWorktreeUnknownOutcome(error)) {
        throw error;
      }
      rollbackGuard();
      if (existingBranch && destinationRemoved && !(await worktreePathExists(absolute))) {
        rollbackGuard();
        await nativeWorktreeFilesystem.remove(options.destination, { commitGuard: rollbackGuard });
        throw error;
      }
      await assertRegistration(rollbackOptions);
      if (existingBranch) {
        throw new Error(
          "Caller-owned worktree clone failed; preserve its registration and partial checkout for recovery.",
          { cause: error },
        );
      }
      if (!destinationRemoved) {
        preserve = true;
        if (!(await worktreePathExists(markerPath))) {
          rollbackGuard();
          await fs.writeFile(markerPath, marker, { flag: "wx" });
        }
        throw error;
      }
      rollbackGuard();
      await nativeWorktreeFilesystem.remove(options.destination, { commitGuard: rollbackGuard });
      rollbackGuard();
      await fs.mkdir(options.destination);
      rollbackGuard();
      await fs.writeFile(markerPath, marker);
      await release();
      assertOwned(options);
      setWorktreePreparationTemplate("unavailable", {
        reason: "clone-failed",
        errorCode: error instanceof Error && "code" in error ? String(error.code) : "unknown",
      });
      log.warn(`worktree snapshot failed; using Git checkout: ${String(error)}`);
      if (options.deferGitCheckout) {
        await options.requireSpace();
        return added;
      }
      return await checkout();
    }
    await assertRegistration();
    return { ...added, templateCloned: true, recipe };
  };
  let outcome: { result: CheckoutResult } | { error: unknown };
  try {
    outcome = { result: await prepare() };
  } catch (error) {
    outcome = { error };
  }
  await timeWorktreePreparationPhase("templateRelease", async () => {
    try {
      await retainedTemplate?.record.release("error" in outcome ? outcome.error : undefined);
    } catch (releaseError) {
      const result = "result" in outcome ? outcome.result : undefined;
      if (
        result?.termination === "exit" &&
        result.code !== null &&
        result.code !== 0 &&
        result.cleanup !== "uncertain" &&
        isSqliteLockError(releaseError) &&
        !hasWorktreeUnknownOutcome(releaseError)
      ) {
        throw new Error(
          `Git checkout exited with code ${result.code} and template reader release failed`,
          {
            cause: releaseError,
          },
        );
      }
      throw releaseError;
    }
  });
  const failures = "error" in outcome ? [outcome.error] : [];
  if (
    ("error" in outcome || outcome.result.code !== 0) &&
    !existingBranch &&
    !preserve &&
    !("error" in outcome && hasWorktreeUnknownOutcome(outcome.error))
  ) {
    try {
      rollbackGuard();
      await assertRegistration(rollbackOptions);
      if (!materializationStarted) {
        await assertUnprepared(rollbackOptions);
      }
      await removeFailedCheckout({
        ...options,
        ...(keepBranch ? { branch: undefined } : {}),
        signal: undefined,
        commitGuard: rollbackGuard,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 1) {
    const failure = new AggregateError(failures, failures.map(String).join("\n"), {
      cause: failures[0],
    });
    const primary = failures[0];
    if (primary instanceof OpenClawStateLeaseError) {
      throw new OpenClawStateLeaseError(primary.message, { code: primary.code, cause: failure });
    }
    throw failure;
  }
  if ("error" in outcome) {
    throw outcome.error;
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  return outcome.result;
}

async function removeFailedCheckout(options: CheckoutOptions): Promise<void> {
  assertOwned(options);
  await requireGit(
    options.repoRoot,
    ["worktree", "remove", "--force", options.destination],
    gitOptions(options),
  );
  if (typeof options.branch === "string") {
    assertOwned(options);
    await requireGit(options.repoRoot, ["branch", "-D", options.branch], gitOptions(options));
  }
}
