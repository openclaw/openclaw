import { createMemo, createSignal, Loading, Show } from "solid-js";
import { ModalDialog } from "../../components/modal-dialog.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import { renderPublisherIdentity } from "../plugins/overview.tsx";
import { TemplatePluginIcon } from "./template-plugin-icon.tsx";
import type { TemplateCatalogIntegration } from "./templates-catalog-client.ts";
import type { TemplatesCatalogViewProps } from "./templates-catalog-view-props.ts";

type Plugin = Extract<TemplateCatalogIntegration, { kind: "plugin"; source: "clawhub" }>;

export function createTemplatePluginDialog(view: () => TemplatesCatalogViewProps) {
  const [selected, select] = createSignal<Plugin>();
  const close = () => select(undefined);
  const Dialog = () => (
    <Show when={selected()} keyed>
      {(item) => {
        const row = createMemo(() => view().readPluginPresentation(item));
        // Installed rows skip discovery. Only resolve the pinned listing when opened.
        const installed = createMemo(() => row()?.installed);
        const remote = createMemo(() =>
          installed() ? view().readInstalledPluginPreview(item.ref, item.version) : undefined,
        );
        const scoped = /^@([^/]+)\/(.+)$/u.exec(item.ref);
        const name = () => row()?.name ?? scoped?.[2] ?? item.ref;
        const info = () => remote() ?? row();
        const publisher = () => info()?.publisher?.replace(/^@/u, "");
        const handle = () => scoped?.[1] ?? publisher();
        const href = () => {
          const owner = handle();
          return owner
            ? `https://clawhub.ai/${encodeURIComponent(owner)}/plugins/${encodeURIComponent(scoped?.[2] ?? item.ref)}`
            : undefined;
        };
        return (
          <ModalDialog
            label={name()}
            style={{ "--openclaw-modal-width": "560px" }}
            onModal-cancel={(event: Event) => {
              event.stopPropagation();
              close();
            }}
          >
            <article class="oc-dialog template-plugin-preview">
              <DialogHeader
                title={
                  <>
                    <span class="plugin-capability__icon" aria-hidden="true">
                      <TemplatePluginIcon plugin={row() ?? undefined} />
                    </span>
                    {name()}
                  </>
                }
                description={
                  <Loading fallback={scoped?.[1] ? `@${scoped[1]}` : undefined}>
                    {renderPublisherIdentity({
                      handle: handle(),
                      official: info()?.publisherOfficial === true && publisher() === handle(),
                    })}
                  </Loading>
                }
                onClose={close}
              />
              <div class="oc-dialog__body">
                <Loading fallback={t("common.loading")}>
                  {row() === null
                    ? t("common.loading")
                    : info()?.summary?.trim() ||
                      row()?.summary?.trim() ||
                      t("templatesCatalog.pluginSummaryUnavailable")}
                </Loading>
              </div>
              <Loading>
                <Show when={href()}>
                  {(url) => (
                    <openclaw-modal-actions class="oc-dialog__footer">
                      <a class="btn primary" href={url()} target="_blank" rel="noopener noreferrer">
                        {t("templatesCatalog.viewPlugin")}
                      </a>
                    </openclaw-modal-actions>
                  )}
                </Show>
              </Loading>
            </article>
          </ModalDialog>
        );
      }}
    </Show>
  );
  return { open: (item: Plugin) => select(item), Dialog };
}
