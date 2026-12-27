import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceEffect,
} from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import { OpenClawStateLeaseError } from "../../state/openclaw-state-lease-error.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  withWorktreeMutationLease,
  startWorktreeWait,
  type WorktreeAllocationGuard,
} from "./allocation.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import type { WorktreeFilesystemOptions } from "./filesystem-backend.types.js";
import {
  nativeWorktreeFilesystem,
  prepareWorktreeFilesystemMutation,
} from "./filesystem-native.js";
import {
  listGitWorktrees,
  requireGit,
  worktreePathExists,
  WORKTREE_CHECKOUT_TIMEOUT_MS,
} from "./git.js";
import {
  setWorktreePreparationTemplate,
  startWorktreePreparationPhase,
  timeWorktreePreparationPhase,
} from "./preparation-timing.js";
import { deleteRetiredCheckout, isBtrfsSubvolume } from "./removal-git.js";
import {
  deleteTemplateAsync,
  hasTemplatesAsync,
  listTemplatesAsync,
  hasTemplateReadersAsync,
  retainTemplateReaderAsync,
  releaseTemplateReaderAsync,
  markTemplateReadyAsync,
  readTemplateAsync,
  reserveTemplateAsync,
} from "./template-registry-async.js";
import {
  retainedWorktreeTemplateKey,
  worktreeTemplateMutationKey,
  type WorktreeTemplateRecord,
} from "./template-registry.js";
import type { WorktreeWorkerAuthority } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");
export const WORKTREE_TEMPLATE_DIRECTORY = ".templates";
const pendingPreparations = new Map<string, Promise<void>>();

export async function retainWorktreeTemplate(
  env: NodeJS.ProcessEnv,
  selection:
    | WorktreeTemplateRecord
    | (Pick<WorktreeTemplateRecord, "cacheKey" | "contentKey" | "backend"> & { now?: number }),
  assertCurrent: () => void,
  unpublish?: true,
  workerAuthority?: WorktreeWorkerAuthority,
): Promise<PreparedWorktreeTemplate | undefined> {
  const context = captureOpenClawStateWorkerContext({ env });
  const key = randomUUID();
  const owner = {
    pid: process.pid,
    host: hostname(),
    startedAt: getFileLockProcessStartTime(process.pid, env),
    processNamespace: readGatewayLockProcessNamespace(),
  };
  const release = async (outcome?: unknown) => {
    if (!hasWorktreeUnknownOutcome(outcome)) {
      try {
        await releaseTemplateReaderAsync(env, key, () => context.admission.assertCurrent(), {
          stateOwnerPath: workerAuthority?.stateOwnerPath,
        });
      } catch (cleanupError) {
        if (outcome !== undefined) {
          throw new AggregateError(
            [outcome, cleanupError],
            "Worktree template operation and reader release failed",
            { cause: cleanupError },
          );
        }
        throw cleanupError;
      }
    }
  };
  try {
    const record = await retainTemplateReaderAsync(
      env,
      { key, owner, ...("id" in selection ? { id: selection.id, unpublish } : { selection }) },
      assertCurrent,
      workerAuthority,
    );
    return record ? { ...record, release } : undefined;
  } catch (error) {
    await release(error);
    throw error;
  }
}

const isSubvolumeTemplate = async (record: WorktreeTemplateRecord) =>
  !record.backend.startsWith("sandbox-") && (await isBtrfsSubvolume(record.path));

async function retireWorktreeTemplate(
  env: NodeJS.ProcessEnv,
  record: WorktreeTemplateRecord,
  options: WorktreeFilesystemOptions,
  subvolume = false,
): Promise<boolean> {
  const assertCurrent = composeSessionSourceAssertion([options.commitGuard], (assertSource) => {
    options.signal?.throwIfAborted();
    assertSource();
  });
  const retained = await retainWorktreeTemplate(
    env,
    record,
    assertCurrent,
    true,
    options.workerAuthority,
  );
  if (!retained) {
    return false;
  }
  let outcome: unknown;
  try {
    assertCurrent();
    if (record.backend.startsWith("sandbox-")) {
      const { retireSandboxDependencyTemplate } = await import("../sandbox/dependency-template.js");
      const source = await prepareSessionSourceEffect(assertCurrent);
      await using _ = { [Symbol.asyncDispose]: async () => await source.release?.() };
      await retireSandboxDependencyTemplate(record.path, source.assertCurrent, undefined, {
        assertHost: source.assertCurrent,
        prepareHost: async () => await prepareWorktreeFilesystemMutation(options, source),
        filesystem: [
          ...new Set([
            ...(options.workerAuthority?.workspaceEvidence ?? []),
            ...(source.workspaceEvidence ?? []),
          ]),
        ],
        stateOwnerPath: options.workerAuthority?.stateOwnerPath,
      });
    }
    const registered =
      (await worktreePathExists(record.repoRoot)) &&
      (await worktreePathExists(record.commonDir)) &&
      (
        await listGitWorktrees(record.repoRoot, {
          signal: options.signal,
          idleIoPriority: options.idleIoPriority,
          beforeRun: assertCurrent,
          stateOwnerPath: options.workerAuthority?.stateOwnerPath,
        })
      ).some((entry) => path.resolve(entry.path) === record.path);
    assertCurrent();
    if (subvolume) {
      await deleteRetiredCheckout(record.path, { env, beforePass: assertCurrent });
    } else {
      await nativeWorktreeFilesystem.remove(record.path, options);
    }
    if (registered) {
      await requireGit(record.repoRoot, ["worktree", "remove", "--force", record.path], {
        signal: options.signal,
        idleIoPriority: options.idleIoPriority,
        beforeRun: assertCurrent,
        stateOwnerPath: options.workerAuthority?.stateOwnerPath,
        killProcessTree: true,
        timeoutMs: resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS),
      });
    }
    await deleteTemplateAsync(env, record.id, assertCurrent, options.workerAuthority);
    return true;
  } catch (error) {
    outcome = error;
    throw error;
  } finally {
    await retained.release(outcome);
  }
}

const isRetiredTemplate = (record: WorktreeTemplateRecord) =>
  record.cacheKey.startsWith("retired:");

async function collectTemplate(
  env: NodeJS.ProcessEnv,
  record: WorktreeTemplateRecord,
  options: WorktreeFilesystemOptions,
  eligible: (current: WorktreeTemplateRecord) => boolean,
  subvolume: boolean,
): Promise<boolean> {
  let removed = false;
  await withWorktreeMutationLease(
    { env, ...options, id: `template:${worktreeTemplateMutationKey(record.cacheKey)}` },
    async (guard) => {
      const current = await readTemplateAsync(
        env,
        record.cacheKey,
        guard.commitGuard,
        undefined,
        guard.workerAuthority,
      );
      if (current?.id === record.id && eligible(current)) {
        removed = await retireWorktreeTemplate(env, current, guard, subvolume);
      }
    },
  );
  return removed;
}

type TemplateSortKey = Pick<WorktreeTemplateRecord, "lastUsedAt" | "createdAt" | "id">;
export type RetiredWorktreeTemplateCursor = {
  missing?: TemplateSortKey;
  present?: TemplateSortKey;
};

const sortsAfter = (record: TemplateSortKey, cursor: TemplateSortKey) =>
  record.lastUsedAt !== cursor.lastUsedAt
    ? record.lastUsedAt > cursor.lastUsedAt
    : record.createdAt !== cursor.createdAt
      ? record.createdAt > cursor.createdAt
      : record.id > cursor.id;

export async function collectRetiredWorktreeTemplates(
  env: NodeJS.ProcessEnv,
  {
    admitRemoval,
    beforeRemoval,
    cursor = {},
    presentFirst,
    ...options
  }: WorktreeFilesystemOptions & {
    admitRemoval?: (alreadyRemoved: boolean) => boolean | Promise<boolean>;
    beforeRemoval?: (alreadyRemoved: boolean) => Promise<void>;
    cursor?: RetiredWorktreeTemplateCursor;
    presentFirst?: boolean;
  },
  onError?: (error: unknown, id: string) => void | Promise<void>,
): Promise<void> {
  if (
    !(await hasTemplatesAsync(env, options.commitGuard, options.workerAuthority)) ||
    (admitRemoval && !(await admitRemoval(true)))
  ) {
    return;
  }
  const records = (
    await listTemplatesAsync(env, options.commitGuard, options.workerAuthority)
  ).filter(isRetiredTemplate);
  const passes = [
    ["missing", true],
    ["present", false],
  ] as const;
  const attempted = new Set<string>();
  for (const [kind, alreadyRemoved] of presentFirst ? passes.toReversed() : passes) {
    const after = cursor[kind];
    const start = after
      ? Math.max(
          0,
          records.findIndex((record) => sortsAfter(record, after)),
        )
      : 0;
    let blocked = false;
    for (const record of [...records.slice(start), ...records.slice(0, start)]) {
      if (attempted.has(record.id)) {
        continue;
      }
      const inspected = () => {
        if (blocked) {
          return;
        }
        cursor[kind] = {
          lastUsedAt: record.lastUsedAt,
          createdAt: record.createdAt,
          id: record.id,
        };
      };
      try {
        options.signal?.throwIfAborted();
        options.commitGuard();
        if (admitRemoval && !(await admitRemoval(true))) {
          return;
        }
        if ((await worktreePathExists(record.path).catch(() => true)) === alreadyRemoved) {
          inspected();
          continue;
        }
        const subvolume = !alreadyRemoved && (await isSubvolumeTemplate(record));
        if (!alreadyRemoved) {
          if (blocked && !subvolume) {
            continue;
          }
          if (
            await hasTemplateReadersAsync(
              env,
              record.id,
              options.commitGuard,
              options.workerAuthority,
            )
          ) {
            inspected();
            continue;
          }
          if (!subvolume && admitRemoval && !(await admitRemoval(false))) {
            blocked = true;
            continue;
          }
        }
        inspected();
        attempted.add(record.id);
        await beforeRemoval?.(alreadyRemoved || subvolume);
        await collectTemplate(env, record, options, isRetiredTemplate, subvolume);
      } catch (error) {
        options.signal?.throwIfAborted();
        options.commitGuard();
        await onError?.(error, record.id);
        log.warn(`retired worktree template cleanup failed: ${String(error)}`);
      }
    }
  }
}

export async function collectWorktreeTemplates(
  env: NodeJS.ProcessEnv,
  before: number,
  options: WorktreeFilesystemOptions & {
    beforeRemoval?: (subvolume?: boolean) => Promise<void>;
    excludeRetired?: true;
    maxRemovals?: number;
    readyOnly?: boolean;
    scope?: Pick<WorktreeTemplateRecord, "commonDir" | "worktreeRoot">;
  },
  onError?: (error: unknown, id: string) => void | Promise<void>,
): Promise<void> {
  const records = (
    await listTemplatesAsync(env, options.commitGuard, options.workerAuthority)
  ).filter(
    (record) =>
      !options.scope ||
      (record.commonDir === options.scope.commonDir &&
        record.worktreeRoot === options.scope.worktreeRoot),
  );
  const retained = new Set<string>();
  const groups = new Map<string, { count: number; currentKey: string }>();
  const groupKey = (record: WorktreeTemplateRecord) =>
    record.backend.startsWith("sandbox-")
      ? JSON.stringify([record.commonDir, record.worktreeRoot])
      : worktreeTemplateMutationKey(record.cacheKey);
  for (const record of records.toReversed()) {
    if (record.status !== "ready" || record.cacheKey.startsWith("warm:")) {
      continue;
    }
    const group = groupKey(record);
    const selection = groups.get(group) ?? {
      count: 0,
      currentKey: worktreeTemplateMutationKey(record.cacheKey),
    };
    groups.set(group, selection);
    if (++selection.count <= 4) {
      retained.add(record.id);
    }
  }
  let removed = 0;
  for (const record of records) {
    if (
      (options.readyOnly && record.status !== "ready") ||
      (options.excludeRetired && isRetiredTemplate(record))
    ) {
      continue;
    }
    const sandbox = record.backend.startsWith("sandbox-");
    const overCapacity =
      !record.cacheKey.startsWith("warm:") && record.status === "ready" && !retained.has(record.id);
    const supersededIdentity =
      sandbox &&
      groups.get(groupKey(record))?.currentKey !== worktreeTemplateMutationKey(record.cacheKey);
    // `warm:` rows are prepared-checkout slots left by earlier versions; nothing creates them now.
    const expiresBefore = supersededIdentity
      ? Math.max(before, Date.now() - 6 * 60 * 60_000)
      : record.cacheKey.startsWith("warm:")
        ? Math.max(before, Date.now() - 60 * 60_000)
        : before;
    if (record.status === "ready" && record.lastUsedAt >= expiresBefore && !overCapacity) {
      continue;
    }
    try {
      const subvolume = await isSubvolumeTemplate(record);
      await options.beforeRemoval?.(subvolume);
      if (
        await collectTemplate(
          env,
          record,
          options,
          (current) =>
            current.status !== "ready" ||
            current.lastUsedAt < expiresBefore ||
            (overCapacity && current.lastUsedAt === record.lastUsedAt),
          subvolume,
        )
      ) {
        removed++;
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      options.commitGuard();
      await onError?.(error, record.id);
      log.warn(`worktree template cleanup failed: ${String(error)}`);
    }
    if (options.maxRemovals !== undefined && removed >= options.maxRemovals) {
      break;
    }
  }
}

export type PreparedWorktreeTemplate = WorktreeTemplateRecord & {
  release: (outcome?: unknown) => Promise<void>;
};

export async function prepareWorktreeTemplate(params: {
  env: NodeJS.ProcessEnv;
  now: () => number;
  options: WorktreeFilesystemOptions & Pick<WorktreeAllocationGuard, "waitBudget">;
  cacheKey: string;
  contentKey: string;
  repoRoot: string;
  commonDir: string;
  worktreeRoot: string;
  sourceCommit: string;
  backend: string;
  reuseOnly?: boolean;
  backgroundUsedAt?: number;
  requireSpace: (options: WorktreeAllocationGuard) => Promise<void>;
  validate?: (
    record: WorktreeTemplateRecord,
    options: WorktreeFilesystemOptions,
  ) => Promise<boolean>;
  refresh?: (
    existing: WorktreeTemplateRecord,
    preparing: WorktreeTemplateRecord,
    options: WorktreeAllocationGuard,
  ) => Promise<boolean>;
  advance?: {
    inPlace: boolean;
    compatible: (
      existing: WorktreeTemplateRecord,
      options: WorktreeAllocationGuard,
      validated: boolean,
    ) => Promise<boolean>;
    checkout: (existing: WorktreeTemplateRecord, options: WorktreeAllocationGuard) => Promise<void>;
  };
  prepare: (record: WorktreeTemplateRecord, options: WorktreeAllocationGuard) => Promise<void>;
}): Promise<PreparedWorktreeTemplate | undefined> {
  setWorktreePreparationTemplate(undefined, {
    refreshRejectReason: undefined,
    validationFailure: undefined,
    checkoutPolicyComponent: undefined,
    refreshErrorClass: undefined,
  });
  const { validate, advance } = params;
  const retainCommits = params.refresh !== undefined;
  const tracksUse = retainCommits || advance !== undefined;
  let built = false;
  let retained: PreparedWorktreeTemplate | undefined;
  let preparationKey: string | undefined;
  let finishPreparation: (() => void) | undefined;
  try {
    const assertCallerCurrent = composeSessionSourceAssertion(
      [params.options.commitGuard],
      (assertSource) => {
        params.options.signal?.throwIfAborted();
        assertSource();
      },
    );
    const validateExisting = async (
      existing: WorktreeTemplateRecord,
      options: WorktreeFilesystemOptions & Partial<Pick<WorktreeAllocationGuard, "rollbackGuard">>,
    ) => {
      try {
        const exists = await worktreePathExists(existing.path);
        const valid =
          exists &&
          (!validate ||
            (await timeWorktreePreparationPhase("templateValidate", () =>
              validate(existing, options),
            )));
        if (!valid) {
          setWorktreePreparationTemplate(undefined, {
            refreshRejectReason: exists ? "validation-failed" : "template-missing",
          });
        }
        return valid;
      } catch (error) {
        if (hasWorktreeUnknownOutcome(error)) {
          retained = await retainWorktreeTemplate(
            params.env,
            existing,
            options.rollbackGuard ?? options.commitGuard,
            true,
            { stateOwnerPath: options.workerAuthority?.stateOwnerPath },
          );
        }
        throw error;
      }
    };
    while (true) {
      retained = await retainWorktreeTemplate(
        params.env,
        {
          cacheKey: params.cacheKey,
          contentKey: params.contentKey,
          backend: params.backend,
          now: tracksUse ? (params.backgroundUsedAt ?? params.now()) : undefined,
        },
        assertCallerCurrent,
        undefined,
        params.options.workerAuthority,
      );
      if (retained) {
        setWorktreePreparationTemplate("warm", { reason: "ready" });
        return retained;
      }
      preparationKey ??= JSON.stringify([
        captureOpenClawStateWorkerContext({ env: params.env }).admission.coordinationKey,
        params.cacheKey,
        params.contentKey,
        params.backend,
      ]);
      const pending = pendingPreparations.get(preparationKey);
      if (!pending) {
        pendingPreparations.set(
          preparationKey,
          new Promise<void>((resolve) => {
            finishPreparation = resolve;
          }),
        );
        break;
      }
      const waiting = startWorktreeWait(params.options.waitBudget);
      const finishWait = startWorktreePreparationPhase("mutationWait");
      const deadline = AbortSignal.timeout(waiting.waitMs);
      try {
        await racePromiseWithAbortSignal(
          pending,
          params.options.signal ? AbortSignal.any([params.options.signal, deadline]) : deadline,
        );
        assertCallerCurrent();
      } catch (error) {
        assertCallerCurrent();
        if (deadline.aborted) {
          const timeout = new OpenClawStateLeaseError(
            "managed worktree template preparation wait expired",
            {
              code: "OPENCLAW_STATE_LEASE_HELD",
              cause: error,
            },
          );
          waiting.end(timeout);
          throw timeout;
        }
        throw error;
      } finally {
        waiting.end();
        finishWait();
      }
    }
    const result = await withWorktreeMutationLease(
      { env: params.env, ...params.options, id: `template:${params.cacheKey}` },
      async (options) => {
        const assertCurrent = options.commitGuard;
        // A failed or aborted build or in-place advance retires its unpublished generation,
        // row and files together, under this lease. Unknown native outcomes keep custody for
        // the existing recovery path; a crash mid-build is left to the periodic sweep.
        const discard = async (generation: WorktreeTemplateRecord, error: unknown) => {
          if (hasWorktreeUnknownOutcome(error)) {
            return;
          }
          const reader = retained;
          retained = undefined;
          const rollback = {
            ...options,
            signal: undefined,
            commitGuard: options.rollbackGuard,
            workerAuthority: options.workerAuthority && {
              ...options.workerAuthority,
              signal: undefined,
              assertCurrent: options.rollbackGuard,
            },
          };
          try {
            await reader?.release(error);
            await retireWorktreeTemplate(params.env, generation, rollback);
          } catch (cleanupError) {
            log.warn(`failed worktree template cleanup deferred: ${String(cleanupError)}`);
          }
        };
        const existing = await readTemplateAsync(
          params.env,
          params.cacheKey,
          assertCurrent,
          retainCommits ? params.contentKey : undefined,
          options.workerAuthority,
        );
        assertCurrent();
        const hasReaders = existing
          ? await hasTemplateReadersAsync(
              params.env,
              existing.id,
              assertCurrent,
              options.workerAuthority,
            )
          : false;
        let refreshable = false;
        if (
          existing?.status === "ready" &&
          existing.backend === params.backend &&
          (existing.contentKey === params.contentKey ||
            (!params.reuseOnly && (advance || (params.refresh && (!hasReaders || retainCommits)))))
        ) {
          const valid = hasReaders || (await validateExisting(existing, options));
          const advancing =
            valid &&
            advance &&
            existing.contentKey !== params.contentKey &&
            (await advance.compatible(existing, options, !hasReaders));
          if (advancing && !advance.inPlace) {
            retained = await retainWorktreeTemplate(
              params.env,
              existing,
              assertCurrent,
              undefined,
              options.workerAuthority,
            );
            const usedAt = params.now();
            if (retained && !hasReaders && usedAt > existing.lastUsedAt) {
              await markTemplateReadyAsync(
                params.env,
                existing.id,
                usedAt,
                assertCurrent,
                undefined,
                options.workerAuthority,
              );
            }
            setWorktreePreparationTemplate("warm", {
              reason: "ancestor",
              missReason: "commit-changed",
              priorSourceCommit: existing.sourceCommit.slice(0, 12),
              requestedSourceCommit: params.sourceCommit.slice(0, 12),
            });
            return retained;
          }
          if (advancing) {
            await params.requireSpace(options);
            retained = await retainWorktreeTemplate(
              params.env,
              existing,
              assertCurrent,
              true,
              options.workerAuthority,
            );
            if (!retained) {
              setWorktreePreparationTemplate("unavailable", { reason: "stale-template-in-use" });
              return undefined;
            }
            setWorktreePreparationTemplate("warm", { reason: "template-advance" });
            const advanced = {
              ...existing,
              sourceCommit: params.sourceCommit,
              contentKey: params.contentKey,
            };
            const usedAt = Math.max(params.backgroundUsedAt ?? params.now(), existing.lastUsedAt);
            try {
              await advance.checkout(existing, options);
              if (validate && !(await validate(advanced, options))) {
                throw new Error("Advanced worktree template failed validation");
              }
              await markTemplateReadyAsync(
                params.env,
                existing.id,
                usedAt,
                assertCurrent,
                undefined,
                options.workerAuthority,
                { sourceCommit: params.sourceCommit, contentKey: params.contentKey },
              );
            } catch (error) {
              await discard(existing, error);
              throw error;
            }
            setWorktreePreparationTemplate("warm", { reason: "ready" });
            return { ...retained, ...advanced, status: "ready" as const, lastUsedAt: usedAt };
          }
          if (valid && existing.contentKey === params.contentKey) {
            retained = await retainWorktreeTemplate(
              params.env,
              existing,
              assertCurrent,
              undefined,
              options.workerAuthority,
            );
            const usedAt = params.backgroundUsedAt ?? params.now();
            if (!hasReaders && usedAt > existing.lastUsedAt) {
              await markTemplateReadyAsync(
                params.env,
                existing.id,
                usedAt,
                assertCurrent,
                undefined,
                options.workerAuthority,
              );
            }
            setWorktreePreparationTemplate("warm", { reason: "ready" });
            return retained;
          }
          refreshable = valid;
        }
        if (params.reuseOnly || (hasReaders && (!retainCommits || existing?.status !== "ready"))) {
          setWorktreePreparationTemplate("unavailable", {
            reason: hasReaders
              ? existing?.status === "preparing"
                ? "template-building"
                : "stale-template-in-use"
              : existing
                ? "template-stale"
                : "template-missing",
          });
          return undefined;
        }
        setWorktreePreparationTemplate("cold", {
          reason: "template-disk-admission",
          missReason: !existing
            ? "no-generation"
            : existing.status !== "ready"
              ? "invalid"
              : existing.backend !== params.backend
                ? "backend-changed"
                : existing.sourceCommit !== params.sourceCommit
                  ? "commit-changed"
                  : existing.contentKey !== params.contentKey
                    ? "content-changed"
                    : "invalid",
          priorSourceCommit: existing?.sourceCommit.slice(0, 12),
          requestedSourceCommit: params.sourceCommit.slice(0, 12),
        });
        await params.requireSpace(options);
        const id = randomUUID();
        const directory = path.join(params.worktreeRoot, WORKTREE_TEMPLATE_DIRECTORY);
        const record: WorktreeTemplateRecord & { status: "preparing" } = {
          cacheKey: existing ? `preparing:${id}` : params.cacheKey,
          id,
          repoRoot: params.repoRoot,
          commonDir: params.commonDir,
          worktreeRoot: params.worktreeRoot,
          path: path.join(directory, id),
          backend: params.backend,
          sourceCommit: params.sourceCommit,
          contentKey: params.contentKey,
          status: "preparing",
          createdAt: params.now(),
          lastUsedAt: Math.max(params.backgroundUsedAt ?? params.now(), existing?.lastUsedAt ?? 0),
        };
        await reserveTemplateAsync(params.env, record, assertCurrent, options.workerAuthority);
        built = true;
        const cacheKey =
          existing?.contentKey === params.contentKey ? existing.cacheKey : params.cacheKey;
        let refreshed = false;
        try {
          retained = await retainWorktreeTemplate(
            params.env,
            record,
            assertCurrent,
            undefined,
            options.workerAuthority,
          );
          if (!retained) {
            throw new Error("Worktree template builder lost its reader custody");
          }
          {
            const source = await prepareSessionSourceEffect(assertCurrent);
            await using _ = { [Symbol.asyncDispose]: async () => await source.release?.() };
            await prepareWorktreeFilesystemMutation(options, source);
            options.signal?.throwIfAborted();
            source.assertCurrent();
            await fs.mkdir(directory, { recursive: true });
          }
          setWorktreePreparationTemplate("cold", { reason: "template-build" });
          if (refreshable && existing && params.refresh) {
            const source = await retainWorktreeTemplate(
              params.env,
              existing,
              assertCurrent,
              undefined,
              options.workerAuthority,
            );
            if (!source) {
              throw new Error("Worktree template refresh lost its source custody");
            }
            let outcome: unknown;
            try {
              refreshed = await params.refresh(existing, record, options);
            } catch (error) {
              outcome = error;
              throw error;
            } finally {
              await source.release(outcome);
            }
          }
          if (!refreshed) {
            await params.prepare(record, options);
          }
          await markTemplateReadyAsync(
            params.env,
            id,
            params.backgroundUsedAt === undefined ? params.now() : record.lastUsedAt,
            assertCurrent,
            {
              cacheKey,
              previousId: existing?.id,
              retainedCacheKey:
                retainCommits &&
                refreshable &&
                existing &&
                existing.contentKey !== params.contentKey
                  ? retainedWorktreeTemplateKey(params.cacheKey, existing.contentKey)
                  : undefined,
            },
            options.workerAuthority,
          );
        } catch (error) {
          await discard(record, error);
          throw error;
        }
        setWorktreePreparationTemplate(refreshed ? "warm" : "cold", { reason: "ready" });
        return { ...retained, cacheKey, status: "ready" as const };
      },
    );
    if (built && retainCommits) {
      await collectWorktreeTemplates(params.env, 0, {
        ...params.options,
        maxRemovals: 1,
        readyOnly: !params.backend.startsWith("sandbox-"),
        scope: { commonDir: params.commonDir, worktreeRoot: params.worktreeRoot },
      });
    }
    return result;
  } catch (error) {
    await retained?.release(error);
    if (
      params.options.signal?.aborted &&
      !(error instanceof OpenClawStateLeaseError) &&
      !hasWorktreeUnknownOutcome(error)
    ) {
      throw new OpenClawStateLeaseError("managed worktree template operation was aborted", {
        code: "OPENCLAW_STATE_LEASE_ABORTED",
        cause: error,
      });
    }
    throw error;
  } finally {
    setWorktreePreparationTemplate(undefined, {
      identity: `${params.backend}:${params.cacheKey}:${params.contentKey}`,
    });
    if (finishPreparation && preparationKey) {
      pendingPreparations.delete(preparationKey);
      finishPreparation();
    }
  }
}
