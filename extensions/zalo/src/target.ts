import { stripChannelTargetPrefix, stripTargetKindPrefix } from "openclaw/plugin-sdk/channel-core";

type ZaloChatKind = "direct" | "group";

type ZaloTarget = {
  kind: ZaloChatKind;
  chatId: string;
  /** True when the target named its kind (`group:`, `user:` or `dm:`) instead of a bare id. */
  explicitKind: boolean;
};

// Zalo chat ids do not encode the chat kind: `group:` is the only thing that tells a
// group address from a direct one. Every Zalo address is built and read here.
// `explicitKind` keeps a named direct kind (`user:`) so the recipient stays exact.
export function formatZaloTarget(kind: ZaloChatKind, chatId: string, explicitKind = false): string {
  if (kind === "group") {
    return `zalo:group:${chatId}`;
  }
  return explicitKind ? `zalo:user:${chatId}` : `zalo:${chatId}`;
}

export function parseZaloTarget(raw: string): ZaloTarget | undefined {
  const target = stripChannelTargetPrefix(raw, "zalo", "zl");
  const chatId = stripTargetKindPrefix(target);
  if (!chatId) {
    return undefined;
  }
  const kindPrefix = /^(group|user|dm):/i.exec(target)?.[1]?.toLowerCase();
  return {
    kind: kindPrefix === "group" ? "group" : "direct",
    chatId,
    explicitKind: kindPrefix !== undefined,
  };
}
