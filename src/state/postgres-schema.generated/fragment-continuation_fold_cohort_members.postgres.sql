-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "continuation_fold_cohort_members" (
  "record_id" text COLLATE "C" NOT NULL,
  "cohort_id" text COLLATE "C" NOT NULL,
  "record_revision" bigint NOT NULL,
  PRIMARY KEY ("record_id", "cohort_id"),
  CHECK (("record_revision" >= 0))
);

CREATE INDEX "idx_continuation_fold_cohort_members_cohort" ON "continuation_fold_cohort_members" (("cohort_id") ASC, ("record_id") ASC);

ALTER TABLE "continuation_fold_cohort_members" ADD FOREIGN KEY ("cohort_id") REFERENCES "continuation_fold_cohorts" ("cohort_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;

ALTER TABLE "continuation_fold_cohort_members" ADD FOREIGN KEY ("record_id") REFERENCES "continuation_records" ("record_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
