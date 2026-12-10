import type { EngineConnection } from "../infra/sql-connection.js";
import type {
  OpenClawStateLeaseAcquisition,
  OpenClawStateLeaseIdentity,
} from "./openclaw-state-lease.types.js";

export type OpenClawStateLeaseContext = {
  signal: AbortSignal;
  /** Check cancellation and, for native process-bound runtime scopes, confirmed expiry. */
  assertCurrent(this: void): void;
  /** Renew before a blocking phase, carrying this caller's authority into timer renewal.
   * Renew again after a temporary authority scope ends to restore the caller's context. */
  renew?(this: void): void;
  /** Verify that this exact owner holds a non-expired lease at this instant. */
  assertOwned(this: void): void;
  /** Worker-heartbeat leases can verify durable ownership without blocking the caller. */
  assertOwnedAsync?(this: void): Promise<void>;
  /** Verify ownership using the caller's active write transaction. */
  assertOwnedInTransaction(database: EngineConnection): void;
  /** SQLite maintenance retains authority until its managed write transaction settles. */
  holdWriteFence?(
    this: void,
    database: EngineConnection,
  ): { renew(): string | undefined } | undefined;
};

/** Ordinary runtime leases whose durable checks and renewal are awaited. */
export type OpenClawStateAsyncLeaseContext = {
  signal: AbortSignal;
  /** Final live-owner guard after awaiting durable ownership at an effect boundary. */
  assertCurrent(this: void): void;
  assertOwned(): Promise<void>;
  renew(): Promise<void>;
};

export type OpenClawStateWorkerLeaseContext =
  | OpenClawStateLeaseContext
  | OpenClawStateAsyncLeaseContext;

/** Worker code a lease holder needs to settle work across package replacement. */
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
