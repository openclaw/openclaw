import { BroadcastChannel } from "node:worker_threads";

const CHANNEL = "openclaw.sqlite-replaced-database-stop";

export function stopForReplacedSqliteDatabase(): void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(undefined);
  channel.close();
  process.kill(process.pid, "SIGTERM");
}

export function onReplacedSqliteDatabaseStop(listener: () => void): () => void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.unref();
  channel.onmessage = listener;
  return () => channel.close();
}
