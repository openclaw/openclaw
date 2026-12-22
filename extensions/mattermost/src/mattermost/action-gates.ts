import type { ChannelMessageActionName } from "openclaw/plugin-sdk/channel-contract";

export type MattermostActionGate =
  | "messages"
  | "messageWrites"
  | "fileDownloads"
  | "reactions"
  | "pins"
  | "search"
  | "memberInfo";

export const MATTERMOST_GATED_ACTIONS: ReadonlyArray<
  readonly [MattermostActionGate, boolean, readonly ChannelMessageActionName[]]
> = [
  ["reactions", true, ["react", "emoji-list"]],
  ["messages", false, ["read"]],
  ["messageWrites", false, ["edit", "delete", "upload-file"]],
  ["fileDownloads", false, ["download-file"]],
  ["pins", false, ["pin", "unpin", "list-pins"]],
  ["search", false, ["search"]],
  ["memberInfo", false, ["member-info", "channel-info"]],
];

export const MATTERMOST_EXTENDED_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set(
  MATTERMOST_GATED_ACTIONS.flatMap((entry) => entry[2]).filter(
    (action) => action !== "read" && action !== "react",
  ),
);

export function resolveMattermostActionGate(
  action: ChannelMessageActionName,
): readonly [MattermostActionGate, boolean] | undefined {
  const entry = MATTERMOST_GATED_ACTIONS.find((candidate) => candidate[2].includes(action));
  return entry ? [entry[0], entry[1]] : undefined;
}
