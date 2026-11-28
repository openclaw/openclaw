import { describe, expect, it } from "vitest";
import { buildSlackAppManifest, SLACK_USER_SCOPES } from "./app-manifest.js";

describe("buildSlackAppManifest", () => {
  it("points HTTP apps at the public request URL instead of Socket Mode", () => {
    const url = "https://gateway.example.com/slack/events";
    const manifest = buildSlackAppManifest({ mode: "http", requestUrl: url, appName: "Crab" });

    expect(manifest.settings).toEqual({
      event_subscriptions: expect.objectContaining({ request_url: url }),
      interactivity: { is_enabled: true, request_url: url, message_menu_options_url: url },
    });
    expect(manifest).toMatchObject({
      display_information: { name: "Crab" },
      features: { slash_commands: [{ command: "/openclaw", url }] },
    });
  });

  it("builds a user-identity companion app without a bot user", () => {
    const manifest = buildSlackAppManifest({ identity: "user", slashCommand: "ask" });

    expect(manifest).not.toHaveProperty("features");
    expect(manifest.oauth_config).toEqual({ scopes: { user: [...SLACK_USER_SCOPES] } });
    expect(manifest.settings).toEqual({
      socket_mode_enabled: true,
      event_subscriptions: {
        user_events: ["message.channels", "message.groups", "message.im", "message.mpim"],
      },
    });
  });
});
