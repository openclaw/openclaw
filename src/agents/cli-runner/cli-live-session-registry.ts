import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { readHostFreeMemoryBytes } from "../../infra/host-memory.js";
import type {
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionCloseReason,
  CliBackendLiveSessionHandle,
} from "../../plugins/cli-backend.types.js";
import {
  CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
  CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
  FailoverError,
} from "../failover/error.js";
import { runCliCleanup } from "./cleanup.js";
import { createCliRunCurrentAssertion } from "./execution-target.js";
import { createCliFailoverError } from "./exit-error.js";
import { cliBackendLog } from "./log.js";
import type { PreparedCliRunContext } from "./types.js";

const MAX_LIVE_SESSIONS = 16;
// A warm session measured ~490 MiB RSS: Claude Code (~200 MiB Linux, ~260 MiB macOS)
// plus its supervisor helpers, more while it works. Keep room for about two.
const MIN_FREE_MEMORY_BYTES = 1024 ** 3;

type CliLiveSessionOwner = {
  backendId: string;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
};

type CliLiveSessionRecord = {
  handle: CliBackendLiveSessionHandle;
  owner: PreparedCliRunContext["preparedBackend"];
  approvalGrants: Set<string>;
  cleanup?: () => Promise<void>;
  cleanupPromise?: Promise<void>;
  capture?: {
    token: string;
    key: string;
    revoke: () => void;
  };
};

const liveSessions = new Map<string, CliLiveSessionRecord>();

/**
 * Terminal evidence for one retired owner. A pending child observation, an
 * in-flight cleanup, an absent entry, or a stale record is never proof of a
 * terminal state; only a settled retirement chain whose child exit was actually
 * observed is.
 */
type RetiredCliSession = {
  cleanupPromise: Promise<void>;
  /** Set once the retired child was observed to exit (waitForExit resolved). */
  childExited: boolean;
  /**
   * Set once retirement reached a terminal state, success or failure — but only
   * when the child exit was observed first. A rejected `waitForExit()` leaves
   * this false, so the owner is never released without positive terminal proof.
   */
  cleanupSettled: boolean;
};

const retiredSessionCleanup = new Map<string, RetiredCliSession>();
const retiringSessionHandles = new WeakSet<CliBackendLiveSessionHandle>();

function buildCliLiveRegistryKey(owner: CliLiveSessionOwner): string {
  return `${owner.backendId}:${buildCliLiveOwnerKey(owner)}`;
}

/** One conversation owns the queue and process slot, regardless of its inbound route. */
export function buildCliLiveOwnerKey(input: Omit<CliLiveSessionOwner, "backendId">): string {
  return sha256Hex(
    JSON.stringify({
      agentId: input.agentId,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
    }),
  );
}

function buildCliLiveSessionKey(context: PreparedCliRunContext): string {
  return buildCliLiveRegistryKey({
    backendId: context.backendResolved.id,
    agentId: context.params.agentId,
    sessionId: context.params.sessionId,
    sessionKey: context.params.sessionKey,
  });
}

/** Returns whether this owner still has an in-process plugin-owned session. */
export function hasCliLiveSession(owner: CliLiveSessionOwner): boolean {
  return getCliLiveSessionGeneration(owner) !== undefined;
}

/** Returns the opaque generation of this owner's registered execution session. */
export function getCliLiveSessionGeneration(owner: CliLiveSessionOwner): string | undefined {
  return liveSessions.get(buildCliLiveRegistryKey(owner))?.handle.generation;
}

/** Reads owner-private standing approvals only from this exact current live process. */
export function getCliLiveSessionApprovalGrants(
  context: PreparedCliRunContext,
): Set<string> | undefined {
  const record = liveSessions.get(buildCliLiveSessionKey(context));
  return record?.owner === context.preparedBackend ? record.approvalGrants : undefined;
}

export async function closeCliLiveSession(
  context: PreparedCliRunContext,
  reason: CliBackendLiveSessionCloseReason,
): Promise<void> {
  await runCliCleanup(context.params, "cli-live-session-close", async () => {
    await context.preparedBackend.closeLiveSession?.(reason);
  });
}

/** Explicit fresh/fork execution owns replacement of the current idle process. */
export async function restartCliLiveSession(
  context: PreparedCliRunContext,
  signal = context.params.abortSignal,
): Promise<void> {
  const assertActive = createCliRunCurrentAssertion(context.params, signal);
  assertActive();
  const key = buildCliLiveSessionKey(context);
  const record = liveSessions.get(key);
  const pendingCleanup = retiredSessionCleanup.get(key)?.cleanupPromise;
  await runCliCleanup(
    context.params,
    "cli-live-session-close",
    async () => {
      assertActive();
      await context.preparedBackend.closeLiveSession?.("restart");
      await pendingCleanup;
    },
    "required",
  );
  if (record) {
    await runCliCleanup(
      context.params,
      "cli-live-session-restart",
      () => {
        // One-shot cleanup schedules this callback; fence the actual close.
        assertActive();
        return closeRecord(record, "restart");
      },
      "required",
    );
  }
  assertActive();
}

async function closeRecord(
  record: CliLiveSessionRecord,
  reason: CliBackendLiveSessionCloseReason,
): Promise<void> {
  if (!record.cleanupPromise) {
    record.handle.close(reason);
  }
  await (record.cleanupPromise ?? record.handle.waitForExit());
}

/** Retire warm processes and join resources already waiting for their exit. */
export async function disposeAllCliLiveSessions(): Promise<void> {
  const results = await Promise.allSettled([
    ...Array.from(retiredSessionCleanup.values(), (retired) => retired.cleanupPromise),
    ...Array.from(liveSessions.values()).map((record) => closeRecord(record, "abort")),
  ]);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) {
    throw failure.reason;
  }
}

function retainCleanup(context: PreparedCliRunContext, record: CliLiveSessionRecord): void {
  const owner = context.preparedBackend;
  record.owner = owner;
  owner.closeLiveSession = async (reason) => {
    // Natural removal retains this exact cleanup promise. A later turn may
    // borrow the live process, but the old turn cannot close that successor.
    if (record.owner === owner || record.cleanupPromise) {
      await closeRecord(record, reason);
    }
  };
}

/**
 * The host, not the provider, refused this turn before any request was sent. It carries no
 * HTTP status and is not a rate limit, so it never cools the saved login down or pins the
 * session to a fallback; the turn can still fail over to another model.
 */
function createCapacityError(context: PreparedCliRunContext, message: string, code: string) {
  return new FailoverError(message, {
    reason: "overloaded",
    code,
    provider: context.params.provider,
    model: context.modelId,
    sessionId: context.params.sessionId,
    lane: context.params.lane,
  });
}

function ensureCliLiveSessionCapacity(context: PreparedCliRunContext): void {
  if (liveSessions.size < MAX_LIVE_SESSIONS) {
    return;
  }
  for (const { handle } of liveSessions.values()) {
    if (handle.isIdle()) {
      handle.close("idle");
      return;
    }
  }
  throw createCapacityError(
    context,
    "Too many CLI live sessions are active.",
    CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
  );
}

/**
 * Before a turn may start a new warm process, retire least recently used idle
 * processes while host memory is low. Busy processes stay; the turn fails over.
 */
export async function ensureCliLiveSessionMemory(
  context: PreparedCliRunContext,
  signal: AbortSignal,
): Promise<void> {
  if (liveSessions.has(buildCliLiveSessionKey(context))) {
    // Reuse or same-owner replacement adds no process.
    return;
  }
  // One pass in least recently used order; each close waits for that process to exit.
  for (const record of Array.from(liveSessions.values())) {
    if (!record.handle.isIdle()) {
      continue;
    }
    if (readHostFreeMemoryBytes() >= MIN_FREE_MEMORY_BYTES) {
      return;
    }
    cliBackendLog.warn(
      `cli live session memory pressure: closing idle session activeSessions=${liveSessions.size}`,
    );
    await racePromiseWithAbortSignal(closeRecord(record, "idle"), signal);
  }
  if (readHostFreeMemoryBytes() < MIN_FREE_MEMORY_BYTES) {
    throw createCapacityError(
      context,
      "Host memory is too low for another CLI live session.",
      CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
    );
  }
}

/** Returns whether this prepared local plugin transport may retain its execution process. */
export function acceptsCliLiveSession(context: PreparedCliRunContext): boolean {
  return (
    context.executionTarget.kind === "plugin" &&
    context.preparedBackend.backend.liveSession !== undefined &&
    context.preparedBackend.backend.output === "jsonl" &&
    context.preparedBackend.backend.input === "stdin"
  );
}

/** Creates host-owned lifecycle authority without exposing owner keys or bearer material. */
export function createCliLiveSessionCapability(params: {
  context: PreparedCliRunContext;
  argv: readonly string[];
  argv0?: string;
  env: Record<string, string>;
  captureKey?: string;
  beginCapture: (captureKey: string | undefined) => void;
  abortSignal: AbortSignal;
  requiredGeneration?: string;
  claimResources?: () => (() => Promise<void>) | undefined;
}): CliBackendLiveSessionCapability {
  const ownerKey = buildCliLiveSessionKey(params.context);
  const context = params.context;
  const managedGrant = context.preparedBackend.mcpClientGrantCapture;
  const normalizeGrantToken = params.env.OPENCLAW_MCP_TOKEN === managedGrant?.transportToken;
  const normalizeMcpConfigPath = Boolean(context.preparedBackend.mcpConfigHash);
  const skillSnapshot = context.params.skillsSnapshot;
  const skillsFingerprint = skillSnapshot
    ? sha256Hex(
        JSON.stringify({
          promptHash: sha256Hex(skillSnapshot.prompt),
          skillFilter: skillSnapshot.skillFilter,
          skills: skillSnapshot.skills,
          librarySelections: skillSnapshot.librarySelections,
          resolvedSkills: (skillSnapshot.resolvedSkills ?? []).map((skill) => ({
            name: skill.name,
            description: skill.description,
            contentHash: skill.contentHash,
            filePath: skill.filePath,
            sourceInfo: skill.sourceInfo,
          })),
          // Shipped Plugin SDK callers may omit prepared content identities; retain their version
          // contract. Loaded snapshots use content identity, not watcher invalidation epochs.
          version: skillSnapshot.resolvedSkills?.every((skill) => Boolean(skill.contentHash))
            ? undefined
            : skillSnapshot.version,
        }),
      )
    : undefined;
  const omittedValueFlags = new Set(
    [
      context.preparedBackend.backend.systemPromptArg,
      context.preparedBackend.backend.systemPromptFileArg,
      "--session-id",
      "--resume",
      "-r",
    ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
  const unstableValueFlags = new Set(
    [
      normalizeMcpConfigPath ? "--mcp-config" : undefined,
      skillsFingerprint ? "--plugin-dir" : undefined,
      skillsFingerprint ? "--plugin-dir-no-mcp" : undefined,
    ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
  const normalizedArgv: string[] = [];
  for (let index = 0; index < params.argv.length; index += 1) {
    const value = params.argv[index] ?? "";
    if (omittedValueFlags.has(value)) {
      index += 1;
      continue;
    }
    if ([...omittedValueFlags].some((flag) => value.startsWith(`${flag}=`))) {
      continue;
    }
    if (unstableValueFlags.has(value)) {
      normalizedArgv.push("<unstable>");
      index += 1;
      continue;
    }
    if ([...unstableValueFlags].some((flag) => value.startsWith(`${flag}=`))) {
      normalizedArgv.push("<unstable>");
      continue;
    }
    normalizedArgv.push(value);
  }

  const fingerprint = sha256Hex(
    JSON.stringify({
      argv: normalizedArgv,
      argv0: params.argv0,
      workspaceDirHash: sha256Hex(context.workspaceDir),
      cwdHash: context.cwdHash ?? sha256Hex(context.cwd ?? context.workspaceDir),
      provider: context.params.provider,
      model: context.normalizedModel,
      // A warm process fixes its prompt at initialization; changed bytes require restart.
      systemPromptHash: sha256Hex(context.systemPrompt),
      agentAccountId: context.params.agentAccountId,
      authProfileIdHash: context.effectiveAuthProfileId
        ? sha256Hex(context.effectiveAuthProfileId)
        : undefined,
      authEpochHash: context.authEpoch ? sha256Hex(context.authEpoch) : undefined,
      extraSystemPromptHash: context.extraSystemPromptHash,
      promptToolNamesHash: context.promptToolNamesHash,
      mcpResumeHash: context.preparedBackend.mcpResumeHash ?? context.preparedBackend.mcpConfigHash,
      credentialFingerprint: context.preparedBackend.secretInput?.fingerprint,
      // A warm child keeps the login it started with. Reuse it only while the native owner
      // this run was prepared under is the one it was started under.
      nativeLoginOwnerHash: context.cliHistoryWriter?.bindsNativeLogin
        ? sha256Hex(context.cliHistoryWriter.authFingerprint)
        : undefined,
      skillsFingerprint,
      env: Object.keys(params.env)
        .toSorted()
        .filter((key) => key !== "OPENCLAW_MCP_CLI_CAPTURE_KEY")
        .map((key) => [
          key,
          key === "OPENCLAW_MCP_TOKEN" && normalizeGrantToken
            ? "<managed-mcp-grant>"
            : params.env[key]
              ? sha256Hex(params.env[key])
              : "",
        ]),
    }),
  );
  const grant = params.context.preparedBackend.mcpClientGrantCapture;
  if (Boolean(grant) !== Boolean(params.captureKey)) {
    throw new Error("CLI live process and current turn disagree about MCP capture ownership.");
  }

  const requiredSessionError = (code: "cli_live_session_changed" | "cli_live_session_missing") =>
    createCliFailoverError(
      "Managed CLI live session is no longer reusable.",
      "session_expired",
      {
        provider: params.context.params.provider,
        model: params.context.modelId,
        sessionId: params.context.params.sessionId,
        lane: params.context.params.lane,
      },
      { code },
    );
  const assertActive = createCliRunCurrentAssertion(params.context.params, params.abortSignal);
  const requireRegisteredRecord = (handle: CliBackendLiveSessionHandle) => {
    assertActive();
    const record = liveSessions.get(ownerKey);
    if (handle.fingerprint !== fingerprint || record?.handle !== handle) {
      throw new Error("CLI live session no longer belongs to this admitted run.");
    }
    if (params.requiredGeneration && params.requiredGeneration !== handle.generation) {
      throw requiredSessionError("cli_live_session_changed");
    }
    return record;
  };

  return Object.freeze({
    fingerprint,
    current: () => {
      assertActive();
      const handle = liveSessions.get(ownerKey)?.handle;
      if (params.requiredGeneration && handle?.generation !== params.requiredGeneration) {
        throw requiredSessionError(
          handle ? "cli_live_session_changed" : "cli_live_session_missing",
        );
      }
      if (params.requiredGeneration && handle?.fingerprint !== fingerprint) {
        throw requiredSessionError("cli_live_session_changed");
      }
      return handle;
    },
    restart: async () => {
      assertActive();
      if (params.requiredGeneration) {
        throw requiredSessionError("cli_live_session_changed");
      }
      await restartCliLiveSession(params.context, params.abortSignal);
    },
    register: (handle) => {
      assertActive();
      const retired = retiredSessionCleanup.get(ownerKey);
      if (retired) {
        // Only positive terminal evidence releases the owner: the retired child
        // exit must have been observed AND the cleanup step must have reached a
        // terminal state (success, or a failure after that observed exit). A
        // rejected waitForExit() observes no exit at all, so the owner stays
        // withheld even though the chain has stopped; the warn below the chain
        // keeps the reason visible instead of silently re-admitting a process
        // whose termination was never proven.
        if (!retired.cleanupSettled || !retired.childExited) {
          throw new Error("Previous CLI live session cleanup has not settled.");
        }
        if (retiredSessionCleanup.get(ownerKey) === retired) {
          retiredSessionCleanup.delete(ownerKey);
        }
      }
      if (params.requiredGeneration) {
        throw requiredSessionError("cli_live_session_changed");
      }
      if (
        handle.fingerprint !== fingerprint ||
        !handle.generation.trim() ||
        liveSessions.has(ownerKey) ||
        // Owner keys stay private; one process handle must never cross owners.
        retiringSessionHandles.has(handle) ||
        Array.from(liveSessions.values()).some((record) => record.handle === handle)
      ) {
        throw new Error("CLI live session registration does not match its admitted owner.");
      }
      ensureCliLiveSessionCapacity(params.context);
      const cleanup = params.claimResources?.();
      const record: CliLiveSessionRecord = {
        handle,
        owner: params.context.preparedBackend,
        approvalGrants: new Set(),
        ...(cleanup ? { cleanup } : {}),
        ...(grant && params.captureKey
          ? {
              capture: {
                token: grant.transportToken,
                key: params.captureKey,
                revoke: grant.revokeProcessToken,
              },
            }
          : {}),
      };
      liveSessions.set(ownerKey, record);
      retainCleanup(params.context, record);
      cliBackendLog.info(
        `cli live session start: provider=${params.context.backendResolved.id} model=${params.context.normalizedModel} activeSessions=${liveSessions.size}`,
      );
    },
    activate: (handle) => {
      const record = requireRegisteredRecord(handle);
      if (Boolean(record.capture) !== Boolean(grant)) {
        throw new Error("CLI live session MCP topology changed across admitted turns.");
      }
      if (record.capture && grant) {
        // Transfer the exact current admission before activating the original
        // child capture header; copied bearers never carry authority alone.
        grant.adoptProcessToken(record.capture.token);
        requireRegisteredRecord(handle);
        params.beginCapture(record.capture.key);
      }
      retainCleanup(params.context, record);
      // Map order is least recently used first for idle eviction.
      liveSessions.delete(ownerKey);
      liveSessions.set(ownerKey, record);
    },
    remove: (handle) => {
      const record = liveSessions.get(ownerKey);
      if (record?.handle !== handle) {
        return;
      }
      record.capture?.revoke();
      liveSessions.delete(ownerKey);
      record.approvalGrants.clear();
      retiringSessionHandles.add(handle);
      // Native runtime artifacts remain process-owned until its child exits.
      const retirement: RetiredCliSession = {
        cleanupPromise: Promise.resolve(),
        childExited: false,
        cleanupSettled: false,
      };
      retirement.cleanupPromise = Promise.resolve()
        .then(() => handle.waitForExit())
        .then(() => {
          retirement.childExited = true;
          return record.cleanup?.();
        })
        .then(
          () => {
            retirement.cleanupSettled = true;
            retiringSessionHandles.delete(handle);
            if (retiredSessionCleanup.get(ownerKey) === retirement) {
              retiredSessionCleanup.delete(ownerKey);
            }
          },
          (error: unknown) => {
            if (retirement.childExited) {
              // The child exit WAS observed; only the artifact cleanup that
              // follows it failed. That is terminal evidence, so the owner may
              // retry in-process (the reason stays visible through the warn
              // path below) and the retirement entry is released like the
              // success path so a follow-up restart() does not join a rejected
              // chain.
              retirement.cleanupSettled = true;
              retiringSessionHandles.delete(handle);
              if (retiredSessionCleanup.get(ownerKey) === retirement) {
                retiredSessionCleanup.delete(ownerKey);
              }
            } else {
              // waitForExit() rejected: no exit was observed, so there is no
              // positive terminal evidence and the owner must NOT be released.
              // Keep the entry so register()/restart() still refuse to replace
              // a process whose termination was never proven. Surface the
              // reason here because no register() call can report it.
              cliBackendLog.warn(
                `cli live session retirement did not observe child exit: provider=${params.context.backendResolved.id}`,
              );
            }
            throw error;
          },
        );
      record.cleanupPromise = retirement.cleanupPromise;
      // A fresh prepared context must still join the retired owner while cleanup is pending.
      retiredSessionCleanup.set(ownerKey, retirement);
      void retirement.cleanupPromise.catch((error: unknown) => {
        cliBackendLog.warn(`cli live session cleanup failed: ${String(error)}`);
      });
    },
  });
}
