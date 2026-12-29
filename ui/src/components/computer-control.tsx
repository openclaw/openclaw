import { createMemo, createSignal, For, Show } from "solid-js";
import { registerSettingsEnglish } from "../i18n/locales/en-settings.ts";
import { ComputerControlSession, supportsComputerControl } from "../lib/computer-control.ts";
import { formatDateTimeMs } from "../lib/format.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { useGatewayPage } from "../lib/reactive/gateway-page.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { observeState } from "../lib/reactive/observe-state.ts";
import "./modal-dialog.tsx";
import { LazyWizardStepControls } from "./lazy-wizard-step-controls.tsx";
import { Icon } from "./solid/icon.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import { SettingsSection } from "./solid/settings-ui.tsx";

registerEnglishCatalog(registerSettingsEnglish);

export function ComputerControl(props: { onContinue?: () => void }) {
  const context = useApplication();
  const holder = observeState<{ session?: ComputerControlSession }>({});
  const current = () => holder.read().session;
  let canManage = false;
  let initial = true;
  function retire() {
    holder.state.session?.dispose();
    holder.state.session = undefined;
  }
  useGatewayPage({
    getGateway: () => context.gateway,
    invalidateRequests: retire,
    onSnapshot: ({ snapshot }) => {
      if (!snapshot.client || !supportsComputerControl(snapshot)) {
        retire();
        return;
      }
      const admin = canCallGatewayMethod(snapshot, "wizard.start", "operator.admin", {
        requireAdvertisement: false,
      });
      if (
        holder.state.session &&
        holder.state.session.sessionKey === snapshot.sessionKey &&
        canManage === admin
      ) {
        return;
      }
      retire();
      canManage = admin;
      const owner = new ComputerControlSession(
        snapshot.client,
        holder.invalidate,
        snapshot.sessionKey,
      );
      holder.state.session = owner;
      const firstRead = initial;
      initial = false;
      void owner.refresh().then(() => {
        if (
          firstRead &&
          holder.state.session === owner &&
          props.onContinue &&
          owner.desktop &&
          (owner.desktop.selection !== "unset" || !owner.desktop.actions.includes("setup"))
        ) {
          props.onContinue();
        }
      });
    },
  });
  const admin = () => Boolean(current() && canManage);
  const desktop = () => current()?.status;
  const loaded = () => current() && (desktop() || current()?.hostName || !current()?.reading);
  const running = () => current()?.running;
  const message = () => current()?.message;
  const offState = () => current()?.offState;
  const saved = () => current()?.saved;
  const pendingApplication = () => {
    const status = desktop();
    return (
      status?.selection === "on" &&
      (status.pendingApplication || (status.target === "none" && status.approval === "valid"))
    );
  };
  const savedNext = () => {
    const status = desktop();
    if (
      status?.selection === "on" &&
      status.approval === "valid" &&
      status.target === "interactive" &&
      status.lastTest?.outcome === "passed" &&
      status.availability !== "unavailable"
    ) {
      return status.availability === "unknown"
        ? t("connection.computer.savedIdle")
        : t("connection.computer.savedNext");
    }
    return t("connection.computer.checkStatus");
  };
  const actions = createMemo(
    () =>
      current()?.actions.filter(
        (action) =>
          !props.onContinue ||
          (saved() || offState() === "incomplete" ? action === "off" : action === "setup"),
      ) ?? [],
  );
  const missing = () =>
    desktop()
      ?.permissions.filter((p) => p.state === "missing")
      .map((p) => t(`connection.computer.${p.id}`))
      .join(", ");
  let skip: HTMLButtonElement | undefined;
  const controls = () => (
    <div
      class="computer-control stack"
      id="computer-control"
      style={
        props.onContinue
          ? { "min-block-size": "min(17rem, 45dvh)", "align-content": "start" }
          : undefined
      }
    >
      <Show when={!current()?.step?.title && (desktop()?.hostName ?? current()?.hostName)}>
        {(host) => <strong>{t("connection.computer.host", { host: host() })}</strong>}
      </Show>
      <Show when={!running() && offState()}>
        {(key) => (
          <div class="muted" role="status">
            {t(`connection.computer.result.${key()}`)}
          </div>
        )}
      </Show>
      <Show when={desktop()}>
        {(status) => (
          <>
            <Show when={!running() && (!props.onContinue || saved() || status().lastTest)}>
              <Show when={status().selection === "unset" && status().approval === "unknown"}>
                <InlineAlert tone="danger" compact>
                  {t("connection.computer.result.cleanupUnknown")}
                </InlineAlert>
              </Show>
              <Show
                when={
                  status().selection !== "off" &&
                  !(status().selection === "unset" && status().approval === "unknown")
                }
              >
                <div class="muted">
                  <Show when={status().selection === "on" && status().approval !== "valid"}>
                    {t(
                      status().approval === "missing"
                        ? "connection.computer.approvalMissing"
                        : "connection.computer.approvalUnknown",
                    )}{" "}
                  </Show>
                  <Show when={pendingApplication()}>
                    <Show when={status().target === "interactive"}>
                      {t("connection.computer.pendingAccess")}{" "}
                    </Show>
                    {t("connection.computer.savedPending")}
                  </Show>
                  <Show
                    when={
                      !pendingApplication() &&
                      (status().selection !== "on" || status().approval === "valid")
                    }
                  >
                    {status().selection === "unset" && status().target !== "none"
                      ? t(`connection.computer.availability.${status().availability}`)
                      : t(`connection.computer.selection.${status().selection}`)}
                    <Show when={status().selection === "on"}>
                      {" · "}
                      {t(`connection.computer.availability.${status().availability}`)}
                    </Show>
                  </Show>
                </div>
              </Show>
              <Show
                when={
                  (status().target === "managed" && !offState()) || status().target === "manual"
                }
              >
                <div class="muted">{t(`connection.computer.${status().target}`)}</div>
              </Show>

              <Show
                when={status().lastTest}
                fallback={<div class="muted">{t("connection.computer.untested")}</div>}
              >
                {(test) => (
                  <div class="muted">
                    {t("connection.computer.last", {
                      result: t(`connection.computer.${test().outcome}`),
                      time: formatDateTimeMs(test().atMs),
                    })}{" "}
                    <Show when={test().outcome === "failed" && test().step === "capture"}>
                      <br />
                      {t("connection.computer.capture")}
                    </Show>
                  </div>
                )}
              </Show>
            </Show>
            <Show when={missing()}>
              {(names) => (
                <InlineAlert tone="danger" compact>
                  {t("connection.computer.missing", {
                    permissions: names(),
                    host: status().hostName,
                  })}
                </InlineAlert>
              )}
            </Show>
            <Show when={!running() && status().actions.includes("setup") && !saved() && admin()}>
              <div class="muted">
                {t("connection.computer.disclosure", { host: status().hostName })}
              </div>
              <Show when={status().platform === "linux"}>
                <div class="muted">{t("connection.computer.linux")}</div>
              </Show>
              <Show when={props.onContinue}>
                <div class="muted">
                  {t("connection.computer.instructions", { host: status().hostName })}
                </div>
              </Show>
            </Show>
            <Show when={!admin()}>
              <div class="muted">{t("connection.computer.readonly")}</div>
            </Show>
            <Show
              when={
                admin() &&
                !status().actions.length &&
                status().target !== "manual" &&
                status().target !== "managed" &&
                status().approval !== "unknown"
              }
            >
              <div class="muted">{t("connection.computer.unavailable")}</div>
            </Show>
          </>
        )}
      </Show>
      <Show
        when={
          !running() &&
          !desktop() &&
          message() !== "saved" &&
          message() !== "off" &&
          message() !== "cleared"
        }
      >
        <div class="state-stack">
          <InlineAlert
            tone="danger"
            compact
            aria-hidden={current()?.reading || current()?.desktop ? "true" : "false"}
          >
            {t("connection.computer.result.readFailed")}
          </InlineAlert>
          <Show when={current()?.reading || current()?.desktop}>
            <div class="muted" role="status">
              {t(
                current()?.reading
                  ? "connection.computer.working"
                  : "connection.computer.availability.unknown",
              )}
            </div>
          </Show>
        </div>
      </Show>
      <Show when={message() !== "off" && message()}>
        {(key) => (
          <div class="muted" role="status">
            {t(`connection.computer.result.${key()}`)}
            <Show when={key() === "saved" && !pendingApplication()}> {savedNext()}</Show>
            <Show when={key() === "cleared" && !desktop()}>
              {" "}
              {t("connection.computer.checkStatus")}
            </Show>
          </div>
        )}
      </Show>
      <Show when={current()?.step} keyed>
        {(step) => {
          const [value, setValue] = createSignal<unknown>();
          return (
            <>
              <Show when={step.title}>
                <strong>{step.title}</strong>
              </Show>
              <LazyWizardStepControls
                step={step}
                value={value() ?? step.initialValue}
                busy={Boolean(current()?.busy)}
                inputId="computer-control-answer"
                onValueChange={(v) => setValue(() => v)}
                onAnswer={(v) => {
                  setValue(undefined);
                  void current()?.answer(step, v);
                }}
              />
            </>
          );
        }}
      </Show>
      <Show when={(desktop() && current()?.reading) || (current()?.busy && !current()?.step)}>
        <div class={current()?.reading && !props.onContinue ? "sr-only" : "muted"} role="status">
          {t("connection.computer.working")}
        </div>
      </Show>
    </div>
  );
  const buttons = () => (
    <>
      <Show
        when={running()}
        fallback={
          <>
            <Show when={props.onContinue || (saved() && message())}>
              <button
                type="button"
                class="btn"
                style={{ "margin-inline-end": props.onContinue ? "auto" : undefined }}
                ref={(el) => (skip = el)}
                onClick={() => {
                  if (props.onContinue) {
                    props.onContinue();
                  } else {
                    current()?.dismissReceipt();
                  }
                }}
              >
                {t(
                  saved() || offState()
                    ? "connection.computer.continue"
                    : "connection.computer.skip",
                )}
              </button>
            </Show>
            <Show
              when={
                !props.onContinue ||
                saved() ||
                offState() ||
                (current() && !desktop() && !current()?.reading)
              }
            >
              <button
                type="button"
                class="btn btn--ghost refresh-button"
                aria-busy={current()?.reading ? "true" : undefined}
                disabled={!current() || current()?.reading}
                onClick={() => void current()?.refresh()}
              >
                <Icon name={current()?.reading ? "loaderCircle" : "refresh"} />
                {t("connection.computer.refresh")}
              </button>
            </Show>
            <Show when={admin() && current()} keyed>
              {(owner) => (
                <For each={actions()}>
                  {(action) => (
                    <button
                      type="button"
                      class={["btn", { primary: action === "setup" }]}
                      disabled={!current()?.canStart(action)}
                      onClick={() => void owner.start(action)}
                    >
                      {t(
                        `connection.computer.${action === "off" ? (current()?.offAction ?? action) : action}`,
                      )}
                    </button>
                  )}
                </For>
              )}
            </Show>
          </>
        }
      >
        <button
          type="button"
          class="btn"
          disabled={!current()?.canCancel}
          onClick={() => void current()?.cancel()}
        >
          {t("common.cancel")}
        </button>
      </Show>
    </>
  );
  return (
    <Show
      when={props.onContinue}
      fallback={
        <Show when={loaded()}>
          <SettingsSection title={t("connection.computer.title")}>
            <div class="settings-row settings-row--stacked settings-row--actions">
              {controls()}
              <div class="settings-row__control">{buttons()}</div>
            </div>
          </SettingsSection>
        </Show>
      }
    >
      <openclaw-modal-dialog
        label={t("connection.computer.title")}
        prop:initialFocus={() => skip ?? null}
        onModal-cancel={(event: Event) => {
          event.preventDefault();
          if (running()) {
            void current()?.cancel();
          } else {
            props.onContinue?.();
          }
        }}
      >
        <section class="oc-dialog">
          <div class="oc-dialog__header">
            <h2 class="oc-dialog__title">{t("connection.computer.title")}</h2>
          </div>
          <div class="oc-dialog__body">{controls()}</div>
          <openclaw-modal-actions class="oc-dialog__footer">{buttons()}</openclaw-modal-actions>
        </section>
      </openclaw-modal-dialog>
    </Show>
  );
}
