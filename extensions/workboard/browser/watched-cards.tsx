/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type { ControlUiAccessory, ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createMemo, createSignal, For, Show } from "solid-js";
import { workboardOperatorAskKind } from "../src/workboard-operator-ask.ts";
import { icons } from "./components/icons.tsx";
import { t } from "./i18n/index.ts";
import { workboardCardBoardId } from "./lib/workboard/board-filter.ts";
import type { WorkboardCard, WorkboardStatus } from "./lib/workboard/types.ts";
import { matchesAgentScope } from "./pages/workboard/agent-filter.ts";
import { workboardPageTarget } from "./pages/workboard/page-target.ts";
import type { WorkboardSessionCardQueries } from "./session-cards.ts";

const DONE_RETENTION_MS = 15 * 60_000;
const TIERS = ["decision", "blocked", "review", "running", "queued", "done"] as const;
let listSequence = 0;

function tier(card: WorkboardCard): (typeof TIERS)[number] {
  if (card.status === "blocked") {
    const ask = workboardOperatorAskKind(card);
    return ask === "decision" || ask === "input" || (!ask && card.metadata?.automation?.ask)
      ? "decision"
      : "blocked";
  }
  return card.status === "review" || card.status === "running" || card.status === "done"
    ? card.status
    : "queued";
}

const completedAt = (card: WorkboardCard) => card.completedAt ?? card.updatedAt;
const statusLabel = (card: WorkboardCard) => t(`workboard.status.${card.status}`);

function storedRecord(slot: string, limit: number) {
  const memory = new Map<string, unknown>();
  function read(host: ControlUiHost): Map<string, unknown> {
    try {
      const storage = host.recoveryStorage;
      if (storage) {
        storage.assertCurrent();
        const value: unknown = JSON.parse(storage.getItem(slot) ?? "{}");
        if (isRecord(value)) {
          return new Map(Object.entries(value));
        }
      }
    } catch {}
    return memory;
  }
  return {
    read,
    set(host: ControlUiHost, key: string, value: unknown) {
      const entries = new Map(read(host));
      entries.delete(key);
      entries.set(key, value);
      for (const oldest of entries.keys()) {
        if (entries.size <= limit) {
          break;
        }
        entries.delete(oldest);
      }
      memory.clear();
      for (const [entryKey, entryValue] of entries) {
        memory.set(entryKey, entryValue);
      }
      try {
        const storage = host.recoveryStorage;
        storage?.assertCurrent();
        storage?.setItem(slot, JSON.stringify(Object.fromEntries(entries)));
      } catch {}
    },
  };
}

export function createWorkboardWatchedCardsAccessory(
  queries: WorkboardSessionCardQueries,
): ControlUiAccessory["mount"] {
  const dismissed = storedRecord("watched-cards:dismissed:v1", 200);
  const expansion = storedRecord("watched-cards:expanded:v1", 100);
  return (container, initialContext) => {
    let context = initialContext;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let toggleButton: HTMLButtonElement | undefined;
    const host = context.host;
    const listId = `workboard-watched-cards-${++listSequence}`;
    const statuses = new Map<string, WorkboardStatus>();
    const observedDoneAt = new Map<string, number>();
    const [revision, setRevision] = createSignal(0);
    const [now, setNow] = createSignal(Date.now());
    const session = queries.observe(() => {
      if (active()) {
        observe();
      }
      publish();
    });
    const active = () =>
      !disposed && context.presented && !context.signal.aborted && host.connection.connected;
    const sessionKey = () => host.sessions.normalizeKey(context.props.sessionKey);
    const doneAt = (card: WorkboardCard) =>
      Math.max(completedAt(card), observedDoneAt.get(card.id) ?? 0);
    function visible(at: number): WorkboardCard[] {
      if (!active()) {
        return [];
      }
      const key = sessionKey();
      const dismissedAt = dismissed.read(host);
      return session
        .cards()
        .filter((card) => {
          const wake = card.metadata?.automation?.wakeSessionKey;
          return (
            !card.metadata?.archivedAt &&
            typeof wake === "string" &&
            host.sessions.normalizeKey(wake) === key &&
            (card.status !== "done" ||
              (dismissedAt.get(`${key}\n${card.id}`) !== completedAt(card) &&
                at - doneAt(card) < DONE_RETENTION_MS))
          );
        })
        .toSorted(
          (left, right) =>
            TIERS.indexOf(tier(left)) - TIERS.indexOf(tier(right)) ||
            right.updatedAt - left.updatedAt ||
            left.id.localeCompare(right.id),
        );
    }
    function observe() {
      const at = Date.now();
      for (const card of session.cards()) {
        const previous = statuses.get(card.id);
        if (card.status !== "done") {
          observedDoneAt.delete(card.id);
        } else if (previous !== undefined && previous !== "done") {
          observedDoneAt.set(card.id, at);
        }
        statuses.set(card.id, card.status);
      }
    }
    function schedule() {
      clearTimeout(timer);
      timer = undefined;
      const at = Date.now();
      const expiries = visible(at)
        .filter((card) => card.status === "done")
        .map((card) => doneAt(card) + DONE_RETENTION_MS);
      if (expiries.length) {
        timer = setTimeout(
          () => {
            timer = undefined;
            publish();
          },
          Math.max(0, Math.min(...expiries) - at),
        );
      }
    }
    function publish() {
      setNow(Date.now());
      setRevision((value) => value + 1);
      schedule();
    }
    let syncedKey: string | null = null;
    function sync() {
      session.sync(
        context.props.sessionKey,
        context.presented && !context.signal.aborted && host.connection.connected,
      );
      const key = sessionKey();
      if (key !== syncedKey || !active()) {
        statuses.clear();
      }
      if (key !== syncedKey) {
        syncedKey = key;
        observedDoneAt.clear();
      }
      publish();
    }
    function dismiss(cards: readonly WorkboardCard[]) {
      const key = sessionKey();
      for (const card of cards) {
        dismissed.set(host, `${key}\n${card.id}`, completedAt(card));
      }
      publish();
    }
    function openCard(event: MouseEvent, card: WorkboardCard) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      if (!active()) {
        return;
      }
      if (
        !matchesAgentScope(
          card,
          host.agents.defaultId ?? host.connection.assistantAgentId,
          host.agents.scopeId,
        )
      ) {
        host.agents.setScope(null);
      }
      host.navigation.openPage(workboardPageTarget(workboardCardBoardId(card), card.id));
    }
    const cardHref = (card: WorkboardCard) =>
      host.navigation.pageHref(workboardPageTarget(workboardCardBoardId(card), card.id));
    function WatchedCards() {
      const cards = createMemo(() => {
        revision();
        return visible(now());
      });
      const expanded = createMemo(() => {
        revision();
        return expansion.read(host).get(sessionKey()) === true;
      });
      const doneCards = createMemo(() => cards().filter((card) => card.status === "done"));
      const single = createMemo(() => (cards().length === 1 ? cards()[0] : undefined));
      const tone = createMemo(() => {
        const list = cards();
        return list.some((card) => card.status === "blocked" || card.status === "review")
          ? "attention"
          : list.some((card) => card.status === "running")
            ? "active"
            : list.every((card) => card.status === "done")
              ? "done"
              : "idle";
      });
      const rollup = createMemo(() => {
        const counts = new Map<string, number>();
        for (const card of cards()) {
          const name = tier(card);
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        return [...counts]
          .slice(0, 3)
          .map(([name, count]) => t(`workboard.watched.rollup.${name}`, { count: String(count) }))
          .join(" · ");
      });
      const announcement = createMemo(() => {
        const first = single();
        return first
          ? t("workboard.watched.announceOne", { title: first.title, status: statusLabel(first) })
          : t("workboard.watched.announceMany", {
              count: String(cards().length),
              summary: rollup(),
            });
      });
      const clearAsText = () => cards().length > 1 && expanded();
      const dismissLabel = () => {
        const [first, ...rest] = doneCards();
        return first && !rest.length
          ? t("workboard.watched.dismissCard", { title: first.title })
          : t("workboard.watched.clearCompleted");
      };
      const rowMeta = (card: WorkboardCard) =>
        card.agentId
          ? t("workboard.watched.rowMeta", { status: statusLabel(card), agent: card.agentId })
          : statusLabel(card);
      const toggle = () => {
        expansion.set(host, sessionKey(), !expanded());
        publish();
      };
      return (
        <Show when={cards().length > 0}>
          <section
            class="workboard-watched-pin"
            data-test-id="workboard-watched-cards"
            data-tone={tone()}
            data-expanded={expanded() ? "true" : "false"}
            aria-label={t("workboard.watched.region")}
          >
            <span class="workboard-watched-pin__sr" role="status" aria-live="polite">
              {announcement()}
            </span>
            <div class="workboard-watched-pin__header">
              <button
                ref={(element: HTMLButtonElement) => {
                  toggleButton = element;
                }}
                type="button"
                class="workboard-watched-pin__toggle"
                aria-expanded={expanded() ? "true" : "false"}
                aria-controls={expanded() ? listId : undefined}
                onClick={toggle}
              >
                <span class="workboard-watched-pin__icon" aria-hidden="true">
                  {icons.kanban}
                </span>
                <span class="workboard-watched-pin__dot" data-tone={tone()} aria-hidden="true" />
                <Show
                  when={single()}
                  fallback={
                    <>
                      <span class="workboard-watched-pin__title">
                        {t("workboard.watched.watchingCount", { count: String(cards().length) })}
                      </span>
                      <span class="workboard-watched-pin__meta">{rollup()}</span>
                    </>
                  }
                >
                  {(first) => (
                    <>
                      <span class="workboard-watched-pin__status">{statusLabel(first())}</span>
                      <span class="workboard-watched-pin__title">{first().title}</span>
                      <Show when={first().agentId}>
                        {(agent) => <span class="workboard-watched-pin__meta">{agent()}</span>}
                      </Show>
                    </>
                  )}
                </Show>
                <span class="workboard-watched-pin__chevron" aria-hidden="true">
                  {expanded() ? icons.chevronDown : icons.chevronRight}
                </span>
              </button>
              <div class="workboard-watched-pin__actions">
                <Show when={single()}>
                  {(first) => (
                    <a
                      class="workboard-watched-pin__open"
                      href={cardHref(first())}
                      onClick={(event: MouseEvent) => openCard(event, first())}
                    >
                      {t("workboard.watched.openCard")}
                    </a>
                  )}
                </Show>
                <Show when={doneCards().length > 0}>
                  <button
                    type="button"
                    class="workboard-watched-pin__dismiss"
                    aria-label={clearAsText() ? undefined : dismissLabel()}
                    onClick={() => {
                      if (cards().length > doneCards().length) {
                        toggleButton?.focus();
                      }
                      dismiss(doneCards());
                    }}
                  >
                    {clearAsText() ? t("workboard.watched.clearCompleted") : icons.x}
                  </button>
                </Show>
              </div>
            </div>
            <Show when={expanded()}>
              <ul id={listId} class="workboard-watched-pin__list">
                <For each={cards()} keyed={(card) => card.id}>
                  {(card) => (
                    <li class="workboard-watched-pin__row" data-status={card().status}>
                      <a
                        class="workboard-watched-pin__link"
                        href={cardHref(card())}
                        onClick={(event: MouseEvent) => openCard(event, card())}
                      >
                        <span
                          class="workboard-watched-pin__dot"
                          data-status={card().status}
                          aria-hidden="true"
                        />
                        <span class="workboard-watched-pin__row-title">{card().title}</span>
                        <span class="workboard-watched-pin__row-meta">{rowMeta(card())}</span>
                      </a>
                      <Show when={card().status === "done"}>
                        <button
                          type="button"
                          class="workboard-watched-pin__row-dismiss"
                          aria-label={t("workboard.watched.dismissCard", { title: card().title })}
                          onClick={() => {
                            toggleButton?.focus();
                            dismiss([card()]);
                          }}
                        >
                          {icons.x}
                        </button>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </section>
        </Show>
      );
    }
    const disposeRoot = render(() => <WatchedCards />, container);
    const stopHost = host.subscribe(sync);
    sync();
    return {
      update(next) {
        context = next;
        sync();
      },
      dispose() {
        disposed = true;
        clearTimeout(timer);
        timer = undefined;
        stopHost();
        session.dispose();
        disposeRoot();
      },
    };
  };
}
