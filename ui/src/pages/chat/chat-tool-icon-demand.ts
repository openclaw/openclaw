import type { PluginToolIcons as Icons } from "./chat-tool-icon-controller.ts";

export function disclosureIcons(get: Icons["get"], capture: () => Icons["open"]) {
  const frames = new WeakMap<object, Map<object, Icons>>();
  const eligible = (name: string) => name.trim() && name.trim().toLowerCase() !== "progress_card";
  const open = (name: string) => eligible(name) && capture()?.(name);
  return {
    get,
    open,
    forGroup: (group: object, frame: object) => frames.get(frame)?.get(group),
    reveal(items: readonly object[], frame: object) {
      const request = capture();
      const seen = new Set<string>();
      const shown = (name: string) => {
        if (eligible(name) && !seen.has(name)) {
          seen.add(name);
          request?.(name);
        }
      };
      const icons = { get, open, shown };
      frames.set(frame, new Map(items.map((group) => [group, icons])));
    },
  };
}
