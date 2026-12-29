import type { JSX } from "@solidjs/web";
import {
  action,
  createMemo,
  createOptimistic,
  Errored,
  isPending,
  latest,
  Loading,
  onSettled,
  refresh,
  Show,
} from "solid-js";
import type {
  WebPushDevicePreferences,
  WebPushNotificationPreferences,
} from "../../../../packages/gateway-protocol/src/schema/push.js";
import { deviceSettingsGroupLabelKey } from "../../app-navigation.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsPage, SettingsRow, SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t as errorText } from "../../lib/local-error-catalog.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { ChatAppNotifications } from "./chat-app-notifications.tsx";
import type { NotificationAgentCatalog } from "./notification-agents.tsx";
import { COMMUNICATION_SETTINGS_TARGET_IDS } from "./settings-targets.ts";
import type { ConfigProps } from "./view-types.ts";
import {
  DeviceNotificationPreferences,
  UserNotificationPreferences,
} from "./web-push-preferences.tsx";

registerEnglishCatalog(registerSettingsEnglish);

type NotificationsSectionProps = Pick<
  ConfigProps,
  | "connected"
  | "presentationRetired"
  | "nativeNotifications"
  | "onNativeNotificationsRequestPermission"
  | "onNativeNotificationsSendTest"
  | "iosAppSettings"
  | "onOpenIosAppNotifications"
  | "webPush"
  | "onWebPushSubscribe"
  | "onWebPushUnsubscribe"
  | "onWebPushTest"
  | "onWebPushSetUserPreferences"
  | "onWebPushSetDevicePreferences"
> & { notificationAgents?: NotificationAgentCatalog; onNotificationAgentsLoad?: () => void };

function NotificationSection(props: {
  title: string;
  status?: JSX.Element;
  description?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class="settings-section" id={COMMUNICATION_SETTINGS_TARGET_IDS.notifications}>
      <div class="settings-section__header">
        <h2 class="settings-section__heading">{props.title}</h2>
        <Show when={props.status}>
          <div class="settings-section__actions">{props.status}</div>
        </Show>
      </div>
      {props.description}
      <div class="settings-group">{props.children}</div>
    </section>
  );
}

const NativeTestStatus = (props: { state: "pending" | "sent" }) => (
  <SettingsRow
    info
    title={t("configView.notifications.testOutcome")}
    control={
      <SettingsStatus
        kind={props.state === "pending" ? "accent" : "ok"}
        label={t(
          props.state === "pending"
            ? "configView.notifications.sendingTest"
            : "configView.notifications.testQueued",
        )}
      />
    }
  />
);

function NativeNotificationSection(props: {
  native: NonNullable<NotificationsSectionProps["nativeNotifications"]>;
  actions: NotificationsSectionProps;
}) {
  const status = (): {
    kind: "ok" | "danger" | "accent" | "muted";
    label: string;
  } => {
    const permission = props.native.permission;
    switch (permission) {
      case "granted":
        return { kind: "ok", label: t("configView.notifications.granted") };
      case "denied":
        return { kind: "danger", label: t("configView.notifications.denied") };
      case "notDetermined":
        return { kind: "accent", label: t("configView.notifications.notRequested") };
      default:
        return { kind: "muted", label: t("configView.notifications.checking") };
    }
  };
  const testAnnouncement = () => {
    if (props.native.test?.state === "sent") {
      return t("configView.notifications.testQueued");
    }
    return props.native.test?.state === "error" && props.native.permission === "denied"
      ? t("configView.notifications.nativeBlockedHint")
      : "";
  };
  const [sending, setSending] = createOptimistic(false);
  const testPending = () => sending() || props.native.test?.state === "pending";
  const presentTest = action(function* (completion: Promise<unknown>, retired: Promise<void>) {
    if (retired === props.actions.presentationRetired()) {
      setSending(true);
    }
    yield completion;
  });
  let presentedTest: Promise<unknown> | undefined;
  const sendTest = async () => {
    const retired = props.actions.presentationRetired();
    const pending = props.actions.onNativeNotificationsSendTest?.();
    if (!pending || pending === presentedTest) {
      return;
    }
    presentedTest = pending;
    const completion = Promise.race([pending, retired]);
    await Promise.resolve();
    const [snapshot] = await Promise.all([completion, presentTest(completion, retired)]);
    if (
      snapshot?.test?.state === "error" &&
      snapshot.permission !== "denied" &&
      retired === props.actions.presentationRetired()
    ) {
      showToast({
        severity: "error",
        message: errorText("notificationErrors.testFailed"),
      });
    }
  };
  return (
    <NotificationSection title={t("configView.notifications.nativeTitle")}>
      <span class="sr-only" role="status" aria-live="polite">
        {testAnnouncement()}
      </span>
      <SettingsRow
        setting="notifications.permission"
        title={t("configView.notifications.permission")}
        description={
          props.native.permission === "denied"
            ? t("configView.notifications.nativeBlockedHint")
            : undefined
        }
        control={
          <>
            <SettingsStatus kind={status().kind} label={status().label} />
            <Show
              when={
                props.native.permission === "notDetermined" ||
                props.native.permission === "denied" ||
                props.native.permission === "granted"
              }
            >
              {props.native.permission === "granted" ? (
                <button class="btn" disabled={testPending()} onClick={() => void sendTest()}>
                  {testPending() ? (
                    <span class="btn__spinner" aria-hidden="true" />
                  ) : (
                    <Icon name="send" />
                  )}
                  {testPending()
                    ? t("configView.notifications.sendingTest")
                    : t("configView.notifications.sendTest")}
                </button>
              ) : (
                <button
                  class={["btn", { primary: props.native.permission === "notDetermined" }]}
                  onClick={() => props.actions.onNativeNotificationsRequestPermission?.()}
                >
                  {t(
                    props.native.permission === "notDetermined"
                      ? "configView.notifications.enable"
                      : "configView.notifications.openSystemSettings",
                  )}
                </button>
              )}
            </Show>
          </>
        }
      />
      <Show when={testPending() || props.native.test?.state === "sent"}>
        <NativeTestStatus state={testPending() ? "pending" : "sent"} />
      </Show>
    </NotificationSection>
  );
}

function IosAppNotificationSection(props: {
  snapshot: NonNullable<NotificationsSectionProps["iosAppSettings"]>;
  actions: NotificationsSectionProps;
}) {
  return (
    <NotificationSection title={t("configView.notifications.title")}>
      <SettingsRow
        info
        title={t("configView.notifications.iosAppTitle")}
        description={t("configView.notifications.iosAppHint")}
        control={
          <button class="btn" onClick={() => props.actions.onOpenIosAppNotifications?.()}>
            {t("configView.notifications.iosAppOpen", {
              page: t(deviceSettingsGroupLabelKey(props.snapshot)),
            })}
          </button>
        }
      />
    </NotificationSection>
  );
}

function WebPushSection(props: {
  push: NonNullable<NotificationsSectionProps["webPush"]>;
  actions: NotificationsSectionProps;
}) {
  const read = createMemo(() => props.push.read);
  const [preferences, setPreferences] = createOptimistic(() => props.push.preferences);
  const [saving, setSaving] = createOptimistic(false, { equals: false });
  const present = action(function* (
    completion: Promise<void>,
    edit?:
      | { scope: "user"; value: WebPushNotificationPreferences }
      | { scope: "device"; value: WebPushDevicePreferences },
  ) {
    setSaving(true);
    if (edit) {
      setPreferences((previous) =>
        previous ? { ...previous, [edit.scope]: edit.value } : previous,
      );
    }
    yield completion;
    void refresh(preferences);
  });
  const submit = (
    completion: Promise<void> | undefined,
    edit?:
      | { scope: "user"; value: WebPushNotificationPreferences }
      | { scope: "device"; value: WebPushDevicePreferences },
  ) => {
    if (completion) {
      onSettled(() => {
        void present(completion, edit).catch(() => {});
      });
    }
    return completion;
  };
  const busy = () => saving() || props.push.loading;
  const registered = () => props.push.subscription === "registered";
  const hasSubscription = () =>
    registered() ||
    props.push.subscription === "vapid-mismatch" ||
    props.push.subscription === "local";
  const statusLabel = () =>
    t(
      !props.push.supported
        ? "configView.notifications.unsupported"
        : props.push.subscription === "local"
          ? "configView.notifications.localSubscription"
          : !props.push.canManage
            ? "configView.notifications.unavailable"
            : props.push.permission === "denied"
              ? "configView.notifications.blocked"
              : registered()
                ? "configView.notifications.subscribed"
                : props.push.subscription === "vapid-mismatch"
                  ? "configView.notifications.unavailable"
                  : props.push.subscription === "unknown"
                    ? "configView.notifications.checking"
                    : "configView.notifications.ready",
    );
  const statusHint = () => {
    if (props.push.permission === "denied") {
      return t("configView.notifications.blockedHint");
    }
    if (props.push.supported && !props.push.canManage) {
      return t(
        props.actions.connected
          ? "configView.notifications.gatewayAccessRequired"
          : "configView.notifications.gatewayDisconnected",
      );
    }
    if (props.push.supported && props.push.canManage && registered()) {
      return t("configView.notifications.testAllBrowsersHint");
    }
    return undefined;
  };
  const statusKind = () =>
    !props.push.supported || !props.push.canManage
      ? "muted"
      : props.push.permission === "denied" || props.push.subscription === "vapid-mismatch"
        ? "danger"
        : registered()
          ? "ok"
          : "accent";
  return (
    <>
      <NotificationSection
        title={t("configView.notifications.title")}
        description={
          props.push.permission === "install-required" ? (
            <p class="settings-section__desc">{t("configView.notifications.iosInstallRequired")}</p>
          ) : undefined
        }
      >
        <SettingsRow
          setting="notifications.pushSubscription"
          title={t("configView.notifications.status")}
          description={statusHint()}
          control={
            <>
              <SettingsStatus kind={statusKind()} label={statusLabel()} />
              <Show
                when={
                  props.push.supported &&
                  props.push.permission !== "denied" &&
                  (props.push.canManage || hasSubscription())
                }
              >
                {hasSubscription() ? (
                  <>
                    <button
                      class="btn"
                      disabled={busy() || !props.actions.connected}
                      onClick={() => void submit(props.actions.onWebPushUnsubscribe?.())}
                    >
                      <Icon name="x" /> {t("configView.notifications.unsubscribe")}
                    </button>
                    <Show when={registered() && props.push.canManage}>
                      <button
                        class="btn"
                        disabled={busy() || !props.actions.connected}
                        onClick={() => void submit(props.actions.onWebPushTest?.())}
                      >
                        <Icon name="send" /> {t("configView.notifications.testAllBrowsers")}
                      </button>
                    </Show>
                  </>
                ) : (
                  <Show when={props.push.canManage}>
                    <button
                      class="btn primary"
                      disabled={busy() || !props.actions.connected}
                      onClick={() => void submit(props.actions.onWebPushSubscribe?.())}
                    >
                      <Show when={busy()}>
                        <span class="btn__spinner" aria-hidden="true" />
                      </Show>
                      {t(
                        busy()
                          ? "configView.notifications.subscribing"
                          : "configView.notifications.enable",
                      )}
                    </button>
                  </Show>
                )}
              </Show>
            </>
          }
        />
        <Show when={props.push.error}>
          <div class="settings-row" data-settings-info>
            <div class="settings-row__text">
              <span class="cfg-field__error" role="alert">
                {formatUiExternalText(props.push.error)}
              </span>
            </div>
          </div>
        </Show>
      </NotificationSection>
      <Errored
        fallback={() => (
          <SettingsRow info title={t("configView.notifications.preferencesUnavailable")} />
        )}
      >
        <Loading on={props.push.read} fallback={null}>
          {(latest(read), null)}
          <Show when={props.push.canReadPreferences && latest(preferences)}>
            {(current) => (
              <div class="settings-stack">
                <Show when={current().durableIdentity}>
                  <UserNotificationPreferences
                    submission={props.push.agentSelections?.user}
                    writePending={busy() || isPending(read)}
                    presentationScope={props.actions.presentationRetired()}
                    agentCatalog={props.actions.notificationAgents}
                    onLoadAgents={props.actions.onNotificationAgentsLoad}
                    disabled={!props.push.canManage || !props.actions.connected}
                    preferences={current().user}
                    onSaveAgents={(ids) =>
                      props.actions.onWebPushSetUserPreferences?.(
                        { ...current().user, agentIds: ids ?? [] },
                        "agentIds",
                      )
                    }
                    onChange={(value) =>
                      submit(props.actions.onWebPushSetUserPreferences?.(value), {
                        scope: "user",
                        value,
                      })
                    }
                  />
                </Show>
                <DeviceNotificationPreferences
                  submission={props.push.agentSelections?.device}
                  writePending={busy() || isPending(read)}
                  presentationScope={props.actions.presentationRetired()}
                  agentCatalog={props.actions.notificationAgents}
                  onLoadAgents={props.actions.onNotificationAgentsLoad}
                  inheritedAgentIds={
                    props.push.agentSelections?.user?.state === "pending"
                      ? props.push.agentSelections.user.agentIds
                      : current().user.agentIds
                  }
                  disabled={!props.push.canManage || !props.actions.connected}
                  preferences={current().device}
                  onSaveAgents={(agentIds) =>
                    props.actions.onWebPushSetDevicePreferences?.(
                      { ...current().device, agentIds },
                      "agentIds",
                    )
                  }
                  onChange={(value) =>
                    submit(props.actions.onWebPushSetDevicePreferences?.(value), {
                      scope: "device",
                      value,
                    })
                  }
                />
              </div>
            )}
          </Show>
        </Loading>
      </Errored>
    </>
  );
}

export function NotificationsSection(props: NotificationsSectionProps) {
  return (
    <SettingsPage>
      <Show
        when={props.nativeNotifications}
        fallback={
          <Show
            when={props.iosAppSettings}
            fallback={
              <Show
                when={props.webPush}
                fallback={
                  <NotificationSection
                    title={t("configView.notifications.title")}
                    status={
                      <SettingsStatus
                        kind="muted"
                        label={t("configView.notifications.unavailable")}
                      />
                    }
                  >
                    <div class="settings-row" data-settings-info>
                      <div class="settings-row__text">
                        <span class="settings-row__desc">
                          {t("configView.notifications.unavailableHint")}
                        </span>
                      </div>
                    </div>
                  </NotificationSection>
                }
              >
                {(push) => <WebPushSection push={push()} actions={props} />}
              </Show>
            }
          >
            {(snapshot) => <IosAppNotificationSection snapshot={snapshot()} actions={props} />}
          </Show>
        }
      >
        {(native) => <NativeNotificationSection native={native()} actions={props} />}
      </Show>
      <ChatAppNotifications />
    </SettingsPage>
  );
}
