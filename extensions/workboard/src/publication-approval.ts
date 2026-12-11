import { createHash, randomBytes } from "node:crypto";
import type { WorkboardPublicationApprovalStore } from "./persistence-types.js";

type Claim = { token?: string; ownerId?: string; expiresAt?: number };
type Bindings = { cardId: string; channel: string; assetSha256: string; revision: string };

function normalizeBindings(bindings: Bindings): Bindings {
  return {
    ...bindings,
    channel: bindings.channel.trim(),
    assetSha256: bindings.assetSha256.toLowerCase(),
    revision: bindings.revision.trim(),
  };
}

/** Shared-store one-use approvals; only a SHA-256 bearer digest is persisted. */
export class WorkboardPublicationApprovals {
  constructor(private readonly store: WorkboardPublicationApprovalStore) {}

  async issue(bindings: Bindings, claim: Claim, ttlSeconds: number) {
    if (!claim.token || !claim.ownerId || !claim.expiresAt || claim.expiresAt <= Date.now()) {
      throw new Error("card must have a current claim.");
    }
    const now = Date.now();
    const grant = randomBytes(32).toString("base64url");
    const canonical = normalizeBindings(bindings);
    const expiresAt = now + ttlSeconds * 1000;
    const grantHash = createHash("sha256").update(grant).digest("hex");
    await this.store.issue({
      grantHash,
      cardId: canonical.cardId,
      claimJson: JSON.stringify(claim),
      claimExpiresAt: claim.expiresAt,
      channel: canonical.channel,
      assetSha256: canonical.assetSha256,
      revision: canonical.revision,
      expiresAt,
    });
    return { grant, ...canonical, expiresAt };
  }

  async consume(grant: string, bindings: Bindings) {
    const canonical = normalizeBindings(bindings);
    const grantHash = createHash("sha256").update(grant).digest("hex");
    const consumed = await this.store.consume(grantHash, canonical, Date.now());
    if (!consumed) {
      throw new Error("publication grant is unknown, expired, unbound, or already consumed.");
    }
    return canonical;
  }
}
