import type { PluginCatalogEntry, PluginsListResult } from "@openclaw/gateway-protocol";
import { createMemo, createSignal, Errored, Loading, onSettled, Show, useContext } from "solid-js";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication, useOptionalApplication } from "../../../lib/reactive/context.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { observeResize } from "../../../lib/reactive/observers.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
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
    if (!input) {
      return () => owner.reset();
    }
    const prefixLength = props.plugin.id.length + 1;
    let fits = false;
    const syncSelection = () => {
      const editingId =
        input.ownerDocument.activeElement === input && input.selectionStart < prefixLength;
      input.toggleAttribute("data-native-plugin-draft", !fits || editingId);
    };
    const stop = observeResize([label, reference, input], () => {
      const nameWidth = label.getBoundingClientRect().width;
      const idWidth = reference.getBoundingClientRect().width;
      fits = label.scrollWidth <= label.clientWidth && idWidth <= input.clientWidth;
      input.style.setProperty("--plugin-mention-offset", `${nameWidth - idWidth}px`);
      syncSelection();
    });
    const listeners = ["selectionchange", "focus", "blur"].map((event) =>
      listen(input, event, syncSelection),
    );
    return () => {
      stop();
      for (const release of listeners) {
        release();
      }
      input.removeAttribute("data-native-plugin-draft");
      input.style.removeProperty("--plugin-mention-offset");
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
  const presented = useContext(ContentPresentation);
  const binding = createMemo(() =>
    allowed() ? { client: client(), epoch: epoch(), generation: generation() } : null,
  );
  const demand = createMemo<ReturnType<typeof binding>>((previous) => {
    const current = binding();
    return current === previous || presented() ? current : null;
  });
  const catalog = createMemo(() =>
    demand()
      ?.client?.request<PluginsListResult>("plugins.list", {})
      .catch(() => null),
  );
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
