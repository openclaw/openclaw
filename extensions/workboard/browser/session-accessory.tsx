/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type { ControlUiAccessory } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createMemo, createSignal, Show } from "solid-js";
import {
  isWorkboardReadRefused,
  workboardReadAccess,
  type WorkboardReadAccess,
} from "./api/gateway.ts";
import { icons } from "./components/icons.tsx";
import { t } from "./i18n/index.ts";
import { workboardCardBoardId } from "./lib/workboard/board-filter.ts";
import { isActiveWorkboardCard } from "./lib/workboard/card-state.ts";
import { normalizeWorkboardChange } from "./lib/workboard/change-payload.ts";
import { normalizeCardsPayload } from "./lib/workboard/normalization.ts";
import { WorkboardReadRetry } from "./lib/workboard/read-retry.ts";
import { findWorkboardSessionCard } from "./lib/workboard/session-links.ts";
import { WORKBOARD_CHANGED_EVENT, type WorkboardCard } from "./lib/workboard/types.ts";
import { matchesAgentScope } from "./pages/workboard/agent-filter.ts";
import { workboardPageTarget } from "./pages/workboard/page-target.ts";

export function createWorkboardSessionAccessory(): ControlUiAccessory["mount"] {
  let refusedAccess: WorkboardReadAccess = null;
  return (container, initialContext) => {
    let context = initialContext;
    let disposed = false;
    const host = context.host;
    const [revision, setRevision] = createSignal(0);
    const publish = () => setRevision((value) => value + 1);
    let access: WorkboardReadAccess = null;
    let sessionKey: string | null = null;
    let cards: WorkboardCard[] = [];
    let cardsRevision: ReturnType<typeof normalizeWorkboardChange> = null;
    let load: object | null = null;
    let pending = false;
    const retry = new WorkboardReadRetry();
    async function refresh() {
      if (!sessionKey || access === refusedAccess || retry.pending) {
        return;
      }
      if (load) {
        pending = true;
        return;
      }
      const token = {};
      load = token;
      const key = sessionKey;
      try {
        do {
          pending = false;
          const payload = await host.request("workboard.cards.list", {
            sessionKey: key,
            ...(cardsRevision ? { sinceRevision: { ...cardsRevision, sessionKey: key } } : {}),
          });
          if (load !== token) {
            return;
          }
          if (!isRecord(payload) || (payload.unchanged !== true && !Array.isArray(payload.cards))) {
            throw new Error("Invalid Workboard session response");
          }
          if (payload.unchanged !== true) {
            const page = normalizeCardsPayload(payload);
            const nextCards = page.cards;
            let after = page.nextCursor;
            while (after) {
              const next = normalizeCardsPayload(
                await host.request("workboard.cards.list", { sessionKey: key, after }),
              );
              if (load !== token) {
                return;
              }
              nextCards.push(...next.cards);
              after = next.nextCursor;
            }
            cards = nextCards;
          }
          const receipt = isRecord(payload.revision) ? payload.revision : {};
          cardsRevision = normalizeWorkboardChange({
            epoch: receipt.epoch,
            revision: receipt.revision,
            references: receipt.references,
          });
          retry.reset();
          publish();
        } while (pending);
      } catch (error) {
        if (load !== token) {
          return;
        }
        if (isWorkboardReadRefused(error, "workboard.cards.list")) {
          refusedAccess = access;
          retry.reset();
        } else {
          retry.schedule(() => void refresh());
        }
      } finally {
        if (load === token) {
          load = null;
        }
      }
    }
    function sync() {
      const nextAccess = workboardReadAccess(host.connection);
      const key =
        context.presented && !context.signal.aborted && nextAccess
          ? host.sessions.normalizeKey(context.props.sessionKey)
          : "";
      const next = key && key !== "global" && key !== "unknown" ? key : null;
      if (next !== sessionKey || nextAccess !== access) {
        if (nextAccess !== refusedAccess) {
          refusedAccess = null;
        }
        access = nextAccess;
        sessionKey = next;
        cards = [];
        cardsRevision = null;
        load = null;
        pending = false;
        retry.reset();
        void refresh();
      }
      publish();
    }
    function SessionAccessory() {
      const card = createMemo(() => {
        revision();
        const current =
          context.presented && host.connection.connected
            ? findWorkboardSessionCard(cards, context.props.sessionKey)
            : null;
        return current && isActiveWorkboardCard(current) ? current : null;
      });
      const target = (linked: WorkboardCard) =>
        workboardPageTarget(workboardCardBoardId(linked), linked.id);
      return (
        <Show when={card()}>
          {(current) => (
            <a
              class="workboard-session-chip"
              href={host.navigation.pageHref(target(current()))}
              aria-label={`${current().title} — ${t(`workboard.status.${current().status}`)}`}
              onClick={(event: MouseEvent) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                if (
                  disposed ||
                  !context.presented ||
                  context.signal.aborted ||
                  !host.connection.connected
                ) {
                  return;
                }
                const activeCard = findWorkboardSessionCard(cards, context.props.sessionKey);
                if (!activeCard || !isActiveWorkboardCard(activeCard)) {
                  return;
                }
                if (
                  !matchesAgentScope(
                    activeCard,
                    host.agents.defaultId ?? host.connection.assistantAgentId,
                    host.agents.scopeId,
                  )
                ) {
                  host.agents.setScope(null);
                }
                host.navigation.openPage(target(activeCard));
              }}
            >
              {icons.kanban}
              <span class="workboard-session-chip__title">{current().title}</span>
              <span class="workboard-session-chip__status">
                {t(`workboard.status.${current().status}`)}
              </span>
            </a>
          )}
        </Show>
      );
    }
    const disposeRoot = render(() => <SessionAccessory />, container);
    const stopHost = host.subscribe(sync);
    const stopEvents = host.onEvent(WORKBOARD_CHANGED_EVENT, (payload) => {
      const change = normalizeWorkboardChange(payload);
      if (
        change &&
        cardsRevision?.epoch === change.epoch &&
        cardsRevision.revision === change.cardsRevision
      ) {
        return;
      }
      void refresh();
    });
    sync();
    return {
      update(next) {
        context = next;
        sync();
      },
      dispose() {
        disposed = true;
        stopHost();
        load = null;
        sessionKey = null;
        retry.reset();
        stopEvents();
        disposeRoot();
      },
    };
  };
}
