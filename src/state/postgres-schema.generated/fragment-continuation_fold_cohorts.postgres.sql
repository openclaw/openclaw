-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "continuation_fold_cohorts" (
  "cohort_id" text COLLATE "C" NOT NULL,
  "owner_session_key" text COLLATE "C" NOT NULL,
  "amount" bigint NOT NULL,
  "origin" text COLLATE "C" NOT NULL,
  "state" text COLLATE "C" NOT NULL,
  "payer" text COLLATE "C",
  "target_session_id" text COLLATE "C",
  "target_chain_id" text COLLATE "C",
  "target_lifecycle_revision" text COLLATE "C",
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("cohort_id"),
  CHECK ((char_length("cohort_id") > 0)),
  CHECK ((char_length("owner_session_key") > 0)),
  CHECK (("amount" > 0)),
  CHECK (("origin" IN ('event', 'unidentified'))),
  CHECK (("state" IN ('unpaid', 'paying', 'held', 'paid'))),
  CHECK (((("state" = 'unpaid')) = ("payer" IS NULL)))
);
