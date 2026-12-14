import type { PluginRegistry } from "./registry-types.js";
import type { PluginServicesOwner } from "./service-lifecycle.types.js";

export function preparePluginServicesOwner(
  registry: PluginRegistry,
  previous: PluginServicesOwner | undefined,
): PluginServicesOwner {
  const owner: PluginServicesOwner = {
    services: [],
    attempts: previous?.attempts ?? new WeakMap(),
    registrations: new Set(registry.services),
    stopped: new Set(),
    closed: false,
  };
  if (previous) {
    for (const registration of owner.registrations) {
      previous.registrations.delete(registration);
      const entry = owner.attempts.get(registration);
      if (!entry) {
        continue;
      }
      const source = entry.owner;
      source.registrations.delete(registration);
      source.services.splice(source.services.indexOf(entry), 1);
      if (source.stopped.has(registration) && entry.cleaned && !entry.startup) {
        owner.attempts.delete(registration);
        continue;
      }
      if (source.stopped.has(registration)) {
        owner.stopped.add(registration);
      }
      entry.owner = owner;
      owner.services.push(entry);
    }
  }
  return owner;
}
