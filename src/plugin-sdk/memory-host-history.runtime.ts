import { assertAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { OperatorRunRecoverySnapshot } from "../gateway/operator-run-recovery-source.codec.js";
import { createCorePluginStateKeyedStoreV2 } from "../plugin-state/plugin-state-store.js";
import type { MemoryHistoryOpenParams, MemoryHistoryReader } from "./memory-host-search.js";

type HistoryImportAdmission = {
  agents: string[];
  snapshot: OperatorRunRecoverySnapshot;
};

const historyImportAdmissions = (assertCurrent: () => void) =>
  createCorePluginStateKeyedStoreV2<HistoryImportAdmission>(
    {
      ownerId: "core:memory-history-import",
      namespace: "sources",
      maxEntries: 4096,
      overflowPolicy: "reject-new",
    },
    { assertCurrent },
  );

export async function admitMemoryHistoryImport(params: { requestId: string; agentIds: string[] }) {
  if (params.agentIds.length === 0) {
    return;
  }
  const [
    { captureAmbientGatewayOperatorAuthority },
    { resolveInProcessGatewayDispatch },
    { prepareMemoryProviderRead },
  ] = await Promise.all([
    import("../gateway/operator-invocation-authority.js"),
    import("../gateway/server-plugin-in-process-authority.js"),
    import("../gateway/server-methods/memory-provider.js"),
  ]);
  const captured = await captureAmbientGatewayOperatorAuthority({
    missingBindingError: () => new Error("Start the memory import from Memory settings."),
    retainInherited: true,
  });
  try {
    const authority = captured.authority;
    const snapshot = authority?.recoverySnapshot;
    if (!authority || !snapshot) {
      throw new Error(
        "This connection cannot authorize a background history import. Reconnect and retry from Memory settings.",
      );
    }
    const agents = [...new Set(params.agentIds)];
    for (const agentId of agents) {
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
      if (admitted.error) {
        throw new Error(admitted.error.message);
      }
      admitted.close();
    }
    const assertCurrent = () => {
      captured.assertInvocationCurrent?.();
      assertAdmittedRunOperatorAuthority(authority);
      authority.signal?.throwIfAborted();
    };
    await historyImportAdmissions(assertCurrent).register(
      params.requestId,
      { agents, snapshot },
      { ttlMs: 7 * 24 * 60 * 60_000 },
    );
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
    import("../plugins/runtime/gateway-request-scope.js"),
    import("../gateway/operator-run-recovery.js"),
    import("../gateway/operator-tool-gateway-authority.js"),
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
  const accepted = await historyImportAdmissions(assertCurrent).lookup(params.requestId);
  if (!accepted || !accepted.agents.includes(params.agentId)) {
    throw new Error("The history import needs permission again. Retry it from Memory settings.");
  }
  const restored = await restoreGatewayOperatorSource({
    snapshot: accepted.snapshot,
    agentId: params.agentId,
    context,
    assertCurrent,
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

export async function openMemoryHistoryReader(
  params: MemoryHistoryOpenParams,
): Promise<MemoryHistoryReader> {
  const caller = params.context;
  if (
    caller.authority.kind !== "session" ||
    !caller.authority.audience ||
    caller.authority.audience.kind !== "owner-private" ||
    caller.authority.audience.agentId !== params.agentId
  ) {
    throw new Error("History import requires its admitted destination conversation.");
  }
  const [
    { resolveMemorySearchSourceConfig },
    { racePromiseWithAbortSignal },
    { assertMemoryCallerCurrent },
    {
      filterMemorySearchHitsBySessionVisibility,
      listMemorySessionCorpusEntries,
      readMemorySessionSource,
    },
    { resolveInProcessGatewayDispatch },
    { prepareMemoryProviderRead },
    { authorizeOperatorScopesForMethod },
  ] = await Promise.all([
    import("../agents/memory-search.js"),
    import("../infra/abort-signal.js"),
    import("../plugins/memory-audience.js"),
    import("./memory-core-bundled-runtime.js"),
    import("../gateway/server-plugin-in-process-authority.js"),
    import("../gateway/server-methods/memory-provider.js"),
    import("../gateway/method-scopes.js"),
  ]);
  const { sessionPathForFile, sessionPathForSessionIdentity } =
    await import("./memory-core-host-engine-sessions.js");
  assertMemoryCallerCurrent(caller);
  const excludedSessionKey = caller.authority.sessionKey;
  const dispatch = resolveInProcessGatewayDispatch(
    "memory.get",
    { agentId: params.agentId },
    { syntheticScopes: ["operator.read"], syntheticScopeMode: "minimum" },
  );
  const admitted = await prepareMemoryProviderRead({
    client: dispatch.operatorSourceClient,
    context: dispatch.context,
    hasCurrentClientAuthority: dispatch.hasCurrentClientAuthority,
    agentId: params.agentId,
    operation: "get",
    signal: caller.signal,
    assertInvocationCurrent: () => {
      assertMemoryCallerCurrent(caller);
      dispatch.assertContextCurrent();
      dispatch.assertInvocationCurrent();
    },
  });
  if (admitted.error) {
    throw new Error(admitted.error.message);
  }
  const { cfg, agentId } = admitted;
  const signals = [
    caller.signal,
    dispatch.operatorSourceClient?.connectionSignal,
    admitted.context.signal,
  ].filter((value): value is AbortSignal => value !== undefined);
  const context = {
    ...admitted.context,
    signal: signals.length ? AbortSignal.any(signals) : undefined,
  };
  const assertCurrent = () => {
    context.signal?.throwIfAborted();
    context.assertCurrent();
  };
  const pathOf = (entry: Awaited<ReturnType<typeof listMemorySessionCorpusEntries>>[number]) =>
    entry.transcriptSource === "sqlite"
      ? sessionPathForSessionIdentity(entry.agentId, entry.sessionId)
      : sessionPathForFile(entry.sessionFile);
  type Source = Awaited<ReturnType<typeof listMemorySessionCorpusEntries>>[number];
  const historyEnabled = () => {
    const config = resolveMemorySearchSourceConfig(cfg, agentId);
    return config.enabled && config.sources.includes("sessions");
  };
  const selected = async (sourcePath?: string, onExcluded?: (entry: Source) => void) => {
    assertCurrent();
    if (!historyEnabled()) {
      return [];
    }
    const sources = (
      await listMemorySessionCorpusEntries({
        config: cfg,
        agentId,
        onExcluded,
        ...(sourcePath
          ? {
              selectTargets: (
                entries: Awaited<ReturnType<typeof listMemorySessionCorpusEntries>>,
              ) => entries.filter((entry) => pathOf(entry) === sourcePath),
            }
          : {}),
      })
    ).filter((entry) => entry.sessionKey !== excludedSessionKey);
    const visible = await filterMemorySearchHitsBySessionVisibility({
      cfg,
      agentId,
      requesterSessionKey: undefined,
      sandboxed: false,
      trustedAgentScope: context.authority.kind === "operator",
      hits: sources.map((entry) => ({
        path: pathOf(entry),
        source: "sessions" as const,
        startLine: 1,
        endLine: 1,
        score: 1,
        snippet: "",
      })),
    });
    assertCurrent();
    const allowed = new Set(visible.map((entry) => entry.path));
    return sources.filter((entry) => allowed.has(pathOf(entry)));
  };
  try {
    if (
      context.authority.kind !== "operator" ||
      !authorizeOperatorScopesForMethod("memory.get", context.authority.scopes).allowed
    ) {
      throw new Error("Memory provider reads require operator.read scope.");
    }
    assertCurrent();
  } catch (error) {
    admitted.close();
    throw error;
  }
  return {
    close: admitted.close,
    signal: context.signal,
    assertCurrent,
    async listSources() {
      return (await selected()).map(pathOf);
    },
    async open(sourcePath) {
      assertCurrent();
      if (!historyEnabled()) {
        return null;
      }
      const select = async () => {
        let excluded = false;
        const [source] = await selected(sourcePath, (entry) => {
          excluded ||= pathOf(entry) === sourcePath;
        });
        if (!source && excluded) {
          return undefined;
        }
        if (!source?.contentRevision) {
          throw new Error(
            "The selected Memory Core history source is unavailable or not visible to this requester.",
          );
        }
        return source;
      };
      const source = await select();
      if (!source) {
        return null;
      }
      const assertUnchanged = async () => {
        const current = await select();
        if (current?.contentRevision !== source.contentRevision) {
          throw new Error(
            "The selected history source changed; its next checkpoint was not advanced.",
          );
        }
      };
      return {
        reference: Object.freeze({
          providerId: "memory-core",
          id: sourcePath,
          revision: source.contentRevision,
        }),
        assertUnchanged,
        async read(onPage) {
          await assertUnchanged();
          const result = await readMemorySessionSource(
            {
              entry: source,
              signal: context.signal,
            },
            async (page) => {
              assertCurrent();
              await racePromiseWithAbortSignal(() => onPage(page), context.signal);
              assertCurrent();
            },
          );
          await assertUnchanged();
          if (!result) {
            throw new Error("The selected history source could not be completely read.");
          }
          if (!result.indexable) {
            return null;
          }
          return { lineCount: result.summary.lineCount };
        },
      };
    },
  };
}
