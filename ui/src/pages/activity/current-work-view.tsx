import { dynamic } from "@solidjs/web";
import {
  Errored,
  For,
  createDeferred,
  createMemo,
  isPending,
  latest,
  Loading,
  onSettled,
} from "solid-js";
import type { AgentsListResult, GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  isSessionKeyAddressable,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import type { ActivityPaneScroll } from "./activity-pane-scroll.ts";
import { currentWorkIdentity } from "./current-work.ts";

registerEnglishCatalog(registerActivityEnglish);

type CurrentWorkProps = {
  paneScroll?: ActivityPaneScroll;
  agents?: AgentsListResult["agents"];
  basePath: string;
  fallbackAgentId: string;
  mainKey: string;
  globalScope: boolean;
  navigate: ApplicationContext["navigate"];
  connected: boolean;
  result?: SessionsListResult;
  read?: { promise: Promise<void> };
  loading: boolean;
  incomplete: boolean;
  error?: string;
  onRetry: () => void;
};

function CurrentSession(props: {
  owner: CurrentWorkProps;
  row: GatewaySessionRow;
  agentLabel?: string;
}) {
  const face = () => resolveSessionPreferredFace(props.row);
  const target = createMemo(() =>
    isSessionKeyAddressable(props.row.key, props.owner.globalScope)
      ? sessionNavigationTarget({
          face: face(),
          sessionKey: props.row.key,
          basePath: props.owner.basePath,
          fallbackAgentId: props.row.agentId ?? props.owner.fallbackAgentId,
          mainKey: props.owner.mainKey,
          row: props.row,
        })
      : null,
  );
  const CurrentRow = dynamic(() => (target() ? "a" : "div"));
  return (
    <CurrentRow
      class="activity-current-work__row"
      data-session-key={props.row.key}
      data-agent-id={props.row.agentId ?? undefined}
      href={target()?.href ?? undefined}
      onClick={
        target()
          ? (event: MouseEvent) =>
              handleNavigationClick(event, () => props.owner.navigate(face(), target()!.options))
          : undefined
      }
    >
      <span class="activity-current-work__copy">
        <span class="activity-current-work__title">
          {resolveSessionDisplayName(props.row.key, props.row)}
        </span>
        <span class="activity-current-work__agent" title={props.row.agentId ?? undefined}>
          {props.row.agentId
            ? t("activityFeed.agentLabel", { value: props.agentLabel ?? props.row.agentId })
            : props.row.key}
        </span>
      </span>
      <SettingsStatus
        kind={props.row.status === "queued" ? "warn" : "running"}
        label={
          props.row.status === "queued"
            ? t("activity.currentWork.queued")
            : t("activity.status.running")
        }
      />
    </CurrentRow>
  );
}

export function renderCurrentWork(props: CurrentWorkProps) {
  const request = createMemo(() => props.read);
  // Readiness may lag while live rows and scope retirement continue immediately.
  const read = createDeferred(() => request()?.promise);
  const agentLabels = createMemo(() => {
    const labels = new Map<string, string>();
    for (const [name, agents] of Map.groupBy(props.agents ?? [], (agent) =>
      normalizeAgentLabel(agent),
    )) {
      for (const { id } of agents) {
        labels.set(id, agents.length > 1 && name !== id ? `${name} (${id})` : name);
      }
    }
    return labels;
  });
  const rows = () => props.result?.sessions ?? [];
  const message = (error: boolean) =>
    error
      ? t("activity.currentWork.loadFailed")
      : rows().length > 0
        ? null
        : !props.connected
          ? t("activity.currentWork.disconnected")
          : !props.result || props.incomplete
            ? t("activity.currentWork.loading")
            : t("activity.currentWork.empty");
  function feedback(error: boolean, pending: boolean) {
    return message(error) ? (
      <div class="activity-current-work__feedback" role="status">
        <span>{message(error)}</span>
        {error ? (
          <button
            type="button"
            class="btn btn--sm"
            disabled={!props.connected || pending}
            onClick={() => props.onRetry()}
          >
            {t("common.retry")}
          </button>
        ) : undefined}
      </div>
    ) : undefined;
  }
  function Content(view: { pending: boolean }) {
    let viewport!: HTMLDivElement;
    onSettled(() =>
      props.paneScroll?.present(
        "live",
        viewport,
        () => props.result !== undefined && !view.pending,
      ),
    );
    return (
      <section
        class="activity-current-work"
        aria-label={t("activity.currentWork.title")}
        aria-busy={props.loading || view.pending ? "true" : "false"}
      >
        <div class="settings-section__header">
          <h2 class="settings-section__heading">{t("activity.currentWork.title")}</h2>
        </div>
        <div
          class="settings-group activity-current-work__rows"
          ref={(element) => (viewport = element)}
        >
          <Loading on={request()} fallback={feedback(false, true)}>
            <Errored fallback={() => feedback(true, false)}>
              {(latest(read), feedback(Boolean(props.error), props.loading || isPending(read)))}
            </Errored>
          </Loading>
          <For each={rows()} keyed={currentWorkIdentity}>
            {(row) => (
              <CurrentSession
                owner={props}
                row={row()}
                agentLabel={agentLabels().get(row().agentId ?? "")}
              />
            )}
          </For>
          {props.result?.hasMore && rows().length > 0 ? (
            <div class="activity-current-work__feedback">
              {t("activity.currentWork.limit", {
                count: String(rows().length),
                total: String(props.result.totalCount ?? rows().length),
              })}
            </div>
          ) : undefined}
        </div>
      </section>
    );
  }
  return (
    <Loading fallback={<Content pending />}>
      <Content pending={isPending(read)} />
    </Loading>
  );
}
