import { createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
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
        const [search, setSearch] = createSignal("");
        const debounce = createTimeout(() => setSearch(input.value.trim()), 180);
        const title = () => t("sessionsView.moveUnderTitle", { name: session.label });
        const candidates = createMemo(async () => {
          const text = search();
          const result = await requestSessionListParams(
            scope.client,
            {
              ...SESSION_SEARCH_SCOPE,
              source: "sidebar",
              rowMode: "compact",
              archived: false,
              agentId: resolveUiSessionRowAgentId(session, scope.selectedAgentId),
              limit: 100,
              includeDerivedTitles: true,
              ...(text ? { search: text, searchTitlesOnly: true } : {}),
            },
            () => !modal.settled && isCurrent(),
            { signal: scope.signal },
          );
          if (!result || modal.settled || !isCurrent()) {
            return [];
          }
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
          return result.sessions.filter((row) => {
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
                      on={search()}
                      fallback={<span role="status">{t("common.loading")}</span>}
                    >
                      <Show
                        when={query() === search()}
                        fallback={<span role="status">{t("common.loading")}</span>}
                      >
                        <For
                          each={candidates()}
                          fallback={<span role="status">{t("sessionsView.noParents")}</span>}
                        >
                          {(row) => (
                            <button type="button" class="btn" onClick={() => modal.finish(row)}>
                              {resolveSessionDisplayName(row.key, row)}
                            </button>
                          )}
                        </For>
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
