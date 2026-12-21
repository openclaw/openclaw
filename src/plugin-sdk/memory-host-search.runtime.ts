import type { MemoryHistoryOpenParams, MemoryHistoryReader } from "./memory-host-search.js";

export {
  closeActiveMemorySearchManagerCore as closeActiveMemorySearchManager,
  closeActiveMemorySearchManagersCore as closeActiveMemorySearchManagers,
  getActiveMemorySearchManagerCore as getActiveMemorySearchManager,
  getActiveMemoryProviderCore as getActiveMemoryProvider,
  isActiveMemoryProviderNative,
  resolveActiveMemoryBackendConfig,
} from "../plugins/memory-runtime.js";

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
    { waitForMemoryCallerRead },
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
    import("../plugins/memory-provider-open.js"),
    import("./memory-core-bundled-runtime.js"),
    import("../gateway/server-plugin-in-process-authority.js"),
    import("../gateway/server-methods/memory-provider.js"),
    import("../gateway/method-scopes.js"),
  ]);
  const { sessionPathForFile, sessionPathForSessionIdentity } =
    await import("./memory-core-host-engine-sessions.js");
  assertMemoryCallerCurrent(caller);
  const excludedSessionKey = caller.authority.sessionKey;
  const dispatch = resolveInProcessGatewayDispatch("memory.get", { agentId: params.agentId });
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
  const assertCurrent = () => context.assertCurrent();
  const readCurrent = async () => {
    assertCurrent();
    await waitForMemoryCallerRead(context);
    assertCurrent();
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
    await readCurrent();
    if (!historyEnabled()) {
      return [];
    }
    const sources = (
      await listMemorySessionCorpusEntries({
        config: cfg,
        agentId,
        readOnly: true,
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
    await readCurrent();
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
    await readCurrent();
  } catch (error) {
    admitted.close();
    throw error;
  }
  return {
    close: admitted.close,
    signal: context.signal,
    assertCurrent,
    async listSources() {
      return (await selected()).map((entry) => ({
        providerId: "memory-core",
        id: pathOf(entry),
        revision: entry.contentRevision,
      }));
    },
    async open(sourcePath) {
      await readCurrent();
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
        ...(source.updatedAtMs !== undefined ? { updatedAt: source.updatedAtMs } : {}),
        assertCurrent,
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
