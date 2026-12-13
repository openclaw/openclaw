import { getAgentWorkspaceAccess } from "openclaw/plugin-sdk/agent-workspace-runtime";
import { formatErrorMessage, readErrorName } from "openclaw/plugin-sdk/error-runtime";
import { classifyMemoryMultimodalPath } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  readMemoryFile,
  MEMORY_SEARCH_DEADLINE_CONTROL,
  type MemoryReadResult,
  type MemorySearchManager,
  type MemorySearchResult,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { WorkerTaskError } from "openclaw/plugin-sdk/process-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { uniqueValues } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveActiveMemoryRecallSources } from "./active-memory-session-sources.js";
import { mergeHybridResults, selectHybridSearchResults } from "./hybrid.js";
import { tokenizeFtsQuery } from "./keyword-query.js";
import {
  createMemoryEmbeddingOperationError,
  isMemoryEmbeddingOperationError,
} from "./manager-embedding-errors.js";
import { acquireMemoryIndexReadGeneration } from "./manager-index-generation-lease.js";
import type { MemoryIndexIdentityState } from "./manager-reindex-state.js";
import type { MemoryRetrievalIndexState } from "./manager-retrieval-read.js";
import {
  MemorySearchRetrieval,
  type KeywordSearchCandidates,
  type KeywordSearchHit,
  type MemoryRetrievalResult,
} from "./manager-search-retrieval.js";
import type { MemoryKeywordWorkerResult } from "./manager-search-types.js";
import { prepareExactPathMatcher } from "./manager-search.js";
import type { MemorySourceFileStateRow } from "./manager-source-state.js";
import { applyRetrievalRanking, prepareActiveProjectKeys } from "./project-ranking.js";
import { applyTemporalDecayToHybridResults, resolveTemporalQueryIntent } from "./temporal-decay.js";

const SEARCH_CANDIDATE_UNIVERSE = 200;
const PROTECTED_SOURCE_LANE_CANDIDATES = 40;
const log = createSubsystemLogger("memory");
type MemoryIndexSearchOptions = NonNullable<Parameters<MemorySearchManager["search"]>[1]>;

function uniqueCandidatesById<T extends { id: string }>(candidates: readonly T[]): T[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.id)) {
      return false;
    }
    seen.add(candidate.id);
    return true;
  });
}

function resolveProtectedLaneSources(params: {
  saturated: boolean;
  sourceCounts: ReadonlyMap<MemorySource, number>;
  sources: readonly MemorySource[];
}): MemorySource[] {
  if (params.sources.length < 2 || !params.saturated) {
    return [];
  }
  return params.sources.filter(
    (source) => (params.sourceCounts.get(source) ?? 0) < PROTECTED_SOURCE_LANE_CANDIDATES,
  );
}

function countCandidateSources(
  candidates: ReadonlyArray<{ source: string }>,
): ReadonlyMap<MemorySource, number> {
  const counts = new Map<MemorySource, number>();
  for (const candidate of candidates) {
    if (candidate.source === "memory" || candidate.source === "sessions") {
      counts.set(candidate.source, (counts.get(candidate.source) ?? 0) + 1);
    }
  }
  return counts;
}

function shouldPropagateSearchSyncError(error: unknown): boolean {
  return (
    (error instanceof WorkerTaskError && error.code === "overloaded") ||
    readErrorName(error) === "DatabaseSearchCapabilityUnavailableError"
  );
}

export abstract class MemorySearchOrchestration extends MemorySearchRetrieval {
  async search(query: string, opts?: MemoryIndexSearchOptions): Promise<MemorySearchResult[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      return [];
    }
    const postgres = this.publishedDatabase.admission?.engine === "postgres";
    if (postgres && normalizedQuery.length > 4096) {
      throw new Error("PostgreSQL memory search query must not exceed 4096 characters");
    }
    if (postgres && tokenizeFtsQuery(normalizedQuery).length > 128) {
      throw new Error("PostgreSQL memory search query must not exceed 128 terms");
    }
    const requestedResults = opts?.maxResults ?? this.settings.query.maxResults;
    const maxResults = postgres ? Math.min(200, requestedResults) : requestedResults;
    const minScore = opts?.minScore ?? this.settings.query.minScore;
    const hasActiveProject = (opts?.activeProjectKeys?.length ?? 0) > 0;
    // Rank one shared window before trimming small requests. Preserve the historical
    // project selection cap and caller-sized selection for ordinary requests above it.
    const candidateMaxResults = hasActiveProject
      ? SEARCH_CANDIDATE_UNIVERSE
      : Math.max(SEARCH_CANDIDATE_UNIVERSE, maxResults);
    // Retrieval owners apply project ranking and eligibility, including lexical recall.
    // Only cap the expanded window here so partial and final recall survive together.
    const selectResults = (results: MemoryRetrievalResult[]) =>
      results.slice(0, maxResults).map(({ sourceMtime: _sourceMtime, ...result }) => result);
    const results = await this.searchCandidates(normalizedQuery, {
      ...opts,
      maxResults: candidateMaxResults,
      minScore,
      onPartialResults: opts?.onPartialResults
        ? (partial) => opts.onPartialResults?.(partial && selectResults(partial))
        : undefined,
    });
    return selectResults(results);
  }

  async readFile(params: {
    relPath: string;
    from?: number;
    lines?: number;
  }): Promise<MemoryReadResult> {
    // Session-only indexing is local, but explicit file reads still use the workspace owner.
    const access = this.memoryFiles
      ? undefined
      : getAgentWorkspaceAccess(this.workspaceDir, "memoryFiles");
    const files = this.memoryFiles ?? access?.memoryFiles;
    files?.assertCurrent();
    return await (files?.readFile ?? readMemoryFile)({
      workspaceDir: this.workspaceDir,
      extraPaths: this.settings.extraPaths,
      relPath: params.relPath,
      from: params.from,
      lines: params.lines,
    });
  }

  private async searchCandidates(
    normalizedQuery: string,
    opts?: MemoryIndexSearchOptions,
  ): Promise<MemoryRetrievalResult[]> {
    const minScore = opts?.minScore ?? this.settings.query.minScore;
    const maxResults = opts?.maxResults ?? this.settings.query.maxResults;
    const searchSources =
      opts?.sources && opts.sources.length > 0
        ? uniqueValues(opts.sources).filter((source) => this.sources.has(source))
        : undefined;
    const sourceFilterAllowed = !opts?.sources?.length || (searchSources?.length ?? 0) > 0;
    // Trusted recall may request recall-only transcripts; ordinary searches use
    // the configured corpus. Both preparation and later probes share this filter.
    const sourceFilterList = searchSources ?? this.settings.searchSources;
    const hybrid = this.settings.query.hybrid;
    const temporalQueryIntent = resolveTemporalQueryIntent(normalizedQuery);
    const candidates = Math.min(
      200,
      Math.max(1, Math.floor(maxResults * hybrid.candidateMultiplier)),
    );
    const fuseRecallMetadata =
      (opts?.lexicalOnly === true || this.providerRequirement.mode === "fts-only") &&
      sourceFilterList.length === 1 &&
      sourceFilterList[0] === "sessions";
    const keywordOptions = {
      boostFallbackRanking: true,
      signal: opts?.signal,
      fuseRecallMetadata,
      excludedSessionPaths: new Array<string>(),
    };
    const excludedSources = new Map<string, MemorySourceFileStateRow>();
    const database = this.publishedDatabase;
    const assertReadOwner = () => {
      opts?.signal?.throwIfAborted();
      if (!database.isOpen || this.publishedDatabase !== database) {
        throw new Error("Memory retrieval changed its captured database owner");
      }
    };
    let preparedKeyword: MemoryKeywordWorkerResult | undefined;
    let releaseGeneration: (() => Promise<void>) | undefined;
    const releaseReadGeneration = async () => {
      const release = releaseGeneration;
      releaseGeneration = undefined;
      preparedKeyword = undefined;
      await release?.();
    };
    const readIndexState = async () => {
      releaseGeneration ??= await acquireMemoryIndexReadGeneration(
        this.settings.store.databasePath,
        opts?.signal,
      );
      assertReadOwner();
      preparedKeyword = undefined;
      const excluded =
        sourceFilterAllowed && sourceFilterList.includes("sessions")
          ? await resolveActiveMemoryRecallSources({
              rows: await database.readSourceState({ source: "sessions" }),
              cfg: this.cfg,
              agentId: this.agentId,
            })
          : [];
      assertReadOwner();
      keywordOptions.excludedSessionPaths = excluded.map((row) => row.path);
      for (const row of excluded) {
        excludedSources.set(row.path, row);
      }
      if (
        sourceFilterAllowed &&
        this.fts.enabled &&
        this.fts.available &&
        (opts?.lexicalOnly ||
          hybrid.enabled ||
          this.providerRequirement.mode === "fts-only" ||
          (this.providerInitialized && !this.provider) ||
          this.embeddingBootstrapFailure !== undefined)
      ) {
        const prepared = await this.prepareKeywordSearch(
          normalizedQuery,
          candidates,
          keywordOptions,
          sourceFilterList,
        );
        preparedKeyword = prepared.keyword;
        return prepared.indexState;
      }
      return await this.readRetrievalIndexState(opts?.signal);
    };
    let searchWeights: AbortSignal | undefined;
    const runSearch = async () => {
      opts?.onDebug?.({ backend: "builtin" });
      if (this.purpose === "cli") {
        // One-shot readers refresh before taking a lease; they have no resident timer.
        this.dirty ||= this.sources.has("memory");
        await this.syncAdmitted(
          { reason: "cli-search" },
          { allowEmbeddingBootstrapFallback: true },
        ).catch((error: unknown) => {
          if (shouldPropagateSearchSyncError(error)) {
            throw error;
          }
          log.warn(`memory sync failed (cli-search): ${formatErrorMessage(error)}`);
        });
      }
      if (this.providerRequirement.mode === "required") {
        await this.ensureProviderInitialized();
        this.assertRequiredProviderAvailable("search");
      }
      let indexState = await readIndexState();
      let hasIndexedContent = this.hasIndexedContent(indexState);
      if (!hasIndexedContent) {
        await releaseReadGeneration();
        try {
          // A fresh process can receive its first search before background watch/session
          // syncs have built the index. Await fresh source discovery, but let the
          // sync owner decide whether the index needs a full rebuild.
          await this.syncAdmitted(
            { reason: "search-bootstrap" },
            { allowEmbeddingBootstrapFallback: true },
          );
        } catch (err) {
          if (shouldPropagateSearchSyncError(err)) {
            throw err;
          }
          if (
            this.providerRequirement.mode === "optional" &&
            isMemoryEmbeddingOperationError(err)
          ) {
            const failedProvider = this.provider?.id ?? this.settings.provider;
            await this.retireCurrentProvider().catch((retireErr: unknown) => {
              const message = redactSensitiveText(formatErrorMessage(retireErr), {
                mode: "tools",
              });
              log.warn(`memory search-bootstrap: failed to retire embedding provider: ${message}`);
            });
            this.markEmbeddingBootstrapFailure(err, { provider: failedProvider });
            await this.syncAdmitted({ reason: "search-bootstrap" }).catch(
              (fallbackErr: unknown) => {
                if (shouldPropagateSearchSyncError(fallbackErr)) {
                  throw fallbackErr;
                }
                const message = redactSensitiveText(formatErrorMessage(fallbackErr), {
                  mode: "tools",
                });
                log.warn(`memory sync failed (search-bootstrap-fallback): ${message}`);
              },
            );
          } else {
            log.warn(`memory sync failed (search-bootstrap): ${formatErrorMessage(err)}`);
          }
        }
        indexState = await readIndexState();
        hasIndexedContent = this.hasIndexedContent(indexState);
      }
      if (!hasIndexedContent) {
        if (this.embeddingBootstrapFailure) {
          opts?.onDebug?.({
            backend: "builtin",
            embeddingBootstrap: this.embeddingBootstrapFailure,
          });
        }
        return [];
      }
      const recoveringEmbeddingProvider = this.embeddingBootstrapFailure !== undefined;
      if (
        recoveringEmbeddingProvider ||
        this.provider?.weightsChanged?.aborted ||
        (fuseRecallMetadata && !this.providerInitialized)
      ) {
        await releaseReadGeneration();
      }
      const embeddingBootstrapKeywordOnly = await this.ensureEmbeddingProviderForSearch(
        indexState,
        opts?.onDebug,
      );
      searchWeights = this.provider?.weightsChanged;
      const refreshSearchIdentity = () =>
        embeddingBootstrapKeywordOnly
          ? this.refreshKeywordFallbackIndexIdentity(indexState)
          : this.refreshIndexIdentityDirty({
              providerKeyKnown: this.providerInitialized,
              indexState,
            });
      if (recoveringEmbeddingProvider) {
        indexState = await readIndexState();
      }
      const searchSyncEnabled = this.purpose === "default" || this.purpose === "cli";
      if (
        !embeddingBootstrapKeywordOnly &&
        !this.provider &&
        (this.providerLifecycle.mode === "pending" ||
          (this.providerLifecycle.mode === "degraded" &&
            this.providerLifecycle.providerId !== this.settings.provider))
      ) {
        // A failed fallback must yield ownership back to the configured primary.
        // Reinitialize it before identity validation; leaving the lifecycle pending
        // makes a valid existing index look mismatched and drops keyword results.
        this.resetProviderInitializationForRetry();
        if (fuseRecallMetadata) {
          await releaseReadGeneration();
        }
        await this.ensureProviderInitialized();
      }
      this.assertRequiredProviderAvailable("search");
      if (
        !embeddingBootstrapKeywordOnly &&
        !this.provider &&
        this.providerLifecycle.mode === "degraded"
      ) {
        if (fuseRecallMetadata) {
          await releaseReadGeneration();
        }
        const activatedFallback = await this.activateSearchFallback(this.providerLifecycle.reason);
        if (activatedFallback) {
          refreshSearchIdentity();
        }
      }
      let indexIdentity = refreshSearchIdentity();
      if (indexIdentity.status === "mismatched" && !embeddingBootstrapKeywordOnly) {
        await this.adoptPublishedFallbackProviderIfMatched(indexState, releaseReadGeneration);
        if (!releaseGeneration) {
          indexState = await readIndexState();
          indexIdentity = refreshSearchIdentity();
        }
      }
      const shouldRepairConfiguredScope =
        searchSyncEnabled &&
        indexIdentity.status === "mismatched" &&
        indexIdentity.owner === "configuration" &&
        indexIdentity.code === "scope";
      const shouldRepairIdentity =
        hasIndexedContent &&
        (indexIdentity.status === "missing" ||
          shouldRepairConfiguredScope ||
          (searchSyncEnabled &&
            indexIdentity.status === "mismatched" &&
            indexIdentity.owner === "openclaw" &&
            indexIdentity.versionOrder === "older" &&
            !(opts?.lexicalOnly && indexIdentity.code === "embedding_weights")));
      const shouldUpgradeProviderKey =
        indexIdentity.status === "valid" &&
        this.provider &&
        indexState.meta?.model === this.provider.model &&
        indexState.meta.providerKey &&
        indexState.meta.providerKey !== this.providerKey &&
        searchSyncEnabled;
      if (shouldRepairIdentity || shouldUpgradeProviderKey) {
        await releaseReadGeneration();
        if (shouldRepairIdentity) {
          this.recordAutomaticRebuild();
        }
        // The writer rechecks identity under its lease; another manager may have repaired it.
        await this.syncAdmitted(
          { reason: "search" },
          { allowEmbeddingBootstrapFallback: true },
        ).catch((err: unknown) => {
          if (shouldUpgradeProviderKey || shouldPropagateSearchSyncError(err)) {
            throw err;
          }
          log.warn(`memory sync failed (search-identity-repair): ${formatErrorMessage(err)}`);
        });
        indexState = await readIndexState();
      }
      const repairedIndexIdentity =
        shouldRepairIdentity || shouldUpgradeProviderKey ? refreshSearchIdentity() : indexIdentity;
      // Format upgrades retain keyword rows only when the identity owner confirms
      // that every corpus constraint still matches; source/scope changes fail closed.
      const formatUpgradePendingKeywordOnly = (state: MemoryIndexIdentityState): boolean =>
        state.status === "mismatched" &&
        state.owner === "openclaw" &&
        state.versionOrder === "older" &&
        (state.chunkingVersionOnly === true || state.lexicalCompatible === true) &&
        this.fts.enabled &&
        this.fts.available;
      if (repairedIndexIdentity.status !== "valid") {
        if (!formatUpgradePendingKeywordOnly(repairedIndexIdentity)) {
          return [];
        }
        log.warn(
          "memory search: format upgrade rebuild is pending; serving the existing keyword index",
        );
      }
      // Reuse the facts captured under this lease. Bootstrap and repair release
      // it before writing, then reread the published generation before continuing.
      let effectiveIdentity: MemoryIndexIdentityState = repairedIndexIdentity;
      for (let identityAttempt = 0; identityAttempt < 2; identityAttempt += 1) {
        if (!releaseGeneration) {
          indexState = await readIndexState();
        }
        const leasedIdentity = refreshSearchIdentity();
        effectiveIdentity = leasedIdentity;
        if (leasedIdentity.status === "valid" || formatUpgradePendingKeywordOnly(leasedIdentity)) {
          break;
        }
        await releaseReadGeneration();
        if (
          embeddingBootstrapKeywordOnly ||
          identityAttempt > 0 ||
          leasedIdentity.status !== "mismatched" ||
          !(await this.adoptPublishedFallbackProviderIfMatched(indexState))
        ) {
          return [];
        }
      }
      if (!sourceFilterAllowed) {
        return [];
      }
      const finalizeKeywords = (results: KeywordSearchHit[]) =>
        this.finalizeKeywordOnlyResults({
          results,
          temporalDecay: hybrid.temporalDecay,
          temporalQueryIntent,
          maxResults,
          minScore,
          activeProjectKeys: opts?.activeProjectKeys,
        });

      const keywordOnly =
        embeddingBootstrapKeywordOnly ||
        formatUpgradePendingKeywordOnly(effectiveIdentity) ||
        !this.provider ||
        opts?.lexicalOnly;
      if (formatUpgradePendingKeywordOnly(effectiveIdentity)) {
        opts?.onDebug?.({ backend: "builtin", effectiveMode: "keyword-only" });
      }
      const loadKeywordResults = async () => {
        const initialResult = preparedKeyword;
        preparedKeyword = undefined;
        let publishedLexicalPartial = false;
        const searchesKeyword =
          (keywordOnly || hybrid.enabled) && this.fts.enabled && this.fts.available;
        const runKeyword = (
          limit: number,
          sources: MemorySource[],
          prepared?: MemoryKeywordWorkerResult,
          allowFallback = true,
        ) =>
          this.searchKeyword(
            normalizedQuery,
            limit,
            { ...keywordOptions, allowFallback },
            sources,
            prepared,
          ).catch((error: unknown): KeywordSearchCandidates => ({
            results: this.handleRetrievalError("FTS keyword", error, opts?.signal),
            ordinarySaturated: false,
            ordinarySourceCounts: new Map(),
            usedFallback: false,
          }));
        const globalSearch = searchesKeyword
          ? await runKeyword(candidates, sourceFilterList, initialResult)
          : {
              results: [],
              ordinarySaturated: false,
              ordinarySourceCounts: new Map(),
              usedFallback: false,
            };
        const global = globalSearch.results;
        const protectedSources = resolveProtectedLaneSources({
          saturated: globalSearch.ordinarySaturated,
          sourceCounts: globalSearch.ordinarySourceCounts,
          sources: sourceFilterList,
        });
        if (!keywordOnly && opts?.onPartialResults && protectedSources.length > 0) {
          const globalMemoryResults = global.filter((entry) => entry.source === "memory");
          if (globalMemoryResults.length > 0) {
            const partial = await finalizeKeywords(globalMemoryResults);
            if (partial.length > 0) {
              opts.onPartialResults(partial);
              publishedLexicalPartial = true;
            }
          }
        }
        const lanes = await Promise.all(
          protectedSources.map((source) =>
            runKeyword(
              PROTECTED_SOURCE_LANE_CANDIDATES,
              [source],
              undefined,
              globalSearch.usedFallback,
            ),
          ),
        );
        const results =
          lanes.length > 0
            ? this.mergeKeywordCandidateLanes(normalizedQuery, [
                global,
                ...lanes.map((lane) => lane.results),
              ])
            : global;
        if (!keywordOnly && opts?.onPartialResults && !publishedLexicalPartial) {
          const memoryResults = results.filter((entry) => entry.source === "memory");
          if (memoryResults.length > 0) {
            const partial = await finalizeKeywords(memoryResults);
            if (partial.length > 0) {
              opts.onPartialResults(partial);
            }
          }
        }
        return results;
      };

      // Reply-path lexical recall skips query embedding and the semantic provider lease.
      if (keywordOnly || !this.provider) {
        this.assertRequiredProviderAvailable("search");
        if (!this.fts.enabled || !this.fts.available) {
          log.warn("memory search: keyword-only search has no available FTS index");
          return [];
        }
        return await finalizeKeywords(await loadKeywordResults());
      }
      let semanticProvider = this.provider;
      let vectorProviderIdentity: { model: string; aliases: string[] };
      let keywordResults: Awaited<ReturnType<typeof loadKeywordResults>> = [];
      let queryVec: number[];
      for (let fallbackAttempt = false; ; fallbackAttempt = true) {
        const semanticProviderRuntime = this.providerRuntime;
        vectorProviderIdentity = {
          model: semanticProvider.model,
          aliases: this.resolveProviderIndexIdentities()
            .slice(1)
            .map((identity) => identity.model),
        };
        const releaseProvider = this.acquireProviderUse(semanticProvider);
        try {
          keywordResults = await loadKeywordResults();
          try {
            queryVec = await this.embedQueryWithRetry(
              normalizedQuery,
              opts?.signal,
              semanticProvider,
              semanticProviderRuntime,
              opts?.[MEMORY_SEARCH_DEADLINE_CONTROL],
            );
            const dimensions = indexState.meta?.vectorDims;
            if (dimensions !== undefined && queryVec.length !== dimensions) {
              throw createMemoryEmbeddingOperationError({
                operation: "query",
                providerId: semanticProvider.id,
                cause: new Error(
                  `query embedding has ${queryVec.length} dimensions, but the memory index expects ${dimensions}; rebuild with openclaw memory index --force --agent ${this.agentId}`,
                ),
              });
            }
            break;
          } catch (err) {
            releaseProvider();
            // Cancellation leaves the provider healthy. A fallback failure is final;
            // only the first attempt can change provider and invalidate lexical recall.
            if (opts?.signal?.aborted) {
              throw err;
            }
            semanticProvider.weightsChanged?.throwIfAborted();
            if (fallbackAttempt) {
              this.markEmbeddingProviderFailure(err);
              throw err;
            }
            opts?.onPartialResults?.(null);
            this.markEmbeddingProviderFailure(err);
            const message = formatErrorMessage(err);
            const activatedFallback =
              isMemoryEmbeddingOperationError(err) && (await this.activateSearchFallback(message));
            if (activatedFallback) {
              if (refreshSearchIdentity().status !== "valid" || !this.provider) {
                return [];
              }
              semanticProvider = this.provider;
            } else if (
              (!this.provider || this.providerRequirement.mode !== "required") &&
              this.fts.enabled &&
              this.fts.available
            ) {
              this.assertRequiredProviderAvailable("search");
              log.warn(
                `memory search: embeddings unavailable; using keyword-only results: ${message}`,
              );
              return await finalizeKeywords(keywordResults);
            } else {
              throw err;
            }
          }
        } finally {
          releaseProvider();
        }
      }
      const hasVector = queryVec.some((v) => v !== 0);
      if (!hasVector) {
        log.warn(
          `memory search: query embedding from ${semanticProvider.id} is all zeros; vector recall skipped; check the embedding service and retry`,
        );
      }
      const runVector = (limit: number, sources: MemorySource[], keywordCandidateIds: string[]) =>
        this.searchVector(
          queryVec,
          limit,
          sources,
          vectorProviderIdentity,
          indexState,
          keywordCandidateIds,
          keywordOptions.excludedSessionPaths,
          opts?.signal,
        ).catch((error: unknown) => ({
          results: this.handleRetrievalError("vector", error, opts?.signal),
          candidates: [],
        }));
      const globalVector = hasVector
        ? await runVector(
            candidates,
            sourceFilterList,
            keywordResults.map((entry) => entry.id),
          )
        : { results: [], candidates: [] };
      const protectedVectorSources = resolveProtectedLaneSources({
        saturated: globalVector.candidates.length >= candidates,
        sourceCounts: countCandidateSources(globalVector.candidates),
        sources: sourceFilterList,
      });
      const vectorLanes = await Promise.all(
        protectedVectorSources.map((source) =>
          runVector(
            PROTECTED_SOURCE_LANE_CANDIDATES,
            [source],
            keywordResults.filter((entry) => entry.source === source).map((entry) => entry.id),
          ),
        ),
      );
      const vectorCandidates =
        vectorLanes.length > 0
          ? uniqueCandidatesById([
              ...globalVector.candidates,
              ...vectorLanes.flatMap((lane) => lane.candidates),
            ])
          : globalVector.candidates;
      const admittedVectorIds = new Set([
        ...vectorCandidates.map((entry) => entry.id),
        ...keywordResults.map((entry) => entry.id),
      ]);
      const vector = {
        candidates: vectorCandidates,
        results: uniqueCandidatesById([
          ...globalVector.results,
          ...vectorLanes.flatMap((lane) => lane.results),
        ]).filter((entry) => admittedVectorIds.has(entry.id)),
      };
      const vectorResults = vector.results;

      if (!hybrid.enabled || !this.fts.enabled || !this.fts.available) {
        const activeProjects = prepareActiveProjectKeys(opts?.activeProjectKeys);
        const eligible = applyRetrievalRanking(vectorResults, activeProjects).filter(
          (entry) => entry.score >= minScore,
        );
        const decayed = await applyTemporalDecayToHybridResults({
          results: eligible,
          temporalDecay: hybrid.temporalDecay,
          temporalQueryIntent,
          workspaceDir: this.workspaceDir,
          extraPaths: this.settings.extraPaths,
          sessionSourceMtimes: this.loadSourceMtimes("sessions", vectorResults),
          memorySourceMtimes: this.loadSourceMtimes("memory", vectorResults),
        });
        // Recency reorders eligible hits without changing their membership.
        return decayed
          .toSorted(
            (left, right) =>
              right.score - left.score ||
              left.path.localeCompare(right.path) ||
              left.startLine - right.startLine ||
              left.endLine - right.endLine,
          )
          .slice(0, maxResults);
      }

      const matchExactPath = prepareExactPathMatcher(normalizedQuery);
      const merged = await mergeHybridResults({
        vector: vectorResults.map((entry) => ({
          ...entry,
          vectorScore: entry.score,
          exactPathSpecificity: matchExactPath(entry.path),
        })),
        keyword: keywordResults.map((entry) => ({ ...entry, rankingScore: entry.score })),
        vectorWeight: hybrid.vectorWeight,
        textWeight: hybrid.textWeight,
        isNonTextMediaPath: (path) =>
          classifyMemoryMultimodalPath(path, this.settings.multimodal) !== null,
        mmr: hybrid.mmr,
        temporalDecay: hybrid.temporalDecay,
        temporalQueryIntent,
        activeProjectKeys: opts?.activeProjectKeys,
        workspaceDir: this.workspaceDir,
        extraPaths: this.settings.extraPaths,
        // Vector enrichment runs last, so its facts win for paths in both sets.
        sessionSourceMtimes: this.loadSourceMtimes("sessions", [
          ...keywordResults,
          ...vectorResults,
        ]),
        memorySourceMtimes: this.loadSourceMtimes("memory", [...keywordResults, ...vectorResults]),
      });
      return selectHybridSearchResults({
        merged,
        keyword: keywordResults,
        vectorCandidates: vector.candidates,
        maxResults,
        minScore,
      });
    };
    return await this.withManagerOperation(async () => {
      try {
        for (let retried = false; ; retried = true) {
          try {
            const results = await runSearch();
            assertReadOwner();
            (searchWeights ?? this.provider?.weightsChanged)?.throwIfAborted();
            return results;
          } catch (error) {
            if (retried || !(searchWeights?.aborted || this.provider?.weightsChanged?.aborted)) {
              throw error;
            }
            assertReadOwner();
            await releaseReadGeneration();
            searchWeights = undefined;
          }
        }
      } finally {
        await releaseReadGeneration();
        if (excludedSources.size > 0 && !database.readOnly) {
          // Serving excludes immediately. Cleanup uses the source owner's conditional
          // deletion after releasing the read generation, independently of embeddings.
          const cleanup = this.withManagerOperation(async () => {
            for (const row of excludedSources.values()) {
              await this.deleteIndexedFile(row.path, "sessions", row.hash);
            }
          })
            .catch((error: unknown) => {
              log.warn(`memory recall source cleanup failed: ${formatErrorMessage(error)}`);
            })
            .finally(() => this.activeBackgroundCleanup.delete(cleanup));
          this.activeBackgroundCleanup.add(cleanup);
        }
      }
    });
  }

  private async activateSearchFallback(reason: string): Promise<boolean> {
    return await this.activateFallbackProvider(reason).catch((error: unknown) => {
      log.warn(`memory search: failed to activate fallback provider: ${formatErrorMessage(error)}`);
      return false;
    });
  }

  private hasIndexedContent(state: MemoryRetrievalIndexState): boolean {
    return (
      state.hasIndexedChunks || (this.fts.enabled && this.fts.available && state.hasFtsContent)
    );
  }
}
