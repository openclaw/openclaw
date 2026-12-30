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
  WebPushDevicePreferencesInput,
  WebPushNotificationPreferences,
  WebPushNotificationPreferencesInput,
} from "../../../../packages/gateway-protocol/src/schema/push.js";
import { Icon } from "../../components/solid/icon.tsx";
import {
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsRow,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t as errorText } from "../../lib/local-error-catalog.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { showToast } from "../../lib/toast.ts";
import { ChatAppNotifications } from "./chat-app-notifications.tsx";
import type { NotificationAgentCatalog } from "./notification-agents.tsx";
import { COMMUNICATION_SETTINGS_TARGET_IDS } from "./settings-targets.ts";
import type { ConfigProps } from "./view-types.ts";
import {
  DeviceNotificationPreferences,
  omitDeviceScheduledTaskFinished,
  omitUserScheduledTaskFinished,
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

function toOptimisticUserPreferences(
  value: WebPushNotificationPreferencesInput,
  previous: WebPushNotificationPreferences,
): WebPushNotificationPreferences {
  if (!("detailLevel" in value)) {
    return {
      ...previous,
      categories: {
        ...previous.categories,
        scheduledTaskFinished: value.categories.scheduledTaskFinished,
      },
    };
  }
  if (
    Object.hasOwn(value.categories, "scheduledTaskFinished") &&
    value.categories.scheduledTaskFinished !== undefined
  ) {
    return value;
  }
  if (typeof previous.categories.scheduledTaskFinished !== "boolean") {
    return value;
  }
  return {
    ...value,
    categories: {
      ...value.categories,
      scheduledTaskFinished: previous.categories.scheduledTaskFinished,
    },
  };
}

function toOptimisticDevicePreferences(
  value: WebPushDevicePreferencesInput,
  previous: WebPushDevicePreferences,
): WebPushDevicePreferences {
  if (!("enabled" in value)) {
    const { categories: previousCategories, ...restPrevious } = previous;
    const nextCategories: NonNullable<WebPushDevicePreferences["categories"]> = {
      ...previousCategories,
    };
    const nextScheduledTaskFinished = value.categories.scheduledTaskFinished;
    if (typeof nextScheduledTaskFinished === "boolean") {
      nextCategories.scheduledTaskFinished = nextScheduledTaskFinished;
    } else {
      delete nextCategories.scheduledTaskFinished;
    }
    return Object.keys(nextCategories).length > 0
      ? { ...restPrevious, categories: nextCategories }
      : restPrevious;
  }
  const { categories, ...rest } = value;
  const hasScheduledTaskFinished =
    categories !== undefined &&
    Object.hasOwn(categories, "scheduledTaskFinished") &&
    categories.scheduledTaskFinished !== undefined;
  const preservedScheduledTaskFinished = !hasScheduledTaskFinished
    ? previous.categories?.scheduledTaskFinished
    : undefined;
  const { scheduledTaskFinished, ...restCategories } = categories ?? {};
  const nextCategories: NonNullable<WebPushDevicePreferences["categories"]> = {
    ...restCategories,
    ...(typeof scheduledTaskFinished === "boolean"
      ? { scheduledTaskFinished }
      : typeof preservedScheduledTaskFinished === "boolean"
        ? { scheduledTaskFinished: preservedScheduledTaskFinished }
        : {}),
  };
  return Object.keys(nextCategories).length > 0 ? { ...rest, categories: nextCategories } : rest;
}

const PENDING_INITIAL_WEB_PUSH_READ = new Promise<never>(() => {});

function WebPushLoadingPlaceholder() {
  return (
    <NotificationSection title={t("configView.notifications.title")}>
      <SettingsLoadingSkeleton rows={3} />
    </NotificationSection>
  );
}

function WebPushStatusSection(props: {
  push: NonNullable<NotificationsSectionProps["webPush"]>;
  actions: NotificationsSectionProps;
  busy: boolean;
  onSubmit: (completion: Promise<void> | undefined) => Promise<void> | undefined;
}) {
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
                    disabled={props.busy || !props.actions.connected}
                    onClick={() => void props.onSubmit(props.actions.onWebPushUnsubscribe?.())}
                  >
                    <Icon name="x" /> {t("configView.notifications.unsubscribe")}
                  </button>
                  <Show when={registered() && props.push.canManage}>
                    <button
                      class="btn"
                      disabled={props.busy || !props.actions.connected}
                      onClick={() => void props.onSubmit(props.actions.onWebPushTest?.())}
                    >
                      <Icon name="send" /> {t("configView.notifications.testAllBrowsers")}
                    </button>
                  </Show>
                </>
              ) : (
                <Show when={props.push.canManage}>
                  <button
                    class="btn primary"
                    disabled={props.busy || !props.actions.connected}
                    onClick={() => void props.onSubmit(props.actions.onWebPushSubscribe?.())}
                  >
                    <Show when={props.busy}>
                      <span class="btn__spinner" aria-hidden="true" />
                    </Show>
                    {t(
                      props.busy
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
  );
}

function WebPushSection(props: {
  push: NonNullable<NotificationsSectionProps["webPush"]>;
  actions: NotificationsSectionProps;
  awaitingInitialBootstrap: boolean;
}) {
  const read = createMemo(() =>
    props.awaitingInitialBootstrap ? PENDING_INITIAL_WEB_PUSH_READ : props.push.read,
  );
  const initialStatusPending = () =>
    props.push.supported &&
    props.push.subscription === "unknown" &&
    !props.push.preferences &&
    !props.push.error &&
    (props.awaitingInitialBootstrap || props.push.read !== undefined);
  const [preferences, setPreferences] = createOptimistic(() => props.push.preferences);
  const [saving, setSaving] = createOptimistic(false, { equals: false });
  const present = action(function* (
    completion: Promise<void>,
    edit?:
      | { scope: "user"; value: WebPushNotificationPreferencesInput }
      | { scope: "device"; value: WebPushDevicePreferencesInput },
  ) {
    setSaving(true);
    if (edit) {
      setPreferences((previous) =>
        previous
          ? edit.scope === "user"
            ? { ...previous, user: toOptimisticUserPreferences(edit.value, previous.user) }
            : { ...previous, device: toOptimisticDevicePreferences(edit.value, previous.device) }
          : previous,
      );
    }
    yield completion;
    void refresh(preferences);
  });
  const submit = (
    completion: Promise<void> | undefined,
    edit?:
      | { scope: "user"; value: WebPushNotificationPreferencesInput }
      | { scope: "device"; value: WebPushDevicePreferencesInput },
  ) => {
    if (completion) {
      onSettled(() => {
        void present(completion, edit).catch(() => {});
      });
    }
    return completion;
  };
  const busy = () => saving() || props.push.loading;
  return (
    <>
      <Show when={!initialStatusPending()}>
        <WebPushStatusSection
          push={props.push}
          actions={props.actions}
          busy={busy()}
          onSubmit={(completion) => submit(completion)}
        />
      </Show>
      <Errored
        fallback={() => (
          <>
            <Show when={initialStatusPending()}>
              <WebPushStatusSection
                push={props.push}
                actions={props.actions}
                busy={busy()}
                onSubmit={(completion) => submit(completion)}
              />
            </Show>
            <SettingsRow info title={t("configView.notifications.preferencesUnavailable")} />
          </>
        )}
      >
        <Loading
          on={props.push.read}
          fallback={
            <Show when={initialStatusPending()}>
              <WebPushLoadingPlaceholder />
            </Show>
          }
        >
          {(latest(read), null)}
          <Show when={initialStatusPending()}>
            <WebPushStatusSection
              push={props.push}
              actions={props.actions}
              busy={busy()}
              onSubmit={(completion) => submit(completion)}
            />
          </Show>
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
                        { ...omitUserScheduledTaskFinished(current().user), agentIds: ids ?? [] },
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
                      { ...omitDeviceScheduledTaskFinished(current().device), agentIds },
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
  const context = useOptionalApplication();
  const gateway = context ? projectOwner(context.gateway, (owner) => owner.snapshot) : null;
  const isUnsettledWebPush = (push: NotificationsSectionProps["webPush"]) =>
    Boolean(
      !props.nativeNotifications &&
      push &&
      push.supported &&
      push.subscription === "unknown" &&
      !push.preferences &&
      !push.error,
    );
  const awaitingInitialBootstrap = createMemo(() => {
    const push = props.webPush;
    if (!isUnsettledWebPush(push) || push?.read) {
      return false;
    }
    const snapshot = gateway?.read();
    return (
      (!snapshot?.offlineStable &&
        (snapshot?.phase === "connecting" || snapshot?.phase === "starting")) ||
      (snapshot?.phase === "connected" && snapshot.client !== null)
    );
  });
  let webPushSettledOnce = false;
  const initialWebPushPending = createMemo(
    () => {
      if (webPushSettledOnce) {
        return false;
      }
      const push = props.webPush;
      if (props.nativeNotifications || !push || !push.supported) {
        webPushSettledOnce = true;
        return false;
      }
      if (push.read) {
        const activeRead = push.read;
        const settleIfCurrent = () => {
          const current = props.webPush;
          if (
            props.nativeNotifications ||
            !current ||
            !current.supported ||
            !isUnsettledWebPush(current) ||
            current.read === activeRead
          ) {
            webPushSettledOnce = true;
            return false;
          }
          return PENDING_INITIAL_WEB_PUSH_READ;
        };
        return activeRead.then(settleIfCurrent, settleIfCurrent);
      }
      if (!isUnsettledWebPush(push)) {
        webPushSettledOnce = true;
        return false;
      }
      if (gateway) {
        return PENDING_INITIAL_WEB_PUSH_READ;
      }
      webPushSettledOnce = true;
      return false;
    },
    { loadingValue: true },
  );
  return (
    <SettingsPage>
      <Show
        when={props.nativeNotifications}
        fallback={
          <Show
            when={props.webPush}
            fallback={
              <NotificationSection
                title={t("configView.notifications.title")}
                status={
                  <SettingsStatus kind="muted" label={t("configView.notifications.unavailable")} />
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
            {(push) => (
              <WebPushSection
                push={push()}
                actions={props}
                awaitingInitialBootstrap={awaitingInitialBootstrap()}
              />
            )}
          </Show>
        }
      >
        {(native) => <NativeNotificationSection native={native()} actions={props} />}
      </Show>
      <ChatAppNotifications deferRender={initialWebPushPending()} />
    </SettingsPage>
  );
}
