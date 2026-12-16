import type { EngineConnection } from "../infra/sql-connection.js";
import type {
  OpenClawStateLeaseAcquisition,
  OpenClawStateLeaseIdentity,
} from "./openclaw-state-lease.types.js";

export type OpenClawStateLeaseContext = {
  signal: AbortSignal;
  assertCurrent(this: void): void;
  renew?(this: void): void;
  assertOwned(this: void): void;
  assertOwnedAsync?(this: void): Promise<void>;
  assertOwnedInTransaction(database: EngineConnection): void;
  holdWriteFence?(
    this: void,
    database: EngineConnection,
  ): { renew(): string | undefined } | undefined;
};

export type OpenClawStateAsyncLeaseContext = {
  signal: AbortSignal;
  assertCurrent(this: void): void;
  assertOwned(): Promise<void>;
  renew(): Promise<void>;
};

export type OpenClawStateWorkerLeaseContext =
  | OpenClawStateLeaseContext
  | OpenClawStateAsyncLeaseContext;

export type OpenClawStateLeasePreparedCommand = "plugins.metadata.index.refresh";

export type OpenClawStateLeaseLifecycleOperations = {
  "stateLease.acquire": {
    input: {
      identity: OpenClawStateLeaseIdentity;
      leaseMs: number;
      operationLabel: string;
      prepareCommand?: OpenClawStateLeasePreparedCommand;
      observeExpiry?: true;
      schemaPolicy?: "existing";
      processBound?: boolean;
    };
    output: OpenClawStateLeaseAcquisition;
  };
  "stateLease.verify": {
    input: { identity: OpenClawStateLeaseIdentity };
    output: number;
  };
  "stateLease.renew": {
    input: {
      identity: OpenClawStateLeaseIdentity;
      leaseMs: number;
      operationLabel: string;
    };
    output: number;
  };
  "stateLease.release": {
    input: {
      identity: OpenClawStateLeaseIdentity;
      operationLabel: string;
      databaseIdentity: string;
    };
    output: void;
  };
};
