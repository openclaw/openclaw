import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { listNextcloudTalkAccountIds, resolveNextcloudTalkAccount } from "./accounts.js";
import { resolveNextcloudTalkRoomKind } from "./room-info.js";
import type { CoreConfig } from "./types.js";

export async function isExactNextcloudTalkRoomRoute(params: {
  cfg: CoreConfig;
  agentId: string;
  accountId?: string | null;
  roomId: string;
  beforeRequest?: () => void;
}): Promise<boolean> {
  const { cfg, agentId, accountId, roomId } = params;
  if (!accountId || !/^[a-z0-9]+$/.test(roomId)) {
    return false;
  }
  const account = resolveNextcloudTalkAccount({ cfg, accountId });
  if (!account.enabled || account.accountId !== normalizeAccountId(accountId)) {
    return false;
  }
  const resolveRoute = (id: string) =>
    resolveAgentRoute({
      cfg,
      channel: "nextcloud-talk",
      accountId: id,
      peer: { kind: "group", id: roomId },
    });
  const route = resolveRoute(account.accountId);
  if (route.agentId !== agentId || route.groupScope !== "per-group") {
    return false;
  }
  if (
    listNextcloudTalkAccountIds(cfg).some((id) => {
      if (id === account.accountId) {
        return false;
      }
      const other = resolveNextcloudTalkAccount({ cfg, accountId: id });
      return other.enabled && resolveRoute(other.accountId).sessionKey === route.sessionKey;
    })
  ) {
    return false;
  }
  try {
    return (
      (await resolveNextcloudTalkRoomKind({
        cfg,
        account,
        roomToken: roomId,
        verifyGroupRoom: true,
        beforeRequest: params.beforeRequest,
      })) === "group"
    );
  } catch {
    return false;
  }
}
