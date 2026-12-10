import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { WorkboardPublicationApprovalStore } from "./persistence-types.js";
import type { WorkboardSqlConnection } from "./sqlite-store-schema.js";

type ApprovalTable = {
  grant_hash: string;
  card_id: string;
  claim_json: string;
  claim_expires_at: number;
  channel: string;
  asset_sha256: string;
  revision: string;
  expires_at: number;
};

export class WorkboardSqlitePublicationApprovalStore {
  constructor(private readonly db: WorkboardSqlConnection) {}

  issue(approval: Parameters<WorkboardPublicationApprovalStore["issue"]>[0]): void {
    executeSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<{ workboard_publication_approvals: ApprovalTable }>(this.db)
        .insertInto("workboard_publication_approvals")
        .values({
          grant_hash: approval.grantHash,
          card_id: approval.cardId,
          claim_json: approval.claimJson,
          claim_expires_at: approval.claimExpiresAt,
          channel: approval.channel,
          asset_sha256: approval.assetSha256,
          revision: approval.revision,
          expires_at: approval.expiresAt,
        }),
    );
  }

  consume(
    grantHash: string,
    bindings: Parameters<WorkboardPublicationApprovalStore["consume"]>[1],
    now: number,
  ): boolean {
    const result = executeSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<{
        workboard_publication_approvals: ApprovalTable;
        workboard_cards: { id: string; claim_json: string | null };
      }>(this.db)
        .deleteFrom("workboard_publication_approvals")
        .where("grant_hash", "=", grantHash)
        .where("card_id", "=", bindings.cardId)
        .where("channel", "=", bindings.channel)
        .where("asset_sha256", "=", bindings.assetSha256)
        .where("revision", "=", bindings.revision)
        .where("expires_at", ">", now)
        .where("claim_expires_at", ">", now)
        .where(({ exists, selectFrom }) =>
          exists(
            selectFrom("workboard_cards")
              .select("id")
              .whereRef("workboard_cards.id", "=", "workboard_publication_approvals.card_id")
              .whereRef(
                "workboard_cards.claim_json",
                "=",
                "workboard_publication_approvals.claim_json",
              ),
          ),
        ),
    );
    return (result.numAffectedRows ?? 0n) === 1n;
  }
}
