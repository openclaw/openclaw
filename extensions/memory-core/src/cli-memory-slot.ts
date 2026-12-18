import {
  formatErrorMessage,
  getMemoryEmbeddingCommandSecretTargetIds,
  resolveCommandSecretRefsViaGateway,
} from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { getActiveMemoryProvider, type MemoryHealth } from "openclaw/plugin-sdk/memory-host-search";
import { normalizePluginsConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export async function loadMemoryCommandConfig(
  commandName: string,
  mode?: "enforce_resolved" | "read_only_status",
  providedConfig?: OpenClawConfig,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const targetIds = getMemoryEmbeddingCommandSecretTargetIds(providedConfig);
  const config =
    providedConfig ?? (await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })());
  signal?.throwIfAborted();
  try {
    const { resolvedConfig, diagnostics, hadUnresolvedTargets } =
      await resolveCommandSecretRefsViaGateway({
        config,
        commandName,
        targetIds,
        ...(mode ? { mode } : {}),
      });
    signal?.throwIfAborted();
    if (hadUnresolvedTargets && resolveForeignMemorySlotOwner(config)) {
      throw new Error(diagnostics.join("\n"));
    }
    return { config: resolvedConfig, diagnostics };
  } catch (error) {
    signal?.throwIfAborted();
    const { code, ownerKind, ownerId, paths } = asNullableRecord(error) ?? {};
    const message = formatErrorMessage(error);
    if (
      mode !== "read_only_status" ||
      resolveForeignMemorySlotOwner(config) ||
      (ownerKind === "capability" &&
        typeof ownerId === "string" &&
        ownerId.startsWith("memory-provider:")) ||
      (Array.isArray(paths) &&
        paths.some(
          (entry) => typeof entry === "string" && entry.includes("memory.search.remote.apiKey"),
        )) ||
      message.includes("capability:memory-provider:") ||
      (code !== "SECRET_SURFACE_UNAVAILABLE" && !message.includes("SECRET_SURFACE_UNAVAILABLE"))
    ) {
      throw error;
    }
    return {
      config,
      diagnostics: [
        `${commandName}: ${message}; continuing with degraded read-only config so healthy memory surfaces remain visible.`,
      ],
    };
  }
}

export type SelectedMemoryProviderStatus = {
  agentId: string;
  provider: string;
  health: MemoryHealth;
  memoryCore: "consolidation-sidecar";
};

export function resolveForeignMemorySlotOwner(cfg: OpenClawConfig): string | undefined {
  const owner = normalizePluginsConfig(cfg.plugins).slots.memory;
  return typeof owner === "string" && owner !== "memory-core" ? owner : undefined;
}

export function formatMemoryCoreSidecarNotice(owner: string): string {
  return `Memory Core is running as the consolidation sidecar; plugins.slots.memory selects "${owner}". This command acts on Memory Core's sidecar index, not the agent's selected memory.`;
}

export async function readSelectedMemoryProviderStatus(params: {
  cfg: OpenClawConfig;
  agentId: string;
  owner: string;
}): Promise<SelectedMemoryProviderStatus> {
  const { cfg, agentId, owner } = params;
  let provider: Awaited<ReturnType<typeof getActiveMemoryProvider>>["provider"] = null;
  let providerId = owner;
  let health: MemoryHealth;
  try {
    const { config } = await loadMemoryCommandConfig("memory status", "read_only_status", cfg);
    const acquired = await getActiveMemoryProvider({
      cfg: config,
      agentId,
      purpose: "status",
      context: { authority: { kind: "host", operation: "status" }, assertCurrent() {} },
    });
    provider = acquired.provider;
    health = provider
      ? await provider.health()
      : { status: "unavailable", message: acquired.error ?? "memory provider unavailable" };
    providerId = acquired.providerId ?? owner;
  } catch (error) {
    health = { status: "unavailable", message: formatErrorMessage(error) };
  } finally {
    await provider?.close().catch(() => {});
  }
  return { agentId, provider: providerId, health, memoryCore: "consolidation-sidecar" };
}
