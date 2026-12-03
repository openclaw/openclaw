import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsCreateParams,
} from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { resolveAgentConfig, resolveAgentDir } from "../agents/agent-scope.js";
import { resolveContextTokensForModel } from "../agents/context.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { captureDelegatedToolPolicyAssertion } from "../agents/delegated-tool-policy.js";
import { resolveModelProviderAuthConfig } from "../agents/model-auth-provider-route.js";
import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { resolveModelContextWindowProfile } from "../agents/model-context-window.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  isCliProvider,
  resolveDefaultModelForAgent,
  type ModelRef,
} from "../agents/model-selection.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import type { SessionForkAdmission } from "../auto-reply/reply/session-fork.js";
import { inheritSessionSelection } from "../config/sessions/session-entry-selection.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { prepareUserModelAccountAuthority } from "../state/user-model-account-operations.js";
import type { ModelAccountConnectAction } from "./model-account-authority.js";
import { ModelAccountConnectAuthorityError } from "./model-account-connect-errors.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import {
  prepareSessionPatchRuntimeSelection,
  prepareSessionPatchModelSelection,
  resolveSessionPatchModelSelection,
} from "./server-methods/sessions-patch-model-selection.js";
import type {
  CreateGatewaySessionParams,
  GatewaySessionTitleModelSelection,
} from "./session-create-service.types.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import {
  prepareSessionPermissionModeAuthorization,
  readSessionPermissionAuthority,
} from "./session-permission-authorization.js";
import { resolveSessionWorkerPlacementContext } from "./session-worker-placement-context.js";

/** Creation and adoption retain the settings mutation owner's native permission guard. */
export async function prepareSessionCreateRuntimeSelection(params: {
  request: Pick<
    CreateGatewaySessionParams,
    | "cfg"
    | "getCurrentConfig"
    | "commitGuard"
    | "readSessionSharing"
    | "getCurrentSessionAccessCap"
    | "model"
    | "agentRuntime"
    | "requestingOperatorScopes"
    | "attendedFullAccessOptIn"
    | "creation"
    | "fork"
    | "initialEntry"
    | "catalogTarget"
    | "authorizedPluginId"
    | "requestingOperatorProfileId"
    | "operatorRoleActor"
    | "waitForModelCatalog"
  >;
  agentId: string;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  sessionKey: string;
  storePath: string;
  entry: SessionEntry;
  existingEntry: SessionEntry | undefined;
  parentEntry?: SessionEntry;
  catalog: ModelCatalogSnapshot | undefined;
  validateModelSelection: (() => ErrorShape | undefined) | undefined;
}): Promise<
  | {
      ok: true;
      validate?: () => ErrorShape | undefined;
      release?: () => void;
      antigravityFullAccessOptIn?: string;
    }
  | { ok: false; error: ErrorShape }
> {
  const { request, entry, existingEntry, sessionKey } = params;
  // A native fork needs a usable mode without inheriting the parent's Full opt-in.
  if (
    request.fork === true &&
    !existingEntry &&
    entry.permissionMode === undefined &&
    resolveSessionModelRef(request.cfg, entry, params.agentId)?.provider === "antigravity-native"
  ) {
    entry.permissionMode =
      params.parentEntry?.permissionMode === "read-only" ||
      resolveAgentConfig(request.cfg, params.agentId)?.newSessionPermissionMode === "read-only"
        ? "read-only"
        : "guarded";
  }
  const context =
    request.agentRuntime !== undefined || request.model !== undefined
      ? resolveSessionWorkerPlacementContext()
      : undefined;
  const selection = await prepareSessionPatchRuntimeSelection({
    cfg: request.cfg,
    agentId: params.agentId,
    operatorAuthority: params.operatorAuthority,
    validateInheritedRuntime: true,
    expectedEntry: existingEntry,
    attendedFullAccessOptIn:
      request.attendedFullAccessOptIn === true &&
      request.model !== undefined &&
      request.agentRuntime !== undefined &&
      request.creation?.via === "operator" &&
      request.fork !== true &&
      !request.initialEntry &&
      !request.catalogTarget &&
      !request.authorizedPluginId,
    callerCanConsent: request.requestingOperatorScopes?.includes(ADMIN_SCOPE) === true,
    patch: { key: sessionKey, agentRuntime: request.agentRuntime, model: request.model },
    entry,
    catalog: params.catalog?.entries,
    // Thinking policy was already validated by the patch owner; create discards hydration.
    hydrateThinkingCatalog: false,
    prepareNativeCatalog: request.waitForModelCatalog ?? ((operation) => operation()),
    validateModelSelection: params.validateModelSelection,
    ...(context ? { placement: { context, sessionKey } } : {}),
  });
  if (
    !selection.ok ||
    (entry.permissionMode === existingEntry?.permissionMode &&
      entry.sandboxMode === existingEntry?.sandboxMode)
  ) {
    return selection;
  }
  let permissionAuthority:
    | Awaited<ReturnType<typeof prepareSessionPermissionModeAuthorization>>
    | undefined;
  const release = () => {
    permissionAuthority?.release();
    selection.release?.();
  };
  try {
    const getCurrentConfig = request.getCurrentConfig ?? (() => request.cfg);
    permissionAuthority = await prepareSessionPermissionModeAuthorization({
      ...params,
      permissionMode: entry.permissionMode,
      getCurrentConfig,
      readSharing: request.readSessionSharing,
      assertCurrent: request.commitGuard,
      readAuthority: () =>
        readSessionPermissionAuthority(getCurrentConfig(), {
          ...request,
          operatorAuthority: params.operatorAuthority,
        }),
    });
    request.commitGuard?.();
    const validatePermissionAuthority = () =>
      permissionAuthority!.validate(existingEntry, entry.permissionMode);
    const authorityError = validatePermissionAuthority();
    if (authorityError) {
      release();
      return { ok: false, error: authorityError };
    }
    // Keep execution runtime imports lazy for creation without permission changes.
    const { prepareSessionPatchSandboxChange } =
      await import("./server-methods/sessions-patch-sandbox.runtime.js");
    const validatePermissions = await prepareSessionPatchSandboxChange({
      client: null,
      context: context ?? resolveSessionWorkerPlacementContext(),
      patch: { key: sessionKey },
      existingEntry,
      entry,
      sessionKey,
      agentId: params.agentId,
      storePath: params.storePath,
      lifecycleIdentities: [sessionKey, existingEntry?.sessionId],
    });
    const validate = () =>
      validatePermissionAuthority() || validatePermissions() || selection.validate?.();
    const error = validate();
    if (error) {
      release();
      return { ok: false, error };
    }
    return { ...selection, validate, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** Keep automatic selection provenance distinct from an explicit model pin. */
export function projectSessionCreateSpawnModelSelection(params: {
  entry: SessionEntry;
  creation: CreateGatewaySessionParams["creation"];
  requestedModel?: string;
  createdNewEntry: boolean;
}): Partial<SessionEntry> {
  // Match the requested model before using the patch owner's canonical selection.
  const selection = params.creation?.spawnModelAutoSelection;
  if (!params.createdNewEntry || !selection || selection.model !== params.requestedModel) {
    return {};
  }
  return {
    modelOverrideSource: "auto",
    ...(selection.hasFallbackOrigin
      ? {
          modelOverrideFallbackOriginProvider: params.entry.providerOverride,
          modelOverrideFallbackOriginModel: params.entry.modelOverride,
        }
      : {}),
  };
}

export function resolveSessionCreateModelInputError(
  params: Pick<
    CreateGatewaySessionParams,
    "agentRuntime" | "model" | "catalogTarget" | "personalModelSelection"
  >,
): ErrorShape | undefined {
  if (params.agentRuntime !== undefined && (!params.model || params.catalogTarget)) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "agentRuntime requires an explicit provider/model selection using full IDs",
    );
  }
  const requestedProfile = splitTrailingAuthProfile(
    params.catalogTarget?.model ?? params.model ?? "",
  ).profile;
  if (
    requestedProfile &&
    isUserModelAuthProfileId(requestedProfile) &&
    params.personalModelSelection?.authProfileId !== requestedProfile
  ) {
    return errorShape(
      ErrorCodes.FORBIDDEN,
      "Choose your personal account from an identified Gateway connection.",
    );
  }
  return undefined;
}

export function prepareSessionCreateModelSelection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  input: string | { model: string; agentRuntime?: string } | undefined;
  parentEntry?: SessionEntry;
  preparedModelSelection?: ModelRef;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}):
  | {
      ok: true;
      selection: GatewaySessionTitleModelSelection | null;
      validate?: () => ErrorShape | undefined;
    }
  | { ok: false; error: ErrorShape } {
  const { cfg, agentId, input, parentEntry, preparedModelSelection, operatorAuthority } = params;
  const model = normalizeOptionalString(typeof input === "string" ? input : input?.model);
  if (!model) {
    const inherited = inheritSessionSelection(parentEntry);
    return {
      ok: true,
      selection: {
        providerOverride: inherited.providerOverride,
        modelOverride: inherited.modelOverride,
        agentRuntimeOverride: inherited.agentRuntimeOverride,
        authProfileOverride: inherited.authProfileOverride,
      },
    };
  }
  const defaults = resolveDefaultModelForAgent({ cfg, agentId });
  // Reuse patch policy with the config-owned catalog projection. Persisted creation
  // remains the sole live-catalog availability validator.
  const resolved = resolveSessionPatchModelSelection({
    cfg,
    agentId,
    catalog: [],
    raw: model,
    defaultProvider: defaults?.provider ?? DEFAULT_PROVIDER,
    defaultModel: defaults?.model,
    preparedModelSelection,
  });
  if (!resolved.ok) {
    return { ok: true, selection: null };
  }
  const prepared = prepareSessionPatchModelSelection({
    cfg,
    agentId,
    selection: resolved,
    resetToDefault: false,
    operatorAuthority,
  });
  if (!prepared.ok) {
    return prepared;
  }
  const agentRuntimeOverride = normalizeOptionalAgentRuntimeId(
    typeof input === "string" ? undefined : input?.agentRuntime,
  );
  return {
    ok: true,
    validate: prepared.validate,
    selection: {
      providerOverride: resolved.provider,
      modelOverride: resolved.model,
      ...(agentRuntimeOverride ? { agentRuntimeOverride } : {}),
      ...(resolved.profile ? { authProfileOverride: resolved.profile } : {}),
    },
  };
}

/** Assemble the creation lifetime once, including host-only publication intent. */
export function resolveSessionCreationCommitGuard(
  params: CreateGatewaySessionParams,
  prepared: {
    readOperatorAuthority: () => AdmittedRunOperatorAuthority | undefined;
    assertPreparedTargetCurrent: () => void;
    validateSelection: () => ErrorShape | undefined;
    isCreationCommitted: () => boolean;
    assertPermissionDefaultCurrent: () => void;
    validateVisibility: () => ErrorShape | undefined;
  },
) {
  const assertDelegationCurrent = captureDelegatedToolPolicyAssertion(
    params.cfg,
    params.spawnToolPolicy?.delegatedToolPolicy,
  );
  const selections = [
    params.activeParentFork,
    params.preparedModelSelection,
    params.preparedPermissionSelection,
    params.personalModelSelection,
    params.personalAccountDefaults,
  ];
  const hasSelection =
    selections.some(Boolean) ||
    params.operatorAuthority ||
    typeof params.model === "string" ||
    params.agentRuntime !== undefined;
  return composeSessionSourceAssertion([params.commitGuard], (assertSources) => {
    assertSources();
    params.childSessionPublication?.assertCurrent();
    assertDelegationCurrent?.();
    if (hasSelection) {
      prepared.assertPreparedTargetCurrent();
      const error = prepared.validateSelection();
      if (error) {
        throw new Error(error.message);
      }
      for (const selection of selections) {
        selection?.assertCurrent?.();
      }
    }
    // Creation restrictions end at commit; a later policy change cannot block this chat's turn.
    if (!prepared.isCreationCommitted()) {
      prepared.assertPermissionDefaultCurrent();
      const error = prepared.validateVisibility();
      if (error) {
        throw new SessionMutationAuthorizationChangedError(error);
      }
    }
  });
}

/** New unpinned sessions bind an account for the caller's permitted default without storing a model pin. */
export async function prepareSessionCreateDefaultAccount(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry: SessionEntry;
  defaults: ModelAccountConnectAction;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  resetToDefault: boolean;
  assertCurrent?: () => void;
}): Promise<
  | { ok: true; profileId?: string; validate: () => ErrorShape | undefined }
  | { ok: false; error: ErrorShape }
> {
  const { resolveUserLinkedAuthProfile } =
    await import("../agents/auth-profiles/session-override.js");
  params.assertCurrent?.();
  params.defaults.assertCurrent();
  const sessionModel = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  if (!sessionModel) {
    // No configured model: no account to bind; the session is created unpinned.
    return { ok: true, validate: () => undefined };
  }
  const selected = prepareSessionPatchModelSelection({
    cfg: params.cfg,
    agentId: params.agentId,
    selection: {
      ...sessionModel,
      isDefault: params.resetToDefault,
    },
    resetToDefault: params.resetToDefault,
    operatorAuthority: params.operatorAuthority,
  });
  if (!selected.ok) {
    return selected;
  }
  const model = selected.selection;
  const linked = await resolveUserLinkedAuthProfile({
    cfg: resolveModelProviderAuthConfig({
      config: params.cfg,
      provider: model.provider,
      modelId: model.model,
    }),
    agentDir: resolveAgentDir(params.cfg, params.agentId),
    provider: model.provider,
    requesterProfileId: params.defaults.owner,
  });
  const account =
    linked && isUserModelAuthProfileId(linked.profileId)
      ? await prepareUserModelAccountAuthority({
          profileId: params.defaults.owner,
          authProfileId: linked.profileId,
        })
      : undefined;
  params.assertCurrent?.();
  const validate = () => {
    params.defaults.assertCurrent();
    if (linked && isUserModelAuthProfileId(linked.profileId) && !account?.isCurrent()) {
      throw new ModelAccountConnectAuthorityError();
    }
    return selected.validate();
  };
  const error = validate();
  return error ? { ok: false, error } : { ok: true, profileId: linked?.profileId, validate };
}

/** Catalog-owned creations cannot mix independent model or key selections. */
export function resolveSessionCreateCatalogSelectionError(
  params: Pick<SessionsCreateParams, "catalogId" | "model" | "agentRuntime" | "key">,
): ErrorShape | undefined {
  const catalogId = normalizeOptionalString(params.catalogId);
  const conflict = params.model
    ? "model"
    : params.agentRuntime
      ? "agentRuntime"
      : params.key
        ? "key"
        : undefined;
  return catalogId && conflict
    ? errorShape(ErrorCodes.INVALID_REQUEST, `sessions.create catalogId cannot include ${conflict}`)
    : undefined;
}

export async function resolveSessionForkAdmission(params: {
  explicitChatFork: boolean;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: SessionEntry;
  loadGatewayModelCatalogSnapshot?: () => Promise<ModelCatalogSnapshot>;
}): Promise<SessionForkAdmission> {
  const childModel = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  if (!childModel) {
    return { enforceTokenLimit: true };
  }
  const runtimeId = resolveEffectiveAgentRuntime({
    cfg: params.cfg,
    agentId: params.agentId,
    provider: childModel.provider,
    modelId: childModel.model,
    sessionKey: params.sessionKey,
    sessionEntry: params.entry,
  });
  // The built-in API runner budgets the child's working context at request time.
  // Native sessions may resume their own history; keep their existing admission policy.
  if (
    params.explicitChatFork &&
    runtimeId === "openclaw" &&
    !isCliProvider(childModel.provider, params.cfg)
  ) {
    return { enforceTokenLimit: false };
  }
  const childCatalog = params.loadGatewayModelCatalogSnapshot
    ? await params.loadGatewayModelCatalogSnapshot()
    : undefined;
  const childLogicalEntry = findModelCatalogEntry(childCatalog?.entries ?? [], {
    provider: childModel.provider,
    modelId: childModel.model,
  });
  const childCatalogEntry =
    childLogicalEntry && childCatalog
      ? selectModelCatalogRuntimeEntry({
          entry: childLogicalEntry,
          routeVariants: childCatalog.routeVariants,
          runtimeId,
          allowApiFallback: false,
        }).entry
      : undefined;
  const childContextWindow = resolveModelContextWindowProfile({
    catalogEntry: childCatalogEntry,
    selected: params.entry.contextWindow,
  });
  const resolvedForkMaxTokens = resolveContextTokensForModel({
    cfg: params.cfg,
    provider: childModel.provider,
    model: childModel.model,
    modelContextTokens: childCatalogEntry?.contextTokens,
    modelContextWindow: childContextWindow.contextTokens,
    allowCacheLookup: false,
  });
  return {
    enforceTokenLimit: true,
    maxTokens: childContextWindow.contextTokens
      ? Math.min(
          resolvedForkMaxTokens ?? childContextWindow.contextTokens,
          childContextWindow.contextTokens,
        )
      : resolvedForkMaxTokens,
  };
}
