-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "plugin_notification_dismissals" (
  "plugin_id" text COLLATE "C" NOT NULL,
  "entry_key" text COLLATE "C" NOT NULL,
  "profile_id" text COLLATE "C" NOT NULL,
  "dismissed_alert_at_ms" bigint NOT NULL,
  PRIMARY KEY ("plugin_id", "entry_key", "profile_id")
);

CREATE TABLE "plugin_notification_mutes" (
  "profile_id" text COLLATE "C" NOT NULL,
  "plugin_id" text COLLATE "C" NOT NULL,
  "muted_at_ms" bigint NOT NULL,
  PRIMARY KEY ("profile_id", "plugin_id")
);

CREATE TABLE "plugin_notifications" (
  "plugin_id" text COLLATE "C" NOT NULL,
  "entry_key" text COLLATE "C" NOT NULL,
  "kind" text COLLATE "C" NOT NULL,
  "audience_json" text COLLATE "C" NOT NULL,
  "title" text COLLATE "C" NOT NULL,
  "body" text COLLATE "C",
  "page_json" text COLLATE "C" NOT NULL,
  "alerted_at_ms" bigint NOT NULL,
  "updated_at_ms" bigint NOT NULL,
  "expires_at_ms" bigint,
  PRIMARY KEY ("plugin_id", "entry_key")
);

ALTER TABLE "plugin_notification_dismissals" ADD FOREIGN KEY ("plugin_id", "entry_key") REFERENCES "plugin_notifications" ("plugin_id", "entry_key") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
