import type { StoredClaw } from "./claw-store.js";
import { pendingUnlinkHosts } from "./unlink-operations.js";

export function linkSummaryOf(record: StoredClaw | undefined) {
  const state = record?.authority;
  if (record?.client_trust?.publicBinding) {
    return {
      linked: true as const,
      ...pendingUnlinkHosts(record),
      clawId: record.claw_id,
      hostname: record.hostname ?? undefined,
      rootPub: undefined,
    };
  }
  if (!record || !state) {
    return { linked: false as const, ...pendingUnlinkHosts(record) };
  }
  return {
    linked: true as const,
    ...pendingUnlinkHosts(record),
    clawId: record.claw_id,
    hostname: record.hostname ?? undefined,
    rootPub: state.anchor.root_pub,
  };
}
