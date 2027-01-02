type DaemonRuntimePin = { runtime: "node" | "bun" | "standalone"; path: string };

export type DaemonRuntimePinSnapshot = {
  revision: string;
  stored: boolean;
  definition?: string;
  pin?: DaemonRuntimePin;
};

export type DaemonRuntimePinUpdate = {
  expected: DaemonRuntimePinSnapshot;
  pin?: DaemonRuntimePin;
  requireDefinitionMatch?: true;
  requireRunning?: true;
};
