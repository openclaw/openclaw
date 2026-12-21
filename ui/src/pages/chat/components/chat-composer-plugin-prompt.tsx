import type { PluginCatalogEntry, PluginsListResult } from "@openclaw/gateway-protocol";
import { createMemo, createSignal, Errored, Loading, onSettled, Show } from "solid-js";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication, useOptionalApplication } from "../../../lib/reactive/context.ts";
import { observeResize } from "../../../lib/reactive/observers.ts";
import { detectTextDirection } from "../../../lib/text-direction.ts";
import { PluginIconOwner, pluginIconFetchContext } from "../../plugins/plugin-icon-owner.ts";
import { PluginPromptMention } from "../../plugins/recommended-prompts.tsx";

function PluginDraftOverlay(props: {
  plugin: PluginCatalogEntry;
  text: string;
  input: () => HTMLTextAreaElement | undefined;
}) {
  let label!: HTMLSpanElement;
  let reference!: HTMLSpanElement;
  const context = useApplication();
  const client = context.gateway.snapshot.client;
  const [icons, setIcons] = createSignal<Record<string, string>>({}, { ownedWrite: true });
  const owner = new PluginIconOwner({
    getFetchContext: () => pluginIconFetchContext(context),
    isConnected: () => context.gateway.snapshot.client === client,
    onUrlsChange: setIcons,
  });
  onSettled(() => {
    if (props.plugin.hasIcon) {
      owner.load(props.plugin.id);
    }
    // The textarea still edits @id. Shift only its first line by the width
    // difference so the native caret tracks the prompt after the visible name.
    const input = props.input();
    const stop = observeResize([label, reference], () => {
      const delta = label.getBoundingClientRect().width - reference.getBoundingClientRect().width;
      input?.style.setProperty("--plugin-mention-offset", `${delta}px`);
    });
    return () => {
      stop();
      input?.style.removeProperty("--plugin-mention-offset");
      owner.reset();
    };
  });
  return (
    <span
      class="agent-chat__composer-prediction agent-chat__plugin-draft-overlay"
      aria-hidden="true"
      dir={detectTextDirection(props.text)}
    >
      <span
        class="plugin-draft-reference"
        ref={(el) => {
          reference = el;
        }}
        data-reference={`@${props.plugin.id}`}
      />
      <span
        class="plugin-draft-label"
        ref={(el) => {
          label = el;
        }}
      >
        <PluginPromptMention
          id={props.plugin.id}
          name={props.plugin.name?.trim() || props.plugin.id}
          iconUrl={icons()[props.plugin.id]}
          onIconError={() => owner.handleError(props.plugin.id)}
          reference
        />
      </span>
      {props.text.slice(props.plugin.id.length + 1)}
    </span>
  );
}

export function ComposerPluginPrompt(props: {
  pluginId: string;
  text: string;
  input: () => HTMLTextAreaElement | undefined;
}) {
  const context = useOptionalApplication();
  const gateway = context && projectGateway(context.gateway);
  const client = createMemo(() => gateway?.read().snapshot.client);
  const epoch = createMemo(() => gateway?.read().connectionRevision);
  const generation = createMemo(() => gateway?.read().snapshot.pluginCapabilities?.generation);
  const allowed = createMemo(() => {
    const snapshot = gateway?.read().snapshot;
    return snapshot && canCallGatewayMethod(snapshot, "plugins.list", "operator.read");
  });
  const catalog = createMemo(() => {
    epoch();
    generation();
    return allowed()
      ? client()
          ?.request<PluginsListResult>("plugins.list", {})
          .catch(() => null)
      : null;
  });
  return (
    <Errored fallback={() => undefined}>
      <Loading on={[client(), epoch()]} fallback={undefined}>
        <Show
          when={catalog()?.plugins.find(
            (plugin) => plugin.installed && plugin.id === props.pluginId,
          )}
          keyed
        >
          {(plugin) => <PluginDraftOverlay plugin={plugin} text={props.text} input={props.input} />}
        </Show>
      </Loading>
    </Errored>
  );
}
