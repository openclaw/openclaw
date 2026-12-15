const MESSAGE_ROUTE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "message",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
]);

export function omitUnroutedMessageTools<T extends { name: string }>(
  tools: T[],
  routed: boolean,
): T[] {
  return routed ? tools : tools.filter((tool) => !MESSAGE_ROUTE_TOOL_NAMES.has(tool.name));
}
