export type SessionMaintenancePreservationSnapshot = {
  providerKeys: string[];
  workIdentities: string[];
  lifecycleIdentities: string[];
  archivingDeferred?: true;
};

export type SessionMaintenancePreservationPlan = {
  archivedEntries: readonly { sessionKey: string; sessionId?: string }[];
  entryRemovals: readonly {
    sessionKey: string;
    expectedEntry?: { sessionId: string };
  }[];
  stateDeletePlans: readonly { sessionId: string }[];
};
