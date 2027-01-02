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
import { takeSessionSpreadSearchHits } from "../../config/sessions/session-transcript-search-policy.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import { transcriptSearchLane } from "../../config/sessions/session-transcript-worker-resources.js";
import type { SessionStoreTarget } from "../../config/sessions/targets.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { filterSessionEntries, type SessionListFilterParams } from "../session-list-filters.js";
import { withReadySessionRows } from "../session-row-prepared-read.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "../session-row-projection-access.js";
import type { SelectionRow } from "../session-row-selection-facts.js";
import { deriveSessionTitle } from "../session-utils-core.js";
import { resolveGatewaySessionDisplayName } from "../session-utils-display.js";
import {
  prepareProjectedSessionList,
  prepareSessionSearchIdentityNames,
} from "../session-utils-list.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const SEARCH_SESSION_ROW_LIMIT = 25;

export async function searchProjectedSessionTranscripts(params: {
  query: string;
  limit?: number;
  scope: NonNullable<SessionsSearchParams["scope"]>;
  personalPins?: ReadonlyMap<string, number> | null;
  context: GatewayRequestContext;
  client: GatewayClient | null;
  superseded?: AbortSignal;
  onPhase?: (
    phase: "prepareSelection" | "select" | "transcripts" | "titles" | "rows" | "response",
  ) => void;
  onResult: (result: SessionsSearchResult) => void;
}) {
  const projection = requireSessionRowProjection(params.context);
  const selection = {
    metadataOnly: !params.scope.search?.trim() && params.scope.hasBoard === undefined,
    includeCatalog: true,
  };
  let searchIdentities: Awaited<ReturnType<typeof prepareSessionSearchIdentityNames>> | undefined;
  const select = (
    deviceFilter: SessionListFilterParams["deviceFilter"],
    archivedKeys?: ReadonlySet<string>,
  ) => {
    const { prepared, presentation, filters } = prepareProjectedSessionList({
      projection,
      opts: archivedKeys ? { ...params.scope, archived: true } : params.scope,
      candidateKeys: archivedKeys,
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
    const stores = new Map<
      string,
      { target: SessionStoreTarget; rows: Map<string, SelectionRow> }
    >();
    for (const [key] of entries) {
      const row = prepared.getTarget(key);
      if (!row) {
        continue;
      }
      const store = stores.get(row.storeTarget.storePath) ?? {
        target: row.storeTarget,
        rows: new Map<string, SelectionRow>(),
      };
      store.rows.set(row.key, row);
      stores.set(row.storeTarget.storePath, store);
    }
    return { stores, presentation };
  };
  const limit = params.limit ?? 10;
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
  const readPage = async (selected: ReturnType<typeof select>) => {
    params.onPhase?.("transcripts");
    const pages = await Promise.all(
      Array.from(selected.stores, async ([path, { target, rows }]) => ({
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
          undefined,
          undefined,
          params.superseded,
        ),
      })),
    );
    return { selected, pages };
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let buffered: Awaited<ReturnType<typeof readPage>> | undefined;
    const published = await projection.withSelectionPreparation(async (deviceFilter) => {
      if (!buffered) {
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
        buffered = await readPage(select(deviceFilter));
      }
      const { selected, pages } = buffered;
      const selectionStillValid = (current: ReturnType<typeof select>) =>
        pages.every(({ path, page }) => {
          const { rows, target } = selected.stores.get(path)!;
          const next = current.stores.get(path);
          const sameRow = (row: SelectionRow, live: SelectionRow | undefined) =>
            live?.generation === row.generation && live.storeTarget.agentId === target.agentId;
          const missing = new Set<string>();
          for (const [key, row] of rows) {
            const live = next?.rows.get(key);
            if (!live) {
              missing.add(key);
            } else if (!sameRow(row, live)) {
              return false;
            }
          }
          if (!missing.size) {
            return true;
          }
          if (
            params.scope.archived ||
            !page.metadataSessionKeys ||
            page.metadataSessionKeys.some((key) => missing.has(key)) ||
            page.hits.some((hit) =>
              [hit, ...(hit.otherForks ?? [])].some(({ sessionKey }) => missing.has(sessionKey)),
            )
          ) {
            return false;
          }
          const archived = select(deviceFilter, missing).stores.get(path);
          return [...missing].every((key) => sameRow(rows.get(key)!, archived?.rows.get(key)));
        });
      if (projection.needsSelectionPreparation(selection)) {
        await projection.prepareSelection(selection);
      }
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
      if (!selectionStillValid(current)) {
        return false;
      }
      const hits = matchingHits(current, pages);
      const matches = takeSessionSpreadSearchHits(hits, limit, ({ row }) => row);
      type HitRow = (typeof matches)[number]["row"];
      const forks = matches.flatMap(({ hit, row }) =>
        (hit.otherForks ?? []).flatMap(({ sessionKey, sessionId }) => {
          const fork = current.stores.get(row.storeTarget.storePath)?.rows.get(sessionKey);
          return fork ? [{ hit: { sessionId }, row: fork }] : [];
        }),
      );
      const matchedRows = new Set(
        [...new Set([...matches, ...forks].map(({ row }) => row))].slice(
          0,
          SEARCH_SESSION_ROW_LIMIT,
        ),
      );
      const untitledByStore = new Map<SessionStoreTarget, HitRow[]>();
      const rowsWithCurrentHits = new Set(
        [...matches, ...forks]
          .filter(({ hit, row }) => matchedRows.has(row) && hit.sessionId === row.entry.sessionId)
          .map(({ row }) => row),
      );
      for (const row of rowsWithCurrentHits) {
        if (
          isIncognitoSessionKey(row.key) ||
          deriveSessionTitle(
            row.entry,
            undefined,
            resolveGatewaySessionDisplayName(row.key, row.entry),
          )
        ) {
          continue;
        }
        const store = current.stores.get(row.storeTarget.storePath)!.target;
        const rows = untitledByStore.get(store);
        if (rows) {
          rows.push(row);
        } else {
          untitledByStore.set(store, [row]);
        }
      }
      const titles = new Map<HitRow, string>();
      if (untitledByStore.size) {
        params.onPhase?.("titles");
        const { withSessionHistoryWorkerDatabase } =
          await import("../../config/sessions/session-transcript-worker-runtime.js");
        const signal = getAsyncWorkSignal();
        await Promise.all(
          Array.from(untitledByStore, async ([store, rows]) => {
            const { path, env } = captureLifecycleDatabaseScope({
              agentId: store.agentId,
              databaseAgentId: store.agentId,
              path: store.storePath,
            });
            const read = await withSessionHistoryWorkerDatabase(
              { agentId: store.agentId, path, env },
              (worker) =>
                worker.readSearchTitles(
                  {
                    env,
                    sessions: rows.map((row) => ({
                      sessionKey: row.key,
                      sessionId: row.entry.sessionId,
                    })),
                  },
                  signal,
                ),
              transcriptSearchLane,
            ).catch(() => {
              signal?.throwIfAborted();
              return [];
            });
            for (const [index, title] of read.entries()) {
              if (title) {
                titles.set(rows[index]!, title);
              }
            }
          }),
        );
      }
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
          if (!selectionStillValid(refreshed)) {
            return false;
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
            const title = row.sessionId === target.entry.sessionId ? titles.get(target) : undefined;
            return [row.derivedTitle || !title ? row : { ...row, derivedTitle: title }];
          });
          const archivedTranscriptsExcluded = pages.reduce(
            (count, { page }) => count + (page.archivedTranscriptsExcluded ?? 0),
            0,
          );
          params.onResult({
            results: matches.map((match) => match.hit),
            sessions,
            ...(pages.some(({ page }) => page.indexing) ? { indexing: true } : {}),
            ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
            ...(hits.length > limit || pages.some(({ page }) => page.truncated)
              ? { truncated: true }
              : {}),
          });
          return true;
        },
        { selection },
      );
    }, params.scope.environmentId);
    if (published) {
      return;
    }
  }
  throw new Error("Session search scope changed while reading; retry the request");
}
