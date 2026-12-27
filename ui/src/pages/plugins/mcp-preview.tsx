import { For } from "solid-js";
import { withPromiseModalHost } from "../../components/promise-modal-host.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import type { PluginDiscoveryDetailResult } from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { PluginPreviewIdentity } from "./preview-identity.tsx";

export type PluginMcpPreview = NonNullable<
  PluginDiscoveryDetailResult["detail"]["mcpServerDetails"]
>[number] & { app?: { name: string; description?: string; iconUrl?: string } };

export function showPluginMcpPreview(server: PluginMcpPreview, signal: AbortSignal): Promise<void> {
  const title = server.app?.name.trim() || server.name;
  const fields = [
    [
      t("pluginsPage.mcpDetails.endpoint"),
      server.endpointRedacted ? t("pluginsPage.mcpDetails.endpointRedacted") : server.url,
    ],
    [
      t("pluginsPage.mcpDetails.transport"),
      server.transport ? t(`pluginsPage.mcpDetails.transports.${server.transport}`) : undefined,
    ],
    [
      t("pluginsPage.mcpDetails.authentication"),
      server.auth ? t(`pluginsPage.mcpDetails.auth.${server.auth}`) : undefined,
    ],
    [t("pluginsPage.mcpDetails.scope"), server.scope],
  ].filter(([, value]) => value);
  const missingConnection = !fields.length && !server.setup;
  if (title !== server.name) {
    fields.unshift([t("pluginsPage.mcpDetails.appId"), server.name]);
  }
  return withPromiseModalHost<undefined>({ signal, value: undefined }, ({ render, finish }) => {
    render(() => (
      <openclaw-modal-dialog
        class="plugin-mcp-dialog"
        label={title}
        onModal-cancel={() => finish(undefined)}
      >
        <article class="oc-dialog plugin-mcp-preview">
          <header class="oc-dialog__header">
            <PluginPreviewIdentity
              icon="server"
              iconUrl={server.app?.iconUrl}
              title={title}
              description={server.app?.description}
            />
            <IconButton
              size={28}
              class="oc-dialog__close"
              icon="x"
              label={t("common.close")}
              tooltip={false}
              onClick={() => finish(undefined)}
            />
          </header>
          <div class="oc-dialog__body">
            {fields.length ? (
              <dl class="plugin-mcp-details">
                <For each={fields}>
                  {([label, value]) => (
                    <>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </>
                  )}
                </For>
              </dl>
            ) : undefined}
            {server.setup ? <p>{server.setup}</p> : undefined}
            {missingConnection ? <p>{t("pluginsPage.mcpDetails.unavailable")}</p> : undefined}
          </div>
        </article>
      </openclaw-modal-dialog>
    ));
  });
}
