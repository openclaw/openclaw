import type { SystemChangeEntry, SystemChangesListResult } from "@openclaw/gateway-protocol";
import { Errored, For, Loading, Show } from "solid-js";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createSettingsStatus } from "./settings-status.ts";

registerEnglishCatalog(registerPluginManagementEnglish);

const SOURCE_LABELS = {
  "system-agent": "custodian.history.sources.systemAgent",
  doctor: "custodian.history.sources.doctor",
  "config-rpc": "custodian.history.sources.settings",
  external: "custodian.history.sources.manualEdit",
  cli: "custodian.history.sources.cli",
  "plugin-install": "custodian.history.sources.pluginInstall",
  unknown: "custodian.history.sources.unknown",
} satisfies Record<SystemChangeEntry["source"], string>;

function describe(entry: SystemChangeEntry): string {
  return [
    `${t(SOURCE_LABELS[entry.source])} · ${formatRelativeTimestamp(entry.at)}`,
    entry.invalid ? t("custodian.history.invalidEdit") : undefined,
    entry.opaqueChange ? t("custodian.history.opaqueChange") : undefined,
    entry.changedPaths?.length ? entry.changedPaths.join(", ") : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Recent config changes from Doctor, Settings, the CLI, plugin installs and manual edits. */
export function ChangeHistorySettings() {
  const context = useApplication();
  const { client, pending, read, result, scopeKey, requestKey, refresh } =
    createSettingsStatus<SystemChangesListResult>(context, {
      method: "openclaw.changes.list",
      access: hasOperatorAdminAccess,
      configHash: "hash",
    });
  return (
    <SettingsSection
      title={t("custodian.history.title")}
      description={t("custodian.history.description")}
      actions={
        <RefreshButton
          label={t("custodian.history.button")}
          busy={pending()}
          disabled={!client()}
          onClick={() => refresh()}
        />
      }
    >
      <Errored
        fallback={(error) => (
          <SettingsEmpty
            message={
              pending() ? (
                t("custodian.history.loading")
              ) : (
                <span role="alert">{formatUiError(error())}</span>
              )
            }
          />
        )}
      >
        <Loading
          on={[scopeKey(), result() ? undefined : requestKey()]}
          fallback={<SettingsEmpty message={t("custodian.history.loading")} />}
        >
          <Show
            when={read()?.status}
            keyed
            fallback={
              client() ? (
                <SettingsEmpty message={t("custodian.history.loading")} />
              ) : (
                <SettingsUnavailable message={t("custodian.history.requestFailed")} />
              )
            }
          >
            {(status) =>
              status.entries.length ? (
                <For each={status.entries}>
                  {(entry) => (
                    <SettingsRow info title={entry.summary} description={describe(entry)} />
                  )}
                </For>
              ) : (
                <SettingsEmpty message={t("custodian.history.empty")} />
              )
            }
          </Show>
        </Loading>
      </Errored>
    </SettingsSection>
  );
}
