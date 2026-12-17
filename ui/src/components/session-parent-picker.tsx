import { createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { appendSessionResults } from "../lib/sessions/reconcile.ts";
import {
  areUiSessionKeysEquivalent,
  canArchiveSessionRow,
  resolveUiConfiguredMainKey,
  resolveUiSessionPlacementParentKey,
  resolveUiSessionRowAgentId,
} from "../lib/sessions/session-key.ts";
import {
  requestSessionListParams,
  SESSION_SEARCH_SCOPE,
} from "../lib/sessions/session-requests.ts";
import type { SidebarSessionMutationScope } from "./app-sidebar-session-types.ts";
import { withPromiseModalHost } from "./promise-modal-host.ts";
import { possibleSessionParent, sessionMoveAccess } from "./session-move-target.ts";
import type { SessionActionRow } from "./session-organizer-batch-mutations.ts";
import { DialogHeader } from "./solid/dialog-header.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import "../styles/session-parent-picker.css";

export function pickSessionParent(
  session: SessionActionRow,
  scope: SidebarSessionMutationScope,
  isCurrent: () => boolean,
) {
  return withPromiseModalHost<GatewaySessionRow | null>(
    { signal: scope.signal, value: null },
    (modal) =>
      modal.render(() => {
        let input!: HTMLInputElement;
        const [query, setQuery] = createSignal("");
        const [request, setRequest] = createSignal<{
          text: string;
          previous?: SessionsListResult;
          offset?: number;
        }>({ text: "" });
        const debounce = createTimeout(() => setRequest({ text: input.value.trim() }), 180);
        const title = () => t("sessionsView.moveUnderTitle", { name: session.label });
        const candidates = createMemo(async () => {
          const { text, previous, offset } = request();
          const page = await requestSessionListParams(
            scope.client,
            {
              ...SESSION_SEARCH_SCOPE,
              source: "sidebar",
              rowMode: "compact",
              archived: false,
              agentId: resolveUiSessionRowAgentId(session, scope.selectedAgentId),
              limit: 100,
              ...(offset ? { offset } : {}),
              includeDerivedTitles: true,
              ...(text ? { search: text, searchTitlesOnly: true } : {}),
            },
            () => !modal.settled && isCurrent(),
            { signal: scope.signal },
          );
          if (!page || modal.settled || !isCurrent()) {
            return { choices: [], more: undefined };
          }
          const result = previous ? appendSessionResults(previous, page) : page;
          const next = page.nextOffset ?? (offset ?? 0) + page.sessions.length;
          if (result.hasMore && next <= (offset ?? 0)) {
            throw new Error("Session list pagination did not advance.");
          }
          const more = result.hasMore ? { text, previous: result, offset: next } : undefined;
          const rows = new Map(
            [...(scope.sessions.state.result?.sessions ?? []), ...result.sessions].map((row) => [
              row.key,
              row,
            ]),
          );
          const mainKey = resolveUiConfiguredMainKey({
            agentsList: scope.context.agents.state.agentsList,
            hello: scope.gateway.snapshot.hello,
          });
          const sourceParent = resolveUiSessionPlacementParentKey(rows.get(session.key) ?? session);
          const choices = result.sessions.filter((row) => {
            if (
              !canArchiveSessionRow(row, mainKey) ||
              !possibleSessionParent(session, row) ||
              areUiSessionKeysEquivalent(sourceParent, row.key) ||
              !readSessionMethodAccess(scope.gateway.snapshot, sessionMoveAccess(row)).allowed
            ) {
              return false;
            }
            const seen = new Set<string>();
            for (
              let parent = resolveUiSessionPlacementParentKey(row);
              parent;
              parent = resolveUiSessionPlacementParentKey(rows.get(parent))
            ) {
              if (seen.has(parent) || areUiSessionKeysEquivalent(parent, session.key)) {
                return false;
              }
              seen.add(parent);
            }
            return true;
          });
          return { choices, more };
        });
        const close = () => modal.finish(null);
        return (
          <openclaw-modal-dialog
            label={title()}
            prop:initialFocus={() => input}
            onModal-cancel={close}
          >
            <div class="oc-dialog session-parent-picker">
              <DialogHeader title={title()} onClose={close} />
              <div class="oc-dialog__body">
                <label class="field">
                  <span class="sr-only">{t("sessionsView.searchParents")}</span>
                  <input
                    ref={(el) => {
                      input = el;
                    }}
                    type="search"
                    autocomplete="off"
                    placeholder={t("sessionsView.searchParents")}
                    autofocus
                    onInput={(e) => {
                      setQuery(e.currentTarget.value.trim());
                      debounce.schedule();
                    }}
                  />
                </label>
                <div class="session-parent-picker__results">
                  <Errored
                    fallback={(error) => (
                      <InlineAlert tone="danger" role="alert">
                        {formatUiError(error())}
                      </InlineAlert>
                    )}
                  >
                    <Loading
                      on={request()}
                      fallback={<span role="status">{t("common.loading")}</span>}
                    >
                      <Show
                        when={query() === request().text}
                        fallback={<span role="status">{t("common.loading")}</span>}
                      >
                        <For
                          each={candidates().choices}
                          fallback={
                            <Show when={!candidates().more}>
                              <span role="status">{t("sessionsView.noParents")}</span>
                            </Show>
                          }
                        >
                          {(row) => (
                            <button type="button" class="btn" onClick={() => modal.finish(row)}>
                              {resolveSessionDisplayName(row.key, row)}
                            </button>
                          )}
                        </For>
                        <Show when={candidates().more}>
                          <button
                            type="button"
                            class="btn"
                            onClick={() => {
                              const next = candidates().more;
                              if (next && query() === next.text) {
                                setRequest(next);
                              }
                            }}
                          >
                            {t("sessionsView.loadMore")}
                          </button>
                        </Show>
                      </Show>
                    </Loading>
                  </Errored>
                </div>
              </div>
              <openclaw-modal-actions class="oc-dialog__footer">
                <button type="button" class="btn" onClick={close}>
                  {t("common.cancel")}
                </button>
              </openclaw-modal-actions>
            </div>
          </openclaw-modal-dialog>
        );
      }),
  );
}
