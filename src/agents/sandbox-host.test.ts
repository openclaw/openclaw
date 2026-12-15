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
    // App documents signal pagehide so revocation happens at navigation
    // commit, before the replacement document can run.
    expect(html).toContain("openclaw:sandbox-inner-unloading");
    expect(html).toContain("pagehide");
    // The load backstop ignores loads from before the App document install.
    expect(html).toContain('getAttribute("srcdoc")');
    // Host messages are delivered only into a port held by the App document,
    // so queued replies die with the document instead of reaching a
    // replacement document after navigation.
    expect(html).toContain("openclaw:sandbox-inner-port");
    expect(html).toContain("const endpoint=channel.port1;");
    expect(html).toContain("apply(portPost,endpoint,");
    expect(html).toContain('innerPort?.postMessage({type:"openclaw:relay-delivery"');
    // Private widget credentials never enter authored-observable window events.
    expect(html).toContain("registerPrivateHostMessage");
    expect(html).toContain("openclaw:widget-board-host");
    expect(html).not.toContain("trustedPortMessages");
    // Non-private SDK replies retain the parent-source event contract.
    expect(html).toContain("new MessageEvent(");
  });
});
