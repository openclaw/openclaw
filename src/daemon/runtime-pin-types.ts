/** Dependency-free runtime intent contracts shared by planners and native service writers. */
type DaemonRuntimePin = { runtime: "node" | "bun" | "standalone"; path: string };

export type DaemonRuntimePinSnapshot = {
  revision: string;
  stored: boolean;
  definition?: string;
  recoveredDefinition?: string;
  pin?: DaemonRuntimePin;
};

export type DaemonRuntimePinUpdate = {
  expected: DaemonRuntimePinSnapshot;
  pin?: DaemonRuntimePin;
  /** A guarded caller also binds unpinned service definitions. */
  requireDefinitionMatch?: true;
  /** An explicit runtime switch may replace an existing service only while it is running. */
  requireRunning?: true;
};
