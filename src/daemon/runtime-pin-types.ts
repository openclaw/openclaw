export class RuntimePinSelectionChangedError extends Error {
  constructor(service: "Gateway" | "Node", message?: string) {
    super(
      message ??
        `${service} service or runtime pin changed before installation. The newer selection was preserved; inspect it before retrying.`,
    );
    this.name = "RuntimePinSelectionChangedError";
  }
}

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
