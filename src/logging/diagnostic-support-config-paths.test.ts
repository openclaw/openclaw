import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  hideConfigNames,
  redactSupportDiagnosticLine,
  redactSupportString,
  sanitizeSupportSnapshotValue,
} from "./diagnostic-support-redaction.js";

describe("diagnostic support config paths", () => {
  const tempDir = path.join(os.tmpdir(), "openclaw-support-redaction-test");

  it.each([
    ["channels.signal.groups.x.y@g.toolsBySender.q.r@s", "channels.signal.groups.<redacted>"],
    [
      'channels.slack.channels["a.b.C1"].requireMention: must be boolean',
      "channels.slack.channels.<redacted>: must be boolean",
    ],
    [
      'channels["nextcloud-talk"].rooms.lobby.requireMention: must be boolean',
      'channels["nextcloud-talk"].rooms.<redacted>: must be boolean',
    ],
    [
      'channels.madeup["place-1"].x: must be boolean',
      "channels.madeup.<redacted>: must be boolean",
    ],
    [
      'channels.line.groups["Team: Alpha"].requireMention: must be boolean',
      "channels.line.groups.<redacted>: must be boolean",
    ],
    [
      "channels.line.groups.Team: Alpha.toolsBySender.bob: Untyped keys",
      "channels.line.groups.<redacted>",
    ],
    [
      "channels.slack.channels.lobby.bindings.acp: Legacy channel-local ACP bindings were removed; use top-level bindings[] entries.",
      "channels.slack.channels.<redacted>: Legacy channel-local ACP bindings were removed; use top-level bindings[] entries.",
    ],
    [
      "channels.slack.users.lobby.bindings.acp: Legacy channel-local ACP bindings were removed",
      "channels.slack.users.<redacted>: Legacy channel-local ACP bindings were removed",
    ],
    [
      "reload refused, channels.line.groups.lobby is not allowed",
      "reload refused, channels.line.groups.<redacted>",
    ],
    [
      "channels.irc.groups.lobby.x: invalid; channels.slack.accounts.work.dms.bob: required",
      "channels.irc.groups.<redacted>: invalid; channels.slack.accounts.<redacted>: required",
    ],
    [
      'channels.slack: must not have additional properties: "requireMentions", "place-1"',
      "channels.slack: must not have additional properties: <redacted>",
    ],
    [
      'channels.slack: must not have additional properties: "zebrahaus"',
      "channels.slack: must not have additional properties: <redacted>",
    ],
    [
      'tools.web: Unrecognized key: "x_search", gateway.port: must be integer',
      'tools.web: Unrecognized key: "x_search", gateway.port: must be integer',
    ],
    [
      'channels.slack: Unrecognized key: "place-1"; tools.web: Unrecognized key: "x_search"',
      'channels.slack: Unrecognized key: <redacted>; tools.web: Unrecognized key: "x_search"',
    ],
    ['Unrecognized key: "place-1"', "Unrecognized key: <redacted>"],
    [
      'gateway: must not have additional properties: "prot"',
      'gateway: must not have additional properties: "prot"',
    ],
    [
      'config reload skipped (invalid config): gateway: Unrecognized key: "prot"',
      'config reload skipped (invalid config): gateway: Unrecognized key: "prot"',
    ],
    [
      'channels.slack: Unrecognized key: "zebrahaus", gateway: Unrecognized key: "prot"',
      'channels.slack: Unrecognized key: <redacted>, gateway: Unrecognized key: "prot"',
    ],
    [
      'config reload skipped (invalid config): Unrecognized key: "zebrahaus"',
      "config reload skipped (invalid config): Unrecognized key: <redacted>",
    ],
    [
      'agents.list[0].tools: Unrecognized key: "alow"',
      'agents.list[0].tools: Unrecognized key: "alow"',
    ],
    [
      'channels.slack: Unrecognized key: "say "hi" to C1"',
      "channels.slack: Unrecognized key: <redacted>",
    ],
    [
      "Set channels.slack.enabled to true. Then restart.",
      "Set channels.slack.enabled to true. Then restart.",
    ],
    ["channels.slack.botToken: missing", "channels.slack.botToken: missing"],
    [
      "config change detected; evaluating reload (channels.matrix.groups.Team: Alpha)",
      "config change detected; evaluating reload (channels.matrix.groups.<redacted>",
    ],
    [
      "config.patch write actor=cli changedPaths=channels.line.groups.Team: Alpha,gateway.port",
      "config.patch write actor=cli changedPaths=channels.line.groups.<redacted>",
    ],
    [
      "config hot reload applied (channels.slack.enabled, gateway.port)",
      "config hot reload applied (channels.slack.enabled, gateway.port)",
    ],
    [
      "channels.modelByChannel.nextcloud-talk.lobby: invalid",
      "channels.modelByChannel.nextcloud-talk.<redacted>: invalid",
    ],
    [
      "channels.matrix.accounts.team.dm.allowFrom: empty, set channels.matrix.accounts.team.dm.policy",
      "channels.matrix.accounts.<redacted>: empty, set channels.matrix.accounts.<redacted>",
    ],
    [
      "channels.slack.channels.general.x: must be boolean, gateway.port: must be integer",
      "channels.slack.channels.<redacted>: must be boolean, gateway.port: must be integer",
    ],
    [
      'channels.matrix.dm.policy="allowlist" but channels.matrix.dm.allowFrom is empty',
      'channels.matrix.dm.policy="allowlist" but channels.matrix.dm.allowFrom is empty',
    ],
    ["channels.madeup.places.x.y@g.z: invalid", "channels.madeup.places.<redacted>"],
    [
      "channels.modelByChannel.slack.lobby: invalid",
      "channels.modelByChannel.slack.<redacted>: invalid",
    ],
    ["channels.modelByChannel.slack. PrivateLobby", "channels.modelByChannel.slack.<redacted>"],
    ["channels.modelByChannel. slack.lobby: invalid", "channels.modelByChannel.<redacted>"],
    [
      "config change detected; evaluating reload (channels.line.groups. Team Alpha)",
      "config change detected; evaluating reload (channels.line.groups.<redacted>",
    ],
    ["Set channels.slack.groups.* first.", "Set channels.slack.groups.* first."],
    ["channels.line.groups.Team: Alpha: must be boolean", "channels.line.groups.<redacted>"],
    [
      "config change detected; evaluating reload (channels.line.groups.Team:  Alpha)",
      "config change detected; evaluating reload (channels.line.groups.<redacted>",
    ],
    [
      'channels.feishu.defaultAccount="lobby" does not match a configured account key',
      "channels.feishu.defaultAccount=<redacted> does not match a configured account key",
    ],
    ["channels.modelByChannel.team_chat.lobby", "channels.modelByChannel.<redacted>"],
    ["channels.madeup.foo_bar.lobby: invalid", "channels.madeup.<redacted>: invalid"],
    ["starting provider, 3 channels ready", "starting provider, 3 channels ready"],
  ])("cleans config paths in %s", (text, expected) => {
    const redaction = { env: {}, stateDir: tempDir };

    expect(sanitizeSupportSnapshotValue(text, redaction)).toBe(expected);
  });

  it.each([
    "Update refused: configuration is invalid. - channels.slack.channels.lobby.x: must be boolean",
    'channels.slack.channels.lobby: Unrecognized key: "place-1"',
    "config change detected; evaluating reload (channels.matrix.groups.lobby)",
  ])("keeps config paths in the owner's message %s", (text) => {
    const redaction = { env: {}, stateDir: tempDir };

    expect(redactSupportString(text, redaction)).toBe(text);
    expect(redactSupportDiagnosticLine(text, redaction)).toBe(text);
  });

  it("cleans config paths in path fields and keeps file paths intact for masking", () => {
    const stateDir = path.join(tempDir, "Clients: Acme");
    const redaction = { env: {}, stateDir };

    expect(
      sanitizeSupportSnapshotValue(
        {
          issues: [{ path: "channels.line.groups.Team:  Alpha" }],
          cli: { path: path.join(stateDir, "openclaw.json") },
        },
        redaction,
      ),
    ).toEqual({
      issues: [{ path: "channels.line.groups.<redacted>" }],
      cli: { path: "$OPENCLAW_STATE_DIR/openclaw.json" },
    });
  });

  it("keeps hiding a state folder that is named like a config path", () => {
    const stateDir = "/srv/privco/channels.slack.dev";
    const text = `Invalid config at ${stateDir}/openclaw.json: channels.irc.groups.lobby: invalid`;

    expect(sanitizeSupportSnapshotValue({ reason: text }, { env: {}, stateDir })).toEqual({
      reason:
        "Invalid config at $OPENCLAW_STATE_DIR/openclaw.json: channels.irc.groups.<redacted>: invalid",
    });
  });

  it.each([
    "channels.irc.groups.lobby: invalid; ".repeat(20_000),
    "config change ".repeat(20_000) + "channels.irc.groups.lobby",
  ])("cleans every config path in a very long line", (text) => {
    const startedAt = performance.now();
    const cleaned = hideConfigNames(text, { env: {}, stateDir: "/srv/state" });

    expect(cleaned).not.toContain("lobby");
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });
});
