import type { ClickClackClient } from "./http-client.js";
import type { ClickClackWorkspace } from "./types.js";

function ambiguousSelectorError(
  kind: "workspace" | "channel",
  selector: string,
  matches: readonly { id: string }[],
): Error {
  return new Error(
    `Ambiguous ClickClack ${kind} "${selector}" (${matches.map((match) => match.id).join(", ")}): ` +
      "provide a unique name or an explicit id",
  );
}

export function findClickClackWorkspace(
  workspaces: readonly ClickClackWorkspace[],
  selector: string,
): ClickClackWorkspace | undefined {
  // Explicit ids match by id only: a workspace named "wsp_team" must not turn an
  // id selector into an ambiguous one for callers that skip resolveWorkspaceId.
  const matches = workspaces.filter((candidate) =>
    selector.startsWith("wsp_")
      ? candidate.id === selector
      : candidate.id === selector || candidate.slug === selector || candidate.name === selector,
  );
  if (matches.length > 1) {
    throw ambiguousSelectorError("workspace", selector, matches);
  }
  return matches[0];
}

export async function resolveWorkspaceId(client: ClickClackClient, workspace: string) {
  if (workspace.startsWith("wsp_")) {
    return workspace;
  }
  const found = findClickClackWorkspace(await client.workspaces(), workspace);
  if (!found) {
    throw new Error(`ClickClack workspace not found: ${workspace}`);
  }
  return found.id;
}

export async function resolveChannelId(
  client: ClickClackClient,
  workspaceId: string,
  channel: string,
) {
  if (channel.startsWith("chn_")) {
    return channel;
  }
  const matches = (await client.channels(workspaceId)).filter(
    (candidate) => candidate.id === channel || candidate.name === channel,
  );
  if (matches.length > 1) {
    throw ambiguousSelectorError("channel", channel, matches);
  }
  const found = matches[0];
  if (!found) {
    throw new Error(`ClickClack channel not found: ${channel}`);
  }
  return found.id;
}
