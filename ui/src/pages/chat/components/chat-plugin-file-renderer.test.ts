import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { buildPluginFileRendererDocument } from "./chat-plugin-file-renderer.tsx";

describe("plugin file renderer document", () => {
  it("hands the packaged renderer only file metadata and exact bytes", () => {
    const source = `document.querySelector('main').textContent = '</script>';`;
    const filename = "Résumé </script>.fixture";
    const bytes = new Uint8Array([0xff, 0x00, 0x80]);
    const html = buildPluginFileRendererDocument(
      source,
      { filename, mimeType: "application/octet-stream" },
      bytes.buffer,
    );
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain(filename);
    expect(html).not.toContain(source);
    const script = html.match(/<script>([\s\S]+)<\/script>/u)?.[1];
    expect(script).toBeDefined();
    const element = { textContent: "" };
    const append = vi.fn();
    const context = {
      atob,
      TextDecoder,
      Uint8Array,
      document: { createElement: () => element, body: { append } },
    };
    runInNewContext(script!, context);
    expect(element.textContent).toBe(source);
    expect(append).toHaveBeenCalledWith(element);
    expect(context).toHaveProperty("openclawFilePreview", {
      filename,
      mimeType: "application/octet-stream",
      bytes,
    });
  });
});
