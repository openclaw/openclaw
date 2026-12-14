import { For } from "solid-js";
import { withPromiseModalHost } from "../../components/promise-modal-host.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import type { PluginDiscoveryDetailResult } from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { PluginPreviewIdentity } from "./preview-identity.tsx";

export type PluginMcpPreview = NonNullable<
  PluginDiscoveryDetailResult["detail"]["mcpServerDetails"]
>[number] & { description?: string };

export function showPluginMcpPreview(server: PluginMcpPreview, signal: AbortSignal): Promise<void> {
  const fields = [
    [
      t("pluginsPage.mcpDetails.endpoint"),
      server.endpointRedacted ? t("pluginsPage.mcpDetails.endpointRedacted") : server.url,
    ],
    [t("pluginsPage.mcpDetails.transport"), server.transport],
    [
      t("pluginsPage.mcpDetails.authentication"),
      server.auth ? t(`pluginsPage.mcpDetails.auth.${server.auth}`) : undefined,
    ],
    [t("pluginsPage.mcpDetails.scope"), server.scope],
    [t("pluginsPage.mcpDetails.description"), server.description],
  ].filter(([, value]) => value);
  const setup = server.description ? undefined : server.setup;
  return withPromiseModalHost<undefined>({ signal, value: undefined }, ({ render, finish }) => {
    render(() => (
      <openclaw-modal-dialog
        class="plugin-mcp-dialog"
        label={server.name}
        onModal-cancel={() => finish(undefined)}
      >
        <article class="oc-dialog plugin-mcp-preview">
          <header class="oc-dialog__header">
            <PluginPreviewIdentity icon="server" title={server.name} />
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
            {setup ? <p>{setup}</p> : undefined}
            {!fields.length && !setup ? (
              <p>{t("pluginsPage.mcpDetails.unavailable")}</p>
            ) : undefined}
          </div>
        </article>
      </openclaw-modal-dialog>
    ));
  });
}
