import type { ChannelDirectoryAdapter } from "openclaw/plugin-sdk/channel-contract";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { inspectMattermostAccount, listMattermostAccountIds } from "./accounts.js";
import {
  createMattermostClient,
  fetchMattermostMe,
  type MattermostChannel,
  type MattermostClient,
  type MattermostUser,
} from "./client.js";
import { resolveMattermostTrustedChatKind } from "./monitor-auth.js";
import type { ChannelDirectoryEntry } from "./runtime-api.js";

type MattermostDirectoryParams = Parameters<NonNullable<ChannelDirectoryAdapter["listPeers"]>>[0];

function buildClients(params: MattermostDirectoryParams): MattermostClient[] {
  const requestedAccountId = params.accountId?.trim();
  const accountIds = requestedAccountId
    ? [requestedAccountId]
    : listMattermostAccountIds(params.cfg);
  const seen = new Set<string>();
  const clients: MattermostClient[] = [];
  for (const id of accountIds) {
    const account = inspectMattermostAccount({ cfg: params.cfg, accountId: id });
    if (!account.enabled || !account.botToken || !account.baseUrl) {
      continue;
    }
    const allowPrivateNetwork = account.config.network?.dangerouslyAllowPrivateNetwork === true;
    const client = createMattermostClient({
      baseUrl: account.baseUrl,
      botToken: account.botToken,
      allowPrivateNetwork,
    });
    const key = JSON.stringify([client.baseUrl, client.token, allowPrivateNetwork]);
    if (!seen.has(key)) {
      seen.add(key);
      clients.push(client);
    }
  }
  return clients;
}

export async function listMattermostDirectoryGroups(
  params: MattermostDirectoryParams,
): Promise<ChannelDirectoryEntry[]> {
  const clients = buildClients(params);
  if (!clients.length) {
    return [];
  }
  const q = normalizeLowercaseStringOrEmpty(params.query).normalize("NFC");
  const seenIds = new Set<string>();
  const entries: ChannelDirectoryEntry[] = [];

  for (const client of clients) {
    try {
      const me = await fetchMattermostMe(client);
      const channels = await client.request<MattermostChannel[]>(
        `/users/${me.id}/channels?per_page=200`,
      );
      for (const ch of channels) {
        if (ch.type !== "O" && ch.type !== "P") {
          continue;
        }
        if (seenIds.has(ch.id)) {
          continue;
        }
        if (q) {
          const name = normalizeLowercaseStringOrEmpty(ch.name).normalize("NFC");
          const display = normalizeLowercaseStringOrEmpty(ch.display_name).normalize("NFC");
          if (!name.includes(q) && !display.includes(q)) {
            continue;
          }
        }
        seenIds.add(ch.id);
        entries.push({
          kind:
            resolveMattermostTrustedChatKind({ channelType: ch.type }) === "group"
              ? ("group" as const)
              : ("channel" as const),
          id: `channel:${ch.id}`,
          name: ch.name ?? undefined,
          handle: ch.display_name ?? undefined,
        });
      }
    } catch (err) {
      console.debug?.(
        "[mattermost-directory] listGroups: skipping account:",
        (err as Error)?.message,
      );
      continue;
    }
  }
  return params.limit && params.limit > 0 ? entries.slice(0, params.limit) : entries;
}

export async function listMattermostDirectoryPeers(
  params: MattermostDirectoryParams,
): Promise<ChannelDirectoryEntry[]> {
  const client = buildClients(params)[0];
  if (!client) {
    return [];
  }
  try {
    const me = await fetchMattermostMe(client);
    const teams = await client.request<{ id: string }[]>("/users/me/teams");
    const team = teams[0];
    if (!team) {
      return [];
    }
    const teamId = team.id;
    const q = normalizeLowercaseStringOrEmpty(params.query);

    const limit = params.limit && params.limit > 0 ? params.limit : undefined;
    const entries: ChannelDirectoryEntry[] = [];
    const appendUsers = (users: readonly MattermostUser[]) => {
      for (const u of users) {
        if (u.id === me.id) {
          continue;
        }
        entries.push({
          kind: "user" as const,
          id: `user:${u.id}`,
          name: u.username ?? undefined,
          handle:
            [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.nickname || undefined,
        });
      }
    };
    if (q) {
      appendUsers(
        await client.request<MattermostUser[]>("/users/search", {
          method: "POST",
          body: JSON.stringify({ term: q, team_id: teamId }),
        }),
      );
    } else {
      const pageSize = 200;
      for (let page = 0; ; page += 1) {
        const pageMembers = await client.request<ReadonlyArray<{ user_id: string }>>(
          `/teams/${teamId}/members?page=${page}&per_page=${pageSize}`,
        );
        const pageUserIds: string[] = [];
        for (const member of pageMembers) {
          if (member.user_id !== me.id) {
            pageUserIds.push(member.user_id);
          }
        }
        for (let index = 0; index < pageUserIds.length; index += pageSize) {
          const userIdBatch = pageUserIds.slice(index, index + pageSize);
          appendUsers(
            await client.request<MattermostUser[]>("/users/ids", {
              method: "POST",
              body: JSON.stringify(userIdBatch),
            }),
          );
          if (limit !== undefined && entries.length >= limit) {
            break;
          }
        }
        if (pageMembers.length < pageSize || (limit !== undefined && entries.length >= limit)) {
          break;
        }
      }
    }

    return limit !== undefined ? entries.slice(0, limit) : entries;
  } catch (err) {
    console.debug?.("[mattermost-directory] listPeers failed:", (err as Error)?.message);
    return [];
  }
}
