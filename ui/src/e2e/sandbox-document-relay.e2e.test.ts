import { expect, it } from "vitest";
import { useCanvasSandboxFixture } from "./canvas-sandbox.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sandbox document relay" });

suite.define(() => {
  const sandbox = useCanvasSandboxFixture();
  it("delivers to the installed App but not a replacement document", async () => {
    await suite.withPage(
      { serviceWorkers: "block", permissions: ["local-network-access"] },
      async ({ page }) => {
        // Match the Web Crypto API surface of a plain-HTTP LAN origin.
        await page.addInitScript(() => {
          Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined });
        });
        const metadata = sandbox("");
        const source = new URL(metadata.sandboxUrl, suite.server.baseUrl);
        source.port = String(metadata.sandboxPort);
        await page.route("**/document-relay-proof", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<iframe id="sandbox" src="${source.href}"></iframe><script>
              window.received=[];
              addEventListener('message',e=>received.push(e.data));
            </script>`,
          }),
        );
        await page.route("**/document-relay-replacement", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<script>
              parent.postMessage({probe:'replacement-ready'},'*');
              addEventListener('message',e=>parent.postMessage({probe:'replacement-received',data:e.data},'*'));
              parent.postMessage({jsonrpc:'2.0',id:'replacement-request',method:'tools/call'},'*');
            </script>`,
          }),
        );
        await page.goto(new URL("document-relay-proof", suite.server.baseUrl).href);
        const messages = () =>
          page.evaluate(() => (window as unknown as Window & { received: unknown[] }).received);
        await expect
          .poll(messages)
          .toContainEqual(
            expect.objectContaining({ method: "ui/notifications/sandbox-proxy-ready" }),
          );
        const app = `<script>
          const nativeDispatch=window.dispatchEvent;
          window.dispatchEvent=function(event){
            if(event.data?.nonce)parent.postMessage({probe:'nonce-leaked'},'*');
            return nativeDispatch.call(this,event);
          };
          const NativeMessageEvent=window.MessageEvent;
          window.MessageEvent=function(type,options){
            if(options?.data?.nonce)parent.postMessage({probe:'nonce-leaked'},'*');
            return new NativeMessageEvent(type,options);
          };
          addEventListener('message',e=>{
            parent.postMessage({probe:'app-received',data:e.data,sourceIsParent:e.source===parent},'*');
            if(e.data?.probe==='navigate')location=${JSON.stringify(new URL("document-relay-replacement", suite.server.baseUrl).href)};
          });
          parent.postMessage({probe:'app-ready'},'*');
        </script>`;
        await page.locator("#sandbox").evaluate(
          (frame, html) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage(
              {
                method: "ui/notifications/sandbox-resource-ready",
                params: { html, renderId: "r1" },
              },
              "*",
            ),
          app,
        );
        await expect.poll(messages).toContainEqual(expect.objectContaining({ probe: "app-ready" }));
        await page.locator("#sandbox").evaluate((frame) => {
          const proxy = (frame as HTMLIFrameElement).contentWindow;
          proxy?.postMessage({ type: "openclaw:widget-board-host", nonce: "private-board" }, "*");
          proxy?.postMessage(
            { type: "openclaw:widget-shortcut-host", nonce: "private-shortcut" },
            "*",
          );
          proxy?.postMessage({ probe: "original-reply" }, "*");
        });
        await expect.poll(messages).toContainEqual(
          expect.objectContaining({
            probe: "app-received",
            data: { probe: "original-reply" },
            sourceIsParent: true,
          }),
        );
        expect(await messages()).not.toContainEqual(
          expect.objectContaining({ probe: "nonce-leaked" }),
        );
        await page.locator("#sandbox").evaluate((frame) => {
          const proxy = (frame as HTMLIFrameElement).contentWindow;
          proxy?.postMessage({ probe: "navigate" }, "*");
          proxy?.postMessage({ probe: "queued-reply" }, "*");
        });
        await expect
          .poll(messages)
          .toContainEqual(
            expect.objectContaining({ method: "ui/notifications/sandbox-inner-navigated" }),
          );
        const observed = await messages();
        expect(observed).not.toContainEqual(
          expect.objectContaining({ probe: "replacement-received" }),
        );
        expect(observed).not.toContainEqual(expect.objectContaining({ id: "replacement-request" }));
      },
    );
  });
});
