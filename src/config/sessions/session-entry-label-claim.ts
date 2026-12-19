import type { InternalSessionEntry } from "./types.js";

/** Atomically claim a unique label while applying a guarded presentation patch. */
export async function claimSessionLabel(params: {
  agentId: string;
  storePath: string;
  sessionKey: string;
  label: string;
  assertCurrent: () => void;
  prepare: (entry: InternalSessionEntry) => Partial<InternalSessionEntry> | null;
}): Promise<boolean> {
  const { applySessionEntryCanonicalReplacements } =
    await import("./session-accessor.sqlite-replacement-projection.js");
  const { SessionLabelOwnerIndex } = await import("./session-entry-selection.js");
  params.assertCurrent();
  return await applySessionEntryCanonicalReplacements({
    agentId: params.agentId,
    storePath: params.storePath,
    sessionKeys: [params.sessionKey],
    includeLabelOwners: params.label,
    labelClaim: { sessionKey: params.sessionKey, label: params.label },
    requireWriteSuccess: true,
    assertCommitAllowed: () => params.assertCurrent(),
    update: (entries) => {
      params.assertCurrent();
      const current = entries.find(({ sessionKey }) => sessionKey === params.sessionKey)?.entry;
      const owners = new SessionLabelOwnerIndex(
        Object.fromEntries(entries.map(({ sessionKey, entry }) => [sessionKey, entry])),
      );
      if (!current || owners.isLabelInUse(params.label, [params.sessionKey])) {
        return { result: false };
      }
      const patch = params.prepare(current);
      if (!patch || patch.label !== params.label) {
        return { result: false };
      }
      return {
        result: true,
        replacements: [
          {
            sessionKey: params.sessionKey,
            previousSessionKeys: [],
            entry: {
              ...current,
              ...patch,
            },
          },
        ],
      };
    },
  });
}
