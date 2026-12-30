import { describe, expect, it, vi } from "vitest";
import { makeTelegramConfig } from "./bot.config.test-support.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { resolveTelegramPortalLink } from "./miniapp/portal-link.js";
import { prepareTelegramPreview3d } from "./preview-3d.js";

vi.mock(import("./miniapp/portal-link.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveTelegramPortalLink: vi.fn(),
}));

const url = "https://gateway.example/control#portal=p4321";
const params = {
  accountId: "work",
  chatId: "123",
  text: "Enclosure",
  preview: { portalId: "p4321", dimensions: "80 × 45 × 20 mm", views: ["front", "side", "top"] },
} satisfies Omit<Parameters<typeof prepareTelegramPreview3d>[0], "cfg" | "loadView">;

describe("Telegram 3D preview", () => {
  it("uses the owner Mini App only on its button and omits unavailable views", async () => {
    const signInUrl = "https://gateway.example/portals?portal=p4321&view=expanded";
    vi.mocked(resolveTelegramPortalLink).mockResolvedValueOnce({ url, webApp: true, signInUrl });
    const result = await prepareTelegramPreview3d({
      ...params,
      cfg: {},
      loadView: async (index) =>
        index === 2 ? undefined : { buffer: Buffer.from("photo"), fileName: "view.png" },
    });
    expect(resolveTelegramPortalLink).toHaveBeenCalledWith({
      cfg: {},
      accountId: "work",
      chatId: "123",
      portalId: "p4321",
    });
    expect(result.text).toBe("Enclosure\n80 × 45 × 20 mm");
    expect(buildInlineKeyboard(result.buttons)).toEqual({
      inline_keyboard: [
        [
          { text: "Front", callback_data: "oc3d~front" },
          { text: "Top", callback_data: "oc3d~top" },
        ],
        [
          { text: "Open 3D", web_app: { url } },
          { text: "Sign in to Control UI", url: signInUrl },
        ],
      ],
    });
  });

  it.each(["off", "group"] as const)(
    "keeps an approved ordinary link in the caption with scope %s",
    async (inlineButtons) => {
      vi.mocked(resolveTelegramPortalLink).mockResolvedValueOnce({ url, webApp: false });
      const loadView = vi.fn();
      const result = await prepareTelegramPreview3d({
        ...params,
        cfg: makeTelegramConfig({ capabilities: { inlineButtons } }),
        loadView,
      });
      expect(loadView).not.toHaveBeenCalled();
      expect(buildInlineKeyboard(result.buttons)).toBeUndefined();
      expect(result.text).toContain(`[Open 3D](${url})`);
    },
  );

  it("keeps the ordinary link button when message edits are disabled", async () => {
    vi.mocked(resolveTelegramPortalLink).mockResolvedValueOnce({ url, webApp: false });
    const loadView = vi.fn();
    const result = await prepareTelegramPreview3d({
      ...params,
      cfg: makeTelegramConfig({ actions: { editMessage: false } }),
      loadView,
    });
    expect(loadView).not.toHaveBeenCalled();
    expect(buildInlineKeyboard(result.buttons)).toEqual({
      inline_keyboard: [[{ text: "Open 3D", url }]],
    });
  });
});
