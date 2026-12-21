import type { GatewaySessionRow } from "../../api/types.ts";

function contentKeyCount(keys: string[]): number {
  return keys.includes("snapshotAt") ? keys.length - 1 : keys.length;
}

export function isShallowEqualSessionRow(
  incoming: GatewaySessionRow,
  existing: GatewaySessionRow,
): boolean {
  const incomingFields: Record<string, unknown> = incoming;
  const existingFields: Record<string, unknown> = existing;
  const incomingKeys = Object.keys(incoming);
  const existingKeys = Object.keys(existing);
  if (contentKeyCount(incomingKeys) !== contentKeyCount(existingKeys)) {
    return false;
  }
  return incomingKeys.every((key) => {
    if (key === "snapshotAt") {
      return true;
    }
    const a = incomingFields[key];
    const b = existingFields[key];
    return (
      a === b ||
      (a !== null && b !== null && typeof a === "object" && typeof b === "object"
        ? JSON.stringify(a) === JSON.stringify(b)
        : false)
    );
  });
}
