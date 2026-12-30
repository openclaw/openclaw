import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { parseAccessGroupAllowFromEntry } from "../channels/allow-from.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/session-key.js";
import { readChannelAllowFromStore } from "./pairing-store.read.js";
import type { PairingChannel } from "./pairing-store.types.js";

type ChannelSettings = {
  accounts?: Record<string, ChannelSettings | undefined>;
  directSenderAllowFrom?: unknown;
  dmPolicy?: string;
};

function listDirectSenders(accountId: string): string[] {
  const cfg = getRuntimeConfigSnapshot();
  const root: ChannelSettings | undefined = cfg?.channels?.qqbot;
  const matches =
    accountId === DEFAULT_ACCOUNT_ID
      ? [root]
      : Object.entries(root?.accounts ?? {}).flatMap(([id, entry]) =>
          normalizeAccountId(id) === accountId ? [entry] : [],
        );
  const account = matches.length === 1 ? matches[0] : undefined;
  if (account?.dmPolicy !== "pairing" || !Array.isArray(account.directSenderAllowFrom)) {
    return [];
  }
  const entries = normalizeStringEntries(account.directSenderAllowFrom).flatMap((entry) => {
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
  return channel === "qqbot"
    ? [...paired, ...listDirectSenders(normalizeAccountId(accountId))]
    : paired;
}
