import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [catalog, platform, output] = process.argv.slice(2);
const { entries } = JSON.parse(readFileSync(catalog, "utf8"));
const keys = new Set();
switch (platform) {
  case "iphoneos":
  case "iphonesimulator":
    for (const { surface, key } of entries) {
      if (surface === "ios" || surface === "apple-shared") {
        keys.add(key);
      }
    }
    for (const method of [
      "fs.listDir",
      "progressCard.get",
      "progressCard.put",
      "progressCard.refresh",
      "session.members.add",
      "session.members.setAccess",
      "sessions.abort",
      "sessions.goal.clear",
      "sessions.goal.update",
      "sessions.groups.update",
      "users.prefs.get",
      "users.prefs.set",
      "worktrees.branches",
    ]) {
      keys.add(`chat.rpc.${method}`);
    }
    break;
  case "watchos":
  case "watchsimulator": {
    const watchSharedKeys = new Set([
      "gateway.challenge",
      "gateway.connect",
      "gateway.pathProbe",
      "gateway.ping",
      "gateway.request",
      "gateway.tickWatchdog",
      "ios.watch.activation",
      "storage.clientCredentialBusy",
      "storage.nativeStateBusy",
      "talk.systemSpeech",
    ]);
    for (const { surface, key } of entries) {
      if (
        surface === "watchos" ||
        ((surface === "ios" || surface === "apple-shared") && watchSharedKeys.has(key))
      ) {
        keys.add(key);
      }
    }
    break;
  }
  default:
    throw new Error(`Unsupported timeout settings platform: ${platform}`);
}
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify([...keys].sort()) + "\n");
