import type { WebClient } from "@slack/web-api";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseSlackChannelMention } from "./channel-policy-state.js";
import { createSlackLookupClient } from "./client.js";
import { collectSlackCursorPages, fetchSlackChannelListPage } from "./cursor-pages.js";
import { resolveWorkspaceQualifiedSlackTarget } from "./target-parsing.js";

export type SlackChannelLookup = {
  id: string;
  name: string;
  archived: boolean;
  isPrivate: boolean;
};

export type SlackChannelResolution = {
  input: string;
  resolved: boolean;
  id?: string;
  name?: string;
  archived?: boolean;
};

async function listSlackChannels(client: WebClient): Promise<SlackChannelLookup[]> {
  return collectSlackCursorPages({
    fetchPage: (cursor) => fetchSlackChannelListPage(client, cursor),
    collectPageItems: (res) =>
      (res.channels ?? [])
        .map((channel) => {
          const id = channel.id?.trim();
          const name = channel.name?.trim();
          if (!id || !name) {
            return null;
          }
          return {
            id,
            name,
            archived: Boolean(channel.is_archived),
            isPrivate: Boolean(channel.is_private),
          } satisfies SlackChannelLookup;
        })
        .filter((channel) => channel !== null),
  });
}

function resolveByName(
  name: string,
  channels: readonly SlackChannelLookup[],
): SlackChannelLookup | undefined {
  const matches = channels.filter(
    (channel) => normalizeLowercaseStringOrEmpty(channel.name) === name,
  );
  return matches.find((channel) => !channel.archived) ?? matches[0];
}

export async function resolveSlackChannelAllowlist(params: {
  token: string;
  entries: string[];
  client?: WebClient;
}): Promise<SlackChannelResolution[]> {
  const entries = params.entries.map((input) => ({
    input,
    workspace: resolveWorkspaceQualifiedSlackTarget(input, "channel"),
    parsed: parseSlackChannelMention(input),
  }));
  if (entries.every(({ workspace, parsed }) => workspace || parsed.id)) {
    return entries.map(
      ({ input, workspace, parsed }) =>
        workspace ?? { input, resolved: true, id: parsed.id, name: parsed.name },
    );
  }
  const client = params.client ?? createSlackLookupClient(params.token);
  const channels = await listSlackChannels(client);
  return entries.map(({ input, workspace, parsed }) => {
    if (workspace) {
      return workspace;
    }
    const match = parsed.id
      ? channels.find((channel) => channel.id === parsed.id)
      : parsed.name
        ? resolveByName(parsed.name, channels)
        : undefined;
    return parsed.id || match
      ? {
          input,
          resolved: true,
          id: parsed.id ?? match?.id,
          name: match?.name ?? parsed.name,
          archived: match?.archived,
        }
      : { input, resolved: false };
  });
}
