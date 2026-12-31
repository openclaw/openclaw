import { For, Show, action, createMemo, createOptimistic, createSignal, onSettled } from "solid-js";
import { hostDesktopSetupCopy } from "../../components/desktop/host-desktop-setup.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import type { SystemsInventoryRow } from "./systems-data.ts";
import { formatUptime, systemAbilities } from "./systems-fleet.ts";
import { shortIdentifier } from "./systems-format.ts";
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
  const [result, setResult] = createSignal<{ id: string; ok: boolean }>();
  const copied = () => (result()?.id === props.row.environment.id ? result()?.ok : undefined);
  const resetCopied = createTimeout(() => setResult(undefined), 1500);
  let attempt = 0;
  onSettled(() => () => {
    attempt++;
  });
  const copy = async () => {
    const id = props.row.environment.id;
    const request = ++attempt;
    const current = () => request === attempt && props.row.environment.id === id;
    resetCopied.cancel();
    setResult(undefined);
    let failed = false;
    const ok = await copyToClipboard(id.slice(id.indexOf(":") + 1), current, () => {
      failed = true;
    });
    if ((ok || failed) && current()) {
      setResult({ id, ok });
      if (ok) {
        resetCopied.schedule();
      }
    }
  };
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
              onClick={() => void copy()}
            >
              {shortIdentifier(props.row.environment.id)}
              <Icon name={copied() ? "check" : "copy"} />
            </button>
            <Show when={copied() === false}>
              <div role="status">{t("common.copyFailed")}</div>
            </Show>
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
