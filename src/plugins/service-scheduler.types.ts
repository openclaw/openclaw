export type PluginServiceSchedulerV1 = {
  readonly version: 1;
  readonly signal: AbortSignal;
  now: () => number;
  schedule: (
    params: {
      id: string;
      everyMs?: number;
      mode?: "replace" | "earliest";
      run: () => void | Promise<unknown>;
    } & ({ atMs: number } | { delayMs: number }),
  ) => {
    cancel: () => void;
    stop: () => Promise<void>;
  };
  scope: () => PluginServiceSchedulerV1;
  beginClose: () => void;
  stop: () => Promise<void>;
};
