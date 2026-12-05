import { For, onSettled, Show } from "solid-js";
import type { WebPushDetailLevel } from "../../../../packages/gateway-protocol/src/schema/push.ts";
import { SettingsRow, SettingsToggleRow } from "../../components/solid/settings-ui.tsx";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import {
  CHAT_APP_CATEGORIES,
  ChatAppNotificationsState,
  chatAppAccountKey,
  type ChatAppAccount,
} from "./chat-app-notifications-state.ts";
import { SettingsSectionHeader } from "./settings-section-header.tsx";
import { SettingsSelectRow } from "./settings-select-row.tsx";
import { sessionScope, sessionScopeOptions } from "./web-push-preferences.tsx";

function detailLevel(value: string): WebPushDetailLevel {
  return value === "identified" || value === "detailed" ? value : "private";
}

/**
 * Settings → Notifications → Chat apps: one switch per linked channel account.
 * Renders nothing outside an application, which owns the Gateway connection it reads.
 */
export function ChatAppNotifications() {
  const context = useOptionalApplication();
  const { owner: state, view } = projectCallbackOwner(
    (publish) =>
      new ChatAppNotificationsState(publish, (error) => {
        showToast({
          severity: "error",
          message:
            error.kind === "unconfirmed"
              ? t("configView.notifications.chatAppsChangeUnconfirmed")
              : error.message || t("configView.notifications.updateFailed"),
        });
      }),
    (owner) => owner,
  );
  if (context) {
    onSettled(() => {
      const stop = context.gateway.subscribe((snapshot) => state.sync(snapshot));
      state.sync(context.gateway.snapshot);
      return () => {
        stop();
        state.dispose();
      };
    });
  }
  const disabled = () => view.read().disabled;
  const AccountRows = (props: { account: ChatAppAccount }) => {
    const settings = () => view.read().settingsFor(props.account);
    const item = () =>
      `${props.account.channelId}.${props.account.accountId}.${props.account.senderId}`;
    return (
      <>
        <SettingsToggleRow
          setting={`notifications.chatApps.enabled.${item()}`}
          disabled={disabled()}
          title={`${props.account.channelLabel} · ${props.account.senderId}`}
          description={[
            t("configView.notifications.chatAppsAccountHint", {
              account: props.account.accountId,
            }),
            props.account.unreachable
              ? t("configView.notifications.chatAppsUnreachable", {
                  reason: props.account.unreachable,
                })
              : undefined,
          ]
            .filter(Boolean)
            .join(" · ")}
          checked={settings().enabled === true}
          onChange={(enabled) => void state.update(props.account, { enabled })}
        />
        <Show when={settings().enabled === true}>
          <div class="settings-subrows">
            <SettingsSelectRow
              setting={`notifications.chatApps.detailLevel.${item()}`}
              disabled={disabled()}
              title={t("configView.notifications.chatAppsDetail")}
              value={settings().detailLevel ?? "private"}
              options={[
                { value: "private", label: t("configView.notifications.private") },
                { value: "identified", label: t("configView.notifications.namesOnly") },
                { value: "detailed", label: t("configView.notifications.detailed") },
              ]}
              onChange={(value) =>
                void state.update(props.account, { detailLevel: detailLevel(value) })
              }
            />
            <SettingsSelectRow
              setting={`notifications.chatApps.sessionScope.${item()}`}
              disabled={disabled()}
              title={t("configView.notifications.sessionScope")}
              value={settings().sessionScope ?? "inherit"}
              options={[
                { value: "inherit", label: t("configView.notifications.inheritSessionScope") },
                ...sessionScopeOptions(),
              ]}
              onChange={(value) =>
                void state.update(props.account, {
                  sessionScope: value === "inherit" ? undefined : sessionScope(value),
                })
              }
            />
            <For each={CHAT_APP_CATEGORIES}>
              {(category) => (
                <SettingsSelectRow
                  setting={`notifications.chatApps.categories.${item()}.${category}`}
                  disabled={disabled()}
                  title={t(`configView.notifications.${category}`)}
                  value={
                    settings().categories?.[category] === undefined
                      ? "inherit"
                      : settings().categories?.[category]
                        ? "on"
                        : "off"
                  }
                  options={[
                    { value: "inherit", label: t("configView.notifications.inherit") },
                    { value: "on", label: t("configForm.enumOn") },
                    { value: "off", label: t("configForm.enumOff") },
                  ]}
                  onChange={(value) => {
                    const categories = { ...settings().categories };
                    if (value === "inherit") {
                      delete categories[category];
                    } else {
                      categories[category] = value === "on";
                    }
                    void state.update(props.account, { categories });
                  }}
                />
              )}
            </For>
          </div>
        </Show>
      </>
    );
  };
  return (
    <Show when={view.read().visible}>
      <section class="settings-section">
        <SettingsSectionHeader title={t("configView.notifications.chatApps")} />
        <p class="settings-row__desc">{t("configView.notifications.chatAppsHint")}</p>
        <div class="settings-group">
          <Show when={view.read().prompt}>
            {(prompt) => (
              <SettingsRow
                info
                title={t("configView.notifications.chatAppsLinkPrompt", {
                  entry: prompt().senderId,
                  channel: prompt().channelLabel,
                })}
                description={t("configView.notifications.chatAppsLinkPromptHint")}
                control={
                  <>
                    <button
                      class="btn primary"
                      disabled={disabled()}
                      onClick={() => void state.linkPrompt()}
                    >
                      {t("configView.notifications.chatAppsLink")}
                    </button>
                    <button
                      class="btn"
                      disabled={disabled()}
                      onClick={() => void state.dismissPrompt()}
                    >
                      {t("configView.notifications.chatAppsDismiss")}
                    </button>
                  </>
                }
              />
            )}
          </Show>
          <Show
            when={view.read().accounts.length > 0}
            fallback={
              <Show when={!view.read().loading && !view.read().prompt && !view.read().readError}>
                <SettingsRow
                  info
                  title={t("configView.notifications.chatAppsNone")}
                  description={t("configView.notifications.chatAppsNoneHint")}
                />
              </Show>
            }
          >
            <For each={view.read().accounts} keyed={chatAppAccountKey}>
              {(account) => <AccountRows account={account()} />}
            </For>
          </Show>
          <Show when={view.read().readError}>
            {(error) => <SettingsRow info title={error()} role="alert" />}
          </Show>
        </div>
      </section>
    </Show>
  );
}
