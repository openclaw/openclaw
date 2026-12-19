import { resolveMemorySearchSourceConfig } from "../agents/memory-search.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { assertMemoryCallerCurrent } from "../plugins/memory-audience.js";
import { waitForMemoryCallerRead } from "../plugins/memory-provider-open.js";
import {
  filterMemorySearchHitsBySessionVisibility,
  listMemorySessionCorpusEntries,
  readMemorySessionSource,
} from "./memory-core-bundled-runtime.js";
import {
  sessionPathForFile,
  sessionPathForSessionIdentity,
} from "./memory-core-host-engine-sessions.js";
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
  assertMemoryCallerCurrent(caller);
  const excludedSessionKey = caller.authority.sessionKey;
  const [{ resolveInProcessGatewayDispatch }, { prepareMemoryProviderRead }] = await Promise.all([
    import("../gateway/server-plugin-in-process-authority.js"),
    import("../gateway/server-methods/memory-provider.js"),
  ]);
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
  const { cfg, agentId, context } = admitted;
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
  let listedSources: Map<string, Source> | undefined;
  const historyEnabled = () => {
    const config = resolveMemorySearchSourceConfig(cfg, agentId);
    return config.enabled && config.sources.includes("sessions");
  };
  const selected = async (
    sourcePath?: string,
    target?: Source,
    onExcluded?: (entry: Source) => void,
  ) => {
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
        ...(target
          ? {
              target: {
                sessionId: target.sessionId,
                ...(target.transcriptSource === "sqlite"
                  ? {}
                  : { artifactPath: target.sessionFile }),
              },
            }
          : {}),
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
      listedSources = new Map((await selected()).map((entry) => [pathOf(entry), entry]));
      return [...listedSources.values()].map((entry) => ({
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
      let target = listedSources?.get(sourcePath);
      const select = async () => {
        let excluded = false;
        const [source] = await selected(sourcePath, target, (entry) => {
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
      target = source;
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
          let stopped = false;
          const result = await readMemorySessionSource(
            {
              entry: source,
              signal: context.signal,
            },
            async (page) => {
              assertCurrent();
              if (!stopped) {
                stopped =
                  (await racePromiseWithAbortSignal(() => onPage(page), context.signal)) === false;
              }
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
          return stopped
            ? { complete: false as const }
            : { complete: true as const, lineCount: result.summary.lineCount };
        },
      };
    },
  };
}
