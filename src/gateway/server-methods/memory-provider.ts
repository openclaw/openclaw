import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { assertAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { AgentSelectionRequiredError } from "../../agents/agent-scope-config.js";
import { listAgentIds, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { MemorySearchRequest } from "../../plugins/memory-provider-runtime-types.js";
import type { MemoryCallerContext } from "../../plugins/memory-provider-types.js";
import { getActiveMemoryProviderCore } from "../../plugins/memory-runtime.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { hasMultipleResidentSessionSharingIdentities } from "../../state/user-profile-list.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import type { OperatorRunRecoverySnapshot } from "../operator-run-recovery-source.codec.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import { refuseAgentOutsideRole } from "./agent-id-shared.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

function requireNonEmptyStringIfPresent(value: unknown, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function requireNumberIfPresent(value: unknown, name: string, integer = false): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (integer && (!Number.isInteger(value) || value < 1))
  ) {
    throw new TypeError(`${name} must be a ${integer ? "positive integer" : "finite number"}`);
  }
  return value;
}

function requireSourcesIfPresent(value: unknown): MemorySearchRequest["sources"] {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("sources must be a non-empty array of memory or sessions");
  }
  return value.map((source: unknown) => {
    if (source !== "memory" && source !== "sessions") {
      throw new TypeError("sources must contain only memory or sessions");
    }
    return source;
  });
}

function parseOperation(method: string, params: Record<string, unknown>) {
  if (method === "memory.search") {
    const query = requireNonEmptyStringIfPresent(params.query, "query")?.trim();
    if (!query) {
      throw new TypeError("query must be a non-empty string");
    }
    return {
      kind: "search" as const,
      input: {
        query,
        maxResults: Math.min(
          50,
          requireNumberIfPresent(params.maxResults, "maxResults", true) ?? 20,
        ),
        minScore: requireNumberIfPresent(params.minScore, "minScore"),
        cursor: requireNonEmptyStringIfPresent(params.cursor, "cursor"),
        sources: requireSourcesIfPresent(params.sources),
      },
    };
  }
  if (method === "memory.get") {
    const record = params.reference;
    if (!isRecord(record)) {
      throw new TypeError("reference must be a provider-scoped memory reference");
    }
    const providerId = requireNonEmptyStringIfPresent(record.providerId, "reference.providerId");
    const id = requireNonEmptyStringIfPresent(record.id, "reference.id");
    if (!providerId || !id) {
      throw new TypeError("reference.providerId and reference.id are required");
    }
    return {
      kind: "get" as const,
      input: {
        reference: {
          providerId,
          id,
          revision: requireNonEmptyStringIfPresent(record.revision, "reference.revision"),
          fragment: requireNonEmptyStringIfPresent(record.fragment, "reference.fragment"),
        },
        from: requireNumberIfPresent(params.from, "from", true),
        lines: requireNumberIfPresent(params.lines, "lines", true),
      },
    };
  }
  return { kind: "health" as const };
}

async function captureMemoryReadAuthority(
  options: Pick<
    GatewayRequestHandlerOptions,
    "client" | "context" | "signal" | "hasCurrentClientAuthority"
  >,
  assertRequestCurrent: () => void,
): Promise<{
  scopes: readonly string[];
  signal?: AbortSignal;
  assertCurrent: () => void;
  release: () => void;
}> {
  const { client, context, signal, hasCurrentClientAuthority } = options;
  if (isSyntheticGatewayCaller(client) || client?.internal?.remoteIngressPrincipal) {
    const captured = await prepareGatewayOperatorRunAuthority({
      client,
      context,
      hasCurrentClientAuthority,
      invocationAuthority: { assertCurrent: assertRequestCurrent, signal },
    });
    if (!captured) {
      throw new Error("Memory provider reads require current operator authority");
    }
    return {
      scopes: captured.authority.scopes,
      signal: captured.authority.signal,
      assertCurrent: () => {
        assertRequestCurrent();
        assertAdmittedRunOperatorAuthority(captured.authority);
        captured.authority.signal?.throwIfAborted();
      },
      release: captured.release,
    };
  }
  if (client?.connect?.role !== "operator" || !client.connId) {
    throw new Error("Memory provider reads require an authenticated operator connection");
  }
  return {
    scopes: [...(client.connect.scopes ?? [])],
    assertCurrent: assertRequestCurrent,
    release: () => {},
  };
}

function assertOperatorMemoryAccess(params: {
  operation: "search" | "get" | "health";
  scopes: readonly string[];
}): void {
  if (
    params.operation !== "health" &&
    !params.scopes.includes(ADMIN_SCOPE) &&
    hasMultipleResidentSessionSharingIdentities()
  ) {
    throw new Error(
      "On a shared Gateway, reading an agent's private memory requires an administrator.",
    );
  }
}

export async function prepareMemoryProviderRead(
  options: Pick<
    GatewayRequestHandlerOptions,
    "client" | "context" | "signal" | "hasCurrentClientAuthority"
  > & {
    agentId?: unknown;
    operation: "search" | "get" | "health";
    assertInvocationCurrent?: () => void;
  },
) {
  const { client, signal } = options;
  const cfg = options.context.getRuntimeConfig();
  let agentId: string;
  try {
    const requested = requireNonEmptyStringIfPresent(options.agentId, "agentId");
    if (requested !== undefined) {
      agentId = normalizeAgentId(requested);
      if (normalizeAgentId(`${requested}a`) === "a" || !listAgentIds(cfg).includes(agentId)) {
        throw new TypeError("unknown agentId");
      }
    } else {
      agentId = resolveDefaultAgentId(cfg, {
        surface: "memory provider",
        hint: "Pass agentId to select a configured agent.",
      });
    }
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof AgentSelectionRequiredError)) {
      throw error;
    }
    return { error: errorShape(ErrorCodes.INVALID_REQUEST, error.message) };
  }
  let refusal: ReturnType<typeof errorShape> | undefined;
  refuseAgentOutsideRole(client, cfg, agentId, (_ok, _payload, error) => {
    refusal = error;
  });
  if (refusal) {
    return { error: refusal };
  }
  let open = true;
  let captured: Awaited<ReturnType<typeof captureMemoryReadAuthority>> | undefined;
  const close = () => {
    if (!open) {
      return;
    }
    open = false;
    captured?.release();
  };
  const assertRequestCurrent = () => {
    signal?.throwIfAborted();
    client?.connectionSignal?.throwIfAborted();
    if (!open) {
      throw new Error("Memory request ended. Start a new request to retry.");
    }
    options.assertInvocationCurrent?.();
  };
  try {
    assertRequestCurrent();
    captured = await captureMemoryReadAuthority(options, assertRequestCurrent);
    assertOperatorMemoryAccess({ operation: options.operation, scopes: captured.scopes });
    const assertCurrent = captured.assertCurrent;
    assertCurrent();
    const context: MemoryCallerContext = {
      authority: { kind: "operator", scopes: captured.scopes, connId: client?.connId },
      assertCurrent,
      signal:
        captured.signal && signal
          ? AbortSignal.any([captured.signal, signal])
          : (captured.signal ?? signal),
    };
    return { cfg, agentId, context, close };
  } catch (error) {
    close();
    return { error: errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)) };
  }
}

type HistoryImportAdmission = {
  agents: string[];
  snapshot: OperatorRunRecoverySnapshot;
};

const historyImportAdmissions = async (assertCurrent: () => void) => {
  const { createCorePluginStateKeyedStoreV2 } =
    await import("../../plugin-state/plugin-state-store.js");
  return createCorePluginStateKeyedStoreV2<HistoryImportAdmission>(
    {
      ownerId: "core:memory-history-import",
      namespace: "sources",
      maxEntries: 4096,
      overflowPolicy: "reject-new",
    },
    { assertCurrent },
  );
};

export async function admitMemoryHistoryImport(params: {
  requestId: string;
  agentIds: string[];
  initialAgentIds?: string[];
  initialPrivateHistoryAgentIds?: string[];
}) {
  if (params.agentIds.length === 0 && !params.initialAgentIds) {
    return undefined;
  }
  const [{ captureAmbientGatewayOperatorAuthority }, { resolveInProcessGatewayDispatch }] =
    await Promise.all([
      import("../operator-invocation-authority.js"),
      import("../server-plugin-in-process-authority.js"),
    ]);
  const captured = await captureAmbientGatewayOperatorAuthority({
    missingBindingError: () => new Error("Start the memory import from Memory settings."),
    retainInherited: true,
  });
  try {
    const authority = captured.authority;
    const snapshot = authority?.recoverySnapshot;
    if (!authority || (params.agentIds.length > 0 && !snapshot)) {
      const reason =
        "This connection cannot authorize a background history import. Reconnect and retry from Memory settings.";
      if (authority && !params.initialAgentIds) {
        return new Map(params.agentIds.map((agentId) => [agentId, reason]));
      }
      throw new Error(reason);
    }
    if (params.initialAgentIds && !authority.scopes.includes(ADMIN_SCOPE)) {
      throw new Error("Starting a memory switch requires administrator authority.");
    }
    const agents: string[] = [];
    const refused = new Map<string, string>();
    for (const agentId of new Set(params.agentIds)) {
      const dispatch = resolveInProcessGatewayDispatch(
        "memory.get",
        { agentId },
        {
          syntheticScopes: ["operator.read"],
          syntheticScopeMode: "minimum",
        },
      );
      const admitted = await prepareMemoryProviderRead({
        client: dispatch.operatorSourceClient,
        context: dispatch.context,
        hasCurrentClientAuthority: dispatch.hasCurrentClientAuthority,
        agentId,
        operation: "get",
        assertInvocationCurrent: () => {
          dispatch.assertContextCurrent();
          dispatch.assertInvocationCurrent();
        },
      });
      if (admitted.error && !params.initialAgentIds) {
        refused.set(agentId, admitted.error.message);
        continue;
      }
      if (admitted.error) {
        throw new Error(admitted.error.message);
      }
      admitted.close();
      agents.push(agentId);
    }
    const assertCurrent = () => {
      captured.assertInvocationCurrent?.();
      assertAdmittedRunOperatorAuthority(authority);
      authority.signal?.throwIfAborted();
    };
    if (agents.length && snapshot) {
      await (
        await historyImportAdmissions(assertCurrent)
      ).register(params.requestId, { agents, snapshot }, { ttlMs: 7 * 24 * 60 * 60_000 });
    }
    if (params.initialAgentIds) {
      const { createPluginStateKeyedStoreV2 } =
        await import("../../plugin-state/plugin-state-store.js");
      await createPluginStateKeyedStoreV2(
        "knowledge",
        { namespace: "memory-import-progress", retention: "retained" },
        { assertCurrent },
      ).register("switch", {
        id: params.requestId,
        agents: params.initialAgentIds.map((id) => ({
          id,
          status: "pending",
          sources: [
            "memory-md",
            "lancedb",
            "daily-notes",
            ...(agents.includes(id) ? ["sessions"] : []),
          ],
          ...(agents.includes(id)
            ? { privateOnly: params.initialPrivateHistoryAgentIds?.includes(id) ?? true }
            : {}),
        })),
      });
    }
    return refused;
  } finally {
    captured.release?.();
  }
}

export async function runWithMemoryHistoryImportAdmission<T>(
  params: {
    requestId: string;
    agentId: string;
    signal?: AbortSignal;
  },
  run: () => Promise<T>,
): Promise<T> {
  const [
    { getPluginRuntimeGatewayRequestScope },
    { restoreGatewayOperatorSource },
    { runWithOperatorToolGatewayAuthority },
  ] = await Promise.all([
    import("../../plugins/runtime/gateway-request-scope.js"),
    import("../operator-run-recovery.js"),
    import("../operator-tool-gateway-authority.js"),
  ]);
  const scope = getPluginRuntimeGatewayRequestScope();
  const context = scope?.resolveGatewayContext?.() ?? scope?.context;
  if (!context) {
    throw new Error("History import requires its current Gateway.");
  }
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    scope?.signal?.throwIfAborted();
    if (scope?.resolveGatewayContext && scope.resolveGatewayContext() !== context) {
      throw new Error("The Gateway changed. Retry the memory import.");
    }
  };
  const accepted = await (await historyImportAdmissions(assertCurrent)).lookup(params.requestId);
  if (!accepted || !accepted.agents.includes(params.agentId)) {
    const message = "The history import needs permission again. Retry it from Memory settings.";
    const { memoryImportResult } = await import("../../agents/knowledge-scribe-scope.js");
    memoryImportResult.getStore()?.(false, message);
    throw new Error(message);
  }
  const restored = await restoreGatewayOperatorSource({
    snapshot: accepted.snapshot,
    agentId: params.agentId,
    context,
    assertCurrent,
  }).catch(async (error: unknown) => {
    const { OperatorRefusalError } = await import("../operator-refusal.js");
    if (error instanceof OperatorRefusalError) {
      const { memoryImportResult } = await import("../../agents/knowledge-scribe-scope.js");
      memoryImportResult.getStore()?.(false, error.message);
    }
    throw error;
  });
  try {
    const signal = AbortSignal.any([
      ...(params.signal ? [params.signal] : []),
      ...(restored.authority.signal ? [restored.authority.signal] : []),
    ]);
    return await runWithOperatorToolGatewayAuthority(
      {
        authenticatedUserProfile: restored.authenticatedUserProfile,
        operatorRoleActor: { kind: "operator", profileId: restored.authority.profileId },
        operatorRunAuthority: restored.authority,
        scopes: restored.authority.scopes,
        signal,
        assertCurrent: () => {
          assertCurrent();
          assertAdmittedRunOperatorAuthority(restored.authority);
          signal.throwIfAborted();
        },
      },
      run,
    );
  } finally {
    restored.release();
  }
}

async function handleMemoryProviderRequest(options: GatewayRequestHandlerOptions) {
  const { params, req, respond } = options;
  let operation: ReturnType<typeof parseOperation>;
  try {
    operation = parseOperation(req.method, params);
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
    return;
  }
  const admitted = await prepareMemoryProviderRead({
    ...options,
    agentId: params.agentId,
    operation: operation.kind,
  });
  if (admitted.error) {
    respond(false, undefined, admitted.error);
    return;
  }
  let provider: Awaited<ReturnType<typeof getActiveMemoryProviderCore>>["provider"] = null;
  try {
    const acquired = await getActiveMemoryProviderCore({
      cfg: admitted.cfg,
      agentId: admitted.agentId,
      purpose: operation.kind === "search" ? "default" : "cli",
      context: admitted.context,
    });
    provider = acquired.provider;
    if (!provider) {
      throw new Error(acquired.error ?? "Memory provider unavailable");
    }
    const result =
      operation.kind === "search"
        ? await provider.search(operation.input)
        : operation.kind === "get"
          ? await provider.get(operation.input)
          : await provider.health();
    admitted.context.assertCurrent();
    respond(
      true,
      { version: 2, agentId: admitted.agentId, providerId: acquired.providerId, ...result },
      undefined,
    );
  } catch (error) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)));
  } finally {
    try {
      admitted.close();
    } finally {
      await provider?.close();
    }
  }
}

export const memoryProviderHandlers = {
  "memory.search": handleMemoryProviderRequest,
  "memory.get": handleMemoryProviderRequest,
  "memory.status": handleMemoryProviderRequest,
} satisfies GatewayRequestHandlers;
