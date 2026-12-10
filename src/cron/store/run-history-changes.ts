import { BroadcastChannel } from "node:worker_threads";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { deferSqlitePostCommitPublication } from "../../infra/sqlite-post-commit.js";
import { readTrackedStateDatabaseIdentity } from "../../state/openclaw-state-db-handle.js";

const channelName = `openclaw.cron.history.${process.pid}`;

type CronRunHistoryChange = {
  databasePath?: string;
  reason?: "delivery-corrected";
};

export function publishCronRunHistoryChange(
  database: EngineConnection,
  reason?: CronRunHistoryChange["reason"],
): void {
  const publish = () => {
    const channel = new BroadcastChannel(channelName);
    try {
      const notify = channel.postMessage.bind(channel);
      const change: CronRunHistoryChange = {
        databasePath: readTrackedStateDatabaseIdentity(sqlPublicationAnchor(database))
          ?.canonicalPath,
        reason,
      };
      notify(change);
    } finally {
      channel.close();
    }
  };
  if (!deferSqlitePostCommitPublication(database, publish)) {
    publish();
  }
}

export function subscribeCronRunHistoryChanges(
  listener: (databasePath: string, reason?: CronRunHistoryChange["reason"]) => void,
): () => void {
  const channel = new BroadcastChannel(channelName);
  channel.unref();
  channel.addEventListener("message", (event) => {
    const change: CronRunHistoryChange = event.data;
    if (typeof change.databasePath === "string") {
      listener(change.databasePath, change.reason);
    }
  });
  return () => channel.close();
}
