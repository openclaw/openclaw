import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTelegramQaConfig, waitForTelegramChannelRunning } from "./telegram-api.runtime.js";

describe("Telegram QA API boundary", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("builds the isolated Test Server gateway config", () => {
    const config = buildTelegramQaConfig({
      apiRoot: "http://127.0.0.1:8080",
      groupId: "-100123",
      sutToken: "placeholder",
      testerUserId: "1",
      sutAccountId: "sut",
    });

    expect(config.plugins?.allow).toEqual(["telegram"]);
    expect(config.channels?.telegram?.groups).toBeUndefined();
    expect(config.channels?.telegram).toMatchObject({
      enabled: true,
      defaultAccount: "sut",
      accounts: {
        sut: {
          botToken: "placeholder",
          apiRoot: "http://127.0.0.1:8080",
          dmPolicy: "allowlist",
          allowFrom: ["1"],
          groups: {
            "-100123": {
              groupPolicy: "allowlist",
              allowFrom: ["1"],
              requireMention: true,
            },
          },
        },
      },
    });
  });

  it("omits apiRoot for a production Bot API qualification", () => {
    const config = buildTelegramQaConfig({
      groupId: "-10042",
      sutAccountId: "sut",
      sutToken: "secret-token",
      testerUserId: "100",
      additionalTesterUserIds: ["101"],
    });

    expect(config.channels?.telegram?.accounts?.sut).not.toHaveProperty("apiRoot");
    expect(config.channels?.telegram?.accounts?.sut).toMatchObject({
      allowFrom: ["100", "101"],
      groups: { "-10042": { allowFrom: ["100", "101"] } },
    });
  });

  it.each([
    { configured: undefined, legacy: undefined, explicit: undefined, expected: 45_000 },
    { configured: 90_000, legacy: "invalid", explicit: undefined, expected: 90_000 },
    { configured: 50, legacy: undefined, explicit: undefined, expected: 50 },
    { configured: 50, legacy: "123", explicit: undefined, expected: 123 },
    { configured: 50, legacy: "123", explicit: 234, expected: 234 },
  ])(
    "propagates a $expected ms readiness deadline to the status call",
    async ({ configured, legacy, explicit, expected }) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "plugin.qa-lab.telegram.channel-ready": configured }),
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      const call = vi.fn().mockResolvedValue({
        channelAccounts: { telegram: [{ accountId: "sut", running: true, connected: true }] },
      });
      await waitForTelegramChannelRunning({ call }, "sut", {
        env: { OPENCLAW_QA_TRANSPORT_READY_TIMEOUT_MS: legacy },
        timeoutMs: explicit,
      });
      expect(call).toHaveBeenCalledWith(
        "channels.status",
        expect.anything(),
        expect.objectContaining({ deadlineMs: 1_000_000 + expected }),
      );
    },
  );

  it("waits for the selected Telegram account to connect", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        channelAccounts: {
          telegram: [{ accountId: "sut", running: true, connected: false }],
        },
      })
      .mockResolvedValueOnce({
        channelAccounts: {
          telegram: [{ accountId: "sut", running: true, connected: true }],
        },
      });

    await waitForTelegramChannelRunning({ call }, "sut", { timeoutMs: 100, pollMs: 1 });

    expect(call).toHaveBeenCalledTimes(2);
  });
});
