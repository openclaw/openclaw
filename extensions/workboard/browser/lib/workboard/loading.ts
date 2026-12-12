import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isWorkboardReadRefused } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { setWorkboardCards } from "./card-state.ts";
import { normalizeWorkboardChange } from "./change-payload.ts";
import { formatError } from "./normalization-utils.ts";
import { normalizeCardPayload, normalizeCardsPayload } from "./normalization.ts";
import {
  getWorkboardRuntime,
  getWorkboardState,
  notifyWorkboard,
  workboardHasActiveWrites,
  workboardMutationsReady,
  type WorkboardClientContext,
} from "./runtime.ts";
import type { WorkboardRefreshSource, WorkboardUiState } from "./types.ts";

type LoadWorkboardParams = WorkboardClientContext & {
  source?: WorkboardRefreshSource;
  force?: boolean;
  more?: boolean;
  refreshDiagnostics?: boolean;
  includeCardId?: string;
  preserveError?: boolean;
  publishRefreshStatus?: (refreshed: boolean) => void;
};

export async function loadWorkboard(params: LoadWorkboardParams): Promise<boolean> {
  return !getWorkboardState(params.host).dispatching && (await loadWorkboardCards(params));
}

export async function reloadDispatchedWorkboard(params: WorkboardClientContext): Promise<boolean> {
  // A disconnect during dispatch leaves the next canonical load to the new connection.
  return (
    workboardMutationsReady(getWorkboardState(params.host)) &&
    (await loadWorkboardCards({ ...params, force: true }))
  );
}

async function loadWorkboardCards(params: LoadWorkboardParams): Promise<boolean> {
  const runtime = getWorkboardRuntime(params.host);
  const state = getWorkboardState(params.host);
  if (
    !params.client ||
    (runtime.refusedClient === params.client && params.source !== "manual" && !params.more) ||
    workboardHasActiveWrites(state) ||
    (params.more && !state.nextCursor) ||
    (!params.force && !params.more && (state.loaded || state.loadAttempted))
  ) {
    return false;
  }
  const client = params.client;
  const existingLoad = runtime.loadPromise;
  if (existingLoad) {
    const result = await existingLoad;
    // Forced callers carry their own diagnostics/task-refresh contract, so a
    // weaker in-flight load cannot satisfy them.
    return params.force &&
      runtime.loadClient === client &&
      !state.dispatching &&
      !workboardHasActiveWrites(state)
      ? await loadWorkboard(params)
      : result;
  }
  runtime.loadClient = client;
  runtime.loadSource = params.source ?? (params.more ? "manual" : "initial");
  state.loadAttempted = true;
  state.loading = true;
  if (!params.preserveError) {
    delete runtime.loadError;
    state.error = null;
  }
  state.lastRefreshError = null;
  notifyWorkboard(params.host);
  const loadPromise: Promise<boolean> = Promise.resolve().then(async () => {
    let method = "workboard.cards.list";
    try {
      if (params.refreshDiagnostics) {
        try {
          await client.request("workboard.cards.diagnostics.refresh", {});
        } catch (error) {
          if (runtime.loadPromise === loadPromise) {
            state.lastRefreshError = formatError(error);
          }
        }
      }
      const payload = await client.request(
        "workboard.cards.list",
        params.more
          ? { after: state.nextCursor }
          : runtime.cardsRevision
            ? { sinceRevision: runtime.cardsRevision }
            : {},
      );
      if (runtime.loadPromise !== loadPromise) {
        return false;
      }
      const unchanged = isRecord(payload) && payload.unchanged === true;
      const normalized = unchanged ? state : normalizeCardsPayload(payload);
      if (!unchanged && !params.more) {
        // Refresh the held window through bounded pages; do not collapse a reader
        // back to the first page after every live write.
        const windowSize =
          state.cards.length -
          Number(state.cards.some((card) => card.id === runtime.outsideWindowCardId));
        while (normalized.nextCursor && normalized.cards.length < windowSize) {
          const page = normalizeCardsPayload(
            await client.request("workboard.cards.list", { after: normalized.nextCursor }),
          );
          if (runtime.loadPromise !== loadPromise) {
            return false;
          }
          normalized.cards.push(...page.cards);
          normalized.nextCursor = page.nextCursor;
        }
      }
      if (params.preserveError && shouldDeferWorkboardLiveRefresh(state)) {
        return false;
      }
      // A linked card may be beyond the held window. Read that one exact card and
      // keep it available to its open drawer on refresh; never scan later pages.
      const includeId = params.includeCardId ?? state.editingCardId ?? state.detailCardId;
      let outsideWindowCardId = runtime.outsideWindowCardId;
      if (
        !unchanged &&
        (!params.more || normalized.cards.some((card) => card.id === runtime.outsideWindowCardId))
      ) {
        outsideWindowCardId = undefined;
      }
      let cards = normalized.cards;
      if (
        !params.more &&
        normalized.nextCursor &&
        includeId &&
        !cards.some((card) => card.id === includeId)
      ) {
        method = "workboard.cards.runs";
        const extra = normalizeCardPayload(
          await client.request("workboard.cards.runs", { id: includeId }),
        );
        if (runtime.loadPromise !== loadPromise) {
          return false;
        }
        if (extra?.id === includeId) {
          cards = [...cards, extra];
          outsideWindowCardId = extra.id;
        }
      }
      if (!params.more) {
        runtime.cardsRevision = normalizeWorkboardChange(
          isRecord(payload) ? payload.revision : null,
        );
      }
      runtime.outsideWindowCardId = outsideWindowCardId;
      setWorkboardCards(
        state,
        params.more
          ? [...new Map([...state.cards, ...cards].map((card) => [card.id, card])).values()]
          : cards,
      );
      state.nextCursor = normalized.nextCursor;
      state.boards = normalized.boards;
      state.statuses = normalized.statuses;
      delete runtime.refusedClient;
      const recoveredLoadError = runtime.loadError;
      if (recoveredLoadError !== undefined && state.error === recoveredLoadError) {
        state.error = null;
      }
      delete runtime.loadError;
      // Preserve stale edit text for recovery, but never re-enable its full-card
      // save payload after canonical state may have changed.
      state.mutationReadiness = state.editingCardId ? "stale_edit_draft" : "ready";
      state.loaded = true;
      params.publishRefreshStatus?.(true);
      return true;
    } catch (error) {
      if (runtime.loadPromise === loadPromise) {
        if (isWorkboardReadRefused(error, method)) {
          runtime.refusedClient = client;
        }
        const formattedError = formatError(error);
        if (params.preserveError) {
          state.lastRefreshError = formattedError;
        } else {
          runtime.loadError = formattedError;
          state.error = formattedError;
        }
        params.publishRefreshStatus?.(false);
      }
      return false;
    } finally {
      if (runtime.loadPromise === loadPromise) {
        if (!state.draftSaving) {
          state.loading = false;
        }
        delete runtime.loadPromise;
      }
      notifyWorkboard(params.host);
    }
  });
  runtime.loadPromise = loadPromise;
  return await loadPromise;
}

export async function refreshWorkboard(
  params: WorkboardClientContext & {
    source: WorkboardRefreshSource;
    refreshDiagnostics?: boolean;
    includeCardId?: string;
  },
): Promise<boolean> {
  const state = getWorkboardState(params.host);
  const passive = params.source === "live";
  if (state.dispatching || workboardHasActiveWrites(state)) {
    return false;
  }
  state.lastRefreshError = null;
  notifyWorkboard(params.host);
  if (!params.client) {
    state.lastRefreshError = t("workboard.gatewayUnavailable");
    notifyWorkboard(params.host);
    return false;
  }
  return await loadWorkboard({
    host: params.host,
    client: params.client,
    source: params.source,
    force: true,
    refreshDiagnostics: params.refreshDiagnostics,
    includeCardId: params.includeCardId,
    preserveError: passive,
    publishRefreshStatus(refreshed) {
      if (!passive && state.error) {
        state.lastRefreshError = state.error;
      } else if (refreshed) {
        state.lastRefreshAt = Date.now();
      }
    },
  });
}

export function shouldDeferWorkboardLiveRefresh(state: WorkboardUiState): boolean {
  return Boolean(
    state.draftOpen ||
    state.editingCardId ||
    workboardHasActiveWrites(state) ||
    state.draggedCardId ||
    state.dispatching ||
    state.detailCommentBody.trim() ||
    state.draftCommentBody.trim(),
  );
}
