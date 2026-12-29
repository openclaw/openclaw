import type { SessionMetadataOperations } from "./session-manager-write-contract.js";

export type SessionActorMemoryMetadataCommand = {
  [Key in keyof SessionMetadataOperations]: {
    type: Key;
    input: SessionMetadataOperations[Key]["input"];
  };
}[keyof SessionMetadataOperations];
