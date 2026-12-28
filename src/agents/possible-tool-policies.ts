import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveScopeToolsPolicy, type ScopeNode } from "../config/group-scope-tree.js";
import type { GroupToolPolicySender } from "../config/tools-by-sender.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseToolsBySenderTypedKey } from "../config/types.tools.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { pickSandboxToolPolicy } from "./sandbox-tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";

function* configNodes(value: unknown): Generator<Record<string, unknown>> {
  const node = asNullableRecord(value);
  if (node) {
    yield node;
    for (const child of Object.values(node)) {
      yield* configNodes(child);
    }
  }
}

/** The ids that sender rules name; an alias that is no longer known can only match one of these. */
export function listSenderRuleIds(
  cfg: OpenClawConfig | undefined,
  messageProvider: string | null | undefined,
): string[] {
  const channel = normalizeMessageChannel(messageProvider);
  const ids = new Set<string>();
  for (const { toolsBySender } of configNodes({
    tools: cfg?.tools,
    agents: cfg?.agents,
    channel: channel && cfg?.channels?.[channel],
  })) {
    for (const key of Object.keys(asNullableRecord(toolsBySender) ?? {})) {
      const rule = parseToolsBySenderTypedKey(key);
      if (rule?.type === "id") {
        ids.add(rule.value);
      } else if (rule?.type === "channel") {
        ids.add(rule.value.slice(rule.value.indexOf(":") + 1));
      }
    }
  }
  return [...ids];
}

/** What each chat rule of this channel account gives the sender, for a chat that isn't known. */
export function listChatToolPolicies(
  cfg: OpenClawConfig | undefined,
  requester: GroupToolPolicySender & { accountId?: string | null },
): SandboxToolPolicy[] {
  const channel = normalizeMessageChannel(requester.messageProvider);
  const channelConfig = asNullableRecord(channel && cfg?.channels?.[channel]);
  if (!channel || !channelConfig) {
    return [];
  }
  const { accounts, ...shared } = channelConfig;
  const account = resolveChannelAccountEntry(
    asNullableRecord(accounts) ?? undefined,
    normalizeAccountId(requester.accountId),
    channel,
  );
  const policies: SandboxToolPolicy[] = [];
  for (const node of configNodes({ shared, account })) {
    // SAFETY: Validated channel config gives chat rules this shape at every level.
    const chat = node as ScopeNode;
    // Not every channel matches `channel:` sender keys in its chats, so both readings count.
    for (const messageProvider of [channel, undefined]) {
      const policy = pickSandboxToolPolicy(
        resolveScopeToolsPolicy({
          tree: { scopes: { chat } },
          path: ["chat"],
          senderPolicyMode: requester.senderPolicyMode,
          messageProvider,
          senderId: requester.senderId,
          senderAliases: requester.senderAliases,
          senderName: requester.senderName,
          senderUsername: requester.senderUsername,
          senderE164: requester.senderE164,
        }),
      );
      if (policy) {
        policies.push(policy);
      }
    }
  }
  return policies;
}
