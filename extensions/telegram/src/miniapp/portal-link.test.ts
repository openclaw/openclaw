import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramMiniAppIssuer } from "./launch-ticket.js";
import { resolveTelegramPortalLink } from "./portal-link.js";

const gateway = { publicOrigin: "https://gateway.example" };
const params = {
  cfg: { gateway, commands: { ownerAllowFrom: ["account:telegram:ops:123456"] } },
  accountId: "ops",
  chatId: "123456",
  portalId: "p4321-worker-abc-1",
};
const ordinary = {
  webApp: false,
  url: "https://gateway.example/portals?portal=p4321-worker-abc-1&view=expanded",
};

describe("Telegram Portal links", () => {
  const issue = vi.fn(() => "fixture");
  beforeEach(() => {
    issue.mockClear();
    telegramMiniAppIssuer.setRuntime(issue);
  });
  afterEach(() => telegramMiniAppIssuer.clearRuntime());

  it("issues an owner ticket only for the configured account", async () => {
    await expect(resolveTelegramPortalLink({ ...params, accountId: "other" })).resolves.toEqual(
      ordinary,
    );
    expect(issue).not.toHaveBeenCalled();
    await expect(resolveTelegramPortalLink(params)).resolves.toEqual({
      webApp: true,
      signInUrl: ordinary.url,
      url: "https://gateway.example/__openclaw_tg_miniapp/portal?accountId=ops#launchTicket=fixture",
    });
    expect(issue).toHaveBeenCalledWith({
      accountId: params.accountId,
      userId: params.chatId,
      portalId: params.portalId,
    });
  });

  it("falls back to login when there is no registered Mini App route", async () => {
    telegramMiniAppIssuer.clearRuntime();
    await expect(resolveTelegramPortalLink(params)).resolves.toEqual(ordinary);
  });

  it.each(["off", "group"] as const)(
    "uses ordinary links for %s buttons",
    async (inlineButtons) => {
      const cfg: OpenClawConfig = {
        ...params.cfg,
        channels: { telegram: { capabilities: { inlineButtons } } },
      };
      await expect(resolveTelegramPortalLink({ ...params, cfg })).resolves.toEqual(ordinary);
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it("preserves the HTTPS base path but never issues tickets for wildcard DMs", async () => {
    const cfg: OpenClawConfig = {
      gateway: { ...gateway, controlUi: { basePath: "/admin/openclaw/" } },
      channels: { telegram: { allowFrom: ["*"] } },
    };
    await expect(resolveTelegramPortalLink({ ...params, cfg })).resolves.toEqual({
      webApp: false,
      url: "https://gateway.example/admin/openclaw/portals?portal=p4321-worker-abc-1&view=expanded",
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it.each(["-100", "-100:topic:1", "@channel", "0", ""])(
    "omits even the Gateway address outside numeric DMs (%s)",
    async (chatId) => {
      await expect(resolveTelegramPortalLink({ ...params, chatId })).resolves.toBeUndefined();
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it.each(["", "../chat", "//other.example", "a?b", "a&token=abc", "a#secret", "p".repeat(129)])(
    "rejects invalid Portal IDs (%s)",
    async (portalId) => {
      await expect(resolveTelegramPortalLink({ ...params, portalId })).resolves.toBeUndefined();
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it.each([
    {},
    { publicOrigin: "http://gateway.example" },
    { ...gateway, controlUi: { enabled: false } },
    { ...gateway, controlUi: { allowedOrigins: [] } },
  ])("requires an available HTTPS Control UI (%j)", async (config) => {
    await expect(
      resolveTelegramPortalLink({ ...params, cfg: { ...params.cfg, gateway: config } }),
    ).resolves.toBeUndefined();
    expect(issue).not.toHaveBeenCalled();
  });
});
