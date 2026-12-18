import { Show } from "solid-js";
import PluginArtwork from "../../components/plugin-artwork.tsx";
import { Icon } from "../../components/solid/icon.tsx";

export type TemplatePluginPresentation = {
  name: string;
  summary?: string;
  publisher?: string;
  publisherOfficial?: boolean;
  pluginId?: string;
  imageUrl?: string;
  installed?: true;
};

export function TemplatePluginName(props: {
  name: string;
  presentation: TemplatePluginPresentation | null | undefined;
}) {
  const name = () => props.presentation?.name ?? props.name;
  return (
    <Show
      when={props.presentation !== null}
      fallback={
        <>
          <span
            class="plugin-metadata__placeholder skeleton"
            style={{ "--skeleton-base": "var(--skeleton-base-raised)", "max-width": "7rem" }}
            aria-hidden="true"
          />
          <span class="sr-only">{props.name}</span>
        </>
      }
    >
      <span class="template-plugin-name" title={name()}>
        {name()}
      </span>
    </Show>
  );
}

export function TemplatePluginIcon(props: { plugin?: TemplatePluginPresentation }) {
  const source = () => props.plugin?.pluginId ?? props.plugin?.imageUrl;
  return (
    <Show when={source()} fallback={<Icon name="plug" />}>
      {(id) => (
        <PluginArtwork
          pluginId={id()}
          kind={props.plugin?.pluginId ? "plugin" : "catalog"}
          fallback={<Icon name="plug" />}
        />
      )}
    </Show>
  );
}
