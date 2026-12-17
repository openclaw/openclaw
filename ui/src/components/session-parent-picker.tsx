import { createMemo, createSignal, Errored, For, Loading } from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import * as sessionKey from "../lib/sessions/session-key.ts";
import {
  requestSessionListParams,
  SESSION_SEARCH_SCOPE,
} from "../lib/sessions/session-requests.ts";
import type { SidebarSessionMutationScope } from "./app-sidebar-session-types.ts";
import { withPromiseModalHost } from "./promise-modal-host.ts";
import type { SessionActionRow } from "./session-organizer-batch-mutations.ts";
import { DialogHeader } from "./solid/dialog-header.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";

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
              agentId: sessionKey.resolveUiSessionRowAgentId(session, scope.selectedAgentId),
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
            [...(scope.sessions.state.result?.sessions ?? []), ...result.sessions].map((r) => [
              r.key,
              r,
            ]),
          );
          const mainKey = sessionKey.resolveUiConfiguredMainKey({
            agentsList: scope.context.agents.state.agentsList,
            hello: scope.gateway.snapshot.hello,
          });
          const sourceParent = sessionKey.resolveUiSessionPlacementParentKey(
            rows.get(session.key) ?? session,
          );
          return result.sessions.filter((row) => {
            if (
              !sessionKey.canArchiveSessionRow(row, mainKey) ||
              !sessionKey.possibleSessionParent(session, row) ||
              sessionKey.areUiSessionKeysEquivalent(sourceParent, row.key) ||
              !readSessionMethodAccess(scope.gateway.snapshot, sessionKey.sessionMoveAccess(row))
                .allowed
            ) {
              return false;
            }
            const seen = new Set<string>();
            for (
              let p = sessionKey.resolveUiSessionPlacementParentKey(row);
              p;
              p = sessionKey.resolveUiSessionPlacementParentKey(rows.get(p))
            ) {
              if (seen.has(p) || sessionKey.areUiSessionKeysEquivalent(p, session.key)) {
                return false;
              }
              seen.add(p);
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
                    ref={(el) => (input = el)}
                    type="search"
                    autocomplete="off"
                    placeholder={t("sessionsView.searchParents")}
                    autofocus
                    onInput={() => debounce.schedule()}
                  />
                </label>
                <div class="session-parent-picker__results">
                  <Errored
                    fallback={(e) => (
                      <InlineAlert tone="danger" role="alert">
                        {formatUiError(e())}
                      </InlineAlert>
                    )}
                  >
                    <Loading
                      on={search()}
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
