import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { readInstalledPlugins, subscribeInstalledPlugins } from "../../lib/chat/plugin-mentions.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import PluginArtwork from "../plugin-artwork.tsx";
import { Icon } from "./icon.tsx";
import "../../styles/chat/agent-reference.css";
import "../../styles/chat/plugin-reference.css";

/**
 * Shared, noninteractive presentation of a leading `@<pluginId>` (the plugin prompt slot): the
 * composer chip, the queue preview and sent bubbles all draw it, and it matches the plugins
 * menu row (plugin name + artwork, plug glyph fallback). Unknown or not-yet-loaded plugins stay
 * the plain `@id` text, so nothing is ever rewritten.
 */
export function PluginReference(props: { pluginId: string; class?: string }) {
  const application = useOptionalApplication();
  const [revision, setRevision] = createSignal(0);
  onSettled(() => subscribeInstalledPlugins(() => setRevision((value) => value + 1)));
  const plugin = createMemo(() => {
    revision();
    return readInstalledPlugins(application)?.get(props.pluginId);
  });
  return (
    <Show when={plugin()} fallback={`@${props.pluginId}`}>
      {(entry) => (
        <span
          class={["markdown-agent-reference markdown-plugin-reference", props.class]}
          data-plugin-id={props.pluginId}
          title={`@${props.pluginId}`}
        >
          <span
            class="markdown-agent-reference__avatar markdown-plugin-reference__art"
            aria-hidden="true"
          >
            {application ? (
              <PluginArtwork pluginId={props.pluginId} fallback={<Icon name="plug" />} />
            ) : (
              <Icon name="plug" />
            )}
          </span>
          <span class="markdown-agent-reference__prefix" aria-hidden="true">
            @
          </span>
          {entry().name}
        </span>
      )}
    </Show>
  );
}

type PluginReferenceProperties = { pluginId: string; label: string };
export type PluginReferenceElement = SolidBridgeElement<PluginReferenceProperties>;
defineSolidBridge<PluginReferenceProperties>(
  "openclaw-plugin-reference",
  (props) => <PluginReference pluginId={props.pluginId} />,
  {
    properties: {
      pluginId: { default: "", attribute: "plugin-id" },
      label: { default: "" },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-plugin-reference": PluginReferenceElement;
  }
}
