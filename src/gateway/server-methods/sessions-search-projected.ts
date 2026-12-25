import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type {
  SessionsSearchParams,
  SessionsSearchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { withAgentRosterFactsBatch } from "../../agents/agent-scope-config.js";
import { captureLifecycleDatabaseScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import { transcriptSearchLane } from "../../config/sessions/session-transcript-worker-resources.js";
import type { SessionStoreTarget } from "../../config/sessions/targets.js";
import { localEmbeddingsEnabled } from "../../embeddings/local.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { filterSessionEntries, type SessionListFilterParams } from "../session-list-filters.js";
import { withReadySessionRows } from "../session-row-prepared-read.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "../session-row-projection-access.js";
import type { SelectionRow } from "../session-row-selection-facts.js";
import {
  prepareProjectedSessionList,
  prepareSessionSearchIdentityNames,
} from "../session-utils-list.js";
import { sessionSearchTitle } from "./session-related-search.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

export async function searchProjectedSessionTranscripts(params: {
  query: string;
  limit?: number;
  scope: NonNullable<SessionsSearchParams["scope"]>;
  personalPins?: ReadonlyMap<string, number> | null;
  context: GatewayRequestContext;
  client: GatewayClient | null;
  relatedSignal: AbortSignal | undefined;
  onPhase?: (
    phase: "prepareSelection" | "select" | "transcripts" | "titles" | "rows" | "response",
  ) => void;
  onResult: (result: SessionsSearchResult) => void;
}) {
  const projection = requireSessionRowProjection(params.context);
  const { relatedChats, ...scope } = params.scope;
  const selection = {
    metadataOnly: !params.scope.search?.trim() && params.scope.hasBoard === undefined,
    includeCatalog: true,
  };
  let searchIdentities: Awaited<ReturnType<typeof prepareSessionSearchIdentityNames>> | undefined;
  const select = (deviceFilter: SessionListFilterParams["deviceFilter"]) => {
    const { prepared, presentation, filters } = prepareProjectedSessionList({
      projection,
      opts: scope,
      deviceFilter,
      personalPins: params.personalPins,
      context: params.context,
      client: params.client,
      now: Date.now(),
      searchIdentities,
      metadataPrepared: true,
    });
    const { entries } = withAgentRosterFactsBatch(prepared.cfg, () =>
      filterSessionEntries(filters),
    );
    type SelectedRow = NonNullable<ReturnType<typeof prepared.getTarget>>;
    const stores = new Map<
      string,
      { target: SessionStoreTarget; rows: Map<string, SelectedRow> }
    >();
    for (const [key] of entries) {
      const row = prepared.getTarget(key);
      if (!row) {
        continue;
      }
      const store = stores.get(row.storeTarget.storePath) ?? {
        target: row.storeTarget,
        rows: new Map<string, SelectedRow>(),
      };
      store.rows.set(row.key, row);
      stores.set(row.storeTarget.storePath, store);
    }
    return {
      stores,
      presentation,
      revision: relatedChats ? projection.disclosureRevision : undefined,
    };
  };
  const limit = params.limit ?? 10;
  const sameSelection = (previous: ReturnType<typeof select>, current: ReturnType<typeof select>) =>
    previous.revision === current.revision &&
    previous.stores.size === current.stores.size &&
    [...previous.stores].every(([path, store]) => {
      const next = current.stores.get(path);
      return (
        next !== undefined &&
        store.target.agentId === next.target.agentId &&
        store.rows.size === next.rows.size &&
        [...store.rows].every(([key, row]) => {
          const currentRow = next.rows.get(key);
          return (
            currentRow?.generation === row.generation &&
            (!relatedChats ||
              currentRow.entry === row.entry ||
              (currentRow.entry.incognito === row.entry.incognito &&
                sessionSearchTitle(currentRow) === sessionSearchTitle(row)))
          );
        })
      );
    });
  const matchingHits = (
    selected: ReturnType<typeof select>,
    pages: Array<{ path: string; page: Awaited<ReturnType<typeof searchSessionTranscripts>> }>,
  ) =>
    pages
      .flatMap(({ path, page }) =>
        page.hits.flatMap((hit) => {
          const row = selected.stores.get(path)?.rows.get(hit.sessionKey);
          return row ? [{ hit, row }] : [];
        }),
      )
      // oxlint-disable-next-line unicorn/no-array-sort -- flatMap returns a fresh, private array.
      .sort(
        (left, right) =>
          right.hit.score - left.hit.score ||
          right.hit.timestamp - left.hit.timestamp ||
          left.hit.messageId.localeCompare(right.hit.messageId),
      );
  const prepare = async (deviceFilter: SessionListFilterParams["deviceFilter"]) => {
    params.onPhase?.("prepareSelection");
    do {
      await projection.prepareSelection(selection);
      if (params.scope.search?.trim()) {
        searchIdentities = await prepareSessionSearchIdentityNames(projection, params.scope);
      }
    } while (
      projection.needsSelectionPreparation(selection) ||
      (searchIdentities && searchIdentities.cfg !== projection.state.cfg)
    );
    params.onPhase?.("select");
    return select(deviceFilter);
  };
  const signal = params.relatedSignal;
  for (let attempt = 0; attempt < 2; attempt++) {
    let prior: ReturnType<typeof select> | undefined;
    let related: Awaited<ReturnType<typeof projection.relatedIndex.search>> | undefined;
    if (signal) {
      signal.throwIfAborted();
      const selected = await projection.withSelectionPreparation(prepare, scope.environmentId);
      if (
        selected.revision === undefined ||
        !localEmbeddingsEnabled(params.context.getRuntimeConfig())
      ) {
        params.onResult({ results: [], sessions: [] });
        return;
      }
      prior = selected;
      params.onPhase?.("titles");
      const candidates = Array.from(selected.stores.values()).flatMap((store) =>
        Array.from(store.rows.values()),
      );
      const { connId, connectionSignal } = params.client ?? {};
      signal.throwIfAborted();
      if (connId && connectionSignal) {
        const { broadcastToConnIds } = params.context;
        projection.relatedIndex.watchRebuilds(connectionSignal, candidates, (row) =>
          broadcastToConnIds("sessions.search.changed", {}, new Set([connId]), {
            sessionKeys: [row.key],
            agentId: row.agentId,
          }),
        );
      }
      related = await projection.relatedIndex.search(params.query, candidates, signal);
      signal.throwIfAborted();
    }
    const published = await projection.withSelectionPreparation(async (deviceFilter) => {
      const selected = prior ?? (await prepare(deviceFilter));
      if (!relatedChats) {
        params.onPhase?.("transcripts");
      }
      const transcriptStores = relatedChats ? [] : selected.stores;
      const pages = await Promise.all(
        Array.from(transcriptStores, async ([path, { target, rows }]) => ({
          path,
          page: await searchSessionTranscripts(
            {
              ...target,
              sessionKeys: [...rows.keys()],
              query: params.query,
              match: "prefix",
              recentWindow: true,
              includeMatchLines: hasGatewayClientCap(
                params.client?.connect.caps,
                GATEWAY_CLIENT_CAPS.SESSION_SEARCH_MATCH_LINES,
              ),
              limit,
            },
            { agentId: target.agentId, path: target.storePath },
          ),
        })),
      );
      if (getSessionRowProjection(params.context) !== projection) {
        throw new Error("Session search owner changed while reading; retry the request");
      }
      if (
        projection.needsSelectionPreparation(selection) ||
        (searchIdentities && searchIdentities.cfg !== projection.state.cfg)
      ) {
        return false;
      }
      params.onPhase?.("select");
      const current = select(deviceFilter);
      if (!sameSelection(selected, current)) {
        return false;
      }
      const hits = matchingHits(current, pages);
      const matches = hits.slice(0, limit);
      const matchedRows = new Set(related?.rows ?? matches.map(({ row }) => row));
      const untitled: SelectionRow[] = [];
      const rowsWithCurrentHits = new Set(
        matches
          .filter(({ hit, row }) => hit.sessionId === row.entry.sessionId)
          .map(({ row }) => row),
      );
      for (const row of related?.rows ?? rowsWithCurrentHits) {
        if (isIncognitoSessionKey(row.key) || sessionSearchTitle(row)) {
          continue;
        }
        untitled.push(row);
      }
      if (untitled.length) {
        params.onPhase?.("titles");
      }
      const titles = untitled.length
        ? await readSearchTexts(current.stores, untitled, false)
        : undefined;
      params.onPhase?.("rows");
      return withReadySessionRows(
        projection,
        () => {
          projection.setArchivePageSize(matchedRows.size);
          return [...matchedRows].map((row) => ({
            agentId: row.agentId,
            key: row.key,
            storePath: row.storeTarget.storePath,
          }));
        },
        (read) => {
          if (getSessionRowProjection(params.context) !== projection) {
            throw new Error("Session search owner changed while reading; retry the request");
          }
          if (searchIdentities && searchIdentities.cfg !== projection.state.cfg) {
            return false;
          }
          const refreshed = select(deviceFilter);
          if (!sameSelection(selected, refreshed)) {
            return false;
          }
          if (relatedChats && !localEmbeddingsEnabled(params.context.getRuntimeConfig())) {
            params.onResult({ results: [], sessions: [] });
            return true;
          }
          const sessions = [...matchedRows].flatMap((target) => {
            const record = read.describe({
              ...target,
              storePath: target.storeTarget.storePath,
            });
            const row =
              record &&
              refreshed.presentation.present(record, {
                includeDerivedTitles: true,
                personalPins: params.personalPins,
              });
            if (!row) {
              return [];
            }
            const title =
              row.sessionId === target.entry.sessionId ? titles?.get(target)?.[0] : undefined;
            return [row.derivedTitle || !title ? row : { ...row, derivedTitle: title }];
          });
          const archivedTranscriptsExcluded = pages.reduce(
            (count, { page }) => count + (page.archivedTranscriptsExcluded ?? 0),
            0,
          );
          params.onResult({
            results: matches.map((match) => match.hit),
            sessions,
            ...(!relatedChats &&
            !matches.length &&
            refreshed.stores.size > 0 &&
            hasGatewayClientCap(
              params.client?.connect.caps,
              GATEWAY_CLIENT_CAPS.SESSION_RELATED_CHATS,
            ) &&
            localEmbeddingsEnabled(params.context.getRuntimeConfig())
              ? { relatedChatsAvailable: true as const }
              : {}),
            ...(related?.indexing || pages.some(({ page }) => page.indexing)
              ? { indexing: true }
              : {}),
            ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
            ...(hits.length > limit || pages.some(({ page }) => page.truncated)
              ? { truncated: true }
              : {}),
          });
          return true;
        },
        { selection },
      );
    }, scope.environmentId);
    if (published) {
      return;
    }
  }
  throw new Error("Session search scope changed while reading; retry the request");
}

export async function readSearchTexts(
  stores: ReadonlyMap<string, { target: SessionStoreTarget }>,
  requested: SelectionRow[],
  exchanges: boolean,
  signal = getAsyncWorkSignal(),
  failed?: Set<string>,
) {
  const titles = new Map<SelectionRow, string[] | null>();
  const byStore = new Map<SessionStoreTarget, SelectionRow[]>();
  for (const row of requested) {
    const store = stores.get(row.storeTarget.storePath)!.target;
    const group = byStore.get(store) ?? [];
    group.push(row);
    byStore.set(store, group);
  }
  const { withSessionHistoryWorkerDatabase } =
    await import("../../config/sessions/session-transcript-worker-runtime.js");
  await Promise.all(
    Array.from(byStore, async ([store, rows]) => {
      const { path, env } = captureLifecycleDatabaseScope({
        agentId: store.agentId,
        databaseAgentId: store.agentId,
        path: store.storePath,
      });
      signal?.throwIfAborted();
      const read = await withSessionHistoryWorkerDatabase(
        { agentId: store.agentId, path, env },
        (worker) =>
          worker.readSearchTitles(
            {
              env,
              ...(exchanges ? { exchanges: true as const } : {}),
              sessions: rows.map((row) => ({
                sessionKey: row.key,
                sessionId: row.entry.sessionId,
              })),
            },
            signal,
          ),
        transcriptSearchLane,
      ).catch((error: unknown) => {
        signal?.throwIfAborted();
        if (exchanges && !failed) {
          throw error;
        }
        if (failed) {
          for (const row of rows) {
            failed.add(row.key);
          }
        }
        return [];
      });
      signal?.throwIfAborted();
      for (const [index, title] of read.entries()) {
        if (title !== undefined) {
          titles.set(rows[index]!, typeof title === "string" ? [title] : title);
        }
      }
    }),
  );
  return titles;
}
