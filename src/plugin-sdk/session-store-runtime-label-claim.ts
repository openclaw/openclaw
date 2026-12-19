import { preserveGenerationPrivateFields } from "../config/sessions/session-entry-public-patch.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  projectPluginSessionEntry,
  projectPluginSessionEntryPatch,
} from "./session-store-runtime-internal.js";

/** Atomically claim a unique label while applying a guarded presentation patch. */
export async function prepareSessionEntryLabelClaim(params: {
  agentId: string;
  storePath: string;
  sessionKey: string;
  label: string;
  authority: { kind: "host"; assertCurrent(): void };
  prepare: (entry: SessionEntry) => Partial<SessionEntry> | null;
}): Promise<boolean> {
  const { claimSessionLabel } = await import("../config/sessions/session-entry-label-claim.js");
  return await claimSessionLabel({
    agentId: params.agentId,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    label: params.label,
    assertCurrent: () => params.authority.assertCurrent(),
    prepare: (current) => {
      const patch = params.prepare(projectPluginSessionEntry(current));
      if (!patch || patch.label !== params.label) {
        return null;
      }
      return preserveGenerationPrivateFields(current, projectPluginSessionEntryPatch(patch));
    },
  });
}
