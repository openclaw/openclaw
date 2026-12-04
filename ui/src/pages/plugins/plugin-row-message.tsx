import type { JSX } from "@solidjs/web";
import { For } from "solid-js";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { PageErrorAlert } from "../../components/solid/page-error-alert.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import type { PluginInstallRequest } from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { PluginInstallPolicyWarningDetails } from "./install-policy-warning.ts";

export type PluginRowMessage = {
  kind: "error" | "warning" | "info";
  text: string;
  title?: string;
  activationFailure?: { name?: string; cause: string; detail?: string; generation?: number };
  refreshFailure?: string;
  link?: { href: string; text: string };
  details?: JSX.Element;
  savedInstall?: string;
  installPolicyWarning?: {
    details: PluginInstallPolicyWarningDetails;
    request: PluginInstallRequest;
  };
};

export function pluginRowKey(pluginId: string): string {
  return `plugin:${pluginId}`;
}

export function renderPluginRowMessage(
  message: PluginRowMessage | undefined,
  options: { busy?: boolean; onContinue?: (request: PluginInstallRequest) => void } = {},
): JSX.Element {
  if (!message) {
    return undefined;
  }
  if (message.activationFailure && message.title) {
    const { name, detail } = message.activationFailure;
    return (
      <>
        <PageErrorAlert
          class="plugins-row-message plugins-row-message--error"
          outcome={message.title}
          cause={detail}
          context={[
            ...(name ? [{ label: t("tabs.plugin"), value: name }] : []),
            { label: t("common.whenItHappened"), value: t("pluginsPage.savedInstallContext") },
          ]}
        />
        {message.refreshFailure && (
          <InlineAlert tone="danger">{message.refreshFailure}</InlineAlert>
        )}
      </>
    );
  }
  const body = (
    <div>
      {message.text}
      {message.link ? (
        <>
          {" "}
          <a href={message.link.href} target="_blank" rel="noopener noreferrer">
            {message.link.text}
          </a>
        </>
      ) : undefined}
      {message.details}
      {message.installPolicyWarning ? (
        <>
          <p>{t("pluginConsent.installPolicy.policyScope")}</p>
          <For each={message.installPolicyWarning.details.findings}>
            {(finding) => (
              <div class="plugins-policy-review__finding">
                <strong>{t(`pluginConsent.installPolicy.severity.${finding.severity}`)}</strong>
                <p>{formatUiExternalText(finding.message)}</p>
                <details>
                  <summary>{t("pluginConsent.installPolicy.technicalDetails")}</summary>
                  <code>{finding.ruleId}</code>
                  {finding.file ? (
                    <code>
                      {finding.file}
                      {finding.line ? `:${finding.line}` : ""}
                    </code>
                  ) : undefined}
                  {finding.evidence ? <p>{formatUiExternalText(finding.evidence)}</p> : undefined}
                </details>
              </div>
            )}
          </For>
          {options.onContinue ? (
            <button
              class="btn btn--sm oc-action oc-action-secondary"
              type="button"
              disabled={options.busy}
              onClick={() => {
                if (!options.busy) {
                  options.onContinue?.({
                    ...message.installPolicyWarning!.request,
                    acknowledgeInstallPolicyWarning: true,
                  });
                }
              }}
            >
              {t("pluginsPage.continueInstall")}
            </button>
          ) : undefined}
        </>
      ) : undefined}
    </div>
  );
  return message.kind === "info" ? (
    <div class="plugins-row-message plugins-row-message--info oc-banner" role="status">
      {body}
    </div>
  ) : (
    <InlineAlert
      title={message.title}
      tone={message.kind === "error" ? "danger" : "warning"}
      role={message.kind === "error" || message.installPolicyWarning ? "alert" : "status"}
      class={["plugins-row-message", `plugins-row-message--${message.kind}`]}
    >
      {body}
    </InlineAlert>
  );
}
