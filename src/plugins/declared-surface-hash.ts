// Acceptance identity of a declared surface, light enough for discovery and record matching.
import { createHash } from "node:crypto";
import { PLUGIN_DECLARED_SURFACE_GROUPS } from "../../packages/gateway-protocol/src/schema/plugin-declared-surface-groups.js";
import type {
  PluginAcceptedDeclaredSurface,
  PluginInstallRecord,
} from "../config/types.plugins.js";
import { CONVERSATION_ACCESS_SURFACE_ENTRY } from "./manifest-contract-keys.js";

export function computeDeclaredSurfaceHash(declared: PluginAcceptedDeclaredSurface): string {
  const canonical = Object.fromEntries(
    PLUGIN_DECLARED_SURFACE_GROUPS.map((group) => [group, declared[group].toSorted()]),
  );
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** An approved review, unmodified since approval, that included conversation access. */
export function isConversationAccessAccepted(record: PluginInstallRecord): boolean {
  return (
    record.acceptedSurface?.contracts.includes(CONVERSATION_ACCESS_SURFACE_ENTRY) === true &&
    record.acceptedSurfaceHash === computeDeclaredSurfaceHash(record.acceptedSurface)
  );
}
