import type { ChannelDirectoryAdapter } from "openclaw/plugin-sdk/channel-contract";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { inspectMattermostAccount, listMattermostAccountIds } from "./accounts.js";
import {
  createMattermostClient,
  fetchMattermostMe,
  parseMattermostApiStatus,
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
      cfg: params.cfg,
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
        const id = `channel:${ch.id}`;
        if (q && q !== ch.id && q !== id) {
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
          id,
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
    if (!teams.length) {
      return [];
    }
    const q = normalizeLowercaseStringOrEmpty(params.query);

    const teamReq = <T>(...a: Parameters<MattermostClient["request"]>) =>
      client.request<T[]>(...a).catch((e: unknown): T[] | Promise<T[]> => {
        const ok = [403, 404].includes(parseMattermostApiStatus(e) ?? 0);
        return ok ? [] : Promise.reject(e instanceof Error ? e : new Error(String(e)));
      });
    const search = (teamId: string) =>
      teamReq<MattermostUser>("/users/search", {
        method: "POST",
        body: JSON.stringify({ term: q, team_id: teamId }),
      });
    const pageSize = 200;
    const ids = new Set<string>();
    const users: MattermostUser[] = [];
    for (const { id: teamId } of teams) {
      if (q) {
        users.push(...(await search(teamId)).filter((u) => !ids.has(u.id) && ids.add(u.id)));
        continue;
      }
      for (let page = 0; ; page += 1) {
        const pageMembers = await teamReq<{ user_id: string }>(
          `/teams/${teamId}/members?page=${page}&per_page=${pageSize}`,
        );
        for (const member of pageMembers) {
          if (member.user_id !== me.id) {
            ids.add(member.user_id);
          }
        }
        if (pageMembers.length < pageSize) {
          break;
        }
      }
    }
    if (!q) {
      const userIds = [...ids];
      if (!userIds.length) {
        return [];
      }
      for (let index = 0; index < userIds.length; index += pageSize) {
        const userIdBatch = userIds.slice(index, index + pageSize);
        users.push(
          ...(await client.request<MattermostUser[]>("/users/ids", {
            method: "POST",
            body: JSON.stringify(userIdBatch),
          })),
        );
      }
    }

    const entries = users
      .filter((u) => u.id !== me.id)
      .map((u) => ({
        kind: "user" as const,
        id: `user:${u.id}`,
        name: u.username ?? undefined,
        handle:
          [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.nickname || undefined,
      }));
    return params.limit && params.limit > 0 ? entries.slice(0, params.limit) : entries;
  } catch (err) {
    console.debug?.("[mattermost-directory] listPeers failed:", (err as Error)?.message);
    return [];
  }
}
