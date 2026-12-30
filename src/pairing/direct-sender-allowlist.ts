import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { parseAccessGroupAllowFromEntry } from "../channels/allow-from.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import { readChannelAllowFromStore } from "./pairing-store.read.js";
import type { PairingChannel } from "./pairing-store.types.js";

type ChannelSettings = {
  accounts?: Record<string, ChannelSettings | undefined>;
  directSenderAllowFrom?: unknown;
  dmPolicy?: string;
};

function listDirectSenders(accountId = DEFAULT_ACCOUNT_ID): string[] {
  const cfg = getRuntimeConfigSnapshot();
  const root: ChannelSettings | undefined = cfg?.channels?.qqbot;
  const account = accountId === DEFAULT_ACCOUNT_ID ? root : root?.accounts?.[accountId];
  if (account?.dmPolicy !== "pairing" || !Array.isArray(account.directSenderAllowFrom)) {
    return [];
  }
  const listed = account.directSenderAllowFrom.filter(
    (entry) => typeof entry === "string" || typeof entry === "number",
  );
  const entries = normalizeStringEntries(listed).flatMap((entry) => {
    const name = parseAccessGroupAllowFromEntry(entry);
    if (name === null) {
      return entry;
    }
    const group = cfg?.accessGroups?.[name];
    return group?.type === "message.senders"
      ? (group.members["*"] ?? []).concat(group.members.qqbot ?? [])
      : [];
  });
  return normalizeStringEntries(entries).filter((entry) => !/^(?:qqbot:)?\*$/iu.test(entry));
}

export async function readPairedAndListedDirectSenders(
  channel: PairingChannel,
  env?: NodeJS.ProcessEnv,
  accountId?: string,
): Promise<string[]> {
  const paired = await readChannelAllowFromStore(channel, env, accountId);
  return channel === "qqbot" ? [...paired, ...listDirectSenders(accountId)] : paired;
}
