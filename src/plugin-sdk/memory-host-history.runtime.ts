import type { MemoryHistoryOpenParams, MemoryHistoryReader } from "./memory-host-search.js";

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
  const discover = async () => {
    const known = new Map<string, Source>();
    const sources = await listMemorySessionCorpusEntries({
      config: cfg,
      agentId,
      onExcluded: (entry) => known.set(pathOf(entry), entry),
    });
    for (const entry of sources) {
      known.set(pathOf(entry), entry);
    }
    return { sources, known };
  };
  let inventory: ReturnType<typeof discover> | undefined;
  let missingSourceRescanned = false;
  const selected = async (sourcePath?: string, onExcluded?: (entry: Source) => void) => {
    assertCurrent();
    const settings = resolveMemorySearchSourceConfig(cfg, agentId);
    if (!settings.enabled || !settings.sources.includes("sessions")) {
      return [];
    }
    let entries: Source[];
    if (sourcePath) {
      const previouslyDiscovered = inventory !== undefined;
      let source = (await (inventory ??= discover())).known.get(sourcePath);
      if (!source && previouslyDiscovered && !missingSourceRescanned) {
        missingSourceRescanned = true;
        source = (await (inventory = discover())).known.get(sourcePath);
      }
      if (!source) {
        return [];
      }
      entries = await listMemorySessionCorpusEntries({
        config: cfg,
        agentId,
        target: {
          sessionId: source.sessionId,
          ...(source.transcriptSource === "sqlite" ? {} : { artifactPath: source.sessionFile }),
        },
        onExcluded,
      });
    } else {
      entries = (await (inventory = discover())).sources;
    }
    const sources = entries.filter(
      (entry) =>
        entry.sessionKey !== excludedSessionKey && (!sourcePath || pathOf(entry) === sourcePath),
    );
    const visible = await filterMemorySearchHitsBySessionVisibility({
      cfg,
      agentId,
      requesterSessionKey: undefined,
      sandboxed: false,
      trustedAgentScope:
        context.authority.kind === "operator" &&
        (settings.searchSources.includes("sessions") ? true : "private"),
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
    close() {
      inventory = undefined;
      admitted.close();
    },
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
