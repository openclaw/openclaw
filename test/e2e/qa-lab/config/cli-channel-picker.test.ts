import { describe, expect, it, vi } from "vitest";
import { readSecretStoreValue } from "../../../../src/secrets/store/secret-store.js";
import { cliChannelPickerTestApi } from "./cli-channel-picker.js";

// mock-isolation: Keep synthetic picker credentials entirely outside the live secret-store database.
vi.mock("../../../../src/secrets/store/secret-store.js", () => ({ readSecretStoreValue: vi.fn() }));

function validPickerConfig() {
  return {
    plugins: { entries: { telegram: { enabled: true } } },
    channels: {
      telegram: {
        enabled: true,
        botToken: { source: "store", provider: "default", id: "PICKER_TOKEN" },
        groups: { "*": { requireMention: true } },
      },
    },
    wizard: { lastRunCommand: "configure", lastRunMode: "local" },
  };
}

describe("CLI channel picker producer", () => {
  it("accepts only the expected isolated Telegram configuration", async () => {
    const stateDir = "isolated-picker-state";
    const check = (config: unknown) => cliChannelPickerTestApi.assertPickerConfig(config, stateDir);
    const config = validPickerConfig();
    const read = vi.mocked(readSecretStoreValue);
    read.mockResolvedValueOnce({
      ok: false,
      error: { code: "SECRET_STORE_NOT_FOUND", message: "missing" },
    });
    await expect(check(config)).rejects.toThrow("entered Telegram bot token");
    read.mockResolvedValueOnce({ ok: true, value: "wrong" });
    await expect(check(config)).rejects.toThrow("entered Telegram bot token");
    read.mockResolvedValueOnce({ ok: true, value: cliChannelPickerTestApi.testBotToken });
    await expect(check(config)).resolves.toMatchObject({
      channelEnabled: true,
      defaultGroupRequiresMention: true,
      pluginEnabled: true,
      selectedChannel: "telegram",
      wizardCommand: "configure",
      wizardMode: "local",
    });

    expect(read).toHaveBeenCalledWith({
      scope: { kind: "team" },
      name: "PICKER_TOKEN",
      database: { env: { OPENCLAW_STATE_DIR: stateDir } },
    });
    await expect(
      check({
        ...config,
        channels: {
          telegram: { ...config.channels.telegram, botToken: cliChannelPickerTestApi.testBotToken },
        },
      }),
    ).rejects.toThrow("protect");
    await expect(
      check({ ...config, leaked: cliChannelPickerTestApi.testBotToken }),
    ).rejects.toThrow("protect");
  });

  it("removes the synthetic token and ANSI control sequences from evidence", () => {
    const sanitized = cliChannelPickerTestApi.sanitizePickerTranscript(
      `\u001b[31m${cliChannelPickerTestApi.testBotToken}\u001b[0m`,
    );

    expect(sanitized).toBe("<test-token>");
    expect(sanitized).not.toContain("123456");
  });
});
