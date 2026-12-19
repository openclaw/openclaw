import { createHash } from "node:crypto";
import type { GrantAccess } from "./stores-contract.js";

export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a.localeCompare(b)))
      : v,
  );

export function storesRevision(section: unknown): string {
  return createHash("sha256")
    .update(canonicalJson(section ?? {}))
    .digest("hex");
}

export type ConversationGrants = Record<string, GrantAccess>;
export const grantsRevision = (grants: ConversationGrants) => storesRevision(grants);
