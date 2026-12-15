import type { ManagedUpdateLeaseDatabaseIdentity } from "./update-managed-service-handoff-identity.js";
import type {
  HandoffProcessIdentity,
  ManagedHandoffLeasePayload,
} from "./update-managed-service-handoff-schema.js";

export type BorrowedLegacyHandoffParent = Readonly<{
  version: 1;
  key: string;
  owner: string;
  payload: string;
  updatedAt: number;
  helper: HandoffProcessIdentity;
  executor: HandoffProcessIdentity;
  action: { kind: "update" };
}>;

export type ManagedHandoffLease = ManagedHandoffLeasePayload & {
  key: string;
  owner: string;
  payload: string;
  updatedAt: number;
};

export type ManagedHandoffParent = ManagedHandoffLease | BorrowedLegacyHandoffParent;

export type LeaseAcquisition =
  | { kind: "busy"; owner: string }
  | {
      kind: "acquired";
      lease: ManagedHandoffLease;
      originalDatabaseIdentity?: ManagedUpdateLeaseDatabaseIdentity;
    };

export type ManagedHandoffLeaseStoreOptions = {
  databasePath: string;
  serviceManagerEnv: NodeJS.ProcessEnv;
  existingIdentity?: ManagedUpdateLeaseDatabaseIdentity;
  originalUpdateKey?: string;
  onProcessIdentityWarning?: (pid: number, message: string) => void;
};

export type ManagedHandoffRepair = {
  cancelledCustody?: Omit<ManagedHandoffRetainedCustody, "reason">;
  assertCurrent: () => void;
  bindRun(runId: string): void;
  complete(runId: string): void;
  [Symbol.dispose](): void;
};

export type ManagedHandoffRetainedCustody = {
  key: string;
  owner: string;
  leaseVersion: number;
  lastActivityAt: string;
  reason: string;
};

export type ManagedHandoffLeaseTransition = (
  lease: ManagedHandoffLease,
  action: ManagedHandoffLease["action"],
  executor?: ManagedHandoffLease["executor"],
  recovery?: (next: ManagedHandoffLease) => string,
) => ManagedHandoffLease | null;
