export type GuestWorkerJob = {
  operationId: string;
  principalId: string;
  chatDigest: string;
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

export const guestTicketPageSize = 64;

export type GuestTicketCommand =
  | { kind: "head" }
  | { kind: "submit"; job: GuestWorkerJob; queueSeconds: number }
  | { kind: "grant"; operationId: string; limits: GuestWorkerLimits }
  | { kind: "cancel"; job: GuestWorkerJob }
  | { kind: "settle"; receipt: GuestWorkerReceipt };
