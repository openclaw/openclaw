export type ChannelLegacyStateMigrationPlan =
  | {
      kind: "copy" | "move";
      label: string;
      sourcePath: string;
      targetPath: string;
    }
  | {
      kind: "plugin-state-import";
      label: string;
      sourcePath: string;
      targetPath: string;
      pluginId: string;
      namespace: string;
      maxEntries: number;
      defaultTtlMs?: number;
      scopeKey: string;
      stateDir?: string;
      cleanupSource?: "rename" | "remove";
      cleanupWhenEmpty?: boolean;
      cleanupWarningDisposition?: "recoverable";
      removeSource?: () => void | Promise<void>;
      preview?: string;
      shouldReplaceExistingEntry?: (params: {
        key: string;
        existingValue: unknown;
        incomingValue: unknown;
      }) => boolean | Promise<boolean>;
      readEntries: () =>
        | Array<{ key: string; value: unknown; ttlMs?: number; timestamp?: number }>
        | Promise<Array<{ key: string; value: unknown; ttlMs?: number; timestamp?: number }>>;
    };
