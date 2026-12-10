import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { requireGitCommandOutput, type GitCommandOptions } from "../../infra/git-exec.js";
import {
  readGitMetadataDirectories,
  readGitWorktreeAdministrations,
} from "../../infra/git-root.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { OpenClawStateLeaseError } from "../../state/openclaw-state-lease-error.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { prepareWorktreePromptFiles } from "./checkout-inputs.js";
import {
  cloneManagedWorktreeTemplate,
  estimateTemplateCloneBytes,
  materializeManagedWorktree,
  prepareClonedWorktreeIndex,
} from "./checkout-materialize.js";
import {
  resolveWorktreeCheckoutKey,
  validateWorktreeTemplateStatus,
} from "./checkout-policy-key.js";
import { takeWarmWorktree } from "./checkout-pool.js";
import type { WorktreeSourceProfile } from "./checkout-profiles.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import type { WorktreeFilesystemOptions } from "./filesystem-backend.types.js";
import { nativeWorktreeFilesystem } from "./filesystem-native.js";
import {
  commandError,
  listGitWorktrees,
  worktreePathExists,
  requireGit,
  requireGitPath,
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
import { prepareWorktreeTemplate } from "./template-cache.js";
import { readTemplateAsync } from "./template-registry-async.js";
import type { WorktreeWarmPoolRequest } from "./template-registry.js";
import type { WorktreeWaitBudget } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

type CheckoutOptions = WorktreeFilesystemOptions & {
  waitBudget?: WorktreeWaitBudget;
  env: NodeJS.ProcessEnv;
  now: () => number;
  enabled: boolean;
  /** Pool builders must not consume another ready slot or schedule themselves. */
  useWarmPool?: boolean;
  backgroundUsedAt?: number;
  repoRoot: string;
  commonDir: string;
  worktreeRoot: string;
  destination: string;
  base: string;
  branch?: string | { mode: "existing"; name: string };
  sourceProfile?: WorktreeSourceProfile;
  /** Hydrate the registered commit and return its estimated checkout bytes. */
  prepareCommit?: (commit: string) => Promise<number>;
  onPromptReady?: (commit: string) => Promise<void>;
  rollbackGuard?: () => void;
  /** Restore reuses a warm template, or materializes its snapshot after registration. */
  deferGitCheckout?: boolean;
  /** This source is consumed by a sandboxed session, never host filter programs. */
  sourceOnly?: boolean;
  checkoutBudget?: Pick<GitCommandOptions, "timeoutMs" | "killGraceMs">;
  requireSpace: (cloneBytes?: number) => Promise<void>;
};

type CheckoutResult = GitResult & { templateCloned?: true; warmPool?: WorktreeWarmPoolRequest };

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
    timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
    ...options.checkoutBudget,
  };
}

export async function prepareManagedWorktreeTemplate(options: CheckoutOptions) {
  const backend = await detectWorktreeFilesystemBackend(path.dirname(options.destination), options);
  if (!backend) {
    return undefined;
  }
  // Registration already pinned this commit before template selection.
  const commit = options.base;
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
      const cacheKey = createHash("sha256")
        .update(`${options.commonDir}\n${options.worktreeRoot}\n${git.sourceOnly}`)
        .digest("hex");
      if (options.useWarmPool !== false && !options.deferGitCheckout) {
        const existing = await readTemplateAsync(
          options.env,
          cacheKey,
          options.commitGuard,
          contentKey,
          options.workerAuthority,
        );
        if (
          existing?.status === "ready" &&
          existing.backend === backend.id &&
          existing.contentKey === contentKey
        ) {
          const warm = await timeWorktreePreparationPhase("warmPoolTake", () =>
            takeWarmWorktree(
              options.env,
              { template: existing, sourceOnly: git.sourceOnly },
              options,
            ),
          );
          if (warm) {
            // The slot owns independent, validated bytes. Its unused source needs no reader.
            setWorktreePreparationTemplate("warm", {
              reason: "ready",
              identity: `${backend.id}:${cacheKey}:${contentKey}`,
            });
            return { ...warm, backend, poolTemplate: existing, warm: true };
          }
        }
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
        repoRoot: options.repoRoot,
        commonDir: options.commonDir,
        worktreeRoot: options.worktreeRoot,
        sourceCommit: commit,
        backgroundUsedAt: options.backgroundUsedAt,
        backend: backend.id,
        reuseOnly: options.deferGitCheckout,
        requireSpace: options.requireSpace,
        validate: async (existing, templateOptions) => {
          // --list includes this worktree's config.worktree when the extension is enabled.
          // A clean sparse template can otherwise look identical to a full checkout.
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
        refresh: async (existing, preparing, templateOptions) => {
          // Attribute changes can transform unchanged blobs; rebuild those trees.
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
          if (
            (await resolveWorktreeCheckoutKey({
              ...options,
              destination: existing.path,
              commit,
              expectedContentKey: contentKey,
              git,
              gitOptions: gitOptions(templateOptions),
            })) !== contentKey
          ) {
            setWorktreePreparationTemplate(undefined, {
              refreshRejectReason: "checkout-policy-mismatch",
            });
            return false;
          }
          await registerTemplate(preparing.path, existing.sourceCommit, templateOptions);
          await cloneManagedWorktreeTemplate(
            {
              source: existing,
              target: preparing,
              backend,
              git,
              checkoutBudget: options.checkoutBudget,
            },
            templateOptions,
            checkoutGitOptions({ ...options, ...templateOptions }),
          );
          return true;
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
        },
      });
      if (!record) {
        return undefined;
      }
      try {
        const { release: _release, ...poolTemplate } = record;
        return {
          record,
          backend,
          poolTemplate,
          warm: false,
          sourceIndex: await resolveGitMetadataPath(record.path, "index", gitOptions(options)),
        };
      } catch (error) {
        await record.release(error);
        throw error;
      }
    },
  );
}

/** Git owns registration, branches and indexes; the backend only materializes files. */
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
  const destinationExisted = await worktreePathExists(input.destination);
  if (profile) {
    if (input.deferGitCheckout || destinationExisted) {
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
  const added = await timeWorktreePreparationPhase("registration", () =>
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
      checkoutGitOptions(input, 0),
    ),
  );
  if (added.code !== 0) {
    return added;
  }
  const rollbackGuard = input.rollbackGuard ?? input.commitGuard;
  const rollbackOptions = { beforeRun: rollbackGuard, killProcessTree: true };
  let absolute: string;
  let gitDir: string;
  let registration: string;
  const readRegistration = (commandOptions: Parameters<typeof requireGit>[2]) =>
    timeWorktreePreparationPhase("registrationInspect", () =>
      requireGit(
        input.repoRoot,
        ["--git-dir", gitDir, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD"],
        commandOptions,
      ),
    );
  try {
    absolute = await timeWorktreePreparationPhase("registrationMetadata", () =>
      resolveGitMetadataPath(input.destination, ".", rollbackOptions),
    );
    const relative = path.relative(input.repoRoot, absolute);
    gitDir = Buffer.byteLength(relative) < Buffer.byteLength(absolute) ? relative : absolute;
    registration = await readRegistration(rollbackOptions);
  } catch (error) {
    let rollbackFailure: { error: unknown } | undefined;
    try {
      if (!(error instanceof OpenClawStateLeaseError) && !hasWorktreeUnknownOutcome(error)) {
        await rollbackUninspectedRegistration(input, rollbackOptions, destinationExisted);
      }
    } catch (rollbackError) {
      rollbackFailure = { error: rollbackError };
    }
    if (rollbackFailure) {
      throw new AggregateError(
        [error, rollbackFailure.error],
        `Git worktree setup failed. Inspect the Git registration before retrying. ${String(error)}\n${String(rollbackFailure.error)}`,
        { cause: error },
      );
    }
    throw error;
  }
  const [commit, headRef] = registration.split("\n");
  const expectedHeadRef = expectedRef ?? (createdBranch ? `refs/heads/${createdBranch}` : "HEAD");
  if (!commit || headRef !== expectedHeadRef || (expectedCommit && commit !== expectedCommit)) {
    throw new Error("Worktree registration changed during creation; preserve it for recovery.");
  }
  const options = { ...input, base: commit };
  // Native PR owns its seed and partial checkout, including cancellation failures.
  let preserve = Boolean(existingBranch);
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
          ? await timeWorktreePreparationPhase("cloneEstimate", () =>
              estimateTemplateCloneBytes(preparedTemplate),
            )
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
      // Tiny trees can need less space than the conservative clone metadata allowance.
      await options.requireSpace();
      setWorktreePreparationTemplate("unavailable", { reason: "clone-disk-admission", cloneBytes });
      template = undefined;
      cloneBytes = undefined;
    }
    await assertUnprepared(gitOptions(options));
    if (profile) {
      // Partial sparse materialization remains available for recovery, never rollback.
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
    const warmPool =
      options.useWarmPool === false || options.deferGitCheckout
        ? undefined
        : { template: template.poolTemplate, sourceOnly: options.sourceOnly === true, cloneBytes };
    const destinationIndex = await timeWorktreePreparationPhase("indexLocate", async () =>
      path.resolve(
        options.repoRoot,
        await requireGitPath(
          options.repoRoot,
          ["--git-dir", gitDir, "rev-parse", "--git-path", "index"],
          gitOptions(options),
        ),
      ),
    );
    const markerPath = path.join(options.destination, ".git");
    const marker = await timeWorktreePreparationPhase("checkoutMarker", () =>
      fs.readFile(markerPath),
    );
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
      const { backend, record, warm } = template;
      await timeWorktreePreparationPhase(warm ? "warmPoolApply" : "templateApply", () => {
        assertOwned(options);
        return warm
          ? fs.rename(record.path, options.destination)
          : backend.cloneTemplate(record.path, options.destination, options);
      });
      const cloneCompletedAtMs = Date.now();
      await assertRegistration();
      assertOwned(options);
      // Windows marks Git's link hidden; replace the cloned link before writing ours.
      await timeWorktreePreparationPhase("checkoutMarker", async () => {
        await fs.unlink(markerPath);
        assertOwned(options);
        await fs.writeFile(markerPath, marker);
      });
      if (!options.deferGitCheckout && options.onPromptReady) {
        // Cloning completed every prompt file; index preparation can overlap inference.
        // Once published, failures must cancel preparation rather than replace its files.
        promptPublished = true;
        assertOwned(options);
        await timeWorktreePreparationPhase("promptReady", () => options.onPromptReady!(commit));
        assertOwned(options);
      }
      await prepareClonedWorktreeIndex(
        {
          source: template.poolTemplate.path,
          sourceIndex: template.sourceIndex,
          destination: options.destination,
          destinationIndex,
          apfsCloneCompletedAtMs:
            !warm && template.backend.id === "apfs" ? cloneCompletedAtMs : undefined,
          sourceOnly: options.sourceOnly,
          checkoutBudget: options.checkoutBudget,
        },
        options,
      );
    } catch (error) {
      if (promptPublished || hasWorktreeUnknownOutcome(error)) {
        throw error;
      }
      rollbackGuard();
      if (existingBranch && destinationRemoved && !(await worktreePathExists(absolute))) {
        // Native PR provisioning owns this new clone, not its caller's branch.
        // A lost registration cannot validate it; remove the settled clone while
        // its template reader is still held, so the same PR can provision again.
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
    return { ...added, templateCloned: true, warmPool };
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
      // Preserve native settlement and lease errors, even if their cause is a database lock.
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
    !preserve &&
    !("error" in outcome && hasWorktreeUnknownOutcome(outcome.error))
  ) {
    try {
      rollbackGuard();
      await assertRegistration(rollbackOptions);
      if (!materializationStarted) {
        await assertUnprepared(rollbackOptions);
      }
      await removeFailedCheckout({ ...options, signal: undefined, commitGuard: rollbackGuard });
    } catch (error) {
      // Lost cleanup authority leaves the registration for inspection, even when still empty.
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

async function rollbackUninspectedRegistration(
  { branch, commonDir, destination, repoRoot }: CheckoutOptions,
  options: { beforeRun: () => void; killProcessTree: boolean },
  destinationExisted: boolean,
) {
  const preserve = () => new Error("The worktree registration was kept for recovery.");
  if (destinationExisted || typeof branch === "object" || process.env.GIT_INDEX_FILE) {
    throw preserve();
  }
  const ref = branch ? `refs/heads/${branch}` : null;
  const matches = (await listGitWorktrees(repoRoot, options)).filter(
    (entry) => (ref && entry.branch === ref) || path.relative(entry.path, destination) === "",
  );
  const [registration] = matches;
  if (
    matches.length !== 1 ||
    !registration?.head ||
    path.relative(registration.path, destination) ||
    registration.branch !== ref ||
    registration.lockedReason !== undefined
  ) {
    throw preserve();
  }
  const { head } = registration;
  const administration = readGitWorktreeAdministrations(commonDir, () => {});
  const storage = readGitMetadataDirectories(destination);
  if (
    !administration.complete ||
    !storage ||
    !administration.entries.some(
      (entry) =>
        entry.adminPath === storage.gitDir && !path.relative(entry.checkoutPath, destination),
    )
  ) {
    throw preserve();
  }
  const readReflog = (name: string) =>
    requireGit(
      repoRoot,
      ["reflog", "show", "-n2", "--format=%H", "--end-of-options", name],
      options,
    );
  if (
    (await readReflog(`worktrees/${path.basename(storage.gitDir)}/HEAD`)) !== head ||
    (ref && (await readReflog(ref)) !== head)
  ) {
    throw preserve();
  }
  const indexPath = path.join(storage.gitDir, "index");
  const markerPath = path.join(destination, ".git");
  const [markerEntry, ...otherEntries] = await fs.readdir(destination, { withFileTypes: true });
  if (
    markerEntry?.name !== ".git" ||
    !markerEntry.isFile() ||
    otherEntries.length ||
    !(await fs.lstat(destination)).isDirectory() ||
    (await worktreePathExists(indexPath)) ||
    (await worktreePathExists(`${indexPath}.lock`))
  ) {
    throw preserve();
  }
  const marker = await fs.readFile(markerPath);
  options.beforeRun();
  await fs.unlink(markerPath);
  try {
    await fs.rmdir(destination);
  } catch (error) {
    options.beforeRun();
    await fs.writeFile(markerPath, marker, { flag: "wx" });
    throw error;
  }
  await requireGit(repoRoot, ["worktree", "remove", "--", destination], options);
  if (ref) {
    await requireGit(repoRoot, ["update-ref", "--no-deref", "-d", ref, head], {
      ...options,
      refMutationDirectory: commonDir,
      startRun: async <T>(run: () => T): Promise<Awaited<T>> => {
        if ((await listGitWorktrees(repoRoot, options)).some((entry) => entry.branch === ref)) {
          throw preserve();
        }
        return await run();
      },
    });
  }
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
