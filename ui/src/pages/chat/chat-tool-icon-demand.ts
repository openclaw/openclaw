import { createMemo, merge } from "solid-js";
import type { PluginToolIcons as Icons } from "./chat-tool-icon-controller.ts";

export function disclosureIcons(get: Icons["get"], capture: () => Icons["open"]) {
  const groups = new WeakMap<object, WeakMap<object, Icons>>();
  const eligible = (name: string) => name.trim() && name.trim().toLowerCase() !== "progress_card";
  const icons = { get, open: (name: string) => eligible(name) && capture()?.(name) };
  return {
    ...icons,
    forGroup: (group: object, frame: object) => groups.get(group)?.get(frame),
    reveal(items: readonly object[], frame: object) {
      const request = capture();
      const seen = new Set<string>();
      const shown = (name: string) => {
        if (eligible(name) && !seen.has(name)) {
          seen.add(name);
          request?.(name);
        }
      };
      const claim = new WeakMap([[frame, { ...icons, shown }]]);
      items.forEach((item) => groups.set(item, claim));
    },
  };
}

export function createToolRowOptions<T extends { pluginToolIcons?: Icons }>(read: () => T) {
  const get: Icons["get"] = (name) => read().pluginToolIcons?.get(name);
  const open = (name: string) => read().pluginToolIcons?.open?.(name);
  const row = createMemo<Icons>((v) => v ?? { get, open, shown: read().pluginToolIcons?.shown });
  return merge(read, () => ({ pluginToolIcons: row() }));
}
