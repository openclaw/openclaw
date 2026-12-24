-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "web_push_subscription_openclaw_id_grants" (
  "subscription_id" text COLLATE "C" NOT NULL,
  "principal_json" text COLLATE "C" NOT NULL,
  PRIMARY KEY ("subscription_id")
);

ALTER TABLE "web_push_subscription_openclaw_id_grants" ADD FOREIGN KEY ("subscription_id") REFERENCES "web_push_subscriptions" ("subscription_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
