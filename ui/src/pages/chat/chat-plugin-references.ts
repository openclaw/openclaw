import type { PluginsListResult } from "@openclaw/gateway-protocol";
import { createMemo, createSignal, onCleanup } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { MarkdownPluginReference } from "../../components/markdown-render-options.ts";
import { isChatMentionablePlugin } from "../../lib/chat/plugin-mentions.ts";

export type ChatPluginReferenceSource = {
  client: GatewayBrowserClient;
  /** Changes whenever the cached `plugins.list` can no longer describe the live Gateway. */
  ownerKey: string;
};

/**
 * Chat plugins that a sent user message may pill. One lazy `plugins.list` read per owner key;
 * a failure leaves the references empty so `@id` stays plain text.
 */
export function createChatPluginReferences(
  readSource: () => ChatPluginReferenceSource | undefined,
): () => readonly MarkdownPluginReference[] | undefined {
  const source = createMemo(readSource, {
    equals: (a, b) => a?.client === b?.client && a?.ownerKey === b?.ownerKey,
  });
  const references = createMemo(() => {
    const current = source();
    if (!current) {
      return undefined;
    }
    let disposed = false;
    const [plugins, setPlugins] = createSignal<readonly MarkdownPluginReference[] | undefined>(
      undefined,
    );
    onCleanup(() => {
      disposed = true;
    });
    void current.client
      .request<PluginsListResult>("plugins.list", {})
      .then((result) => {
        if (!disposed) {
          setPlugins(
            result.plugins.filter(isChatMentionablePlugin).map((plugin) => ({
              id: plugin.id,
              name: plugin.name,
              hasIcon: plugin.hasIcon,
            })),
          );
        }
      })
      .catch(() => undefined);
    return plugins;
  });
  return () => references()?.();
}
