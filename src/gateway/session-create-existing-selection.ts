import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { type FastMode, normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  missingScopeErrorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentConfig, resolveAgentDir } from "../agents/agent-scope.js";
import { prepareAuthProfileProvider } from "../agents/auth-profiles/store-runtime.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  resolveDefaultModelForAgent,
  resolveSubagentConfiguredModelSelection,
} from "../agents/model-selection.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSubagentSessionKey } from "../routing/session-key.js";
import { shouldPreserveSessionAuthProfileOverride } from "../sessions/auth-profile-preservation.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import { resolveSessionPatchModelSelection } from "./server-methods/sessions-patch-model-selection.js";
import { resolveAttendedSessionPermissionDefault } from "./session-create-permission-default.js";
import type { CreateGatewaySessionParams } from "./session-create-service.types.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";

/** Project requested settings without turning omitted fields into clearing mutations. */
export function buildSessionCreateSettingsPatch(
  params: Pick<
    CreateGatewaySessionParams,
    | "category"
    | "agentRuntime"
    | "cyberAccessProgram"
    | "toolOverrides"
    | "communication"
    | "permissionMode"
  >,
  selected: {
    key: string;
    label?: string;
    model?: string;
    contextWindow?: string;
    thinkingLevel?: string;
    fastMode?: FastMode;
  },
) {
  // Patch appliers read key presence as caller intent (present = change, null = clear).
  // Omitted model/context/effort fields must stay absent to retain selection state.
  return {
    key: selected.key,
    label: selected.label,
    category: normalizeOptionalString(params.category),
    ...(selected.model ? { model: selected.model } : {}),
    ...(params.agentRuntime !== undefined ? { agentRuntime: params.agentRuntime } : {}),
    ...(selected.contextWindow ? { contextWindow: selected.contextWindow } : {}),
    ...(selected.thinkingLevel ? { thinkingLevel: selected.thinkingLevel } : {}),
    ...(params.cyberAccessProgram !== undefined
      ? { cyberAccessProgram: params.cyberAccessProgram }
      : {}),
    ...(selected.fastMode !== undefined ? { fastMode: selected.fastMode } : {}),
    ...(params.toolOverrides !== undefined ? { toolOverrides: params.toolOverrides } : {}),
    ...(params.communication !== undefined ? { communication: params.communication } : {}),
    ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
  };
}

/** Creation can adopt a key, but only an explicit settings mutation can replace its policy. */
export function sessionCreatePolicyAdoptionError(
  existing: SessionEntry | undefined,
  projected: SessionEntry,
  requested: Pick<Partial<SessionEntry>, "toolOverrides" | "communication">,
): string | undefined {
  if (existing) {
    for (const field of ["toolOverrides", "communication"] as const) {
      if (
        requested[field] !== undefined &&
        stableStringify(existing[field]) !== stableStringify(projected[field])
      ) {
        return "sessions.create " + field + " requires a new session";
      }
    }
  }
  return undefined;
}

async function existingSessionSelectionWouldChange(params: {
  agentId: string;
  cfg: OpenClawConfig;
  catalogModel?: string;
  defaultModel: string | undefined;
  defaultProvider: string;
  existingEntry: SessionEntry;
  loadGatewayModelCatalogSnapshot?: () => Promise<ModelCatalogSnapshot>;
  requestedModel?: string;
  requestedAgentRuntime?: string;
  requestedContextWindow?: string;
  requestedCyberAccessProgram?: SessionEntry["cyberAccessProgram"] | null;
  requestedFastMode?: FastMode;
  requestedThinkingLevel?: string;
  subagentModelHint?: string;
}): Promise<boolean> {
  if (params.catalogModel) {
    // Public catalog creates cannot include a key, and the service rejects
    // catalog targets for existing rows. If a trusted caller reaches this,
    // keep catalog-owned model/runtime adoption fail-closed.
    return true;
  }
  if (
    params.requestedAgentRuntime !== undefined &&
    params.requestedAgentRuntime !== params.existingEntry.agentRuntimeOverride
  ) {
    return true;
  }
  if (
    params.requestedCyberAccessProgram !== undefined &&
    (params.requestedCyberAccessProgram ?? undefined) !== params.existingEntry.cyberAccessProgram
  ) {
    return true;
  }
  const requestedThinkingLevel = normalizeOptionalString(params.requestedThinkingLevel);
  const requestedContextWindow = normalizeOptionalString(params.requestedContextWindow);
  if (
    params.requestedFastMode !== undefined &&
    params.requestedFastMode !== params.existingEntry.fastMode
  ) {
    return true;
  }
  if (
    requestedContextWindow &&
    requestedContextWindow !== normalizeOptionalString(params.existingEntry.contextWindow)
  ) {
    return true;
  }
  if (
    requestedThinkingLevel &&
    requestedThinkingLevel !== normalizeOptionalString(params.existingEntry.thinkingLevel)
  ) {
    return true;
  }
  const requestedModel = normalizeOptionalString(params.requestedModel);
  if (!requestedModel) {
    return false;
  }
  if (!params.loadGatewayModelCatalogSnapshot) {
    // Public/TUI model selection paths provide the catalog loader used by the
    // patch resolver. Without it, an existing-row model request cannot prove
    // it is a no-op, so non-admin callers must not reach the mutation path.
    return true;
  }
  const catalog = await params.loadGatewayModelCatalogSnapshot();
  const selectionPolicy = {
    cfg: params.cfg,
    agentId: params.agentId,
    catalog: catalog.entries,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel,
  };
  const resolved = resolveSessionPatchModelSelection({
    ...selectionPolicy,
    raw: requestedModel,
    subagentModelHint: params.subagentModelHint,
  });
  if (!resolved.ok) {
    // Admin callers still receive the precise model error from sessions.patch.
    // Non-admin existing-row creates fail closed before that mutation path.
    return true;
  }
  let existingProvider =
    normalizeOptionalString(params.existingEntry.providerOverride) ?? params.defaultProvider;
  let existingModel =
    normalizeOptionalString(params.existingEntry.modelOverride) ?? params.defaultModel;
  if (!normalizeOptionalString(params.existingEntry.modelOverride) && params.subagentModelHint) {
    const resolvedSubagentDefault = resolveSessionPatchModelSelection({
      ...selectionPolicy,
      raw: params.subagentModelHint,
    });
    if (!resolvedSubagentDefault.ok) {
      return true;
    }
    if (!normalizeOptionalString(params.existingEntry.providerOverride)) {
      existingProvider = resolvedSubagentDefault.provider;
    }
    existingModel = resolvedSubagentDefault.model;
  }
  const existingProfile = normalizeOptionalString(params.existingEntry.authProfileOverride);
  const requestedProfile = normalizeOptionalString(resolved.profile);
  const agentDir = resolveAgentDir(params.cfg, params.agentId);
  const recordedProvider =
    requestedProfile === undefined && existingProfile
      ? await prepareAuthProfileProvider({ agentDir, profileId: existingProfile })
      : undefined;
  const profileWouldChange =
    requestedProfile !== undefined
      ? requestedProfile !== existingProfile
      : existingProfile !== undefined &&
        !shouldPreserveSessionAuthProfileOverride({
          cfg: params.cfg,
          agentDir,
          recordedProvider,
          currentProvider:
            params.existingEntry.providerOverride ??
            params.existingEntry.modelProvider ??
            params.defaultProvider,
          entry: params.existingEntry,
          provider: resolved.provider,
        });
  return (
    resolved.provider !== existingProvider || resolved.model !== existingModel || profileWouldChange
  );
}

/** Select only new attended defaults; retain a guard independent of model selection. */
export function prepareSessionCreatePermissionSelection(
  request: CreateGatewaySessionParams,
  target: {
    agentId: string;
    existingEntry?: SessionEntry;
    creation: CreateGatewaySessionParams["creation"];
    operatorAuthority?: AdmittedRunOperatorAuthority;
  },
):
  | { ok: true; mode?: SessionEntry["permissionMode"]; assertCurrent?: () => void }
  | { ok: false; error: ErrorShape } {
  const authority = target.operatorAuthority;
  if (
    target.existingEntry ||
    request.permissionMode !== undefined ||
    !request.applyAgentPermissionDefault ||
    target.creation?.via !== "operator" ||
    request.fork === true ||
    request.initialEntry ||
    request.catalogTarget ||
    request.authorizedPluginId ||
    !authority
  ) {
    return { ok: true, mode: request.permissionMode };
  }
  const configuredMode = resolveAgentConfig(request.cfg, target.agentId)?.newSessionPermissionMode;
  // Antigravity uses Ask me when selected directly or inherited from the agent.
  // Model and runtime admission still validate the selected route.
  const antigravityRoute =
    request.model !== undefined
      ? (request.agentRuntime === undefined || request.agentRuntime === "antigravity-native") &&
        splitTrailingAuthProfile(request.model).model.startsWith("antigravity-native/")
      : request.agentRuntime === undefined &&
        !request.parentSessionKey &&
        resolveDefaultModelForAgent({ cfg: request.cfg, agentId: target.agentId })?.provider ===
          "antigravity-native";
  const mode =
    antigravityRoute && configuredMode !== "read-only"
      ? "guarded"
      : resolveAttendedSessionPermissionDefault(configuredMode, authority.scopes);
  if (!mode) {
    return { ok: true };
  }
  if (mode === "full" && !authority.scopes.includes(ADMIN_SCOPE)) {
    return {
      ok: false,
      error: missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] }),
    };
  }
  const assertCurrent = () => {
    if (
      resolveAgentConfig(request.getCurrentConfig?.() ?? request.cfg, target.agentId)
        ?.newSessionPermissionMode !== configuredMode
    ) {
      throw new SessionMutationAuthorizationChangedError(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "New-session permission default changed; retry creation.",
          { retryable: true },
        ),
      );
    }
  };
  assertCurrent();
  return { ok: true, mode, assertCurrent };
}

/** Existing-key adoption preserves selection unless the caller can change settings. */
export async function validateExistingSessionCreateSelection(
  request: CreateGatewaySessionParams,
  target: { agentId: string; sessionKey: string; existingEntry: SessionEntry },
): Promise<ErrorShape | undefined> {
  const defaults = resolveDefaultModelForAgent({ cfg: request.cfg, agentId: target.agentId });
  const changed = await existingSessionSelectionWouldChange({
    agentId: target.agentId,
    cfg: request.cfg,
    catalogModel: normalizeOptionalString(request.catalogTarget?.model),
    defaultModel: defaults?.model,
    defaultProvider: defaults?.provider ?? DEFAULT_PROVIDER,
    existingEntry: target.existingEntry,
    loadGatewayModelCatalogSnapshot: request.loadGatewayModelCatalogSnapshot,
    requestedModel: request.model,
    requestedAgentRuntime: request.agentRuntime,
    requestedContextWindow: request.contextWindow,
    requestedCyberAccessProgram: request.cyberAccessProgram,
    requestedFastMode: request.fastMode,
    requestedThinkingLevel: request.thinkingLevel,
    subagentModelHint: isSubagentSessionKey(target.sessionKey)
      ? resolveSubagentConfiguredModelSelection({ cfg: request.cfg, agentId: target.agentId })
      : undefined,
  });
  return changed
    ? missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] })
    : undefined;
}
