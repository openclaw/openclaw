import type { PluginStateOperationHandler } from "openclaw/plugin-sdk/plugin-state-runtime";

export type SnapshotOperations = {
  publish: {
    input: {
      key: string;
      metadata: {
        chunkCount: number;
        byteLength: number;
        requesterCallId: string;
        settled: boolean;
        persistedAt: number;
        sequence: number;
      };
      chunks: { key: string; value: { index: number; dataBase64: string } }[];
    };
    output: void;
  };
  withdraw: { input: { key: string; chunkKeys: string[] }; output: void };
};

export const applySnapshot: PluginStateOperationHandler<SnapshotOperations> = (command, tx) => {
  if (command.type === "withdraw") {
    tx.delete(0, command.input.key);
    for (const key of command.input.chunkKeys) {
      tx.delete(1, key);
    }
    return;
  }
  const { key, metadata, chunks } = command.input;
  for (const chunk of chunks) {
    tx.set(1, chunk.key, chunk.value);
  }
  tx.set(0, key, metadata);
};
