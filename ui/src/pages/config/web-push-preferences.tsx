import { For, Show } from "solid-js";
import type {
  WebPushDeviceFullPreferencesInput,
  WebPushDevicePreferences,
  WebPushDevicePreferencesInput,
  WebPushNotificationPreferences,
  WebPushNotificationPreferencesInput,
} from "../../../../packages/gateway-protocol/src/schema/push.js";
import { SettingsRow, SettingsToggleRow } from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveTimezoneSuggestions } from "../../lib/timezone-suggestions.ts";
import { NotificationAgentsRow, type NotificationAgentOptions } from "./notification-agents.tsx";
import { SettingsSectionHeader } from "./settings-section-header.tsx";
import { SettingsSelectRow } from "./settings-select-row.tsx";

const WEB_PUSH_CATEGORIES = [
  "approvalRequested",
  "agentFinished",
  "agentQuestion",
  "humanMentioned",
  "scheduledTaskFinished",
  "scheduledTaskFailed",
  "accountSecurity",
] as const;

function minutesToTime(value: number): string {
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

function timeToMinutes(value: string, fallback: number): number {
  const match = /^(\d{2}):(\d{2})$/u.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
}

type DetailLevel = WebPushNotificationPreferences["detailLevel"];
function detailLevel(value: string): DetailLevel {
  return value === "identified" || value === "detailed" ? value : "private";
}

type SessionScope = NonNullable<WebPushNotificationPreferences["sessionScope"]>;
export function sessionScope(value: string): SessionScope {
  return value === "all" ? "all" : "involving-me";
}
export function sessionScopeOptions(): Array<{ value: SessionScope; label: string }> {
  return [
    { value: "involving-me", label: t("configView.notifications.sessionScopeInvolvingMe") },
    { value: "all", label: t("configView.notifications.sessionScopeAll") },
  ];
}

type InheritChoice = "inherit" | "on" | "off";
type QuietHoursWindow = WebPushNotificationPreferences["quietHours"];
function detailLevelOptions(): Array<{ value: DetailLevel; label: string }> {
  return [
    { value: "private", label: t("configView.notifications.private") },
    { value: "identified", label: t("configView.notifications.namesOnly") },
    { value: "detailed", label: t("configView.notifications.detailed") },
  ];
}
function inheritChoiceOptions(
  inheritLabel: string,
): Array<{ value: InheritChoice; label: string }> {
  return [
    { value: "inherit", label: inheritLabel },
    { value: "on", label: t("configForm.enumOn") },
    { value: "off", label: t("configForm.enumOff") },
  ];
}

function QuietHoursWindowRows(props: {
  scope: "account" | "device";
  quietHours: QuietHoursWindow;
  disabled?: boolean;
  onChange: (value: QuietHoursWindow) => void;
}) {
  return (
    <div class="settings-subrows quiet-hours-window">
      <SettingsRow
        setting={
          props.scope === "account"
            ? "notifications.account.quietHoursWindow"
            : "notifications.device.quietHoursWindow"
        }
        title={t("configView.notifications.quietHoursWindow")}
        control={
          <For
            each={
              [
                ["startMinute", "quietHoursStart"],
                ["endMinute", "quietHoursEnd"],
              ] as const
            }
            keyed={(entry) => entry[0]}
          >
            {(entry, index) => (
              <>
                {index() > 0 && (
                  <span class="settings-row__value" aria-hidden="true">
                    –
                  </span>
                )}
                <input
                  disabled={props.disabled}
                  type="time"
                  class="settings-input"
                  aria-label={t(`configView.notifications.${entry()[1]}`)}
                  value={minutesToTime(props.quietHours[entry()[0]])}
                  onChange={(event) =>
                    props.onChange({
                      ...props.quietHours,
                      [entry()[0]]: timeToMinutes(
                        event.currentTarget.value,
                        props.quietHours[entry()[0]],
                      ),
                    })
                  }
                />
              </>
            )}
          </For>
        }
      />
      <SettingsSelectRow
        setting={
          props.scope === "account"
            ? "notifications.account.timeZone"
            : "notifications.device.timeZone"
        }
        disabled={props.disabled}
        title={t("configView.notifications.timeZone")}
        value={props.quietHours.timeZone}
        options={resolveTimezoneSuggestions([props.quietHours.timeZone]).map((value) => ({
          value,
          label: value.replaceAll("_", " "),
        }))}
        onChange={(timeZone) => props.onChange({ ...props.quietHours, timeZone })}
      />
    </div>
  );
}

export function omitUserScheduledTaskFinished(
  preferences: WebPushNotificationPreferences,
): WebPushNotificationPreferences {
  if (!Object.hasOwn(preferences.categories, "scheduledTaskFinished")) {
    return preferences;
  }
  const { scheduledTaskFinished: _, ...categories } = preferences.categories;
  return { ...preferences, categories };
}

export function omitDeviceScheduledTaskFinished(
  preferences: WebPushDevicePreferences,
): WebPushDeviceFullPreferencesInput {
  if (!preferences.categories || !Object.hasOwn(preferences.categories, "scheduledTaskFinished")) {
    return preferences;
  }
  const { scheduledTaskFinished: _, ...categories } = preferences.categories;
  const { categories: _all, ...rest } = preferences;
  return Object.keys(categories).length > 0 ? { ...rest, categories } : rest;
}

type PreferenceAgentOptions = NotificationAgentOptions & {
  onSaveAgents: (ids: string[] | undefined) => Promise<void> | void;
};

export function UserNotificationPreferences(
  props: PreferenceAgentOptions & {
    preferences: WebPushNotificationPreferences;
    disabled?: boolean;
    onChange: (value: WebPushNotificationPreferencesInput) => Promise<void> | void;
  },
) {
  const patch = (next: Partial<WebPushNotificationPreferences>) =>
    props.onChange({ ...omitUserScheduledTaskFinished(props.preferences), ...next });
  return (
    <section class="settings-section">
      <SettingsSectionHeader title={t("configView.notifications.accountDefaults")} />
      <div class="settings-group">
        <For each={WEB_PUSH_CATEGORIES}>
          {(entry) => (
            <SettingsToggleRow
              setting={`notifications.account.categories.${entry}`}
              disabled={props.disabled || props.writePending}
              title={t(`configView.notifications.${entry}`)}
              checked={props.preferences.categories[entry] === true}
              onChange={(checked) => {
                if (entry === "scheduledTaskFinished") {
                  void props.onChange({
                    categories: { scheduledTaskFinished: checked },
                  });
                  return;
                }
                void patch({
                  categories: {
                    ...omitUserScheduledTaskFinished(props.preferences).categories,
                    [entry]: checked,
                  },
                });
              }}
            />
          )}
        </For>
        <SettingsSelectRow
          setting="notifications.account.detailLevel"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.lockScreenDetail")}
          description={t("configView.notifications.lockScreenDetailHint")}
          value={props.preferences.detailLevel}
          options={detailLevelOptions()}
          onChange={(value) => void patch({ detailLevel: detailLevel(value) })}
        />
        <SettingsSelectRow
          setting="notifications.account.sessionScope"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.sessionScope")}
          description={t("configView.notifications.sessionScopeHint")}
          value={props.preferences.sessionScope ?? "involving-me"}
          options={sessionScopeOptions()}
          onChange={(value) => void patch({ sessionScope: sessionScope(value) })}
        />
        <SettingsToggleRow
          setting="notifications.account.quietHours"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.quietHours")}
          checked={props.preferences.quietHours.enabled}
          onChange={(enabled) =>
            void patch({ quietHours: { ...props.preferences.quietHours, enabled } })
          }
        />
        <Show when={props.preferences.quietHours.enabled}>
          <QuietHoursWindowRows
            scope="account"
            disabled={props.disabled || props.writePending}
            quietHours={props.preferences.quietHours}
            onChange={(quietHours) => void patch({ quietHours })}
          />
        </Show>
        <NotificationAgentsRow
          setting="notifications.account.agents"
          agentCatalog={props.agentCatalog}
          onLoadAgents={props.onLoadAgents}
          presentationScope={props.presentationScope}
          writePending={props.writePending}
          submission={props.submission}
          disabled={props.disabled}
          agentIds={props.preferences.agentIds}
          onChange={(ids) => props.onSaveAgents(ids)}
        />
      </div>
    </section>
  );
}

export function DeviceNotificationPreferences(
  props: PreferenceAgentOptions & {
    inheritedAgentIds?: string[];
    preferences: WebPushDevicePreferences;
    disabled?: boolean;
    onChange: (value: WebPushDevicePreferencesInput) => Promise<void> | void;
  },
) {
  const patch = (next: Partial<WebPushDeviceFullPreferencesInput>) => {
    const merged: WebPushDeviceFullPreferencesInput = {
      ...omitDeviceScheduledTaskFinished(props.preferences),
      ...next,
    };
    if (merged.categories && Object.keys(merged.categories).length === 0) {
      delete merged.categories;
    }
    return props.onChange(merged);
  };
  return (
    <section class="settings-section">
      <SettingsSectionHeader title={t("configView.notifications.installedApp")} />
      <div class="settings-group">
        <SettingsToggleRow
          setting="notifications.device.enabled"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.deliverDevice")}
          checked={props.preferences.enabled}
          onChange={(enabled) => void patch({ enabled })}
        />
        <SettingsRow
          setting="notifications.device.label"
          title={t("configView.notifications.notificationLabel")}
          control={
            <input
              disabled={props.disabled || props.writePending}
              type="text"
              class="settings-input"
              aria-label={t("configView.notifications.notificationLabel")}
              maxlength={80}
              value={props.preferences.label}
              onChange={(event) => void patch({ label: event.currentTarget.value })}
            />
          }
        />
        <SettingsSelectRow
          setting="notifications.device.detailLevel"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.lockScreenDetail")}
          value={props.preferences.detailLevel ?? "inherit"}
          options={[
            { value: "inherit", label: t("configView.notifications.inheritDetail") },
            ...detailLevelOptions(),
          ]}
          onChange={(value) =>
            void patch({ detailLevel: value === "inherit" ? undefined : detailLevel(value) })
          }
        />
        <SettingsSelectRow
          setting="notifications.device.sessionScope"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.sessionScope")}
          value={props.preferences.sessionScope ?? "inherit"}
          options={[
            { value: "inherit", label: t("configView.notifications.inheritSessionScope") },
            ...sessionScopeOptions(),
          ]}
          onChange={(value) =>
            void patch({ sessionScope: value === "inherit" ? undefined : sessionScope(value) })
          }
        />
        <SettingsSelectRow
          setting="notifications.device.quietHours"
          disabled={props.disabled || props.writePending}
          title={t("configView.notifications.quietHours")}
          value={
            props.preferences.quietHours === undefined
              ? "inherit"
              : props.preferences.quietHours.enabled
                ? "on"
                : "off"
          }
          options={inheritChoiceOptions(t("configView.notifications.inheritQuietHours"))}
          onChange={(value) =>
            void patch({
              quietHours:
                value === "inherit"
                  ? undefined
                  : {
                      enabled: value === "on",
                      startMinute: props.preferences.quietHours?.startMinute ?? 22 * 60,
                      endMinute: props.preferences.quietHours?.endMinute ?? 7 * 60,
                      timeZone: props.preferences.quietHours?.timeZone ?? "UTC",
                    },
            })
          }
        />
        <Show
          when={props.preferences.quietHours?.enabled ? props.preferences.quietHours : undefined}
        >
          {(quietHours) => (
            <QuietHoursWindowRows
              scope="device"
              disabled={props.disabled || props.writePending}
              quietHours={quietHours()}
              onChange={(value) => void patch({ quietHours: value })}
            />
          )}
        </Show>
        <NotificationAgentsRow
          setting="notifications.device.agents"
          agentCatalog={props.agentCatalog}
          onLoadAgents={props.onLoadAgents}
          presentationScope={props.presentationScope}
          writePending={props.writePending}
          submission={props.submission}
          disabled={props.disabled}
          inherit
          inheritedAgentIds={props.inheritedAgentIds}
          agentIds={props.preferences.agentIds}
          onChange={(ids) => props.onSaveAgents(ids)}
        />
        <For each={WEB_PUSH_CATEGORIES}>
          {(entry) => (
            <SettingsSelectRow
              setting={`notifications.device.categories.${entry}`}
              disabled={props.disabled || props.writePending}
              title={t(`configView.notifications.${entry}`)}
              value={
                props.preferences.categories?.[entry] === undefined
                  ? "inherit"
                  : props.preferences.categories?.[entry]
                    ? "on"
                    : "off"
              }
              options={inheritChoiceOptions(t("configView.notifications.inherit"))}
              onChange={(value) => {
                if (entry === "scheduledTaskFinished") {
                  void props.onChange({
                    categories: {
                      scheduledTaskFinished: value === "inherit" ? null : value === "on",
                    },
                  });
                  return;
                }
                const categories: NonNullable<WebPushDeviceFullPreferencesInput["categories"]> = {
                  ...omitDeviceScheduledTaskFinished(props.preferences).categories,
                };
                if (value === "inherit") {
                  delete categories[entry];
                } else {
                  categories[entry] = value === "on";
                }
                void patch({ categories });
              }}
            />
          )}
        </For>
      </div>
    </section>
  );
}
