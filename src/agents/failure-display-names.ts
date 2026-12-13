/** Display names for the provider and model named in a failed-reply notice. */
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  findSnapshotModelDisplayNameRuntime,
  getCurrentPluginMetadataSnapshotRuntime,
} from "../plugins/plugin-metadata-snapshot.runtime.js";
import { resolveAuthoredProviderDisplayName } from "./provider-display-name.js";

/** A failed reply reads the selected route's names without starting discovery. */
export function resolveFailureDisplayNames(params: {
  cfg: OpenClawConfig | undefined;
  provider?: string;
  model?: string;
}): { provider?: string; model?: string } {
  try {
    const provider = normalizeOptionalString(params.provider);
    if (!provider) {
      return {};
    }
    const cfg = params.cfg ?? runtimeConfigPublication.current?.config;
    const snapshot = getCurrentPluginMetadataSnapshotRuntime({
      config: cfg,
      allowWorkspaceScopedSnapshot: true,
    });
    const providerName = resolveAuthoredProviderDisplayName(provider, {
      config: cfg,
      owners: snapshot?.owners ?? {},
    });
    const model = normalizeOptionalString(params.model);
    let modelName =
      model &&
      snapshot &&
      findSnapshotModelDisplayNameRuntime(snapshot, cfg ?? {}, provider, model);
    if (model && !modelName) {
      const row = findConfiguredProviderModel(
        resolveMergedModelProviderConfig(cfg, provider),
        provider,
        model,
      );
      // Configuration can default a missing name to the id.
      modelName = row && row.name !== row.id ? row.name : undefined;
    }
    return {
      ...(providerName ? { provider: providerName } : {}),
      ...(modelName ? { model: modelName } : {}),
    };
  } catch {
    return {};
  }
}
