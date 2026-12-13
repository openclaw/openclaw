import fs from "node:fs/promises";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentsCreateParams } from "../../packages/gateway-protocol/src/schema/agents-create.js";
import { applyAgentBindings, parseBindingSpecs } from "../commands/agents.bindings.js";
import {
  applyAgentConfig,
  findAgentEntryIndex,
  listAgentEntries,
} from "../commands/agents.config.js";
import { hasResolvedRosterBeforeMigrations } from "../config/agent-roster-provenance.js";
import {
  ConfigMutationConflictError,
  transformConfigFileWithRetry,
  withConfigMutationExclusive,
} from "../config/config.js";
import type { ReadConfigFileSnapshotForWriteResult } from "../config/io.js";
import type { LegacyMainSessionMigrationOutcome } from "../config/sessions/legacy-main-session-migration.contract.js";
import { migrateLegacyMainSessionKeys } from "../config/sessions/legacy-main-session-migration.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
import { resolveConfiguredAgentDatabaseTargets } from "../config/sessions/targets.js";
import type { OptionalBootstrapFileName } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { normalizeAgentId, normalizeAgentIdStrict } from "../routing/session-key.js";
import { runWithAgentCreationClaim } from "../state/agent-creation-claim.js";
import {
  readAgentDeletionJournalForCreation,
  readAgentDeletionRecoveryHoldsInWorker,
} from "../state/agent-deletion-journal.read.js";
import type { HeldAgentDatabase } from "../state/agent-deletion-journal.types.js";
import { resolveAgentDeletionRecoveryHoldsInWorker } from "../state/agent-deletion-recovery.js";
import { recordAgentProvenance, type AgentCreatedVia } from "../state/agent-provenance.js";
import { createOpenClawAgentDatabasePathMatcher } from "../state/openclaw-agent-db.paths.js";
import { prepareOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { isReservedSystemAgentId } from "../system-agent/agent-id.js";
import { resolveUserPath } from "../utils.js";
import { DuplicateAgentError } from "./agent-create-error.js";
import { writeIdentityFile } from "./agent-create-identity.js";
import { assertRetainedPostgresAgentStores } from "./agent-create-retained-postgres.js";
import {
  migrateRetainedAgentStores,
  selectedRecoveryPaths,
} from "./agent-create-retained-stores.js";
import { claimCompletedAgentDeletion } from "./agent-lifecycle-registry.js";
import { listAgentRoles, loadAgentRole } from "./agent-roles.js";
import { readAgentConfigEntry, toAgentEntriesRecord } from "./agent-scope-config.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "./agent-scope.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { resolveAuthProfileDatabasePath } from "./auth-profiles/sqlite.js";
import {
  createAgentIdentityConfig,
  mergeIdentityMarkdownContent,
  sanitizeAgentIdentityLine,
} from "./identity-file.js";
import { assertCurrentAgentDeletionRecoveryHolds } from "./workspace-file-mutation-guard.js";
import {
  DEFAULT_IDENTITY_FILENAME,
  ensureAgentWorkspace,
  isWorkspaceBootstrapPending,
} from "./workspace.js";

const BOOTSTRAP_AGENT_ID = "main";

export type CreateAgentSuccess = {
  status: "created" | "existing";
  agentId: string;
  name: string;
  workspace: string;
  agentDir: string;
  model?: string;
  bootstrapPending: boolean;
  configHash?: string;
  bindingResult?: ReturnType<typeof applyAgentBindings>;
};

type CreateError = {
  status: "error";
  reason:
    | "invalid-name"
    | "reserved-id"
    | "already-exists"
    | "deletion-pending"
    | "invalid-bindings"
    | "unfinished-bootstrap"
    | "legacy-session-migration-required"
    | "shared-auth-store-owned-by-main"
    | "unsafe-identity-file";
  agentId?: string;
  message: string;
};

type CreateAgentResult =
  | (CreateAgentSuccess & { config: OpenClawConfig; configPath: string })
  | CreateError;
type AgentEntryConfig = NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]>[string];
type CreateAgentEntry = AgentEntryConfig & { id: string };
type ConfigCommitReceipt = {
  commit: () => void | Promise<void>;
  rollback: () => void | Promise<void>;
};

type CreateAgentParams = {
  name?: string;
  accessPreset?: AgentsCreateParams["accessPreset"];
  role?: string;
  purpose?: string;
  entry?: CreateAgentEntry;
  /** Internal authorization for onboarding to materialize the sole implicit `main` agent. */
  bootstrapMain?: boolean;
  /** Replace the load-time compatibility roster when onboarding creates the first real agent. */
  bootstrapFirstAgent?: boolean;
  /** Config revision that must still own creation or restoration under the write lock. */
  expectedConfigHash?: string | null;
  /** Guided staging retains the original native write receipt until creation publishes it. */
  stagedConfig?: { config: OpenClawConfig; writeSnapshot: ReadConfigFileSnapshotForWriteResult };
  workspace?: string;
  model?: string;
  emoji?: unknown;
  avatar?: unknown;
  agentDir?: string;
  skipBootstrap?: boolean;
  skipOptionalBootstrapFiles?: OptionalBootstrapFileName[];
  bindingSpecs?: string[];
  transformConfig?: typeof transformConfigFileWithRetry;
  /** Revalidate delegated authority before each new persistent effect. */
  beforePersistentApply?: () => void;
  /** Revalidate prepared config before publication replaces its source snapshot. */
  assertBeforePublish?: () => void;
  /** Doctor may restore only the backed-up stores selected by its recovery policy. */
  restorePaths?: readonly string[];
  /** Admit new identity input until its first successful publication. */
  assertIdentityInputAllowed?: () => void;
  /** Prepare guided staged state at the last reversible edge before config publication. */
  prepareConfigCommit?: (config: OpenClawConfig) => Promise<ConfigCommitReceipt | void>;
  /** Publish ordinary identity/chat; a trusted initializer owns bootstrap and proactive setup. */
  deferInitialization?: true;
  /** Observe published config before post-commit bookkeeping that may still fail. */
  onCommitted?: (result: CreateAgentSuccess & { config: OpenClawConfig }) => void;
  /** Provider cadence resolved from staged onboarding before config publication. */
  proactiveCadenceMs?: number;
  provenance?: { createdVia: AgentCreatedVia; creatorAgentId?: string };
};

function creationAccess(config: OpenClawConfig, preset: CreateAgentParams["accessPreset"]) {
  if (!preset) {
    return undefined;
  }
  if (preset === "restricted") {
    return {
      tools: { profile: "minimal", exec: { mode: "deny" } },
      newSessionPermissionMode: "read-only",
    } as const;
  }
  const main = readAgentConfigEntry(config, BOOTSTRAP_AGENT_ID);
  if (!main) {
    throw new Error("Cannot inherit access: no agent named main is configured.");
  }
  const tools = main.tools ?? {};
  const listFields = ["allow", "alsoAllow", "deny"];
  const hasOther = (policy: object | undefined, ...allowed: string[]) =>
    Object.keys(policy ?? {}).some((key) => !allowed.includes(key));
  if (
    (main.sandbox && (main.sandbox.mode !== "off" || hasOther(main.sandbox, "mode"))) ||
    hasOther(tools, ...listFields, "profile", "byProvider", "toolsBySender", "fs", "exec") ||
    hasOther(tools.fs, "workspaceOnly") ||
    hasOther(tools.exec, "mode", "security", "ask")
  ) {
    throw new Error(
      "Main has additional tool or sandbox settings. Choose a restricted agent or configure this agent separately.",
    );
  }
  const profile = tools.profile ?? config.tools?.profile;
  const copied = structuredClone({ ...tools, ...(profile ? { profile } : {}) });
  return {
    ...(Object.keys(copied).length ? { tools: copied } : {}),
    ...(main.newSessionPermissionMode
      ? { newSessionPermissionMode: main.newSessionPermissionMode }
      : {}),
  };
}

class InvalidAgentBindingsError extends Error {}
class UnfinishedRoleBootstrapError extends Error {}

function createError(
  reason: CreateError["reason"],
  message: string,
  agentId?: string,
): CreateError {
  return { status: "error", reason, message, ...(agentId ? { agentId } : {}) };
}

export function validateAgentIdInput(
  rawId: string,
  options: { displayName?: string } = {},
):
  | { ok: true; agentId: string }
  | { ok: false; reason: "invalid-name" | "reserved-id"; message: string; agentId?: string } {
  const displayName = options.displayName ?? rawId;
  const normalized = normalizeAgentIdStrict(rawId);
  if (!normalized.ok) {
    return {
      ok: false,
      reason: "invalid-name",
      message: `Agent name "${displayName}" has no valid id characters. Use at least one letter a-z or digit.`,
    };
  }
  const agentId = normalized.value;
  if (isReservedSystemAgentId(agentId)) {
    return { ok: false, reason: "reserved-id", message: `"${agentId}" is reserved`, agentId };
  }
  return { ok: true, agentId };
}

function isInjectedBootstrapMainEntry(entry: CreateAgentEntry | undefined): boolean {
  return entry?.id === BOOTSTRAP_AGENT_ID && Object.keys(entry).every((key) => key === "id");
}

function describeLegacySessionOutcome(outcome: LegacyMainSessionMigrationOutcome): string {
  const claims = (outcome.sourceKeys ?? []).map(
    (key, index) => `${outcome.paths?.[index] ?? outcome.paths?.[0] ?? "session store"}#${key}`,
  );
  switch (outcome.kind) {
    case "divergent-aliases":
    case "divergent-canonical":
      return `${outcome.kind} for ${outcome.canonicalKey ?? "the current session"}; preserved claims ${claims.join(", ") || "could not be reconciled"} must be quarantined`;
    case "legacy-json-store":
      return `legacy JSON session store ${outcome.paths?.join(", ") ?? "requires import"}`;
    case "store-unreadable":
      return `unreadable session store ${outcome.paths?.join(", ") ?? "unknown"}${outcome.detail ? ` (${outcome.detail})` : ""}`;
    case "migrated-in-place":
    case "migrated-cross-store":
    case "canonical-exists-identical":
      return `legacy claim ${claims.join(", ") || outcome.canonicalKey || "requires migration"}`;
    case "not-armed":
      return outcome.detail === "owner-unresolved"
        ? "legacy main sessions have no unambiguous configured owner; set agents.defaults.sessionStore.agentId to the intended live owner"
        : `legacy main session migration is not armed (${outcome.detail ?? "unknown reason"})`;
    case "no-legacy-rows":
      return "the current session-store layout has no matching completed migration ledger";
  }
  return outcome.kind satisfies never;
}

async function evaluateMainCreationGate(
  config: OpenClawConfig,
  agentId: string,
): Promise<CreateError | undefined> {
  const roster = listAgentEntries(config).map((entry) => normalizeAgentId(entry.id));
  if (
    agentId !== BOOTSTRAP_AGENT_ID ||
    roster.includes(BOOTSTRAP_AGENT_ID) ||
    !roster.some((id) => id !== BOOTSTRAP_AGENT_ID)
  ) {
    return undefined;
  }

  const migration = await migrateLegacyMainSessionKeys({
    cfg: config,
    forceScan: true,
    legacyAgentId: BOOTSTRAP_AGENT_ID,
    mode: "detect",
  });
  // An unarmed scan can proceed only when every candidate store proved collision-free.
  const provenClean = migration.outcomes.every((outcome) => outcome.kind === "no-legacy-rows");
  const blocked = migration.armed ? !migration.ledgerComplete : !provenClean;
  if (blocked) {
    const details = migration.outcomes.map(describeLegacySessionOutcome).join("; ");
    return createError(
      "legacy-session-migration-required",
      `Cannot create agent "main": ${details}. Run openclaw doctor --fix, then retry.`,
      agentId,
    );
  }

  if ((await prepareSharedAuthStoreOwnership()).location !== "state-db") {
    return createError(
      "shared-auth-store-owned-by-main",
      'Cannot create agent "main" while agents/main/agent owns the shared auth store. Run openclaw doctor --fix to relocate shared auth, then retry.',
      agentId,
    );
  }
  return undefined;
}

/** Read-only early check for guided flows that stage side effects before their final create. */
export async function checkAgentCreationGate(rawAgentId: string): Promise<CreateError | undefined> {
  const agentId = normalizeAgentId(rawAgentId);
  return await withConfigMutationExclusive(async (lockedConfig) => {
    const gate = await evaluateMainCreationGate(lockedConfig, agentId);
    if (gate) {
      return gate;
    }
    try {
      await assertRetainedPostgresAgentStores({
        config: applyAgentConfig(lockedConfig, { agentId }),
        agentId,
      });
    } catch (error) {
      if (error instanceof DuplicateAgentError) {
        return createError("already-exists", error.message, agentId);
      }
      throw error;
    }
    return undefined;
  });
}

export async function createAgent(params: CreateAgentParams): Promise<CreateAgentResult> {
  const expectedConfigHash = params.stagedConfig
    ? (params.stagedConfig.writeSnapshot.snapshot.hash ?? null)
    : params.expectedConfigHash;
  const rawName = (params.entry?.name?.trim() || params.entry?.id || params.name || "").trim();
  if (!rawName) {
    return createError("invalid-name", "agent name is required");
  }
  const rawId = params.entry?.id ?? rawName;
  const validation = validateAgentIdInput(rawId, {
    displayName: rawName,
  });
  if (!validation.ok) {
    return createError(validation.reason, validation.message, validation.agentId);
  }
  const agentId = validation.agentId;
  const isBootstrapMain = agentId === BOOTSTRAP_AGENT_ID && params.bootstrapMain === true;
  const automaticBootstrap = params.bootstrapMain === true || params.bootstrapFirstAgent === true;
  // Database preparation and staged auth for a recreated identity share its creation claim.
  const withCreationClaim = <T>(run: () => Promise<T>) =>
    runWithAgentCreationClaim({ agentId }, run);

  const template = params.role ? await loadAgentRole(params.role) : undefined;
  const safeName = sanitizeAgentIdentityLine(rawName);
  const model = normalizeOptionalString(params.model);
  const identity = (template ? { ...template.identity, ...params.entry?.identity } : undefined) ??
    params.entry?.identity ??
    createAgentIdentityConfig({
      name: safeName,
      emoji: params.emoji,
      avatar: params.avatar,
    }) ?? { name: safeName };
  const requestedWorkspace = params.entry?.workspace ?? params.workspace;
  const explicitWorkspace = requestedWorkspace?.trim()
    ? resolveUserPath(requestedWorkspace.trim())
    : undefined;
  const requestedAgentDir = params.entry?.agentDir ?? params.agentDir;
  const explicitAgentDir = requestedAgentDir?.trim()
    ? resolveUserPath(requestedAgentDir.trim())
    : undefined;
  const transformConfig = params.transformConfig ?? transformConfigFileWithRetry;
  let configCommitReceipt: ConfigCommitReceipt | undefined;
  let creating = false;
  let identityPublished = false;
  let held: HeldAgentDatabase[] = [];
  const recoveryPathMatcher = createOpenClawAgentDatabasePathMatcher();
  const recoveryHoldPredicate = () => ({ agentId, held, applies: creating || !automaticBootstrap });
  const assertRecoveryPathCurrent = () => {
    if (!recoveryPathMatcher.isCurrent()) {
      throw new DuplicateAgentError(
        `Agent ${agentId} preserved database changed during restoration; its hold remains. Restore the original database and retry agents add.`,
      );
    }
  };
  const assertRecoveryCurrent = () => {
    assertRecoveryPathCurrent();
    const predicate = recoveryHoldPredicate();
    if (predicate.applies) {
      assertCurrentAgentDeletionRecoveryHolds(predicate);
    }
  };
  const hasBootstrapHold = async () =>
    (await readAgentDeletionRecoveryHoldsInWorker()).some((entry) => entry.agentId === agentId);
  const assertHost = () => {
    params.beforePersistentApply?.();
    if (!identityPublished) {
      params.assertIdentityInputAllowed?.();
    }
    assertRecoveryPathCurrent();
  };
  const beforePersistentApply = () => {
    assertHost();
    assertRecoveryCurrent();
  };

  try {
    return await withConfigMutationExclusive(async (lockedConfig) => {
      held = automaticBootstrap ? [] : await readAgentDeletionRecoveryHoldsInWorker();
      const recoveryPaths = selectedRecoveryPaths(
        lockedConfig,
        agentId,
        held,
        recoveryPathMatcher,
        explicitAgentDir,
      ).filter((pathname) => params.restorePaths?.includes(pathname) ?? true);
      if (recoveryPaths.length === 0 && held.some((entry) => entry.agentId === agentId)) {
        return createError(
          "already-exists",
          `Agent ${agentId} has held databases. Restore its original agentDir and session.store configuration, then rerun agents add to restore the preserved store.`,
          agentId,
        );
      }
      const gateError =
        recoveryPaths.length > 0 || (automaticBootstrap && (await hasBootstrapHold()))
          ? undefined
          : await evaluateMainCreationGate(lockedConfig, agentId);
      if (gateError) {
        return gateError;
      }
      beforePersistentApply();
      // Held bootstrap can still be a no-op; never claim its journal before that decision.
      const deletion =
        automaticBootstrap && (await hasBootstrapHold())
          ? undefined
          : await readAgentDeletionJournalForCreation(agentId);
      beforePersistentApply();
      if (deletion && !deletion.cleanupCompleted) {
        return createError(
          "deletion-pending",
          `agent "${agentId}" deletion cleanup is still pending`,
          agentId,
        );
      }
      const restoringRetained = recoveryPaths.length > 0 || deletion?.deleteFiles === false;
      let tombstoneClaimed = false;
      const committed = await transformConfig<CreateAgentSuccess>({
        afterWrite: { mode: "auto" },
        maxAttempts: 1,
        writeOptions: {
          ...params.stagedConfig?.writeSnapshot.writeOptions,
          ...(params.bootstrapFirstAgent
            ? { allowedAgentRosterRemovals: [BOOTSTRAP_AGENT_ID] }
            : {}),
          assertConfigPathForWrite: () => {
            params.stagedConfig?.writeSnapshot.writeOptions.assertConfigPathForWrite?.();
            beforePersistentApply();
          },
          assertBeforePublish: () => {
            params.stagedConfig?.writeSnapshot.writeOptions.assertBeforePublish?.();
            params.assertBeforePublish?.();
          },
        },
        transform: async (currentConfig, context) => {
          if (
            (params.stagedConfig || Object.hasOwn(params, "expectedConfigHash")) &&
            context.previousHash !== expectedConfigHash
          ) {
            throw new ConfigMutationConflictError(
              "config changed before agent creation or restoration",
              {
                retryable: false,
              },
            );
          }
          const hasAuthoredRoster =
            params.bootstrapFirstAgent === true &&
            hasResolvedRosterBeforeMigrations(context.snapshot);
          if (params.bootstrapFirstAgent && hasAuthoredRoster) {
            throw new DuplicateAgentError();
          }
          const bootstrappingFirstAgent = params.bootstrapFirstAgent === true;
          const currentEntries = bootstrappingFirstAgent ? [] : listAgentEntries(currentConfig);
          const existingIndex = findAgentEntryIndex(currentEntries, agentId);
          const existingEntry = currentEntries[existingIndex];
          if (existingIndex >= 0 && restoringRetained) {
            await migrateRetainedAgentStores({
              agentId,
              allowRestore: !automaticBootstrap,
              paths:
                recoveryPaths.length > 0
                  ? recoveryPaths
                  : resolveConfiguredAgentDatabaseTargets(currentConfig, {
                      env: process.env,
                      agentId,
                    }).map((target) => target.path),
              assertCurrent: beforePersistentApply,
            });
          }
          if (existingIndex >= 0 && deletion?.cleanupCompleted) {
            if (!(await claimCompletedAgentDeletion(agentId, deletion.operationId))) {
              throw new Error(`agent "${agentId}" deletion tombstone changed during creation`);
            }
            tombstoneClaimed = true;
          }
          if (
            isBootstrapMain &&
            currentEntries.length > 0 &&
            !currentEntries.some((entry) => normalizeAgentId(entry.id) === BOOTSTRAP_AGENT_ID)
          ) {
            // Never inject implicit bootstrap main into a concurrently authored fleet.
            throw new DuplicateAgentError();
          }
          if (existingIndex >= 0 && !isBootstrapMain && recoveryPaths.length === 0) {
            throw new DuplicateAgentError();
          }

          if (
            existingIndex >= 0 &&
            (recoveryPaths.length > 0 ||
              (isBootstrapMain &&
                (currentEntries.length !== 1 ||
                  !isInjectedBootstrapMainEntry(existingEntry) ||
                  context.snapshot.exists)))
          ) {
            return {
              nextConfig: currentConfig,
              result: {
                status: "existing",
                agentId,
                name: existingEntry?.name ?? safeName,
                workspace: resolveAgentWorkspaceDir(currentConfig, agentId),
                agentDir: resolveAgentDir(currentConfig, agentId),
                bootstrapPending: false,
              },
            };
          }

          creating = true;
          const workspaceDir =
            explicitWorkspace ?? resolveAgentWorkspaceDir(currentConfig, agentId);
          const agentDir = explicitAgentDir ?? resolveAgentDir(currentConfig, agentId);
          const creationBase = bootstrappingFirstAgent
            ? {
                ...currentConfig,
                agents: {
                  ...currentConfig.agents,
                  entries: {},
                },
              }
            : (params.stagedConfig?.config ?? currentConfig);
          let nextConfig = applyAgentConfig(creationBase, {
            agentId,
            name: safeName,
            workspace: workspaceDir,
            agentDir,
            model,
            identity,
          });
          const access =
            existingIndex < 0 &&
            !automaticBootstrap &&
            !restoringRetained &&
            !params.restorePaths &&
            !params.entry?.tools &&
            !params.entry?.newSessionPermissionMode
              ? creationAccess(currentConfig, params.accessPreset)
              : undefined;
          if (params.entry || template || access) {
            const list = listAgentEntries(nextConfig);
            const index = findAgentEntryIndex(list, agentId);
            list[index] = {
              ...list[index],
              ...access,
              ...(template
                ? {
                    subagents:
                      params.role === "coordinator"
                        ? {
                            allowAgents: listAgentRoles().filter((role) => role !== "coordinator"),
                            delegationMode: "prefer" as const,
                          }
                        : { allowAgents: [] },
                  }
                : {}),
              ...params.entry,
              id: agentId,
              name: safeName,
              workspace: workspaceDir,
              agentDir,
              identity,
            };
            nextConfig = {
              ...nextConfig,
              agents: {
                ...nextConfig.agents,
                entries: toAgentEntriesRecord(list),
              },
            };
          }
          const bindingParse = parseBindingSpecs({
            agentId,
            specs: params.bindingSpecs,
            config: nextConfig,
          });
          if (bindingParse.errors.length > 0) {
            throw new InvalidAgentBindingsError(bindingParse.errors.join("\n"));
          }
          const bindingResult = bindingParse.bindings.length
            ? applyAgentBindings(nextConfig, bindingParse.bindings)
            : undefined;
          nextConfig = bindingResult?.config ?? nextConfig;

          await assertRetainedPostgresAgentStores({
            config: nextConfig,
            agentId,
            assertCurrent: beforePersistentApply,
          });
          if (restoringRetained) {
            await migrateRetainedAgentStores({
              agentId,
              allowRestore: !automaticBootstrap,
              paths:
                recoveryPaths.length > 0
                  ? recoveryPaths
                  : resolveConfiguredAgentDatabaseTargets(nextConfig, {
                      env: process.env,
                      agentId,
                    }).map((target) => target.path),
              assertCurrent: beforePersistentApply,
            });
          }

          // The outer lock makes this result-bearing transform single-attempt: setup
          // finishes before the final entry becomes visible to readers or delete flows.
          const skipBootstrap = template
            ? false
            : (params.skipBootstrap ?? nextConfig.agents?.defaults?.skipBootstrap);
          // Role files must not supply completion evidence for an unfinished workspace.
          if (template && (await isWorkspaceBootstrapPending(workspaceDir))) {
            throw new UnfinishedRoleBootstrapError();
          }
          beforePersistentApply();
          const workspace = await ensureAgentWorkspace({
            dir: workspaceDir,
            guard: { assertHost, recoveryHoldPredicate: recoveryHoldPredicate() },
            ensureBootstrapFiles: !skipBootstrap && !params.deferInitialization,
            purpose: params.purpose,
            ...(template
              ? {
                  templates: params.entry?.identity
                    ? {
                        ...template.files,
                        [DEFAULT_IDENTITY_FILENAME]: mergeIdentityMarkdownContent(
                          template.files[DEFAULT_IDENTITY_FILENAME],
                          identity,
                        ),
                      }
                    : template.files,
                }
              : {}),
            skipOptionalBootstrapFiles: template
              ? []
              : (params.skipOptionalBootstrapFiles ??
                nextConfig.agents?.defaults?.skipOptionalBootstrapFiles),
          });
          if (workspace.dir !== workspaceDir) {
            const entries = listAgentEntries(nextConfig);
            const entryIndex = findAgentEntryIndex(entries, agentId);
            const currentEntry = entries[entryIndex];
            if (entryIndex >= 0 && currentEntry) {
              entries[entryIndex] = {
                ...currentEntry,
                id: agentId,
                workspace: workspace.dir,
              };
              nextConfig = {
                ...nextConfig,
                agents: { ...nextConfig.agents, entries: toAgentEntriesRecord(entries) },
              };
            }
          }
          beforePersistentApply();
          await fs.mkdir(resolveSessionTranscriptsDirForAgent(agentId), { recursive: true });
          // A creation-time name is config, not proof that the fresh workspace hatched.
          // Keep IDENTITY.md templated until BOOTSTRAP completes its first-turn ceremony.
          if (
            !template &&
            !workspace.bootstrapPending &&
            !skipBootstrap &&
            !params.deferInitialization
          ) {
            await writeIdentityFile({
              workspaceDir: workspace.dir,
              identity,
              guard: { assertHost, recoveryHoldPredicate: recoveryHoldPredicate() },
            });
            // Publish the config projection of these accepted bytes even if new
            // uploads close; delegated and recovery authority remain live above.
            identityPublished = true;
          }
          // The receipt owns compensation until the config transform publishes this result.
          // Capture the receipt before settlement so a failed close still reaches rollback.
          beforePersistentApply();
          await withCreationClaim(async () => {
            configCommitReceipt = (await params.prepareConfigCommit?.(nextConfig)) ?? undefined;
            beforePersistentApply();
            await prepareOpenClawAgentDatabaseExecution(
              { agentId, path: resolveAuthProfileDatabasePath(agentDir) },
              assertHost,
            );
          });

          return {
            nextConfig,
            result: {
              status: existingIndex >= 0 ? "existing" : "created",
              agentId,
              name: safeName,
              workspace: workspace.dir,
              agentDir,
              ...(model ? { model } : {}),
              bootstrapPending: workspace.bootstrapPending === true,
              ...(bindingResult ? { bindingResult } : {}),
            },
          };
        },
      });
      // Successful publication owns completion of tombstone/provenance bookkeeping,
      // even after delegated authority closes; it must not roll staged state back.
      const committedReceipt = configCommitReceipt;
      configCommitReceipt = undefined;
      const result = {
        ...committed.result!,
        config: committed.nextConfig,
        configPath: committed.path,
        ...(typeof committed.persistedHash === "string"
          ? { configHash: committed.persistedHash }
          : {}),
      };
      params.onCommitted?.(result);
      if (committedReceipt) {
        await withCreationClaim(async () => await committedReceipt.commit());
      }
      if (
        deletion?.cleanupCompleted &&
        !tombstoneClaimed &&
        committed.result?.status === "created" &&
        !(await claimCompletedAgentDeletion(agentId, deletion.operationId))
      ) {
        throw new Error(`agent "${agentId}" deletion tombstone changed during creation`);
      }
      if (result.status === "created") {
        await recordAgentProvenance(agentId, params.provenance ?? { createdVia: "operator" });
        if (!params.deferInitialization) {
          const { provisionDefaultProactiveJob } = await import("../cron/default-proactive-job.js");
          await provisionDefaultProactiveJob(result.config, agentId, {
            cadenceMs: params.proactiveCadenceMs,
            commitGuard: assertHost,
            recoveryHoldPredicate: recoveryHoldPredicate(),
          });
        }
      }
      if (recoveryPaths.length > 0) {
        assertRecoveryCurrent();
        const confirmedPaths = selectedRecoveryPaths(
          result.config,
          agentId,
          held,
          recoveryPathMatcher,
        );
        const selectedPaths = recoveryPaths.filter((pathname) => confirmedPaths.includes(pathname));
        await resolveAgentDeletionRecoveryHoldsInWorker(
          recoveryHoldPredicate(),
          selectedPaths,
          params.restorePaths ? beforePersistentApply : assertRecoveryPathCurrent,
        );
      }
      return result;
    });
  } catch (error) {
    if (configCommitReceipt) {
      const stagedReceipt = configCommitReceipt;
      try {
        await withCreationClaim(async () => await stagedReceipt.rollback());
      } catch (rollbackError) {
        throw new Error(
          `${String(error)}\nstaged config rollback failed: ${String(rollbackError)}`,
          { cause: rollbackError },
        );
      }
    }
    if (error instanceof DuplicateAgentError) {
      return createError(
        "already-exists",
        error.message || `agent "${agentId}" already exists`,
        agentId,
      );
    }
    if (error instanceof InvalidAgentBindingsError) {
      return createError("invalid-bindings", error.message, agentId);
    }
    if (error instanceof UnfinishedRoleBootstrapError) {
      return createError(
        "unfinished-bootstrap",
        "The workspace has an unfinished bootstrap. Complete it first or choose a new workspace for this role.",
        agentId,
      );
    }
    if (error instanceof FsSafeError) {
      return createError(
        "unsafe-identity-file",
        `unsafe workspace file "${DEFAULT_IDENTITY_FILENAME}"`,
        agentId,
      );
    }
    throw error;
  }
}
