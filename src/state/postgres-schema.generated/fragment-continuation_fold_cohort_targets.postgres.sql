-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "continuation_fold_cohort_targets" (
  "cohort_id" text COLLATE "C" NOT NULL,
  "target_lifecycle_revision" text COLLATE "C",
  "target_agent_id" text COLLATE "C",
  "amount_unknown" bigint NOT NULL DEFAULT 0,
  PRIMARY KEY ("cohort_id"),
  CHECK (("amount_unknown" IN (0, 1)))
);

ALTER TABLE "continuation_fold_cohort_targets" ADD FOREIGN KEY ("cohort_id") REFERENCES "continuation_fold_cohorts" ("cohort_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
