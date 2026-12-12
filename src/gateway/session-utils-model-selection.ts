import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelManifestNormalizationContext } from "../agents/model-ref-shared.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveDirectStoredModelOverride,
  resolveStoredModelOverrideCore,
  type StoredModelOverride,
} from "../sessions/stored-model-overrides.js";
import type {
  GatewaySessionModelSource,
  SessionListRowContext,
} from "./session-utils-contracts.js";

export function resolveSessionSelectedModelRef(
  params: {
    cfg: OpenClawConfig;
    source: GatewaySessionModelSource;
    agentId: string;
    sessionKey?: string;
    rowContext?: Pick<SessionListRowContext, "configuredDefaultModelByAgent">;
    allowPluginNormalization?: boolean;
    /** Null records a worker-prepared absence; undefined retains final-authority reads. */
    preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
    acpOwned?: boolean;
  } & ModelManifestNormalizationContext,
):
  | (NonNullable<ReturnType<typeof resolveSessionConfiguredDefault>> & {
      storedOverrideSource: StoredModelOverride["source"] | null;
    })
  | undefined {
  // Native ownership remains session-specific even when configured defaults are shared.
  const ownership =
    params.preparedRuntimeOwnership === undefined
      ? readSessionRuntimeOwnership({
          config: params.cfg,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionEntry: params.source.entry,
        })
      : params.preparedRuntimeOwnership;
  if (ownership?.modelRef) {
    return { ...ownership.modelRef, storedOverrideSource: null };
  }
  const configuredDefault = resolveSessionConfiguredDefault(params.cfg, params.agentId, {
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
    configuredDefaultModelByAgent: params.rowContext?.configuredDefaultModelByAgent,
  });
  if (params.acpOwned) {
    const direct = resolveDirectStoredModelOverride({
      sessionEntry: params.source.entry,
      defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
      allowPluginNormalization: params.allowPluginNormalization,
      manifestPlugins: params.manifestPlugins,
    });
    return direct
      ? {
          provider: direct.provider ?? configuredDefault?.provider ?? DEFAULT_PROVIDER,
          model: direct.model,
          storedOverrideSource: direct.source,
        }
      : undefined;
  }
  const storedOverride = resolveStoredModelOverrideCore({
    // A prepared miss is authoritative; the presentation store can contain another owner's alias.
    loadSessionEntry: params.source.readSourceEntry,
    sessionEntry: params.source.entry,
    sessionKey: params.sessionKey,
    parentSessionKey: params.source.entry?.parentSessionKey,
    defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  });
  if (!storedOverride) {
    // No stored and no configured model: the session has none.
    return configuredDefault && { ...configuredDefault, storedOverrideSource: null };
  }
  return {
    provider: storedOverride.provider ?? configuredDefault?.provider ?? DEFAULT_PROVIDER,
    model: storedOverride.model,
    storedOverrideSource: storedOverride.source,
  };
}

/** Ordinary preparation reads native ownership through the harness's worker-owned contract. */
export async function resolveSessionSelectedModelRefAsync(
  params: Omit<Parameters<typeof resolveSessionSelectedModelRef>[0], "preparedRuntimeOwnership"> & {
    assertCurrent?: () => void;
  },
): Promise<ReturnType<typeof resolveSessionSelectedModelRef>> {
  const ownership = await readSessionRuntimeOwnershipAsync({
    config: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionEntry: params.source.entry,
    assertCurrent: params.assertCurrent,
  });
  params.assertCurrent?.();
  return resolveSessionSelectedModelRef({ ...params, preparedRuntimeOwnership: ownership ?? null });
}
