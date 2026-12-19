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
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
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
    const method = options.operation === "health" ? "memory.status" : `memory.${options.operation}`;
    if (!authorizeOperatorScopesForMethod(method, captured.scopes).allowed) {
      throw new Error("Memory provider reads require operator.read scope.");
    }
    assertOperatorMemoryAccess({ operation: options.operation, scopes: captured.scopes });
    const assertCurrent = captured.assertCurrent;
    assertCurrent();
    const signals = [signal, client?.connectionSignal, captured.signal].filter(
      (value): value is AbortSignal => value !== undefined,
    );
    const context: MemoryCallerContext = {
      authority: { kind: "operator", scopes: captured.scopes, connId: client?.connId },
      assertCurrent,
      signal: signals.length ? AbortSignal.any(signals) : undefined,
    };
    return { cfg, agentId, context, close };
  } catch (error) {
    close();
    return { error: errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)) };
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
    assertInvocationCurrent: options.assertHandlerCurrent,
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
      await provider?.close();
    } finally {
      admitted.close();
    }
  }
}

export const memoryProviderHandlers = {
  "memory.search": handleMemoryProviderRequest,
  "memory.get": handleMemoryProviderRequest,
  "memory.status": handleMemoryProviderRequest,
} satisfies GatewayRequestHandlers;
