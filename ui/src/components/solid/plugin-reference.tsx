import { Show } from "solid-js";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { PluginArtTile } from "../../pages/plugins/presentation.tsx";
import "../../styles/chat/plugin-reference.css";
import PluginArtwork from "../plugin-artwork.tsx";

export type PluginReferenceProperties = {
  pluginId: string;
  name: string;
  hasIcon: string;
};

function PluginReferenceContent(props: PluginReferenceProperties) {
  const application = useOptionalApplication();
  const fallback = () => (
    <PluginArtTile slug={props.pluginId} name={props.name || props.pluginId} />
  );
  return (
    <span class="markdown-plugin-reference" title={props.name || undefined}>
      <span class="markdown-plugin-reference__avatar" aria-hidden="true">
        <Show
          when={Boolean(application && props.pluginId && props.hasIcon !== "false")}
          fallback={fallback()}
        >
          <PluginArtwork
            pluginId={props.pluginId}
            fallback={fallback()}
            class="markdown-plugin-reference__icon"
          />
        </Show>
      </span>
      <span class="markdown-plugin-reference__prefix" aria-hidden="true">
        @
      </span>
      {props.pluginId}
    </span>
  );
}

export type PluginReferenceElement = SolidBridgeElement<PluginReferenceProperties>;

defineSolidBridge<PluginReferenceProperties>("openclaw-plugin-reference", PluginReferenceContent, {
  properties: {
    pluginId: { default: "", attribute: "data-plugin-id" },
    name: { default: "", attribute: "data-plugin-name" },
    hasIcon: { default: "", attribute: "data-plugin-has-icon" },
  },
});

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-plugin-reference": PluginReferenceElement;
  }
}
