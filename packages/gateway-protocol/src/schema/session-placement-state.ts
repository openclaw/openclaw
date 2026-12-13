export const SESSION_PLACEMENT_STATES = [
  "local",
  "requested",
  "provisioning",
  "syncing",
  "starting",
  "active",
  "draining",
  "reconciling",
  "reclaimed",
  "failed",
] as const;

export type SessionPlacementState = (typeof SESSION_PLACEMENT_STATES)[number];

export function isCloudWorkerPlacementState(
  state: SessionPlacementState | undefined,
): state is Exclude<SessionPlacementState, "local" | "reclaimed"> {
  return state !== undefined && state !== "local" && state !== "reclaimed";
}
