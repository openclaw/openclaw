import { base64url } from "../protocol/encoding.js";
import { generateIdentity } from "../protocol/identity.js";
import type { ReefReviewRecord } from "./state-format.js";

export class ReefReviewCapacityError extends Error {
  constructor() {
    super("Reef’s review list is full.");
    this.name = "ReefReviewCapacityError";
  }
}

export function reefReviewDecision(
  current: ReefReviewRecord | undefined,
): "none" | "pending" | { approved: boolean; sendFailure?: ReefReviewRecord["sendFailure"] } {
  return !current
    ? "none"
    : current.approved === undefined
      ? "pending"
      : {
          approved: current.approved,
          ...(current.sendFailure ? { sendFailure: current.sendFailure } : {}),
        };
}

export function assertReefIdentityMigrationComplete(durable: unknown, identity: unknown): void {
  if (durable || identity) {
    const kind = durable ? "durable state" : "identity";
    const files = durable ? "state" : "identity";
    throw new Error(
      `Reef ${kind} migration is incomplete; repair the legacy ${files} files and rerun openclaw doctor --fix`,
    );
  }
}

export function generateReefKeys() {
  const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { ...generateIdentity(), auditKey: random(), replayKey: random(), keyEpoch: 1 };
}
