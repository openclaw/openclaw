import { describe, expect, it, vi } from "vitest";
import { deliverPluginCallbackText } from "./plugin-callback-text.js";

function actions() {
  const sendHtml = vi.fn(async (_html: string) => {});
  const sendPlain = vi.fn(async (_text: string) => {});
  return { sendHtml, sendPlain };
}

describe("deliverPluginCallbackText", () => {
  it("sends plain text unchanged when no textMode is requested", async () => {
    const { sendHtml, sendPlain } = actions();
    await deliverPluginCallbackText({ text: "**Page 2**", sendHtml, sendPlain });
    expect(sendPlain).toHaveBeenCalledWith("**Page 2**");
    expect(sendHtml).not.toHaveBeenCalled();
  });

  it("renders markdown before a formatted edit", async () => {
    const { sendHtml, sendPlain } = actions();
    await deliverPluginCallbackText({
      text: "**Page 2**",
      textMode: "markdown",
      sendHtml,
      sendPlain,
    });
    expect(sendHtml).toHaveBeenCalledWith(expect.stringContaining("<b>Page 2</b>"));
    expect(sendPlain).not.toHaveBeenCalled();
  });

  it("sends html text as written", async () => {
    const { sendHtml, sendPlain } = actions();
    await deliverPluginCallbackText({
      text: "<b>Page 2</b>",
      textMode: "html",
      sendHtml,
      sendPlain,
    });
    expect(sendHtml).toHaveBeenCalledWith("<b>Page 2</b>");
    expect(sendPlain).not.toHaveBeenCalled();
  });

  it("falls back to plain text when Telegram rejects the entities", async () => {
    const { sendHtml, sendPlain } = actions();
    sendHtml.mockRejectedValueOnce(
      new Error("Bad Request: can't parse entities: Unsupported start tag"),
    );
    await deliverPluginCallbackText({
      text: "<b>Page 2</b>",
      textMode: "html",
      sendHtml,
      sendPlain,
    });
    expect(sendPlain).toHaveBeenCalledWith("<b>Page 2</b>");
  });

  it("rethrows errors that are not entity parse failures", async () => {
    const { sendHtml, sendPlain } = actions();
    sendHtml.mockRejectedValueOnce(new Error("Bad Request: message is too long"));
    await expect(
      deliverPluginCallbackText({ text: "<b>x</b>", textMode: "html", sendHtml, sendPlain }),
    ).rejects.toThrow("message is too long");
    expect(sendPlain).not.toHaveBeenCalled();
  });
});
