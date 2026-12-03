/** @jsxImportSource @solidjs/web */
import { createMemo, createEffect, onCleanup, For, Show } from "solid-js";
import { AgentAvatar } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { formatDurationCompact } from "../../lib/format.ts";
import { selectCardAlert, type CardAlert } from "../../lib/workboard/card-alerts.ts";
import type { WorkboardCard, WorkboardLifecycle } from "../../lib/workboard/types.ts";
import { cardAgentLabel } from "./agent-filter.ts";
import { RelativeTime } from "./view-card-time.tsx";
import {
  formatPriorityLabel,
  formatUpdatedTime,
  LifecycleIcon,
  PriorityIcon,
  workboardLinkedSessionTitle,
  type WorkboardProps,
} from "./view-helpers.tsx";
import { SessionStatus, type SessionStatusPresentation } from "./view-session-status.tsx";
function alertLabel(alert: CardAlert) {
  if (alert.kind === "stale") {
    if (alert.ageMs === undefined) {
      return t("workboard.sessionStatus.stale");
    }
    const minutes = Math.max(1, Math.floor((alert.ageMs ?? 0) / 60_000));
    return t("workboard.cardStaleAge", {
      age: formatDurationCompact(minutes * 60_000) ?? "",
    });
  }
  if (alert.kind === "dependency") {
    return t("workboard.dependenciesBlocked", {
      count: String(alert.count),
    });
  }
  return formatUiExternalText(alert.title);
}
export function CardAlertBadge(input: { alert: CardAlert }) {
  return (
    <div class={["workboard-card__alert", `workboard-card__alert--${input.alert.severity}`]}>
      <span class="workboard-truncate">{alertLabel(input.alert)}</span>
      <span class="workboard-card__alert-marker" aria-hidden="true">
        {input.alert.severity === "info" ? icons.info : icons.alertTriangle}
      </span>
    </div>
  );
}
export function CardAlertView(input: { alerts: CardAlert[]; descriptionId: string }) {
  const alert = createMemo(() => selectCardAlert(input.alerts));
  const fullText = createMemo(() =>
    input.alerts
      .map((entry) =>
        [
          ...new Set(
            [
              alertLabel(entry),
              formatUiExternalText(entry.title),
              formatUiExternalText(entry.detail),
            ].filter(Boolean),
          ),
        ].join(" — "),
      )
      .join("\n"),
  );
  return (
    <Show when={alert()}>
      {(activeAlert) => (
        <>
          <CardAlertBadge alert={activeAlert()} />
          <Show
            when={
              activeAlert().kind !== "missingProof" &&
              input.alerts.find((entry) => entry.kind === "missingProof")
            }
          >
            {(evidence) => <CardAlertBadge alert={evidence()} />}
          </Show>
          <span id={input.descriptionId} hidden>
            {fullText()}
          </span>
        </>
      )}
    </Show>
  );
}
export function CardUpdatedTime(input: { updatedAt: number | undefined; now: number }) {
  return (
    <Show
      when={
        input.updatedAt === undefined
          ? undefined
          : {
              value: input.updatedAt,
            }
      }
    >
      {(timestamp) => (
        <time
          class="workboard-card__updated"
          datetime={new Date(timestamp().value).toISOString()}
          aria-description={t("workboard.detailUpdatedValue", {
            time: formatUpdatedTime(timestamp().value),
          })}
        >
          <RelativeTime timestamp={timestamp().value} now={input.now} />
        </time>
      )}
    </Show>
  );
}
export function CardPriority(input: { card: WorkboardCard }) {
  return (
    <>
      {input.card.priority === "normal" ? null : (
        <span class="workboard-card__priority">
          <span aria-hidden="true">
            <PriorityIcon priority={input.card.priority} />
          </span>
          {formatPriorityLabel(input.card.priority)}
        </span>
      )}
    </>
  );
}
type LabelResizeOwner = {
  observer: ResizeObserver;
  labels: Map<Element, (entry: ResizeObserverEntry) => void>;
};
const labelResizeOwners = new WeakMap<Document, LabelResizeOwner>();

function observeLabelWidth(
  element: HTMLElement,
  resized: (entry: ResizeObserverEntry) => void,
): () => void {
  if (typeof ResizeObserver !== "function") {
    return () => {};
  }
  const doc = element.ownerDocument;
  let owner = labelResizeOwners.get(doc);
  if (!owner) {
    const labels = new Map<Element, (entry: ResizeObserverEntry) => void>();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        try {
          labels.get(entry.target)?.(entry);
        } catch (error) {
          reportError(error);
        }
      }
    });
    owner = { observer, labels };
    labelResizeOwners.set(doc, owner);
  }
  owner.labels.set(element, resized);
  owner.observer.observe(element);
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    owner.labels.delete(element);
    owner.observer.unobserve(element);
    if (!owner.labels.size) {
      owner.observer.disconnect();
      labelResizeOwners.delete(doc);
    }
  };
}

const pendingLabelMeasurements = new Map<HTMLElement, () => (() => () => void) | undefined>();
let labelMeasurementFrame: number | undefined;
function flushLabelMeasurements() {
  labelMeasurementFrame = undefined;
  // Prepare all chips, then read every card before hiding chips on any card.
  const measurements = [...pendingLabelMeasurements.values()].flatMap((prepare) => {
    const measure = prepare();
    return measure ? [measure] : [];
  });
  const updates = measurements.map((measure) => measure());
  pendingLabelMeasurements.clear();
  for (const update of updates) {
    update();
  }
}
function labelOverflowRef(
  labels: () => readonly string[],
  chipsForLabels: () => HTMLElement[],
  overflowElement: () => HTMLElement | undefined,
) {
  let dispose = () => {};
  let refresh: (() => void) | undefined;
  onCleanup(() => dispose());
  createEffect(
    // Overflow copy also follows live locale and deferred catalog changes.
    () => [labels(), t("workboard.cardMoreLabels")],
    () => refresh?.(),
  );
  return (element: Element | undefined) => {
    dispose();
    if (!(element instanceof HTMLElement)) {
      return;
    }
    let measuredWidth = -1;
    const update = () => {
      pendingLabelMeasurements.set(element, () => {
        const chips = chipsForLabels();
        const overflow = overflowElement();
        if (!overflow) {
          return undefined;
        }
        for (const chip of chips) {
          chip.hidden = false;
        }
        overflow.hidden = false;
        overflow.textContent = `+${labels().length}`;
        return () => {
          const available = element.clientWidth;
          measuredWidth = available;
          const gap = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
          const widths = chips.map((chip) => chip.getBoundingClientRect().width);
          const total =
            widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, chips.length - 1);
          let visible = chips.length;
          if (total > available) {
            let used = overflow.getBoundingClientRect().width;
            visible = 0;
            for (const width of widths) {
              if (used + gap + width > available) {
                break;
              }
              used += gap + width;
              visible++;
            }
          }
          return () => {
            chips.forEach((chip, index) => {
              chip.hidden = index >= visible;
            });
            overflow.hidden = visible === chips.length;
            overflow.textContent = `+${chips.length - visible}`;
            overflow.setAttribute(
              "aria-label",
              t("workboard.cardMoreLabels", {
                count: String(chips.length - visible),
                labels: labels().slice(visible).join(", "),
              }),
            );
          };
        };
      });
      labelMeasurementFrame ??= requestAnimationFrame(flushLabelMeasurements);
    };
    refresh = update;
    const stopResize = observeLabelWidth(element, (entry) => {
      if (entry.contentRect.width !== measuredWidth) {
        update();
      }
    });
    update();
    dispose = () => {
      pendingLabelMeasurements.delete(element);
      if (pendingLabelMeasurements.size === 0 && labelMeasurementFrame !== undefined) {
        cancelAnimationFrame(labelMeasurementFrame);
        labelMeasurementFrame = undefined;
      }
      refresh = undefined;
      stopResize();
    };
  };
}
export function CardMeta(input: { card: WorkboardCard; archived: boolean }) {
  const labels = createMemo(() => input.card.labels, {
    equals: (previous, next) =>
      previous.length === next.length && previous.every((label, index) => label === next[index]),
  });
  const chips = createElementRefs<HTMLElement>();
  let overflow: HTMLElement | undefined;
  const orderedChips = () =>
    labels().flatMap((label) => {
      const chip = chips.get(label);
      return chip ? [chip] : [];
    });
  return (
    <>
      {!labels().length && !input.archived ? null : (
        <div class="workboard-card__meta">
          {labels().length ? (
            <div
              class="workboard-card__labels"
              ref={labelOverflowRef(labels, orderedChips, () => overflow)}
            >
              <For each={labels()} keyed={(label) => label}>
                {(label) => (
                  <span
                    class="workboard-chip workboard-truncate workboard-card__label"
                    ref={chips.ref(() => label())}
                  >
                    {label()}
                  </span>
                )}
              </For>
              <span
                class="workboard-chip workboard-card__label-overflow"
                hidden
                ref={(element) => {
                  overflow = element;
                }}
              />
            </div>
          ) : null}
          {input.archived ? (
            <span class="workboard-card__archived">{t("workboard.archived")}</span>
          ) : null}
        </div>
      )}
    </>
  );
}
export function CardCounts(input: { card: WorkboardCard }) {
  const metadata = createMemo(() => input.card.metadata);
  const attempts = createMemo(() => metadata()?.attempts?.length ?? 0);
  const counts = createMemo(() =>
    [
      {
        count: metadata()?.comments?.length ?? 0,
        label: "workboard.badgeComments",
        icon: "messageSquare" as const,
      },
      {
        count: metadata()?.proof?.length ?? 0,
        label: "workboard.badgeProof",
        icon: "fileText" as const,
      },
      {
        count: (metadata()?.artifacts?.length ?? 0) + (metadata()?.attachments?.length ?? 0),
        label: "workboard.cardFiles",
        icon: "paperclip" as const,
      },
      {
        count: metadata()?.diagnostics?.length ?? 0,
        label: "workboard.cardWarnings",
        icon: "info" as const,
      },
      {
        count: attempts(),
        label: "workboard.badgeAttempts",
        icon: "refresh" as const,
      },
      {
        count: metadata()?.failureCount ?? 0,
        label: "workboard.badgeFailures",
        icon: "alertTriangle" as const,
      },
    ].filter((entry) => entry.count > 0),
  );
  return (
    <Show when={counts().length > 0}>
      <div class="workboard-card__counts">
        <For each={counts()} keyed={(entry) => entry.label}>
          {(entry) => (
            <span
              aria-label={t(entry().label, {
                count: String(entry().count),
              })}
            >
              <i aria-hidden="true">{icons[entry().icon]}</i>
              {entry().count}
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}
function AgentChip(input: { workboard: WorkboardProps; card: WorkboardCard }) {
  const label = createMemo(() => cardAgentLabel(input.card, input.workboard.agentsList));
  return (
    <span class="workboard-agent-chip workboard-agent-avatar" role="img" aria-label={label()}>
      <AgentAvatar
        {...{
          agentId:
            input.card.agentId?.trim() ||
            input.workboard.agentsList?.defaultId ||
            input.workboard.defaultAgentId ||
            "",
          label: label(),
        }}
      />
    </span>
  );
}
export function CardSession(input: {
  workboard: WorkboardProps;
  card: WorkboardCard;
  lifecycle: WorkboardLifecycle;
  status: SessionStatusPresentation;
}) {
  const hasSession = createMemo(() => input.lifecycle.state !== "unlinked");
  const sessionName = createMemo(() =>
    hasSession()
      ? workboardLinkedSessionTitle(input.lifecycle.session)
      : cardAgentLabel(input.card, input.workboard.agentsList),
  );
  return (
    <div class={["workboard-card__session", `workboard-card__session--${input.status.tone}`]}>
      <AgentChip workboard={input.workboard} card={input.card} />
      <span class="workboard-card__session-name workboard-truncate">{sessionName()}</span>
      <span class="workboard-card__session-state">
        {hasSession() && !input.status.visible ? (
          <span
            class="workboard-card__session-marker"
            role="img"
            aria-label={input.status.label}
            aria-description={input.status.detail}
          >
            <LifecycleIcon lifecycle={input.lifecycle} />
          </span>
        ) : null}
        <SessionStatus
          presentation={input.status}
          context={{
            id: `workboard-card-status-${input.card.id}`,
            sessionName: sessionName(),
          }}
        />
      </span>
    </div>
  );
}
