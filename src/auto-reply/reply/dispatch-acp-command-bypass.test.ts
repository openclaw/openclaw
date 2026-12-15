import { beforeEach, describe, expect, it } from "vitest";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createDiscordNativeCommandRegistry,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import {
  isAcpForwardedCommand,
  shouldBypassAcpDispatchForCommand,
} from "./dispatch-acp-command-bypass.js";
import { buildTestCtx } from "./test-ctx.js";

function commandContext(command: string, overrides: Parameters<typeof buildTestCtx>[0] = {}) {
  return buildTestCtx({
    Provider: "discord",
    Surface: "discord",
    CommandBody: command,
    BodyForCommands: command,
    BodyForAgent: command,
    CommandAuthorized: true,
    SenderId: "owner",
    ...overrides,
  });
}

describe("shouldBypassAcpDispatchForCommand", () => {
  beforeEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
  });

  it.each([
    { command: "/acp@otherbot cancel", expected: false },
    { command: "/compact", expected: false },
    { command: "/compact focus on the API", expected: false },
    { command: "/compact: focus on the API", expected: true },
  ])("returns $expected for $command", async ({ command, expected }) => {
    expect(await shouldBypassAcpDispatchForCommand(commandContext(command), {})).toBe(expected);
  });

  it("prefers clean command text over channel envelopes", async () => {
    const ctx = commandContext("/status", {
      Provider: "whatsapp",
      Surface: "whatsapp",
      CommandBody: "[WhatsApp +15551234567 +1m Fri 2026-05-08 16:12 UTC] /status",
    });
    expect(await shouldBypassAcpDispatchForCommand(ctx, {})).toBe(true);
  });

  it("returns true for a colon-form local verbose alias", async () => {
    expect(await shouldBypassAcpDispatchForCommand(commandContext("/v:off"), {})).toBe(true);
  });

  it("returns true for ACP slash commands when text commands are disabled", async () => {
    const ctx = commandContext("/acp cancel", { CommandSource: "text" });
    expect(await shouldBypassAcpDispatchForCommand(ctx, { commands: { text: false } })).toBe(true);
  });

  it("returns false for local status commands when text commands are disabled on text-native surfaces", async () => {
    setActivePluginRegistry(createDiscordNativeCommandRegistry());
    const ctx = commandContext("/status", { CommandSource: "text" });
    expect(await shouldBypassAcpDispatchForCommand(ctx, { commands: { text: false } })).toBe(false);
  });

  it("forwards /compact when the message also mentions the bot", async () => {
    const ctx = commandContext("/compact", { BodyForAgent: "@openclaw /compact" });
    expect(await shouldBypassAcpDispatchForCommand(ctx, {})).toBe(false);
  });

  it.each([
    { source: "text" as const, forwarded: false },
    { source: "native" as const, forwarded: true },
  ])("treats a $source /compact as a command: $forwarded", async ({ source, forwarded }) => {
    setActivePluginRegistry(createDiscordNativeCommandRegistry());
    const ctx = commandContext("/compact", { CommandSource: source });
    expect(await isAcpForwardedCommand(ctx, { commands: { text: false } })).toBe(forwarded);
  });

  it.each([
    { name: "the channel did not authorize", overrides: { CommandAuthorized: false }, cfg: {} },
    {
      name: "commands.allowFrom leaves out",
      overrides: { SenderId: "guest" },
      cfg: { commands: { allowFrom: { "*": ["owner"] } } },
    },
  ])("keeps /compact local for a sender $name", async ({ overrides, cfg }) => {
    const ctx = commandContext("/compact", overrides);
    expect(await shouldBypassAcpDispatchForCommand(ctx, cfg)).toBe(true);
  });

  it("forwards a native /compact to the bound agent", async () => {
    const ctx = commandContext("/compact", { CommandSource: "native" });
    expect(await shouldBypassAcpDispatchForCommand(ctx, { commands: { text: false } })).toBe(false);
  });

  it("returns true for native local status commands when text commands are disabled", async () => {
    const ctx = commandContext("/status", { CommandSource: "native" });
    expect(await shouldBypassAcpDispatchForCommand(ctx, { commands: { text: false } })).toBe(true);
  });

  it("returns true for authorized bang-prefixed commands when text commands are enabled", async () => {
    const ctx = commandContext("!poll", { CommandAuthorized: true, CommandSource: "text" });
    expect(await shouldBypassAcpDispatchForCommand(ctx, { commands: { bash: true } })).toBe(true);
  });
});
