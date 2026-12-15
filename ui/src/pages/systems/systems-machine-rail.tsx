import type { JSX } from "@solidjs/web";
import { For, Show, action, createMemo, createOptimistic, createSignal } from "solid-js";
import { hostDesktopSetupCopy } from "../../components/desktop/host-desktop-setup.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { indexSystemsAttachedSessions, type SystemsInventoryRow } from "./systems-data.ts";
import { formatUptime, machineSessions, systemAbilities, workerHostId } from "./systems-fleet.ts";
import { countLabel, shortIdentifier } from "./systems-format.ts";
import { SessionLink } from "./systems-session-link.tsx";
import { systemPlatform } from "./systems-sidebar.tsx";
import type { Systems } from "./systems-state.ts";
import { systemFacts } from "./systems-telemetry.ts";

export function ScreenCard(props: {
  controller: Systems;
  row: SystemsInventoryRow;
  canView: boolean;
  loading: boolean;
}) {
  const row = () => props.row;
  const setupVisible = () =>
    row().environment.id === "gateway" &&
    props.controller.connected() &&
    row().environment.status === "available" &&
    (row().environment.desktopSetup ||
      (row().environment.desktop &&
        props.controller.hostDesktopEnabled() &&
        props.controller.context.runtimeConfig.canPatch === true));
  // While the Gateway is away, availability is unknown; the page header carries the recovery hint.
  const hint = () =>
    !props.controller.connected()
      ? t("systems.screenDisconnectedHint")
      : row().environment.status !== "available"
        ? t("systems.offlineHint")
        : !row().environment.desktop
          ? t(
              row().environment.id === "gateway"
                ? "systems.noHostDesktopHint"
                : "systems.noDesktopHint",
            )
          : t(
              props.controller.desktopAccessDenied()
                ? "systems.desktopAccessRequired"
                : "systems.accessHint",
            );
  return (
    <section class="systems-panel systems-screen" aria-label={t("systems.screen")}>
      <header>
        <h2>{t("systems.screen")}</h2>
      </header>
      <Show
        when={props.canView}
        fallback={
          <Show
            when={setupVisible()}
            fallback={
              <div class="systems-screen__state">
                <span class="systems-screen__icon" aria-hidden="true">
                  <Icon name="monitor" />
                </span>
                <p>{hint()}</p>
              </div>
            }
          >
            <HostDesktopSetup controller={props.controller} row={row()} loading={props.loading} />
          </Show>
        }
      >
        <div class="systems-screen__state">
          <span class="systems-screen__icon" data-ready="" aria-hidden="true">
            <Icon name="monitor" />
          </span>
          <p>{t("systems.screenReady")}</p>
        </div>
      </Show>
    </section>
  );
}

const SESSION_PREVIEW_COUNT = 8;

/** Long session lists start collapsed; every entry stays one click away. */
export function ExpandableList<T>(props: {
  items: readonly T[];
  class: string;
  children: (item: T) => JSX.Element;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const visible = () => (expanded() ? props.items : props.items.slice(0, SESSION_PREVIEW_COUNT));
  return (
    <>
      <ul class={props.class}>
        <For each={visible()}>{(item) => <li>{props.children(item)}</li>}</For>
      </ul>
      <Show when={props.items.length > SESSION_PREVIEW_COUNT}>
        <button
          type="button"
          class="systems-list-more systems-focus"
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => setExpanded(!expanded())}
        >
          {expanded()
            ? t("systems.showFewerSessions")
            : t("systems.showAllSessions", { count: String(props.items.length) })}
        </button>
      </Show>
    </>
  );
}

type RelatedEntry =
  | { kind: "session"; relation: SystemsInventoryRow["sessions"][number] }
  | { kind: "attachment"; id: string };

export function RelatedSessions(props: { controller: Systems; row: SystemsInventoryRow }) {
  const entries = createMemo((): RelatedEntry[] => {
    const rows = props.controller.state.rows;
    const sessions = machineSessions(props.row, rows);
    // A cached roster can miss recently attached sessions, so only a live one resolves names.
    const liveRoster = !props.controller.context.sessions.state.resultCached;
    const workers = [
      props.row,
      ...rows.filter((row) => workerHostId(row) === props.row.environment.id),
    ];
    const attachments = workers.flatMap((worker) => {
      const ids = worker.environment.worker?.attachedSessionIds;
      const matches = liveRoster ? indexSystemsAttachedSessions(ids, worker.sessions) : undefined;
      // Ambiguous or unresolved attachments keep their recorded ID instead of disappearing.
      return (ids ?? []).filter((id) => !matches?.get(id));
    });
    return [
      ...sessions.map((relation): RelatedEntry => ({ kind: "session", relation })),
      ...[...new Set(attachments)].map((id): RelatedEntry => ({ kind: "attachment", id })),
    ];
  });
  return (
    <section class="systems-panel" aria-label={t("systems.relatedHere")}>
      <header>
        <h2>{t("systems.relatedHere")}</h2>
        <span class="systems-num">{countLabel("systems.sessionCount", entries().length)}</span>
      </header>
      <Show
        when={entries().length}
        fallback={<p class="systems-panel__empty">{t("systems.noRelatedSessions")}</p>}
      >
        <ExpandableList
          items={entries()}
          class="systems-session-list systems-session-list--compact"
        >
          {(entry) =>
            entry.kind === "session" ? (
              <SessionLink controller={props.controller} relation={entry.relation} />
            ) : (
              <span class="systems-session-link" title={entry.id}>
                <span class="systems-session-link__title text-ellipsis systems-num">
                  {shortIdentifier(entry.id)}
                </span>
                <span class="muted">{t("systems.attachedSession")}</span>
              </span>
            )
          }
        </ExpandableList>
      </Show>
    </section>
  );
}

export function CanDo(props: { row: SystemsInventoryRow }) {
  const abilities = createMemo(() => systemAbilities(props.row));
  return (
    <section class="systems-panel" aria-label={t("systems.canDo")}>
      <header>
        <h2>{t("systems.canDo")}</h2>
      </header>
      <Show
        when={abilities().length}
        fallback={<p class="systems-panel__empty">{t("systems.noAbilities")}</p>}
      >
        <ul class="systems-ability-grid">
          <For each={abilities()}>
            {(ability) => (
              <li>
                <Icon name={ability.icon} />
                {t(`systems.abilities.${ability.id}`)}
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

export function ConnectionCard(props: {
  controller: Systems;
  row: SystemsInventoryRow;
  now: number;
}) {
  const node = () => props.row.node;
  const gateway = () => props.row.environment.id === "gateway";
  const version = () =>
    gateway()
      ? props.controller.context.gateway.snapshot.hello?.server?.version?.trim()
      : systemFacts(props.row).version;
  const connectedAt = () => node()?.connectedAtMs ?? node()?.lastConnectedAtMs;
  const [copied, setCopied] = createSignal(false);
  const resetCopied = createTimeout(() => setCopied(false), 1500);
  return (
    <section class="systems-panel" aria-label={t("systems.connection")}>
      <header>
        <h2>{t("systems.connection")}</h2>
      </header>
      <dl class="systems-facts">
        <Show when={version()}>
          <dt>{t("systems.version")}</dt>
          <dd class="systems-num">{version()}</dd>
        </Show>
        <Show when={gateway() && props.row.gatewaySystemInfo}>
          {(info) => (
            <>
              <dt>{t("systems.gatewayUptime")}</dt>
              <dd class="systems-num">{formatUptime(info().uptimeMs)}</dd>
            </>
          )}
        </Show>
        <Show when={!gateway() && connectedAt()}>
          {(at) => (
            <>
              <dt>
                {t(
                  props.row.environment.status === "available"
                    ? "systems.connected"
                    : "systems.lastConnected",
                )}
              </dt>
              <dd class="systems-num">{formatTimeAgo(props.now - at())}</dd>
            </>
          )}
        </Show>
        <Show when={node()?.approvedAtMs}>
          {(at) => (
            <>
              <dt>{t("systems.paired")}</dt>
              <dd class="systems-num">{new Date(at()).toLocaleDateString()}</dd>
            </>
          )}
        </Show>
        <Show when={!gateway()}>
          <dt>{t("systems.identifier")}</dt>
          <dd class="systems-num">
            <button
              type="button"
              class="systems-copy systems-focus"
              title={props.row.environment.id}
              onClick={() =>
                void copyToClipboard(
                  props.row.environment.id.slice(props.row.environment.id.indexOf(":") + 1),
                ).then((ok) => {
                  setCopied(ok);
                  resetCopied.schedule();
                })
              }
            >
              {shortIdentifier(props.row.environment.id)}
              <Icon name={copied() ? "check" : "copy"} />
            </button>
          </dd>
        </Show>
      </dl>
    </section>
  );
}

function HostDesktopSetup(props: {
  controller: Systems;
  row: SystemsInventoryRow;
  loading: boolean;
}) {
  const controller = () => props.controller;
  const setup = () => props.row.environment.desktopSetup;
  const enabled = () => controller().hostDesktopEnabled();
  const isMac = () => systemPlatform(props.row)?.startsWith("macOS") === true;
  const ready = () => setup()?.state === "ready" || setup()?.state === "managed";
  const copy = () => hostDesktopSetupCopy(setup()?.state, isMac(), enabled());
  const [enabling, setEnabling] = createOptimistic(false);
  const presentEnable = action(function* (
    operation: NonNullable<ReturnType<Systems["enableHostDesktop"]>>,
  ) {
    setEnabling(true);
    yield Promise.race([operation.completion, operation.retired]);
  });
  const enable = async () => {
    const operation = controller().enableHostDesktop();
    if (!operation) {
      return;
    }
    await Promise.resolve();
    await presentEnable(operation);
  };
  return (
    <div class="systems-screen__setup" role="status">
      <div class="systems-screen__state">
        <span class="systems-screen__icon" aria-hidden="true">
          <Icon name="monitor" />
        </span>
        <div>
          <strong>{t(copy().title)}</strong>
          <p>{t(copy().hint)}</p>
        </div>
      </div>
      {setup()?.state === "unsupported" && setup()!.detail ? <p>{setup()!.detail}</p> : null}
      {controller().state.desktopSetupError ? (
        <p class="systems-callout--error" role="alert">
          {controller().state.desktopSetupError}
        </p>
      ) : null}
      {!enabled() && ready() ? (
        <>
          <button
            class="btn btn--sm primary systems-focus"
            disabled={
              enabling() || controller().desktopSetupBusy() || !controller().canEnableHostDesktop()
            }
            onClick={() => void enable()}
          >
            {t(enabling() ? "systems.desktopSetupEnabling" : "systems.enableDesktopAccess")}
          </button>
          <p class="muted">
            {t(
              controller().context.runtimeConfig.canPatch === true
                ? "systems.desktopSetupApplyHint"
                : "systems.desktopSetupAdminHint",
            )}
          </p>
        </>
      ) : null}
      {!enabled() && !ready() ? (
        <button
          class="btn btn--sm systems-focus"
          disabled={props.loading || !controller().connected()}
          onClick={() => void controller().refresh("manual")}
        >
          {t("systems.desktopSetupCheckAgain")}
        </button>
      ) : null}
    </div>
  );
}
