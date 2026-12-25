import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

const extensionDir = path.dirname(fileURLToPath(import.meta.url));

describe("simplified Chrome extension package", () => {
  it("declares only relay, access, storage, watchdog, and native bootstrap permissions", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));

    expect(manifest.permissions).toEqual([
      "debugger",
      "tabs",
      "tabGroups",
      "storage",
      "alarms",
      "nativeMessaging",
    ]);
    expect(manifest).not.toHaveProperty("commands");
    expect(manifest.options_ui).toEqual({ page: "options.html", open_in_tab: true });
  });

  it("routes a relay error through Settings to the manual pairing control", async () => {
    const hint = "Use a new pairing string and select Pair manually.";
    const openOptionsPage = vi.fn();
    const status = { paired: true, state: "error", hint };
    vi.stubGlobal("chrome", {
      runtime: { sendMessage: async () => status, openOptionsPage },
      tabs: { query: async () => [] },
    });
    async function openPage(page: "popup" | "options") {
      const html = fs.readFileSync(path.join(extensionDir, `${page}.html`), "utf8");
      const { document } = new JSDOM(html).window;
      vi.stubGlobal("document", document);
      const script = `./${page}.js`;
      await import(script);
      return document;
    }
    try {
      const popup = await openPage("popup");
      expect(popup.getElementById("status")?.textContent).toContain("Settings");
      popup.getElementById("settings")?.click();
      expect(openOptionsPage).toHaveBeenCalledOnce();
      const options = await openPage("options");
      expect(options.getElementById("connectionStatus")?.textContent).toBe(hint);
      expect(options.querySelector("button#pair:enabled")?.textContent).toBe("Pair manually");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ships redacted retired-custody recovery guidance", () => {
    const options = fs.readFileSync(path.join(extensionDir, "options.html"), "utf8");
    const popup = fs.readFileSync(path.join(extensionDir, "popup.js"), "utf8");

    expect(options).toContain("Automation is paused to protect a pre-upgrade copilot session.");
    expect(options).toContain("Confirm old runs are finished");
    expect(options).toContain("Disconnect and disable automatic setup");
    expect(options).toContain("Use local OpenClaw");
    expect(popup).toContain("Automation paused; open Settings");
    expect(options).not.toMatch(/copilotSessionRegistryV1|sessionId|sessionKey|deviceToken/u);
  });
});
