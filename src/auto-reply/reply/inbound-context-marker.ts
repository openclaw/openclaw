export const INBOUND_CONTEXT_MARKER = "⟦openclaw:ctx⟧";

export function markInboundContextLabel(label: string): string {
  return `${label} ${INBOUND_CONTEXT_MARKER}`;
}
