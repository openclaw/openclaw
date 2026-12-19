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
  const { cfg, agentId } = params;
  const caller = params.context;
  const authority = caller.authority;
  if (
    authority.kind !== "session" ||
    !authority.audience ||
    authority.audience.agentId !== agentId
  ) {
    throw new Error("History reading requires an admitted session memory audience for this agent.");
  }
  const assertCaller = caller.assertCurrent.bind(caller);
  const context = Object.freeze({
    authority: Object.freeze({
      ...authority,
      ...(authority.conversationRecall
        ? { conversationRecall: Object.freeze({ ...authority.conversationRecall }) }
        : {}),
    }),
    signal: caller.signal,
    assertCurrent: assertCaller,
  });
  const assertCurrent = () => assertMemoryCallerCurrent(context);
  const readCurrent = async () => {
    assertCurrent();
    await waitForMemoryCallerRead(context);
    assertCurrent();
  };
  const pathOf = (entry: Awaited<ReturnType<typeof listMemorySessionCorpusEntries>>[number]) =>
    entry.transcriptSource === "sqlite"
      ? sessionPathForSessionIdentity(entry.agentId, entry.sessionId)
      : sessionPathForFile(entry.sessionFile);
  type Source = Awaited<ReturnType<typeof listMemorySessionCorpusEntries>>[number] & {
    sourceLineLimit?: number;
  };
  let listedSources: Source[] | undefined;
  const historyEnabled = () => {
    const config = resolveMemorySearchSourceConfig(cfg, agentId);
    return config.enabled && config.searchSources.includes("sessions");
  };
  const selected = async (sourcePath?: string, target?: Source) => {
    await readCurrent();
    if (!historyEnabled()) {
      return [];
    }
    const sources = (
      await listMemorySessionCorpusEntries({
        config: cfg,
        agentId,
        readOnly: true,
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
    ).filter((entry) => entry.sessionKey !== context.authority.sessionKey);
    const visible = await filterMemorySearchHitsBySessionVisibility({
      cfg,
      agentId,
      requesterSessionKey: context.authority.sessionKey,
      sandboxed: context.authority.sandboxed,
      conversationRecall: context.authority.conversationRecall,
      includeSourceLineLimit: true,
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
    const limits = new Map(visible.map((entry) => [entry.path, entry.sourceLineLimit]));
    return sources.flatMap((entry) =>
      limits.has(pathOf(entry)) ? [{ ...entry, sourceLineLimit: limits.get(pathOf(entry)) }] : [],
    );
  };
  await readCurrent();
  return {
    async listSources() {
      listedSources = await selected();
      return listedSources.map((entry) => ({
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
      let target = listedSources?.find((entry) => pathOf(entry) === sourcePath);
      const select = async () => {
        const [source] = await selected(sourcePath, target);
        if (!source?.contentRevision) {
          throw new Error(
            "The selected Memory Core history source is unavailable or not visible to this requester.",
          );
        }
        return source;
      };
      const source = await select();
      target = source;
      const assertUnchanged = async () => {
        const current = await select();
        if (
          current.contentRevision !== source.contentRevision ||
          current.sourceLineLimit !== source.sourceLineLimit
        ) {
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
              sourceLineLimit: source.sourceLineLimit,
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
