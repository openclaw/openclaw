import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { assertMemoryCallerCurrent, prepareMemoryCallerRead } from "./memory-audience.js";
import { bindMemoryProvider } from "./memory-provider-adapter.js";
import type {
  MemoryProviderCapabilities,
  MemoryProviderHandle,
} from "./memory-provider-runtime-types.js";
import type {
  MemoryBackendAccess,
  MemoryCallerContext,
  MemoryProviderOpenParams,
  MemoryProviderOpenResult,
} from "./memory-provider-types.js";
import { runPluginCleanup } from "./plugin-instance-scope.js";
import type { MemoryBackendRegistration } from "./registry-contribution-types.js";

const MEMORY_STORE_FIELD_NAMES = new Set([
  "title",
  "tags",
  "excerpt",
  "kind",
  "subject",
  "attribution",
]);

function isValidStoreFields(
  fields: MemoryProviderCapabilities["storeFields"],
  storeEnabled: boolean,
): boolean {
  if (fields === undefined) {
    return true;
  }
  if (!storeEnabled || !Array.isArray(fields)) {
    return false;
  }
  const seen = new Set<string>();
  return fields.every((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.field !== "string" ||
      !MEMORY_STORE_FIELD_NAMES.has(entry.field) ||
      seen.has(entry.field)
    ) {
      return false;
    }
    seen.add(entry.field);
    return (
      (entry.required === undefined || typeof entry.required === "boolean") &&
      (entry.description === undefined || typeof entry.description === "string") &&
      (entry.values === undefined ||
        (Array.isArray(entry.values) &&
          entry.values.length > 0 &&
          entry.values.every((value: unknown) => typeof value === "string" && value.length > 0)))
    );
  });
}

function isValidMemoryProviderCapabilities(
  capabilities: MemoryProviderCapabilities | undefined,
): capabilities is MemoryProviderCapabilities {
  return (
    Array.isArray(capabilities?.sources) &&
    capabilities.sources.length > 0 &&
    capabilities.sources.every((source) => source === "memory" || source === "sessions") &&
    typeof capabilities.pagination === "boolean" &&
    Array.isArray(capabilities.candidates) &&
    capabilities.candidates.every((kind) => kind === "trigger" || kind === "project") &&
    typeof capabilities.projectFilter === "boolean" &&
    (capabilities.store === undefined || typeof capabilities.store === "boolean") &&
    isValidStoreFields(capabilities.storeFields, capabilities.store === true)
  );
}

export async function waitForMemoryCallerRead(context: MemoryCallerContext): Promise<void> {
  const pending = prepareMemoryCallerRead(context);
  if (pending) {
    await racePromiseWithAbortSignal(pending, context.signal);
  }
  context.assertCurrent();
}

export async function settleMemoryProviderOpen(
  result: MemoryProviderOpenResult,
  providerId: string,
  context: MemoryCallerContext,
  callerContext: MemoryCallerContext,
  runtimeOwner: object,
  phases?: { mark(phase: string): void },
  options?: { readOnly?: boolean },
): Promise<MemoryProviderOpenResult> {
  try {
    phases?.mark("memory.provider-open.revalidate");
    await waitForMemoryCallerRead(context);
    if (
      result.provider &&
      (typeof result.provider.search !== "function" ||
        typeof result.provider.get !== "function" ||
        typeof result.provider.health !== "function" ||
        typeof result.provider.close !== "function" ||
        !isValidMemoryProviderCapabilities(result.provider.capabilities) ||
        result.provider.capabilities.candidates.length > 0 !==
          (typeof result.provider.candidates === "function") ||
        (result.provider.capabilities.store === true) !==
          (typeof result.provider.store === "function"))
    ) {
      throw new Error(
        "memory provider must implement search, get, health, close, and valid capabilities with matching candidates and store",
      );
    }
  } catch (error) {
    if (result.provider && typeof result.provider.close === "function") {
      phases?.mark("memory.provider-open.close");
      await runPluginCleanup(result.provider, () => result.provider!.close());
    }
    throw error;
  }
  phases?.mark("memory.provider-open.bind");
  return {
    ...result,
    provider: result.provider
      ? bindMemoryProvider(result.provider, providerId, callerContext, runtimeOwner, options)
      : null,
  };
}

export function createMemoryBackendAccess(
  backends: readonly MemoryBackendRegistration[],
  params: MemoryProviderOpenParams,
) {
  const caller = params.context;
  const { authority } = caller;
  const callerContext: MemoryCallerContext = Object.freeze({
    authority: Object.freeze(
      authority.kind === "operator"
        ? { ...authority, scopes: Object.freeze([...authority.scopes]) }
        : authority.kind === "session" && authority.conversationRecall
          ? { ...authority, conversationRecall: Object.freeze({ ...authority.conversationRecall }) }
          : { ...authority },
    ),
    ...(caller.signal ? { signal: caller.signal } : {}),
    assertCurrent: () => caller.assertCurrent(),
  });
  const context: MemoryCallerContext = Object.freeze({
    ...callerContext,
    assertCurrent: () => assertMemoryCallerCurrent(callerContext),
  });
  const { cfg, agentId, purpose } = params;
  let open = true;
  const leases = new Set<MemoryProviderHandle>();
  const access: MemoryBackendAccess = {
    list: () =>
      backends.map(({ pluginId, pluginName }) => ({
        id: pluginId,
        ...(pluginName ? { name: pluginName } : {}),
      })),
    async open(backendId) {
      if (!open) {
        throw new Error("memory backend access ended with the memory slot owner's lease");
      }
      const backend = backends.find((entry) => entry.pluginId === backendId);
      if (!backend) {
        return { provider: null, error: `memory backend "${backendId}" is not loaded` };
      }
      await waitForMemoryCallerRead(context);
      const opened = await backend.providerRuntime.open({
        cfg,
        agentId,
        context,
        ...(purpose ? { purpose } : {}),
      });
      const result = await settleMemoryProviderOpen(
        opened,
        backendId,
        context,
        callerContext,
        backend.instanceOwner ?? backend.providerRuntime,
        undefined,
        { readOnly: purpose === "status" },
      );
      if (result.provider) {
        if (!open) {
          await result.provider.close();
          throw new Error("memory backend access ended with the memory slot owner's lease");
        }
        leases.add(result.provider);
      }
      return { ...result, providerId: backendId, adapter: backend.adapter ?? "native" };
    },
  };
  const end = async () => {
    open = false;
    const pending = [...leases];
    leases.clear();
    await Promise.allSettled(pending.map((lease) => lease.close()));
  };
  return { access, end };
}
