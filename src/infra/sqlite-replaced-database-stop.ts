import { BroadcastChannel } from "node:worker_threads";

const CHANNEL = "openclaw.sqlite-replaced-database-stop";

export function stopForReplacedSqliteDatabase(): void {
  const channel = new BroadcastChannel(CHANNEL);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  channel.postMessage(undefined);
  channel.close();
  process.kill(process.pid, "SIGTERM");
}

export function onReplacedSqliteDatabaseStop(listener: () => void): () => void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.addEventListener("message", listener);
  channel.unref();
  return () => channel.close();
}
