import { requireActivePluginRegistry } from "../plugins/runtime.js";

const normalizeToolName = (name: string) => name.trim().toLowerCase();

export function listToolPromptGuidance(callableToolNames: Iterable<string>): string[] {
  const callable = new Set(Array.from(callableToolNames, normalizeToolName));
  const sections = new Set<string>();
  // Tool names on a factory are a set. Reordering them must not change the prompt prefix.
  const pluginEntries = requireActivePluginRegistry()
    .tools.flatMap(({ pluginId, names, promptGuidance }) =>
      promptGuidance && names.some((name) => callable.has(normalizeToolName(name)))
        ? [{ key: `${pluginId}\u0000${names.toSorted().join("\u0000")}`, promptGuidance }]
        : [],
    )
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  for (const entry of pluginEntries) {
    sections.add(entry.promptGuidance);
  }
  return [...sections];
}
