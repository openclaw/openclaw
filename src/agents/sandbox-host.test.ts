import { describe, expect, it } from "vitest";
import { buildSandboxHostProxyHtml } from "./sandbox-host.js";

describe("buildSandboxHostProxyHtml", () => {
  it("binds the JSON-RPC relay to the App document and revokes it on inner navigation", () => {
    const html = buildSandboxHostProxyHtml();
    // The relay is gated on the revocation flag in both directions.
    expect(html).toContain("if (bridgeRevoked) return;");
    // A load past the initial App document triggers revocation.
    expect(html).toContain("appDocumentLoads");
    expect(html).toContain("revokeBridge");
    // Revocation notifies the host so it can cancel pending operations.
    expect(html).toContain("ui/notifications/sandbox-inner-navigated");
    // Revocation destroys the navigated browsing context instead of leaving
    // the relay's WindowProxy pointing at the replacement document.
    expect(html).toContain("inner.replaceWith(replacement)");
  });
});
