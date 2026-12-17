import path from "node:path";
import type {
  WorkboardCard,
  WorkboardExecution,
  WorkboardLaunchState,
  WorkboardWorkspace,
} from "@openclaw/workboard-contract";
import { resolveSessionAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  isFutureDateTimestampMs,
  resolveNonNegativeIntegerOption,
} from "openclaw/plugin-sdk/number-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { canonicalPathFromExistingAncestor } from "openclaw/plugin-sdk/security-runtime";
import {
  cleanupWorkboardCardWorktree,
  managedWorktreeName,
  resolveDispatchWorkspaceAccess,
  type ResolveAgentWorkspaceRuntime,
} from "./dispatcher-workspace.js";
import { workboardSessionKeyForCard } from "./session-link.js";
import { cardBoardId, latestRunningAttempt } from "./store-card-helpers.js";
import {
  addWorkboardOwnerSlot,
  cloneWorkboardOwnerSlotUsage,
  collectWorkboardOwnerSlotUsage,
  compareWorkboardReadyCards,
  workboardCardConsumesOwnerSlot,
  workboardCardIsExternallyDispatched,
  workboardCardSlotOwner,
  workboardOwnerSlotAdmitsCard,
  workboardOwnerSlotLimit,
} from "./store-constants.js";
import type { WorkboardDispatchSkip } from "./store-inputs.js";
import { WorkboardStore, type WorkboardDispatchResult } from "./store.js";
import {
  assertCanonicalWorkboardRootAccess,
  assertWorkboardWorkspaceSourceAccess,
  canonicalizeWorkboardWorkspaceAccess,
  intersectWorkboardWorkspaceAccess,
  WORKBOARD_REQUIRED_WORKER_TOOLS,
  WorkboardWorkspaceOutsideRootsError,
  type WorkboardTargetWorkspaceRuntime,
  type WorkboardWorkspaceAccess,
} from "./workspace-access.js";

const DEFAULT_DISPATCH_MAX_STARTS = 3;

/**
 * True when a restricted caller narrows the card's own workspace authority, so a
 * workspace or target-runtime refusal in this pass may be the caller's limit rather
 * than the card's. A card without persisted authority inherits the caller's scope,
 * which a broader caller would not impose either.
 */
async function workboardCallerNarrowsCardAccess(
  card: WorkboardCard,
  callerAccess: WorkboardWorkspaceAccess | undefined,
): Promise<boolean> {
  if (!callerAccess || callerAccess.unrestricted) {
    return false;
  }
  const persisted = card.metadata?.automation?.workspaceAccess;
  if (!persisted || persisted.unrestricted) {
    return true;
  }
  try {
    const cardAccess = await canonicalizeWorkboardWorkspaceAccess(persisted);
    const effective = intersectWorkboardWorkspaceAccess(
      cardAccess,
      await canonicalizeWorkboardWorkspaceAccess(callerAccess),
    );
    if (cardAccess.unrestricted || effective.unrestricted) {
      return true;
    }
    const effectiveRoots = new Set(effective.roots);
    return (
      effective.writable !== cardAccess.writable ||
      effectiveRoots.size !== cardAccess.roots.length ||
      !cardAccess.roots.every((root) => effectiveRoots.has(root))
    );
  } catch {
    // No overlap with the card's authority, or an unreadable root: the caller's scope.
    return true;
  }
}
/** Consecutive pre-claim start failures after which a scheduled pass blocks the card. */
export const DEFAULT_DISPATCH_MAX_START_FAILURES = 3;

/**
 * Refusal for a scheduled or explicitly targeted start of an external card. The
 * mission is still the board's authoritative task, so the message names the mode
 * and the flow that remains available instead of offering a local fallback.
 */
const WORKBOARD_EXTERNAL_DISPATCH_REFUSAL =
  "Card is placed by an external controller (dispatchMode: external); the local dispatcher does not claim or start it. " +
  "The external controller claims, heartbeats, and completes it through the normal Workboard claim flow.";

/** Reads `plugins.entries.workboard.config.maxDispatchStartFailures`; invalid values use the default. */
export function resolveWorkboardMaxDispatchStartFailures(pluginConfig: unknown): number {
  const value =
    pluginConfig && typeof pluginConfig === "object"
      ? (pluginConfig as { maxDispatchStartFailures?: unknown }).maxDispatchStartFailures
      : undefined;
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : DEFAULT_DISPATCH_MAX_START_FAILURES;
}

type WorkboardSubagentRuntime = Pick<PluginRuntime["subagent"], "run">;
type WorkboardWorktreeRuntime = PluginRuntime["worktrees"];

type WorkboardDispatchStartOptions = {
  cardId?: string;
  maxStarts?: number;
  /**
   * Scheduled passes block a card after this many consecutive start failures before
   * its claim (plugin config `maxDispatchStartFailures`). Explicit starts never count.
   */
  maxStartFailures?: number;
  model?: string;
  provider?: string;
  ownerId?: string;
  boardId?: string;
  now?: number;
  materializeWorktree?: boolean;
  resolveAgentWorkspace?: (agentId?: string) => string;
  resolveAgentWorkspaceRuntime?: ResolveAgentWorkspaceRuntime;
  workspaceAccess?: WorkboardWorkspaceAccess;
  assertOwnerCurrent?: () => void;
};

type WorkboardStartedRun = {
  cardId: string;
  title: string;
  sessionKey: string;
  runId: string;
  card?: WorkboardCard;
};

type WorkboardStartFailure = {
  cardId: string;
  title: string;
  error: string;
  /** Set when this failure exhausted the start-failure budget and blocked the card. */
  blocked?: true;
};

type WorkboardDispatchAndStartResult = WorkboardDispatchResult & {
  started: WorkboardStartedRun[];
  startFailures: WorkboardStartFailure[];
  skipped: WorkboardDispatchSkip[];
};

type WorkboardPreparedLaunch = Extract<WorkboardLaunchState, { phase: "prepared" }>;

type WorkboardDispatchStartParams = {
  store: WorkboardStore;
  subagent: WorkboardSubagentRuntime;
  worktrees?: WorkboardWorktreeRuntime;
  options?: WorkboardDispatchStartOptions;
};

const pendingWorkboardDispatches = new WeakMap<WorkboardStore, Promise<void>>();

function cardHasActiveClaim(card: WorkboardCard, now: number): boolean {
  const claim = card.metadata?.claim;
  return Boolean(claim && isFutureDateTimestampMs(claim.expiresAt, { nowMs: now }));
}

async function materializeWorkspace(params: {
  card: WorkboardCard;
  worktrees?: WorkboardWorktreeRuntime;
  materializeWorktree: boolean;
  workspaceAccess: WorkboardWorkspaceAccess;
  assertOwnerCurrent?: () => void;
}): Promise<{ workspace?: WorkboardWorkspace; cwd?: string }> {
  const workspace = params.card.metadata?.automation?.workspace;
  if (!workspace || workspace.kind === "scratch") {
    return {};
  }
  const sourcePath = workspace.sourcePath ?? workspace.path;
  const sourceBranch = workspace.sourcePath ? workspace.sourceBranch : workspace.branch;
  if (!sourcePath || !path.isAbsolute(sourcePath)) {
    throw new Error("worktree workspace path must be an absolute git checkout path");
  }
  // Persisted cards can outlive the caller that created them. Keep the exact
  // canonical path that passes this dispatcher's current boundary check.
  const canonicalSourcePath = await assertWorkboardWorkspaceSourceAccess(
    workspace,
    params.workspaceAccess,
  );
  if (!canonicalSourcePath) {
    throw new Error("worktree workspace path is required");
  }
  if (workspace.kind === "dir" || !params.workspaceAccess.unrestricted) {
    await assertCanonicalWorkboardRootAccess(canonicalSourcePath, params.workspaceAccess);
    return workspace.kind === "worktree"
      ? { cwd: canonicalSourcePath, workspace: { kind: "dir", path: canonicalSourcePath } }
      : { cwd: canonicalSourcePath };
  }
  if (!params.materializeWorktree) {
    throw new Error("managed worktree materialization was not explicitly authorized");
  }
  if (!params.worktrees) {
    throw new Error("managed worktree runtime is unavailable");
  }
  params.assertOwnerCurrent?.();
  const worktree = await params.worktrees.create({
    repoRoot: canonicalSourcePath,
    name: managedWorktreeName(params.card.id),
    ...(sourceBranch ? { baseRef: sourceBranch } : {}),
    ownerKind: "workboard",
    ownerId: params.card.id,
    ...(params.assertOwnerCurrent ? { commitGuard: params.assertOwnerCurrent } : {}),
  });
  let cwd: string;
  try {
    cwd = await canonicalPathFromExistingAncestor(worktree.path);
  } catch (error) {
    const removed = await params.worktrees
      .removeIfLossless({
        path: worktree.path,
        ownerKind: "workboard",
        ownerId: params.card.id,
      })
      .catch(() => false);
    if (!removed) {
      throw new Error(`${formatErrorMessage(error)}; managed worktree cleanup failed`, {
        cause: error,
      });
    }
    throw error;
  }
  return {
    cwd,
    workspace: {
      kind: "worktree",
      path: worktree.path,
      branch: worktree.branch,
      sourcePath,
      ...(sourceBranch ? { sourceBranch } : {}),
    },
  };
}

function selectStartableCards(
  cards: WorkboardCard[],
  limit: number,
  candidates: WorkboardCard[],
  ownerOverride: string | undefined,
  now: number,
  mode: "scheduled" | "exact",
): { cards: WorkboardCard[]; rejection?: WorkboardStartFailure; queued?: WorkboardDispatchSkip } {
  if (limit <= 0) {
    return { cards: [] };
  }
  const runningOwners = collectWorkboardOwnerSlotUsage(cards, now, workboardOwnerSlotLimit);
  const selected: WorkboardCard[] = [];
  const fallback: WorkboardCard[] = [];
  // Seed the per-pass counter with the running snapshot so a single admission
  // check covers both. Counting them separately admitted one card too many and
  // turned a normal capacity wait into a bogus start failure.
  const selectedOwners = cloneWorkboardOwnerSlotUsage(runningOwners);
  const ordered =
    mode === "scheduled" ? candidates.toSorted(compareWorkboardReadyCards) : candidates;
  for (const card of ordered) {
    const owner = ownerOverride || workboardCardSlotOwner(card, now);
    const cardLimit = workboardOwnerSlotLimit(card);
    // Selection mirrors the DB claim gate: reject only once the owner is full
    // under the tightest declared ceiling, counting running plus this pass.
    const ownerAdmits = workboardOwnerSlotAdmitsCard(runningOwners, owner, cardLimit);
    const selectionAdmits = workboardOwnerSlotAdmitsCard(selectedOwners, owner, cardLimit);
    const rejection = card.metadata?.archivedAt
      ? "Card is archived; restore it before starting."
      : // External placement owns claim and launch; the local dispatcher only ever
        // promotes and cleans up these cards, so it refuses before any claim.
        workboardCardIsExternallyDispatched(card)
        ? WORKBOARD_EXTERNAL_DISPATCH_REFUSAL
        : cardHasActiveClaim(card, now)
          ? `Card is already claimed by ${card.metadata?.claim?.ownerId ?? "another worker"}.`
          : mode === "scheduled" && card.status !== "ready"
            ? ""
            : mode === "exact" &&
                card.status !== "backlog" &&
                card.status !== "todo" &&
                card.status !== "ready"
              ? `Card cannot start from ${card.status}; move it to backlog, todo, or ready first.`
              : latestRunningAttempt(card)
                ? "Card still has a running attempt; complete, block, or reclaim it first."
                : undefined;
    if (rejection === undefined && !ownerAdmits) {
      // A full owner slot is a queue position, not a failure: the claim gate would refuse it.
      if (mode === "exact") {
        return {
          cards: [],
          queued: { cardId: card.id, title: card.title, ownerId: owner, reason: "owner_busy" },
        };
      }
      continue;
    }
    if (rejection !== undefined) {
      if (mode === "exact") {
        return {
          cards: [],
          rejection: { cardId: card.id, title: card.title, error: rejection },
        };
      }
      continue;
    }
    if (!selectionAdmits) {
      fallback.push(card);
      continue;
    }
    addWorkboardOwnerSlot(selectedOwners, owner, cardLimit);
    selected.push(card);
  }
  // Try each owner before a failed owner's extra cards consume the outage budget.
  return { cards: [...selected, ...fallback] };
}

export async function dispatchAndStartWorkboardCards(
  params: WorkboardDispatchStartParams,
): Promise<WorkboardDispatchAndStartResult> {
  const previous = pendingWorkboardDispatches.get(params.store);
  // Board filters must share their store's owner-capacity snapshot; otherwise
  // simultaneous passes can claim different cards for the same active worker.
  const dispatch = previous
    ? previous.then(() => runWorkboardDispatch(params))
    : runWorkboardDispatch(params);
  const settled = dispatch.then(
    () => undefined,
    () => undefined,
  );
  pendingWorkboardDispatches.set(params.store, settled);
  try {
    return await dispatch;
  } finally {
    if (pendingWorkboardDispatches.get(params.store) === settled) {
      pendingWorkboardDispatches.delete(params.store);
    }
  }
}

async function runWorkboardDispatch(
  params: WorkboardDispatchStartParams,
): Promise<WorkboardDispatchAndStartResult> {
  const now = params.options?.now ?? Date.now();
  const boardId = params.options?.boardId;
  const directCardId = params.options?.cardId;
  const assertOwnerCurrent = params.options?.assertOwnerCurrent;
  const directCard = directCardId
    ? await params.store.prepareStart(directCardId, now, assertOwnerCurrent)
    : undefined;
  const dispatch = directCard
    ? { promoted: [], reclaimed: [], blocked: [], orchestrated: [], count: 0 }
    : await params.store.dispatch({ now, boardId, assertOwnerCurrent });
  const maxStarts = resolveNonNegativeIntegerOption(
    params.options?.maxStarts,
    DEFAULT_DISPATCH_MAX_STARTS,
  );
  const maxStartFailures = Math.max(
    1,
    resolveNonNegativeIntegerOption(
      params.options?.maxStartFailures,
      DEFAULT_DISPATCH_MAX_START_FAILURES,
    ),
  );
  const started: WorkboardStartedRun[] = [];
  const startFailures: WorkboardStartFailure[] = [];
  const skipped: WorkboardDispatchSkip[] = [];
  const cards = await params.store.listOverview();
  const candidates = directCard ? [directCard] : await params.store.listOverview({ boardId });
  const ownerOverride = params.options?.ownerId?.trim() || undefined;
  const startedOwners = collectWorkboardOwnerSlotUsage(cards, now, workboardOwnerSlotLimit);
  // Allow one fallback per worker slot without draining the queue during an outage.
  const maxAttempts = maxStarts * 2;
  let attemptedStarts = 0;

  const selection = selectStartableCards(
    cards,
    maxStarts,
    candidates,
    ownerOverride,
    now,
    directCardId ? "exact" : "scheduled",
  );
  if (selection.rejection) {
    startFailures.push(selection.rejection);
  }
  if (selection.queued) {
    skipped.push(selection.queued);
  }
  for (const card of selection.cards) {
    const ownerId = ownerOverride || workboardCardSlotOwner(card, now);
    if (started.length >= maxStarts || attemptedStarts >= maxAttempts) {
      break;
    }
    if (!workboardOwnerSlotAdmitsCard(startedOwners, ownerId, workboardOwnerSlotLimit(card))) {
      continue;
    }
    const sessionKey = workboardSessionKeyForCard(card);
    let claimValue = "";
    let implicitWorkspaceCwd: string | undefined;
    let runStarted = false;
    let workspaceMutation: { before: WorkboardCard; after: WorkboardCard } | undefined;
    let preparedLaunch: WorkboardPreparedLaunch | undefined;
    const requestedWorkspace = card.metadata?.automation?.workspace;
    let workspaceAccess: WorkboardWorkspaceAccess;
    let targetWorkspace: string | undefined;
    let persistWorkspaceAccess: boolean;
    let workspaceChecked = false;
    const assertRestrictedTarget = async (root: string): Promise<void> => {
      const agentId = card.agentId;
      const modelProvider = params.options?.provider;
      const modelId = params.options?.model;
      const resolveAgentWorkspaceRuntime = params.options?.resolveAgentWorkspaceRuntime;
      const worktrees = params.worktrees;
      const resolved: WorkboardTargetWorkspaceRuntime = resolveAgentWorkspaceRuntime
        ? await resolveAgentWorkspaceRuntime(agentId, sessionKey, root, modelProvider, modelId)
        : {
            sandboxed: false,
            workspaceAccess: { unrestricted: true } as const,
          };
      const targetRuntime = {
        ...resolved,
        workspaceAccess: await canonicalizeWorkboardWorkspaceAccess(resolved.workspaceAccess),
      };
      if (!targetRuntime.sandboxed) {
        throw new Error("target agent is not sandboxed for this restricted Workboard card.");
      }
      if (targetRuntime.confinementError) {
        throw new Error(targetRuntime.confinementError);
      }
      if (targetRuntime.workspaceAccess.unrestricted || !targetRuntime.workspaceAccess.writable) {
        throw new Error("target agent does not have writable workspace-only access.");
      }
      await assertCanonicalWorkboardRootAccess(root, targetRuntime.workspaceAccess);
      if (!worktrees) {
        throw new Error("workspace checkout inspection is unavailable for restricted dispatch.");
      }
      const checkoutRoot = await worktrees.resolveCheckoutRoot({ path: root });
      if (!checkoutRoot) {
        return;
      }
      if ((await canonicalPathFromExistingAncestor(checkoutRoot)) !== root) {
        throw new Error("workspace root is nested inside a broader Git checkout.");
      }
      if (
        !worktrees.hasSelfContainedCheckoutMetadata ||
        !(await worktrees.hasSelfContainedCheckoutMetadata({ path: root }))
      ) {
        throw new Error("restricted workspace Git metadata must be contained inside its root.");
      }
    };
    // Preflight failures leave the card unclaimed; keep them outside the
    // claim and launch compensation boundary below.
    try {
      ({ workspaceAccess, targetWorkspace, persistWorkspaceAccess } =
        await resolveDispatchWorkspaceAccess({
          card,
          currentAccess: params.options?.workspaceAccess,
          resolveAgentWorkspace: params.options?.resolveAgentWorkspace,
        }));
      if (!requestedWorkspace || requestedWorkspace.kind === "scratch") {
        if (!workspaceAccess.unrestricted) {
          if (!targetWorkspace) {
            throw new Error("target agent workspace is unavailable for restricted dispatch");
          }
          implicitWorkspaceCwd = targetWorkspace;
          await assertCanonicalWorkboardRootAccess(implicitWorkspaceCwd, workspaceAccess);
          await assertRestrictedTarget(implicitWorkspaceCwd);
        }
      } else {
        const canonicalSourcePath = await assertWorkboardWorkspaceSourceAccess(
          requestedWorkspace,
          workspaceAccess,
        );
        if (
          canonicalSourcePath &&
          requestedWorkspace.kind === "dir" &&
          workspaceAccess.unrestricted
        ) {
          await assertCanonicalWorkboardRootAccess(canonicalSourcePath, workspaceAccess);
        }
        if (canonicalSourcePath && !workspaceAccess.unrestricted) {
          await assertCanonicalWorkboardRootAccess(canonicalSourcePath, workspaceAccess);
          await assertRestrictedTarget(canonicalSourcePath);
        }
      }
      workspaceChecked = true;
      const { getSessionEntryAsync, resolveStorePath } =
        await import("openclaw/plugin-sdk/session-store-runtime");
      const config = await captureRuntimeConfigAsyncReader({ assertCurrent: assertOwnerCurrent })();
      const agentId = resolveSessionAgentId({ config, sessionKey });
      const worker = await getSessionEntryAsync({
        sessionKey,
        agentId,
        storePath: resolveStorePath(config.session?.store, { agentId }),
      });
      assertOwnerCurrent?.();
      if (worker?.archivedAt !== undefined) {
        const message = `The worker session for this card is archived. Restore it, or run openclaw sessions delete ${sessionKey} to start a fresh worker on the next dispatch.`;
        await params.store
          .addWorkerLog(card.id, { level: "warning", message, sessionKey })
          .catch(() => undefined);
        throw new Error(message);
      }
    } catch (error) {
      // A broader caller may retry a host-authorized card; it must never
      // override the card's own persisted workspace ceiling.
      const canRequestHostAccess =
        error instanceof WorkboardWorkspaceOutsideRootsError &&
        params.options?.workspaceAccess?.unrestricted === false &&
        card.metadata?.automation?.workspaceAccess?.unrestricted === true;
      const message = formatErrorMessage(error);
      // Count only scheduled passes: an explicit start reports its error to the caller,
      // and a workspace or target refusal under a restricted caller that narrows the
      // card's own authority (not sandboxed, workspace unavailable, read-only, outside
      // roots) may succeed for a broader caller, so it must not block the card.
      const callerScoped =
        canRequestHostAccess ||
        (!workspaceChecked &&
          (await workboardCallerNarrowsCardAccess(card, params.options?.workspaceAccess)));
      const recorded =
        directCardId || callerScoped
          ? undefined
          : await params.store
              .recordDispatchStartFailure(card.id, {
                error: message,
                expectedStatus: card.status,
                maxStartFailures,
                now,
                // A revoked owner's pass must not write the card, even to count it.
                assertOwnerCurrent,
              })
              .catch(() => undefined);
      startFailures.push({
        cardId: card.id,
        title: card.title,
        error: canRequestHostAccess
          ? `${message} Rerun with --admin to request operator.admin for full-host workspace access.`
          : message,
        ...(recorded?.blocked ? { blocked: true as const } : {}),
      });
      continue;
    }
    try {
      const claimed = await params.store.claim(
        card.id,
        { ownerId, ttlSeconds: card.metadata?.automation?.maxRuntimeSeconds },
        {
          expectedAuthority: {
            boardId: cardBoardId(card),
            status: card.status,
            agentId: card.agentId,
            // Re-read at the claim gate: an edit to external placement between
            // selection and claim must refuse the native start instead of racing it.
            externallyDispatched: workboardCardIsExternallyDispatched(card),
            workspace: card.metadata?.automation?.workspace,
            workspaceAccess: card.metadata?.automation?.workspaceAccess,
          },
          adoptWorkspaceAccess: persistWorkspaceAccess ? workspaceAccess : undefined,
          assertOwnerCurrent,
        },
      );
      claimValue = claimed.token;
      // Racing card changes never reached a worker and must not consume the
      // provider-outage budget or starve a later healthy candidate.
      attemptedStarts += 1;
      const context = await params.store.buildWorkerContext(card.id);
      const materializeCard = claimed.card;
      const worktrees = params.worktrees;
      const materializeWorktree = params.options?.materializeWorktree === true;
      const materializationAccess = workspaceAccess;
      const materialized = await materializeWorkspace({
        card: materializeCard,
        worktrees,
        materializeWorktree,
        workspaceAccess: materializationAccess,
        assertOwnerCurrent,
      });
      const runCwd = materialized.cwd ?? implicitWorkspaceCwd;
      if (runCwd && !workspaceAccess.unrestricted) {
        await assertRestrictedTarget(runCwd);
      }
      // Persist the workspace only inside the same claim-checked mutation that
      // prepares launch. A materialization await can outlive a claim handoff.
      const prepared = await params.store.prepareExecutionLaunch(card.id, {
        requestedSessionKey: sessionKey,
        now,
        scope: { ownerId, token: claimValue },
        ...(materialized.workspace ? { workspace: materialized.workspace, workspaceAccess } : {}),
        assertOwnerCurrent,
      });
      const launched = prepared.card;
      workspaceMutation = prepared.workspaceMutation;
      preparedLaunch = prepared.launch;
      const runId = prepared.launch.provisionalRunId;
      assertOwnerCurrent?.();
      const run = await params.subagent.run({
        sessionKey,
        ...(assertOwnerCurrent ? { assertCurrent: assertOwnerCurrent } : {}),
        message: [
          `Work on this OpenClaw Workboard card: ${claimed.card.title}`,
          "",
          "## Worker protocol",
          `Card id: ${claimed.card.id}`,
          `Claim ownerId: ${ownerId}`,
          `Claim token: ${claimValue}`,
          "",
          "Heartbeat with workboard_heartbeat using the card id and token while working.",
          "When done, call workboard_complete with the card id, token, summary, and proof.",
          "If you recorded proof separately, pass its returned proofId to workboard_complete.",
          "If blocked, call workboard_block with the card id, token, and reason.",
          "",
          context,
        ].join("\n"),
        toolsAlsoAllow: [...WORKBOARD_REQUIRED_WORKER_TOOLS],
        ...(params.options?.provider ? { provider: params.options.provider } : {}),
        ...(params.options?.model ? { model: params.options.model } : {}),
        lane: `workboard:${cardBoardId(card)}:${card.id}`,
        idempotencyKey: runId,
        lightContext: true,
        deliver: false,
        ...(runCwd ? { cwd: runCwd } : {}),
      });
      runStarted = true;
      const acceptedSessionKey = run.sessionKey?.trim() || sessionKey;
      const acceptedExecution: WorkboardExecution = {
        id: launched.execution?.id ?? `${launched.id}:agent-session`,
        kind: "agent-session",
        mode: "autonomous",
        status: "running",
        ...(run.runtime
          ? {
              engine: run.runtime.harness,
              model: `${run.runtime.provider}/${run.runtime.model}`,
            }
          : {}),
        sessionKey: acceptedSessionKey,
        runId: run.runId,
        startedAt: now,
        updatedAt: now,
      };
      const acceptedCard = {
        ...launched,
        sessionKey: acceptedSessionKey,
        runId: run.runId,
        execution: acceptedExecution,
      };
      const updated =
        (await params.store
          .acceptExecutionLaunch(card.id, {
            expectedLaunch: prepared.launch,
            acceptedAt: Math.max(Date.now(), prepared.launch.preparedAt),
            expectedSessionKey: sessionKey,
            expectedRunId: runId,
            sessionKey: acceptedSessionKey,
            runId: run.runId,
            execution: acceptedExecution,
          })
          .catch(() => undefined)) ?? acceptedCard;
      addWorkboardOwnerSlot(startedOwners, ownerId, workboardOwnerSlotLimit(card));
      started.push({
        cardId: updated.id,
        title: updated.title,
        sessionKey: acceptedSessionKey,
        runId: run.runId,
        ...(directCardId ? { card: updated } : {}),
      });
      // A worker already accepted this run. Logging must never revoke its
      // claim, block live execution, or reopen the owner's capacity slot.
      await params.store
        .addWorkerLog(
          updated.id,
          {
            level: "info",
            message: `Dispatcher started subagent run ${run.runId}.`,
            sessionKey: acceptedSessionKey,
            runId: run.runId,
          },
          { ownerId, token: claimValue },
        )
        .catch(() => undefined);
    } catch (error) {
      const message = formatErrorMessage(error);
      startFailures.push({ cardId: card.id, title: card.title, error: message });
      if (!claimValue || runStarted) {
        continue;
      }
      try {
        // Reclaim hands the card to another attempt/controller. A failed old
        // preparation must not block or clean up the new owner's work.
        const current = await params.store.get(card.id);
        if (current?.metadata?.claim?.token !== claimValue) {
          continue;
        }
        const reason = `Dispatcher could not start worker: ${message}`;
        if (preparedLaunch) {
          await params.store.failPreparedLaunch(card.id, {
            expectedLaunch: preparedLaunch,
            reason,
            failedAt: Date.now(),
          });
        } else {
          await params.store.block(
            card.id,
            { ownerId, token: claimValue, reason },
            { ownerId, token: claimValue },
          );
        }
      } catch {
        // Leave the original start failure visible; dispatch will diagnose stale claims later.
      }
      if (params.worktrees) {
        const failedCard = await params.store.get(card.id).catch(() => undefined);
        if (failedCard) {
          await cleanupWorkboardCardWorktree({
            store: params.store,
            worktrees: params.worktrees,
            card: failedCard,
            ...(workspaceMutation ? { workspaceMutation } : {}),
          }).catch(() => undefined);
        }
      }
    }
  }

  if (!directCardId) {
    // Report every Ready card still behind a full owner slot, whether the slot was
    // busy before this pass or taken by a card this pass started.
    const attempted = new Set([...started, ...startFailures].map((entry) => entry.cardId));
    for (const card of candidates.toSorted(compareWorkboardReadyCards)) {
      const ownerId = ownerOverride || workboardCardSlotOwner(card, now);
      if (
        card.status === "ready" &&
        !card.metadata?.archivedAt &&
        !workboardCardIsExternallyDispatched(card) &&
        !attempted.has(card.id) &&
        !workboardCardConsumesOwnerSlot(card, now) &&
        !workboardOwnerSlotAdmitsCard(startedOwners, ownerId, workboardOwnerSlotLimit(card))
      ) {
        skipped.push({ cardId: card.id, title: card.title, ownerId, reason: "owner_busy" });
      }
    }
  }

  return {
    ...dispatch,
    started,
    startFailures,
    skipped,
    count: dispatch.count + started.length + startFailures.length,
  };
}
