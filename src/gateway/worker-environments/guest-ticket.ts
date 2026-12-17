export type GuestWorkerJob = {
  operationId: string;
  principalId: string;
  sessionId: string;
  sessionRevision: string;
  intentDigest: string;
};

export type GuestWorkerReceipt = {
  operationId: string;
  receiptId: string;
  outcome: "never-created" | "destroyed";
  chargedSeconds: number;
};

export type GuestWorkerTicket = GuestWorkerJob & {
  expiresAtMs: number;
  grantedAtMs: number | null;
  heldSeconds: number;
  stopRequested: boolean;
  outcome: GuestWorkerReceipt["outcome"] | "cancelled" | "expired" | "denied" | null;
  chargedSeconds: number;
};

export type GuestWorkerLimits = {
  slots: number;
  queueSeconds: number;
  leaseSeconds: number;
  dailySeconds: number;
};

export type GuestTicketCommand =
  | { kind: "submit"; job: GuestWorkerJob; queueSeconds: number }
  | { kind: "sweep" }
  | { kind: "grant"; operationId: string; limits: GuestWorkerLimits }
  | { kind: "cancel"; job: GuestWorkerJob }
  | { kind: "settle"; receipt: GuestWorkerReceipt };
