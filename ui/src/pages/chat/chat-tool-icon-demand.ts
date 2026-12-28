import type { PluginToolIcons as Icons } from "./chat-tool-icon-controller.ts";

export function disclosureIcons(get: Icons["get"], capture: () => Icons["open"]) {
  const groups = new WeakMap<object, Icons>();
  const eligible = (name: string) => name.trim() && name.trim().toLowerCase() !== "progress_card";
  const open = (name: string) => eligible(name) && capture()?.(name);
  return {
    get,
    open,
    forGroup: (group: object) => groups.get(group),
    reveal(items: readonly object[]) {
      const request = capture();
      const seen = new Set<string>();
      const shown = (name: string) => {
        if (eligible(name) && !seen.has(name)) {
          seen.add(name);
          request?.(name);
        }
      };
      const icons = { get, open, shown };
      items.forEach((group) => groups.set(group, icons));
    },
  };
}
