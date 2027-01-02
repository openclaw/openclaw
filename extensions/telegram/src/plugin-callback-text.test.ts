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

  it("normalizes caller html through the Telegram renderer", async () => {
    const { sendHtml, sendPlain } = actions();
    await deliverPluginCallbackText({
      text: "<b>Queue</b>: 3 < 5",
      textMode: "html",
      sendHtml,
      sendPlain,
    });
    expect(sendHtml).toHaveBeenCalledWith("<b>Queue</b>: 3 &lt; 5");
    expect(sendPlain).not.toHaveBeenCalled();
  });

  it("downgrades html tables to monospace", async () => {
    const { sendHtml, sendPlain } = actions();
    await deliverPluginCallbackText({
      text: "<b>Stats</b>\n\n<table><tr><th>Name</th><th>Count</th></tr><tr><td>A</td><td>1</td></tr></table>",
      textMode: "html",
      sendHtml,
      sendPlain,
    });
    const [html] = sendHtml.mock.calls[0] as [string];
    expect(html).toContain("<b>Stats</b>");
    expect(html).toContain("<pre><code>| Name | Count |");
    expect(html).not.toContain("<table>");
  });

  it("renders markdown tables with the account's table mode", async () => {
    const { sendHtml, sendPlain } = actions();
    await deliverPluginCallbackText({
      text: "**Stats**\n\n| Name | Count |\n|---|---|\n| A | 1 |",
      textMode: "markdown",
      tableMode: "code",
      sendHtml,
      sendPlain,
    });
    const [html] = sendHtml.mock.calls[0] as [string];
    expect(html).toContain("<b>Stats</b>");
    expect(html).toContain("<pre><code>| Name | Count |");
  });

  it("leaves markdown tables raw when no table mode is resolved", async () => {
    const { sendHtml } = actions();
    await deliverPluginCallbackText({
      text: "| Name | Count |\n|---|---|\n| A | 1 |",
      textMode: "markdown",
      sendHtml,
      sendPlain: vi.fn(async (_text: string) => {}),
    });
    expect(sendHtml).toHaveBeenCalledWith(expect.stringContaining("|---|---|"));
  });

  it("falls back to the visible text when Telegram rejects the entities", async () => {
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
    expect(sendPlain).toHaveBeenCalledWith("Page 2");
  });

  it("falls back to the visible text for rejected markdown", async () => {
    const { sendHtml, sendPlain } = actions();
    sendHtml.mockRejectedValueOnce(
      new Error("Bad Request: can't parse entities: Unmatched end tag at byte offset 12"),
    );
    await deliverPluginCallbackText({
      text: "**Page 2** of 3",
      textMode: "markdown",
      sendHtml,
      sendPlain,
    });
    expect(sendPlain).toHaveBeenCalledWith("Page 2 of 3");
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
