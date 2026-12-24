import fs from "node:fs";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString as normalizeString } from "@openclaw/normalization-core/string-coerce";
import { normalizeOptionalAgentRuntimeId } from "../../../agents/agent-runtime-id.js";
import { resolveAgentDir, resolveAgentEffectiveModelPrimary } from "../../../agents/agent-scope.js";
import { parseLegacyCredentialEntry } from "../../../agents/auth-profiles/legacy-flat-credential.js";
import {
  areOAuthCredentialsEquivalent,
  hasMatchingOAuthIdentity,
} from "../../../agents/auth-profiles/oauth-shared.js";
import {
  loadPersistedAuthProfileStore,
  loadPersistedSharedAuthProfileStore,
} from "../../../agents/auth-profiles/persisted.js";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import { isLegacyCodexProviderId } from "../../../config/legacy-codex-provider.js";
import {
  applySessionEntryReplacements,
  loadSessionEntryReadOnly,
  scanDoctorSessionEntriesStrict,
  scanDoctorSessionEntriesTolerant,
} from "../../../config/sessions/session-accessor.js";
import {
  assertDoctorSessionRowsValid,
  loadDoctorSessionEntryTolerant,
  type DoctorSessionScanScope,
} from "../../../config/sessions/session-accessor.sqlite-canonical-inventory.js";
import { SessionCanonicalKeyMigrationRequiredError } from "../../../config/sessions/session-canonical-key-error.js";
import { prepareSqliteTargetFromSessionStorePath } from "../../../config/sessions/session-sqlite-target.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { readDeferredPluginMigrations } from "../../../infra/deferred-plugin-migrations.js";
import { preserveDeferredPluginSessionSource } from "../../../infra/deferred-plugin-session-sources.js";
import { loadJsonFileThroughSymlink } from "../../../infra/json-file.js";
import { prepareArtifactPreservingSqliteRead } from "../../../infra/sqlite-snapshot-source.js";
import {
  loadLegacySessionStore,
  updateLegacySessionStore,
} from "../../../infra/state-migrations.legacy-session-store.js";
import { prepareProviderModelPolicySurfaces } from "../../../plugins/provider-model-routes.js";
import { isValidAgentHarnessSessionStoreEntry } from "../../../sessions/agent-harness-session-key.js";
import { isModelSelectionLocked } from "../../../sessions/model-overrides.js";
import { isArtifactPreservingStateRead } from "../../../state/artifact-preserving-state-reads.js";
import { getActiveOpenClawStateDatabaseReadSnapshotAsync } from "../../../state/openclaw-state-db-readonly.js";
import { resolveLegacyAuthProfilesPath } from "../../doctor-auth-legacy-paths.js";
import {
  isOpenAICodexAuthProfileRef,
  isBlockedLegacyCodexModelPair,
  isBlockedLegacyCodexModelRef,
  isOpenAICodexModelRef,
  isProviderlessModelRef,
  toCanonicalOpenAIModelRef,
  toOpenAIModelId,
  resolveRuntimeModelRef,
  type LegacyCodexModelIdentity,
} from "./codex-route-model-ref.js";
import type { CodexSessionRouteRepairSummary } from "./codex-route-types.js";
import {
  createGoogleAdaptiveRouteResolver,
  preloadGoogleAdaptiveAuthStores,
  type GoogleAdaptiveRouteResolver,
} from "./google-adaptive-route.js";
import {
  repairGoogleAdaptiveSessionEntry,
  type GoogleAdaptiveSessionDefaultModel,
} from "./google-adaptive-session-repair.js";
import { migrateLegacyClaudeSessionField } from "./legacy-cli-session-binding.js";
import {
  migrateLegacyRuntimeModelRef,
  resolveLegacyRuntimeModelProviderAlias,
} from "./legacy-runtime-model-providers.js";
import { createModelAliasCanonicalizer } from "./model-alias-canonicalization.js";
import { resolveDoctorModelSessionTargets } from "./model-session-targets.js";
import { rewriteRenamedSessionRoutes, type ProviderRename } from "./provider-rename.js";
import type { SessionModelRetirement } from "./retired-model-ref-repair.js";
import { createRetiredModelRefRepairResolver } from "./retired-model-ref-repair.js";
import { repairRetiredSessionModelRef } from "./retired-session-model-repair.js";
import { iterateDoctorSessionKeyBatches } from "./session-entry-rewrite.js";

function rewriteSessionModelPair(params: {
  entry: SessionEntry;
  providerKey: "modelProvider" | "providerOverride";
  modelKey: "model" | "modelOverride";
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>;
}): { changed: boolean; runtime?: string } {
  const provider = normalizeString(params.entry[params.providerKey]);
  const model =
    typeof params.entry[params.modelKey] === "string" ? params.entry[params.modelKey] : undefined;
  const legacyProviderModelRef =
    sessionProviderAllowsScopedModelRef(provider) && isOpenAICodexModelRef(model)
      ? model
      : undefined;
  const blockedIdentity =
    isBlockedLegacyCodexModelPair({
      providerId: provider,
      modelId: model,
      blockedModelIdentities: params.blockedModelIdentities,
    }) ||
    (legacyProviderModelRef
      ? isBlockedLegacyCodexModelRef({
          modelRef: legacyProviderModelRef,
          blockedModelIdentities: params.blockedModelIdentities,
        })
      : false);
  if (blockedIdentity) {
    return { changed: false };
  }
  if (isLegacyCodexProviderId(provider)) {
    params.entry[params.providerKey] = "openai";
    if (model) {
      const modelId = toOpenAIModelId(model);
      if (modelId) {
        params.entry[params.modelKey] = modelId;
      }
    }
    return { changed: true, runtime: "codex" };
  }
  const canonicalModel =
    legacyProviderModelRef && toCanonicalOpenAIModelRef(legacyProviderModelRef);
  if (canonicalModel) {
    params.entry[params.modelKey] = canonicalModel;
    return { changed: true, runtime: "codex" };
  }
  const scopedRuntimeRef =
    model && (!provider || ["claude-cli", "google-gemini-cli"].includes(provider))
      ? migrateLegacyRuntimeModelRef(model)
      : null;
  const rawRef = scopedRuntimeRef ? model : provider && model ? `${provider}/${model}` : model;
  const migrated = scopedRuntimeRef ?? (rawRef ? migrateLegacyRuntimeModelRef(rawRef) : null);
  if (
    !migrated ||
    (rawRef &&
      isBlockedLegacyCodexModelRef({
        modelRef: rawRef,
        blockedModelIdentities: params.blockedModelIdentities,
      }))
  ) {
    return { changed: false };
  }
  let changed = false;
  if (params.entry[params.providerKey] !== migrated.provider) {
    params.entry[params.providerKey] = migrated.provider;
    changed = true;
  }
  if (params.entry[params.modelKey] !== migrated.model) {
    params.entry[params.modelKey] = migrated.model;
    changed = true;
  }
  return { changed, runtime: migrated.runtime };
}

function isCodexSessionRoute(entry: SessionEntry): boolean {
  return (
    isLegacyCodexProviderId(entry.modelProvider) ||
    isLegacyCodexProviderId(entry.providerOverride) ||
    (sessionProviderAllowsScopedModelRef(normalizeString(entry.modelProvider)) &&
      isOpenAICodexModelRef(entry.model)) ||
    (sessionProviderAllowsScopedModelRef(normalizeString(entry.providerOverride)) &&
      isOpenAICodexModelRef(entry.modelOverride)) ||
    normalizeOptionalAgentRuntimeId(entry.agentRuntimeOverride) === "codex"
  );
}

function normalizeCodexSessionHarness(
  entry: SessionEntry,
  legacyCodexHarness: boolean,
  wasCodexRoute: boolean,
): boolean {
  if (!legacyCodexHarness && !wasCodexRoute && !isCodexSessionRoute(entry)) {
    return false;
  }
  let changed = false;
  for (const key of ["agentHarnessId", "agentRuntimeOverride"] as const) {
    if (
      normalizeOptionalAgentRuntimeId(entry[key]) === "codex-cli" ||
      (key === "agentHarnessId" && legacyCodexHarness && entry[key] === undefined)
    ) {
      entry[key] = "codex";
      changed = true;
    }
  }
  return changed;
}

function sessionProviderAllowsScopedModelRef(provider: string | undefined): boolean {
  return !provider || isLegacyCodexProviderId(provider);
}

function clearStaleCodexFallbackNotice(
  entry: SessionEntry,
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>,
): boolean {
  const endpoints = [entry.fallbackNotice?.selectedModel, entry.fallbackNotice?.activeModel];
  const hasBlockedEndpoint = endpoints.some(
    (modelRef) =>
      isOpenAICodexModelRef(modelRef) &&
      isBlockedLegacyCodexModelRef({ modelRef, blockedModelIdentities }),
  );
  if (hasBlockedEndpoint || !endpoints.some(isOpenAICodexModelRef)) {
    return false;
  }
  delete entry.fallbackNotice;
  return true;
}

function clearRepairedCodexSessionHarness(entry: SessionEntry): boolean {
  const harnessId = entry.agentHarnessId;
  if (harnessId === undefined || normalizeOptionalAgentRuntimeId(harnessId) === "openclaw") {
    return false;
  }
  delete entry.agentHarnessId;
  return true;
}

function repairProviderlessCodexSessionOverride(
  entry: SessionEntry,
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>,
): boolean {
  if (
    !isProviderlessModelRef(entry.modelOverride) ||
    !isOpenAICodexAuthProfileRef(entry.authProfileOverride) ||
    entry.authProfileOverrideSource !== "auto" ||
    entry.modelOverrideSource !== "auto" ||
    normalizeString(entry.providerOverride)
  ) {
    return false;
  }
  const authProvider = normalizeString(entry.authProfileOverride)?.split(":", 1)[0];
  if (
    isBlockedLegacyCodexModelPair({
      providerId: authProvider,
      modelId: entry.modelOverride,
      blockedModelIdentities,
    })
  ) {
    return false;
  }

  entry.providerOverride = "openai";
  entry.modelOverrideRouteResolution = "resolved";
  delete entry.model;
  delete entry.modelProvider;
  delete entry.contextTokens;
  delete entry.contextTokensSource;
  delete entry.contextBudgetStatus;
  return true;
}

function repairSessionAuthProfileReferences(
  entry: SessionEntry,
  profileIdMap: ReadonlyMap<string, string> | undefined,
): boolean {
  let changed = false;
  const repair = <K extends "authProfileOverride" | "prevAuthProfileOverride">(
    record: Partial<Record<K, string>> | undefined,
    key: K,
  ) => {
    const value = record?.[key];
    const replacement = typeof value === "string" ? profileIdMap?.get(value.trim()) : undefined;
    if (record && replacement !== undefined && replacement !== value) {
      record[key] = replacement;
      changed = true;
    }
  };
  repair(entry, "authProfileOverride");
  repair(entry.modelFallback, "prevAuthProfileOverride");
  return changed;
}

function repairCodexSessionStoreRoutes(params: {
  store: Record<string, SessionEntry>;
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>;
  authProfileIdMap?: ReadonlyMap<string, string>;
  authProfileOnly?: boolean;
  providerRenameOnly?: boolean;
  googleAdaptiveInheritedOnly?: boolean;
  retirement?: SessionModelRetirement;
  googleDefaultModelRef?: GoogleAdaptiveSessionDefaultModel;
  cfg?: OpenClawConfig;
  preMigrationCfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentId?: string;
  resolveGoogleAdaptiveRoute?: GoogleAdaptiveRouteResolver;
  loadSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
  providerRenames?: readonly ProviderRename[];
  warnings?: string[];
  onConstrainedSelection?: () => void;
}): string[] {
  const now = Date.now();
  const sessionKeys: string[] = [];
  for (const [sessionKey, entry] of Object.entries(params.store)) {
    if (!entry) {
      continue;
    }
    if (
      isModelSelectionLocked(entry) ||
      entry.modelOverrideSource === "user" ||
      entry.authProfileOverride
    ) {
      params.onConstrainedSelection?.();
    }
    if (params.googleAdaptiveInheritedOnly) {
      if (
        !isValidAgentHarnessSessionStoreEntry(sessionKey, entry) &&
        repairGoogleAdaptiveSessionEntry(entry, {
          sessionKey,
          agentId: params.agentId ?? params.retirement?.agentId,
          defaultModelRef: params.googleDefaultModelRef ?? params.retirement?.defaultModelRef,
          cfg: params.cfg,
          preMigrationCfg: params.preMigrationCfg,
          env: params.env,
          inheritedOnly: true,
          resolveRoute: params.resolveGoogleAdaptiveRoute,
          loadSessionEntry: (key) => params.store[key] ?? params.loadSessionEntry?.(key),
        })
      ) {
        entry.updatedAt = now;
        sessionKeys.push(sessionKey);
      }
      continue;
    }
    if (params.authProfileOnly) {
      if (
        !isValidAgentHarnessSessionStoreEntry(sessionKey, entry) &&
        repairSessionAuthProfileReferences(entry, params.authProfileIdMap)
      ) {
        entry.updatedAt = now;
        sessionKeys.push(sessionKey);
      }
      continue;
    }
    const changedCliBinding = params.providerRenameOnly
      ? false
      : migrateLegacyClaudeSessionField(entry, sessionKey, params.warnings);
    if (isValidAgentHarnessSessionStoreEntry(sessionKey, entry)) {
      if (changedCliBinding) {
        sessionKeys.push(sessionKey);
      }
      continue;
    }
    const legacyCodexHarness =
      normalizeOptionalAgentRuntimeId(entry.agentHarnessId) === "codex-cli";
    const wasCodexRoute = isCodexSessionRoute(entry);
    const hasSelectedOverride = Boolean(entry.modelOverride?.trim());
    const runtimeWasExplicit =
      entry.agentRuntimeOverride !== undefined &&
      normalizeOptionalAgentRuntimeId(entry.agentRuntimeOverride) !== "auto";
    const changedProviderRoute = params.providerRenames?.length
      ? rewriteRenamedSessionRoutes({
          entry,
          renames: params.providerRenames,
        })
      : false;
    if (params.providerRenameOnly) {
      if (changedProviderRoute) {
        entry.updatedAt = now;
        sessionKeys.push(sessionKey);
      }
      continue;
    }
    const runtimeModelRoute = rewriteSessionModelPair({
      entry,
      providerKey: "modelProvider",
      modelKey: "model",
      blockedModelIdentities: params.blockedModelIdentities,
    });
    const overrideModelRoute = rewriteSessionModelPair({
      entry,
      providerKey: "providerOverride",
      modelKey: "modelOverride",
      blockedModelIdentities: params.blockedModelIdentities,
    });
    if (overrideModelRoute.changed) {
      entry.modelOverrideRouteResolution = "resolved";
    }
    const changedProviderlessOverride = repairProviderlessCodexSessionOverride(
      entry,
      params.blockedModelIdentities,
    );
    const changedModelRoute =
      runtimeModelRoute.changed || overrideModelRoute.changed || changedProviderlessOverride;
    const changedFallbackNotice = clearStaleCodexFallbackNotice(
      entry,
      params.blockedModelIdentities,
    );
    const selectedRuntime = changedProviderlessOverride
      ? "codex"
      : hasSelectedOverride
        ? overrideModelRoute.runtime
        : runtimeModelRoute.runtime;
    const changedRuntimePins =
      !runtimeWasExplicit &&
      selectedRuntime !== undefined &&
      entry.agentRuntimeOverride !== selectedRuntime;
    if (changedRuntimePins) {
      entry.agentRuntimeOverride = selectedRuntime;
      delete entry.agentRuntimeOverrideSource;
    }
    const changedCodexRuntimeHarness =
      selectedRuntime === "codex" ? clearRepairedCodexSessionHarness(entry) : false;
    const changedCodexHarness = normalizeCodexSessionHarness(
      entry,
      legacyCodexHarness,
      wasCodexRoute,
    );
    const changedAuthProfile = repairSessionAuthProfileReferences(entry, params.authProfileIdMap);
    const changedRetiredModel = params.retirement
      ? repairRetiredSessionModelRef(
          entry,
          params.retirement.agentId,
          params.retirement.resolve,
          params.retirement.defaultModelRef,
          params.retirement.warnings,
        )
      : false;
    const changedGoogleAdaptive = repairGoogleAdaptiveSessionEntry(entry, {
      sessionKey,
      agentId: params.agentId ?? params.retirement?.agentId,
      defaultModelRef: params.googleDefaultModelRef ?? params.retirement?.defaultModelRef,
      cfg: params.cfg,
      preMigrationCfg: params.preMigrationCfg,
      env: params.env,
      resolveRoute: params.resolveGoogleAdaptiveRoute,
      loadSessionEntry: (key) => params.store[key] ?? params.loadSessionEntry?.(key),
    });
    if (
      !changedProviderRoute &&
      !changedModelRoute &&
      !changedFallbackNotice &&
      !changedRuntimePins &&
      !changedCodexRuntimeHarness &&
      !changedCodexHarness &&
      !changedAuthProfile &&
      !changedRetiredModel &&
      !changedGoogleAdaptive &&
      !changedCliBinding
    ) {
      continue;
    }
    entry.updatedAt = now;
    sessionKeys.push(sessionKey);
  }
  return sessionKeys;
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.codexRouteSessionRepairTestApi")
  ] = { repairCodexSessionStoreRoutes };
}

function resolveVerifiedSessionAuthProfileIdMap(params: {
  agentId: string;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  authProfileIdMap: ReadonlyMap<string, string> | undefined;
}): ReadonlyMap<string, string> | undefined {
  if (!params.authProfileIdMap || params.authProfileIdMap.size === 0) {
    return params.authProfileIdMap;
  }
  const agentDir = resolveAgentDir(params.cfg, params.agentId, params.env);
  const localProfiles = loadPersistedAuthProfileStore(agentDir)?.profiles ?? {};
  const mainProfiles = loadPersistedSharedAuthProfileStore(params.env)?.profiles ?? {};
  const localLegacyAuthPath = resolveLegacyAuthProfilesPath(agentDir);
  const localLegacySourceExists = fs.existsSync(localLegacyAuthPath);
  const localLegacySource = localLegacySourceExists
    ? loadJsonFileThroughSymlink(localLegacyAuthPath)
    : null;
  const localLegacyProfiles =
    isRecord(localLegacySource) && isRecord(localLegacySource.profiles)
      ? localLegacySource.profiles
      : undefined;

  return new Map(
    [...params.authProfileIdMap].filter(([legacyProfileId, canonicalProfileId]) => {
      const separator = legacyProfileId.indexOf(":");
      if (separator < 0) {
        return false;
      }
      const legacyProvider = legacyProfileId.slice(0, separator);
      const provider =
        isLegacyCodexProviderId(legacyProvider) || legacyProfileId === "openai:codex-cli"
          ? "openai"
          : resolveLegacyRuntimeModelProviderAlias(legacyProvider)?.provider;
      if (!provider) {
        return false;
      }
      const localCredential = localProfiles[canonicalProfileId];
      if (localCredential) {
        return normalizeString(localCredential.provider) === provider;
      }
      const inheritedCredential = mainProfiles[canonicalProfileId];
      if (localLegacySourceExists) {
        if (!localLegacyProfiles) {
          return false;
        }
        const legacyCredential = localLegacyProfiles[legacyProfileId];
        if (legacyCredential !== undefined) {
          if (!isRecord(legacyCredential)) {
            return false;
          }
          const canonicalLegacyCredential = parseLegacyCredentialEntry(
            { ...legacyCredential, provider },
            provider,
          );
          return (
            canonicalLegacyCredential?.type === "oauth" &&
            inheritedCredential?.type === "oauth" &&
            inheritedCredential.provider === provider &&
            (hasMatchingOAuthIdentity(canonicalLegacyCredential, inheritedCredential) ||
              areOAuthCredentialsEquivalent(canonicalLegacyCredential, inheritedCredential))
          );
        }
      }
      return normalizeString(inheritedCredential?.provider) === provider;
    }),
  );
}

function hasProviderRenameSessionRoutes(
  scope: DoctorSessionScanScope,
  providerRenames: readonly ProviderRename[],
): boolean {
  let found = false;
  scanDoctorSessionEntriesTolerant(scope, ({ entry, sessionKey }) => {
    found ||=
      repairCodexSessionStoreRoutes({
        store: { [sessionKey]: structuredClone(entry) },
        providerRenameOnly: true,
        providerRenames,
      }).length > 0;
  });
  return found;
}

function readInvalidSessionRowMessage(scope: DoctorSessionScanScope): string | undefined {
  try {
    assertDoctorSessionRowsValid(scope);
    return undefined;
  } catch (error) {
    if (!(error instanceof SessionCanonicalKeyMigrationRequiredError)) {
      throw error;
    }
    return `${error.detail} in ${scope.storePath}, a database under a former agent directory. Doctor cannot repair that row. Stop the Gateway and back up that agent directory. Then restore the database from a verified backup, or move the directory out of the state directory, and rerun openclaw doctor --fix`;
  }
}

async function listOutdatedFormerSessionStores(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  await getActiveOpenClawStateDatabaseReadSnapshotAsync({ env });
  const stores: Array<{
    agentId: string;
    scope: DoctorSessionScanScope;
    storePath: string;
    invalidRow?: string;
    cause: SessionCanonicalKeyMigrationRequiredError;
  }> = [];
  for (const target of resolveDoctorModelSessionTargets(cfg, env)) {
    if (!target.formerDirectory) {
      continue;
    }
    const scope = { ...target, env };
    if (isArtifactPreservingStateRead("agent") && fs.existsSync(target.storePath)) {
      await prepareArtifactPreservingSqliteRead(target.storePath);
    }
    try {
      scanDoctorSessionEntriesStrict(scope, () => {});
    } catch (error) {
      if (!(error instanceof SessionCanonicalKeyMigrationRequiredError)) {
        throw error;
      }
      stores.push({
        agentId: target.agentId,
        scope,
        storePath: target.storePath,
        invalidRow: readInvalidSessionRowMessage(scope),
        cause: error,
      });
    }
  }
  return stores;
}

export async function listDeferredProviderRenameStores(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  providerRenames: readonly ProviderRename[];
}): Promise<string[]> {
  const stores = await listOutdatedFormerSessionStores(params.cfg, params.env ?? process.env);
  return stores.flatMap(({ scope, storePath, invalidRow, cause }) => {
    if (invalidRow) {
      throw new Error(invalidRow, { cause });
    }
    return hasProviderRenameSessionRoutes(scope, params.providerRenames) ? [storePath] : [];
  });
}

function resolveGoogleSessionDefaultModelRef(
  cfg: OpenClawConfig,
  agentId: string,
): string | undefined {
  const raw = resolveAgentEffectiveModelPrimary(cfg, agentId);
  if (!raw) {
    return undefined;
  }
  const resolved = resolveRuntimeModelRef({ cfg, modelRef: raw, agentId });
  const profile = splitTrailingAuthProfile(raw.trim()).profile;
  return resolved && profile && !splitTrailingAuthProfile(resolved).profile
    ? `${resolved}@${profile}`
    : (resolved ?? raw);
}

export async function listDeferredGoogleAdaptiveStores(params: {
  cfg: OpenClawConfig;
  preMigrationCfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const { cfg, preMigrationCfg, env } = params;
  const stores = await listOutdatedFormerSessionStores(cfg, env);
  if (stores.length === 0) {
    return [];
  }
  const resolveGoogleAdaptiveRoute = createGoogleAdaptiveRouteResolver({
    cfg,
    env,
    authStores: await preloadGoogleAdaptiveAuthStores(
      cfg,
      env,
      stores.map(({ agentId }) => agentId),
    ),
  });
  return stores.flatMap(({ agentId, scope, storePath }) => {
    const googleDefaultModelRef = resolveGoogleSessionDefaultModelRef(cfg, agentId);
    let found = false;
    scanDoctorSessionEntriesTolerant(scope, ({ entry, sessionKey }) => {
      const inheritsFrom = (sourceCfg: OpenClawConfig) =>
        repairCodexSessionStoreRoutes({
          store: { [sessionKey]: structuredClone(entry) },
          googleAdaptiveInheritedOnly: true,
          googleDefaultModelRef,
          cfg,
          preMigrationCfg: sourceCfg,
          env,
          agentId,
          resolveGoogleAdaptiveRoute,
          loadSessionEntry: (key) => loadDoctorSessionEntryTolerant(scope, key),
        }).length > 0;
      found ||= inheritsFrom(preMigrationCfg) && !inheritsFrom(cfg);
    });
    return found ? [storePath] : [];
  });
}

export async function maybeRepairCodexSessionRoutes(params: {
  cfg: OpenClawConfig;
  preMigrationCfg?: OpenClawConfig;
  retiredModelRefConfig?: Pick<OpenClawConfig, "agents" | "models">;
  modelReplacements?: readonly import("./model-replacement.js").DoctorModelReplacement[];
  env?: NodeJS.ProcessEnv;
  shouldRepair: boolean;
  canonicalizeModelAliasesOnly?: boolean;
  authProfileOnly?: boolean;
  providerRenameOnly?: boolean;
  googleAdaptiveInheritedOnly?: boolean;
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>;
  authProfileIdMap?: ReadonlyMap<string, string>;
  providerRenames?: readonly ProviderRename[];
}): Promise<CodexSessionRouteRepairSummary> {
  const env = params.env ?? process.env;
  const authProfileOnly =
    !params.providerRenameOnly && !params.shouldRepair && params.authProfileOnly === true;
  const shouldRepair = params.shouldRepair || authProfileOnly;
  const warnings: string[] = [];
  let requiresFullDoctor = false;
  await getActiveOpenClawStateDatabaseReadSnapshotAsync({ env });
  await prepareProviderModelPolicySurfaces();
  const pending = readDeferredPluginMigrations({ env });
  const sessionTargets = resolveDoctorModelSessionTargets(params.cfg, env);
  const providerRenames = params.providerRenames;
  const resolveRetired =
    authProfileOnly || params.providerRenameOnly || params.googleAdaptiveInheritedOnly
      ? undefined
      : createRetiredModelRefRepairResolver({
          cfg: params.cfg,
          modelReplacements: params.modelReplacements,
          checkModelPolicy: true,
          retiredModelRefConfig: params.retiredModelRefConfig,
          env,
          warnings,
          agentIds: [...new Set(sessionTargets.map((target) => target.agentId))],
        });
  const canonicalize = createModelAliasCanonicalizer(params.cfg, params.modelReplacements ?? []);
  const googleAuthStores = await preloadGoogleAdaptiveAuthStores(
    params.cfg,
    env,
    sessionTargets.map((target) => target.agentId),
  );
  const resolveGoogleAdaptiveRoute = createGoogleAdaptiveRouteResolver({
    cfg: params.cfg,
    env,
    authStores: googleAuthStores,
  });
  if (isArtifactPreservingStateRead("agent")) {
    for (const target of sessionTargets) {
      const sqlite = await prepareSqliteTargetFromSessionStorePath(target.storePath, {
        agentId: target.agentId,
        env,
      });
      if (fs.existsSync(sqlite.path)) {
        await prepareArtifactPreservingSqliteRead(sqlite.path);
      }
    }
  }
  const targets = sessionTargets.flatMap((target) => {
    const rawDefaultModelRef = resolveAgentEffectiveModelPrimary(params.cfg, target.agentId);
    const resolvedDefaultModelRef = rawDefaultModelRef
      ? resolveRuntimeModelRef({
          cfg: params.cfg,
          modelRef: rawDefaultModelRef,
          agentId: target.agentId,
        })
      : undefined;
    const googleDefaultModelRef = resolveGoogleSessionDefaultModelRef(params.cfg, target.agentId);
    const retirement = resolveRetired
      ? {
          agentId: target.agentId,
          resolve: resolveRetired,
          warnings,
          defaultModelRef: resolvedDefaultModelRef,
        }
      : undefined;
    const sessionScope = { ...target, env };
    const authProfileIdMap = params.providerRenameOnly
      ? undefined
      : resolveVerifiedSessionAuthProfileIdMap({
          agentId: target.agentId,
          cfg: params.cfg,
          env,
          authProfileIdMap: params.authProfileIdMap,
        });
    if (authProfileOnly && !authProfileIdMap?.size) {
      return [];
    }
    const repair = (store: Record<string, SessionEntry>) => {
      if (params.canonicalizeModelAliasesOnly) {
        const changed: string[] = [];
        for (const [key, entry] of Object.entries(store)) {
          if (!entry.modelOverride || isModelSelectionLocked(entry)) {
            continue;
          }
          const raw = entry.providerOverride
            ? entry.providerOverride + "/" + entry.modelOverride
            : entry.modelOverride;
          const canonical = canonicalize(raw, target.agentId);
          if (!canonical) {
            continue;
          }
          entry.modelOverride = canonical;
          delete entry.providerOverride;
          changed.push(key);
        }
        return changed;
      }
      return repairCodexSessionStoreRoutes({
        store,
        blockedModelIdentities: params.blockedModelIdentities,
        authProfileIdMap,
        authProfileOnly,
        providerRenameOnly: params.providerRenameOnly,
        googleAdaptiveInheritedOnly: params.googleAdaptiveInheritedOnly,
        retirement,
        googleDefaultModelRef,
        cfg: params.cfg,
        preMigrationCfg: params.preMigrationCfg,
        env,
        agentId: target.agentId,
        resolveGoogleAdaptiveRoute,
        loadSessionEntry: (key) => loadSessionEntryReadOnly({ ...sessionScope, sessionKey: key }),
        providerRenames,
        warnings,
        onConstrainedSelection: () => {
          requiresFullDoctor = true;
        },
      });
    };
    const scan = (store: Record<string, SessionEntry>) => repair(structuredClone(store));
    const staleSqliteSessionKeys: string[] = [];
    const scanEntry = ({ entry, sessionKey }: { entry: SessionEntry; sessionKey: string }) => {
      if (scan({ [sessionKey]: entry }).length > 0) {
        staleSqliteSessionKeys.push(sessionKey);
      }
    };
    let sqliteEntryCount: number;
    try {
      sqliteEntryCount = shouldRepair
        ? scanDoctorSessionEntriesStrict(sessionScope, scanEntry)
        : scanDoctorSessionEntriesTolerant(sessionScope, scanEntry);
    } catch (error) {
      if (
        !target.formerDirectory ||
        !(error instanceof SessionCanonicalKeyMigrationRequiredError)
      ) {
        throw error;
      }
      const invalidRow = readInvalidSessionRowMessage(sessionScope);
      if (
        invalidRow ||
        !params.providerRenameOnly ||
        hasProviderRenameSessionRoutes(sessionScope, providerRenames ?? [])
      ) {
        warnings.push(
          invalidRow
            ? `- Left model routes unchanged: ${invalidRow}.`
            : `- Left model routes unchanged in ${target.storePath}, a database under a former agent directory with outdated session keys.`,
        );
      }
      return [];
    }
    const hasLegacyStore =
      !target.storePath.endsWith(".sqlite") &&
      fs.existsSync(target.storePath) &&
      !preserveDeferredPluginSessionSource({ cfg: params.cfg, env, target, pending });
    return sqliteEntryCount > 0 || hasLegacyStore
      ? [
          {
            ...target,
            staleSqliteSessionKeys,
            hasLegacyStore,
            scan,
            repair,
          },
        ]
      : [];
  });
  if (!shouldRepair) {
    const stale = targets.flatMap((target) => {
      const sessionKeys = new Set(target.staleSqliteSessionKeys);
      if (target.hasLegacyStore) {
        for (const sessionKey of target.scan(loadLegacySessionStore(target.storePath))) {
          sessionKeys.add(sessionKey);
        }
      }
      return Array.from(sessionKeys, (sessionKey) => `${target.agentId}:${sessionKey}`);
    });
    return {
      scannedStores: targets.length,
      ...(requiresFullDoctor ? { requiresFullDoctor } : {}),
      warnings: [
        ...warnings,
        ...(stale.length > 0
          ? [
              [
                "- Legacy session bindings or retired session model route state detected.",
                `- Affected sessions: ${stale.length}.`,
                "- Run `openclaw doctor --fix` to migrate legacy bindings and stale session model/provider pins across all agent session stores.",
              ].join("\n"),
            ]
          : []),
      ],
      changes: [],
    };
  }
  let repairedStores = 0;
  let repairedSessions = 0;
  for (const target of targets) {
    const repairedSessionKeys = new Set<string>();
    const { staleSqliteSessionKeys } = target;
    for (const sessionKeys of iterateDoctorSessionKeyBatches(staleSqliteSessionKeys)) {
      const result = await applySessionEntryReplacements({
        agentId: target.agentId,
        storePath: target.storePath,
        sessionKeys,
        skipMaintenance: true,
        update: (entries) => {
          const store = Object.fromEntries(
            entries.map(({ sessionKey, entry }) => [sessionKey, entry]),
          );
          const repairedKeys = target.repair(store);
          return {
            result: repairedKeys,
            replacements: repairedKeys.map((sessionKey) => ({
              sessionKey,
              entry: store[sessionKey]!,
            })),
          };
        },
      });
      result.forEach((sessionKey) => repairedSessionKeys.add(sessionKey));
    }

    if (target.hasLegacyStore) {
      const staleLegacySessionKeys = target.scan(loadLegacySessionStore(target.storePath));
      if (staleLegacySessionKeys.length > 0) {
        const result = await updateLegacySessionStore(target.storePath, target.repair, {
          skipMaintenance: true,
        });
        result.forEach((sessionKey) => repairedSessionKeys.add(sessionKey));
      }
    }
    if (repairedSessionKeys.size > 0) {
      repairedStores += 1;
      repairedSessions += repairedSessionKeys.size;
    }
  }
  const repairedScope = `${repairedSessions} session${repairedSessions === 1 ? "" : "s"} across ${repairedStores} store${repairedStores === 1 ? "" : "s"}`;
  return {
    scannedStores: targets.length,
    ...(requiresFullDoctor ? { requiresFullDoctor } : {}),
    warnings,
    changes:
      repairedSessions > 0
        ? [
            authProfileOnly
              ? `Updated auth-profile references in ${repairedScope}.`
              : `Repaired legacy bindings or retired model routes in ${repairedScope} while preserving auth-profile pins.`,
          ]
        : [],
  };
}
