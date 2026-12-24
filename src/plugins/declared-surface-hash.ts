import { createHash } from "node:crypto";
import { PLUGIN_DECLARED_SURFACE_GROUPS } from "../../packages/gateway-protocol/src/schema/plugin-declared-surface-groups.js";
import type { PluginInspectSource } from "../../packages/gateway-protocol/src/schema/plugins.js";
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

export function resolvePluginInstallRecordIntegrity(
  record: Pick<PluginInstallRecord, "integrity" | "npmIntegrity" | "clawpackSha256" | "gitCommit">,
):
  | { integrity: string; integrityKind: NonNullable<PluginInspectSource["integrityKind"]> }
  | undefined {
  const npmIntegrity = record.integrity || record.npmIntegrity;
  if (npmIntegrity) {
    return { integrity: npmIntegrity, integrityKind: "ssri" };
  }
  if (record.clawpackSha256) {
    return { integrity: record.clawpackSha256, integrityKind: "sha256" };
  }
  return record.gitCommit
    ? { integrity: record.gitCommit, integrityKind: "git-commit" }
    : undefined;
}

export function resolveVerifiedAcceptedSurface(
  record: PluginInstallRecord,
): PluginAcceptedDeclaredSurface | undefined {
  const { acceptedSurface, acceptedSurfaceHash, acceptedSurfaceIntegrity } = record;
  return acceptedSurface !== undefined &&
    acceptedSurfaceHash !== undefined &&
    acceptedSurfaceHash === computeDeclaredSurfaceHash(acceptedSurface) &&
    acceptedSurfaceIntegrity === resolvePluginInstallRecordIntegrity(record)?.integrity
    ? acceptedSurface
    : undefined;
}

export function isConversationAccessAccepted(record: PluginInstallRecord): boolean {
  return (
    record.acceptedSurface?.contracts.includes(CONVERSATION_ACCESS_SURFACE_ENTRY) === true &&
    record.acceptedSurfaceHash === computeDeclaredSurfaceHash(record.acceptedSurface)
  );
}
