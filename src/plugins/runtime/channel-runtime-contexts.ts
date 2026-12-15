import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  ChannelRuntimeContextEvent,
  ChannelRuntimeContextKey,
  ChannelRuntimeContextRegistry,
} from "../../channels/plugins/channel-runtime-surface.types.js";
import { createSubsystemLogger } from "../../logging.js";

type StoredRuntimeContext = {
  token: symbol;
  context: unknown;
};

const log = createSubsystemLogger("plugins/runtime-channel");

function normalizeRuntimeContextKey(params: ChannelRuntimeContextKey): {
  mapKey: string;
  normalizedKey: ChannelRuntimeContextEvent["key"];
} | null {
  const channelId = normalizeOptionalString(params.channelId);
  const capability = normalizeOptionalString(params.capability);
  const accountId = normalizeOptionalString(params.accountId) ?? "";
  if (!channelId || !capability) {
    return null;
  }
  return {
    mapKey: `${channelId}\u0000${accountId}\u0000${capability}`,
    normalizedKey: {
      channelId,
      capability,
      ...(accountId ? { accountId } : {}),
    },
  };
}

export type ChannelRuntimeContextsDonor = (
  key: ChannelRuntimeContextKey,
) =>
  | ChannelRuntimeContextRegistry
  | readonly (ChannelRuntimeContextRegistry | undefined)[]
  | undefined;

/**
 * Creates a channel runtime context registry. When `options.donor` is provided,
 * `get()` falls back to the donor on a local miss; `watch()` observes only local
 * registrations and disposals and never forwards donor lifecycle events.
 */
export function createChannelRuntimeContextRegistry(options?: {
  donor?: ChannelRuntimeContextsDonor;
}): ChannelRuntimeContextRegistry {
  const runtimeContexts = new Map<string, StoredRuntimeContext>();
  let resolving = false;
  const runtimeContextWatchers = new Set<{
    filter: {
      channelId?: string;
      accountId?: string;
      capability?: string;
    };
    onEvent: (event: ChannelRuntimeContextEvent) => void;
  }>();
  const emitRuntimeContextEvent = (event: ChannelRuntimeContextEvent) => {
    for (const watcher of runtimeContextWatchers) {
      const { channelId, accountId, capability } = watcher.filter;
      if (
        (channelId && channelId !== event.key.channelId) ||
        (accountId !== undefined && accountId !== (event.key.accountId ?? "")) ||
        (capability && capability !== event.key.capability)
      ) {
        continue;
      }
      try {
        watcher.onEvent(event);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error(
          `runtime context watcher failed during ${event.type} ` +
            `channel=${event.key.channelId} capability=${event.key.capability}` +
            (event.key.accountId ? ` account=${event.key.accountId}` : "") +
            `: ${message}`,
        );
      }
    }
  };
  const registry: ChannelRuntimeContextRegistry = {
    register: (params) => {
      const normalized = normalizeRuntimeContextKey(params);
      if (!normalized || params.abortSignal?.aborted) {
        return { dispose: () => {} };
      }
      const token = Symbol(normalized.mapKey);
      const dispose = () => {
        params.abortSignal?.removeEventListener("abort", dispose);
        const current = runtimeContexts.get(normalized.mapKey);
        if (!current || current.token !== token) {
          return;
        }
        runtimeContexts.delete(normalized.mapKey);
        emitRuntimeContextEvent({
          type: "unregistered",
          key: normalized.normalizedKey,
        });
      };
      params.abortSignal?.addEventListener("abort", dispose, { once: true });
      runtimeContexts.set(normalized.mapKey, {
        token,
        context: params.context,
      });
      emitRuntimeContextEvent({
        type: "registered",
        key: normalized.normalizedKey,
        context: params.context,
      });
      return { dispose };
    },
    get: (params) => {
      const normalized = normalizeRuntimeContextKey(params);
      if (!normalized) {
        return undefined;
      }
      const local = runtimeContexts.get(normalized.mapKey);
      if (local) {
        return local.context as never;
      }
      if (!resolving && options?.donor) {
        resolving = true;
        try {
          const resolved = options.donor(normalized.normalizedKey);
          if (!resolved) {
            return undefined;
          }
          if ("get" in resolved) {
            return resolved !== registry ? resolved.get(params) : undefined;
          }
          for (const donor of resolved) {
            if (!donor || donor === registry) {
              continue;
            }
            const value = donor.get(params);
            if (value !== undefined) {
              return value as never;
            }
          }
          return undefined;
        } finally {
          resolving = false;
        }
      }
      return undefined;
    },
    watch: (params) => {
      const watcher = {
        filter: {
          ...(params.channelId?.trim() ? { channelId: params.channelId.trim() } : {}),
          ...(params.accountId != null ? { accountId: params.accountId.trim() } : {}),
          ...(params.capability?.trim() ? { capability: params.capability.trim() } : {}),
        },
        onEvent: params.onEvent,
      };
      runtimeContextWatchers.add(watcher);
      return () => {
        runtimeContextWatchers.delete(watcher);
      };
    },
  };
  return registry;
}
