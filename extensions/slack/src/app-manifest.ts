import { DEFAULT_SLACK_SUGGESTED_PROMPTS } from "./channel-meta.js";

/** Browser-safe Slack app manifest owner shared by setup, the plugin page, and docs. */
export type SlackAppManifestOptions = {
  appName?: string;
  identity?: "bot" | "user";
  /** Relay installs receive events through the relay's public endpoint, like HTTP mode. */
  mode?: "socket" | "http" | "relay";
  /** Public Events API URL; required by Slack outside Socket Mode. */
  requestUrl?: string;
  /** Single slash command name without the leading slash; null omits slash commands. */
  slashCommand?: string | null;
};

export const SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "assistant:write",
  "channels:history",
  "channels:manage",
  "channels:read",
  "channels:write.invites",
  "chat:write",
  "commands",
  "emoji:read",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "mpim:history",
  "mpim:read",
  "mpim:write",
  "pins:read",
  "pins:write",
  "reactions:read",
  "reactions:write",
  "usergroups:read",
  "users:read",
] as const;

export const SLACK_USER_SCOPES = [
  "channels:history",
  "channels:read",
  "chat:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "mpim:history",
  "mpim:read",
  "mpim:write",
  "users:read",
] as const;

const SLACK_MESSAGE_EVENTS = ["message.channels", "message.groups", "message.im", "message.mpim"];

export const SLACK_BOT_EVENTS = [
  "app_home_opened",
  "app_mention",
  "app_context_changed",
  "agent_session_stopped",
  "agent_session_title_changed",
  "channel_rename",
  "member_joined_channel",
  "member_left_channel",
  ...SLACK_MESSAGE_EVENTS,
  "pin_added",
  "pin_removed",
  "reaction_added",
  "reaction_removed",
] as const;

export function requiredSlackScopes(identity: "bot" | "user" = "bot"): readonly string[] {
  return identity === "user" ? SLACK_USER_SCOPES : SLACK_BOT_SCOPES;
}

export function buildSlackAppManifest(options: SlackAppManifestOptions = {}) {
  const name = options.appName?.trim() || "OpenClaw";
  const socket = (options.mode ?? "socket") === "socket";
  const url = socket ? undefined : options.requestUrl?.trim() || undefined;
  const settings = {
    ...(socket ? { socket_mode_enabled: true } : {}),
    event_subscriptions: {
      ...(url ? { request_url: url } : {}),
      ...(options.identity === "user"
        ? { user_events: SLACK_MESSAGE_EVENTS }
        : { bot_events: [...SLACK_BOT_EVENTS] }),
    },
    ...(!socket && options.identity !== "user"
      ? {
          interactivity: {
            is_enabled: true,
            ...(url ? { request_url: url, message_menu_options_url: url } : {}),
          },
        }
      : {}),
  };
  if (options.identity === "user") {
    return {
      display_information: { name, description: `${name} app for OpenClaw` },
      oauth_config: { scopes: { user: [...SLACK_USER_SCOPES] } },
      settings,
    };
  }
  const slashCommand = options.slashCommand === undefined ? "openclaw" : options.slashCommand;
  return {
    display_information: { name, description: `${name} app for OpenClaw` },
    features: {
      bot_user: { display_name: name, always_online: true },
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      agent_view: {
        agent_description: `${name} connects Slack Agent View conversations to OpenClaw agents.`,
        suggested_prompts: DEFAULT_SLACK_SUGGESTED_PROMPTS,
      },
      ...(slashCommand
        ? {
            slash_commands: [
              {
                command: `/${slashCommand.replace(/^\//u, "")}`,
                description: `Send a message to ${name}`,
                should_escape: false,
                ...(url ? { url } : {}),
              },
            ],
          }
        : {}),
    },
    oauth_config: { scopes: { bot: [...SLACK_BOT_SCOPES] } },
    settings,
  };
}
