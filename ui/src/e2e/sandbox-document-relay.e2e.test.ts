import { expect, it } from "vitest";
import { buildSandboxHostPath } from "../../../src/agents/sandbox-host.js";
import { useCanvasSandboxFixture } from "./canvas-sandbox.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sandbox document relay" });

suite.define(() => {
  const sandbox = useCanvasSandboxFixture();
  it("returns an explicit JSON-RPC error when admission is saturated", async () => {
    await suite.withPage(
      { serviceWorkers: "block", permissions: ["local-network-access"] },
      async ({ page }) => {
        const metadata = sandbox("");
        const source = new URL(metadata.sandboxUrl, suite.server.baseUrl);
        source.port = String(metadata.sandboxPort);
        // Test only: hold the first 256 acknowledgments in the proxy,
        // without touching the document's private MessagePort methods.
        await page.route("**/mcp-app-sandbox*", async (route) => {
          const response = await route.fetch();
          const original = await response.text();
          const marker = "port.onmessage = (reply) => {";
          expect(original).toContain(marker);
          await route.fulfill({
            response,
            body: original.replace(
              marker,
              "let held=0; port.onmessage = (reply) => { if(held++<256)return;",
            ),
          });
        });
        await page.route("**/document-relay-overload", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<iframe id="sandbox" src="${source.href}"></iframe><script>
            window.received=[];
            addEventListener('message',event=>received.push(event.data));
          </script>`,
          }),
        );
        await page.goto(new URL("document-relay-overload", suite.server.baseUrl).href);
        const messages = () =>
          page.evaluate(() => (window as unknown as Window & { received: unknown[] }).received);
        await expect
          .poll(messages)
          .toContainEqual(
            expect.objectContaining({ method: "ui/notifications/sandbox-proxy-ready" }),
          );
        const app = `<script>
        addEventListener('message',event=>{
          if(event.data?.probe==='flood'){
            for(let id=0;id<256;id++)parent.postMessage({jsonrpc:'2.0',id,method:'tools/call'},'*');
            parent.postMessage({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:0}},'*');
            parent.postMessage({jsonrpc:'2.0',id:'host-request',result:{}},'*');
            parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/request-teardown'},'*');
            parent.postMessage({jsonrpc:'2.0',id:256,method:'tools/call'},'*');
          }
          if(event.data?.id===256 && event.data?.error) top.postMessage({probe:'overload-error',error:event.data.error},'*');
        });
        top.postMessage({probe:'overload-app-ready'},'*');
      </script>`;
        await page.locator("#sandbox").evaluate(
          (frame, html) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage(
              {
                method: "ui/notifications/sandbox-resource-ready",
                params: { html, renderId: "overload" },
              },
              "*",
            ),
          app,
        );
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "overload-app-ready" }));
        await page
          .locator("#sandbox")
          .evaluate((frame) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage({ probe: "flood" }, "*"),
          );
        await expect.poll(messages).toContainEqual(
          expect.objectContaining({
            probe: "overload-error",
            error: expect.objectContaining({ code: -32000 }),
          }),
        );
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ method: "notifications/cancelled" }));
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ id: "host-request", result: {} }));
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ method: "ui/notifications/request-teardown" }));
      },
    );
  });

  it("retires visibly when priority traffic alone saturates admission", async () => {
    await suite.withPage(
      { serviceWorkers: "block", permissions: ["local-network-access"] },
      async ({ page }) => {
        const metadata = sandbox("");
        const source = new URL(metadata.sandboxUrl, suite.server.baseUrl);
        source.port = String(metadata.sandboxPort);
        // Test only: stall all acknowledgments so priority-only traffic
        // fills the bounded queue and the next message must retire it.
        await page.route("**/mcp-app-sandbox*", async (route) => {
          const response = await route.fetch();
          const original = await response.text();
          const marker = "port.onmessage = (reply) => {";
          expect(original).toContain(marker);
          await route.fulfill({ response, body: original.replace(marker, marker + " return;") });
        });
        await page.route("**/document-relay-priority-full", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<iframe id="sandbox" src="${source.href}"></iframe><script>
              window.received=[];
              addEventListener('message',event=>received.push(event.data));
            </script>`,
          }),
        );
        await page.goto(new URL("document-relay-priority-full", suite.server.baseUrl).href);
        const messages = () =>
          page.evaluate(() => (window as unknown as Window & { received: unknown[] }).received);
        await expect
          .poll(messages)
          .toContainEqual(
            expect.objectContaining({ method: "ui/notifications/sandbox-proxy-ready" }),
          );
        const app = `<script>
          addEventListener('message',event=>{
            if(event.data?.probe!=='flood')return;
            for(let id=0;id<256;id++)
              parent.postMessage({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}},'*');
            parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/request-teardown'},'*');
          });
          top.postMessage({probe:'priority-app-ready'},'*');
        </script>`;
        await page.locator("#sandbox").evaluate(
          (frame, html) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage(
              {
                method: "ui/notifications/sandbox-resource-ready",
                params: { html, renderId: "priority" },
              },
              "*",
            ),
          app,
        );
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "priority-app-ready" }));
        await page
          .locator("#sandbox")
          .evaluate((frame) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage({ probe: "flood" }, "*"),
          );
        await expect.poll(messages).toContainEqual(
          expect.objectContaining({
            method: "ui/notifications/sandbox-inner-navigated",
            params: { reason: "overload" },
          }),
        );
      },
    );
  });

  it("denies a running replacement even without the navigation teardown backstop", async () => {
    await suite.withPage(
      { serviceWorkers: "block", permissions: ["local-network-access"] },
      async ({ page }) => {
        const metadata = sandbox("");
        const source = new URL(
          buildSandboxHostPath({ frameDomains: [new URL(suite.server.baseUrl).origin] }),
          suite.server.baseUrl,
        );
        source.port = String(metadata.sandboxPort);
        // Test only: leave the navigated iframe mounted. This isolates the
        // document-port rule from pagehide/load revocation and frame removal.
        await page.route("**/mcp-app-sandbox*", async (route) => {
          const response = await route.fetch();
          const original = await response.text();
          expect(original).toContain('const revokeBridge = (reason = "navigation") => {');
          expect(original).toContain("const id = ++challengeId;");
          expect(original).toContain(
            `innerPort?.postMessage({type:"openclaw:relay-delivery",data:event.data,origin:location.origin});`,
          );
          await route.fulfill({
            response,
            body: original
              .replace(
                'const revokeBridge = (reason = "navigation") => {',
                'const revokeBridge = (reason = "navigation") => { return;',
              )
              .replace(
                "const id = ++challengeId;",
                `if(data?.id==="replacement-request")window.parent.postMessage({probe:"replacement-admission-attempt"},"*"); const id = ++challengeId;`,
              )
              .replace(
                `innerPort?.postMessage({type:"openclaw:relay-delivery",data:event.data,origin:location.origin});`,
                `innerPort?.postMessage({type:"openclaw:relay-delivery",data:event.data,origin:location.origin}); if(event.data?.probe==="queued-reply")window.parent.postMessage({probe:"host-delivery-attempt"},"*");`,
              ),
          });
        });
        await page.route("**/document-relay-port-proof", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<iframe id="sandbox" src="${source.href}"></iframe><script>
              window.received=[];
              addEventListener('message',event=>received.push(event.data));
            </script>`,
          }),
        );
        await page.route("**/document-relay-port-replacement", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<script>
              top.postMessage({probe:'replacement-executed'},'*');
              addEventListener('message',event=>top.postMessage({probe:'replacement-received',data:event.data},'*'));
              parent.postMessage({jsonrpc:'2.0',id:'replacement-request',method:'tools/call'},'*');
            </script>`,
          }),
        );
        await page.goto(new URL("document-relay-port-proof", suite.server.baseUrl).href);
        const messages = () =>
          page.evaluate(() => (window as unknown as Window & { received: unknown[] }).received);
        await expect
          .poll(messages)
          .toContainEqual(
            expect.objectContaining({ method: "ui/notifications/sandbox-proxy-ready" }),
          );
        const replacement = new URL("document-relay-port-replacement", suite.server.baseUrl).href;
        const app = `<script>
          addEventListener('message',event=>{
            if(event.data?.probe==='navigate')location=${JSON.stringify(replacement)};
          });
          top.postMessage({probe:'port-app-ready'},'*');
        </script>`;
        await page.locator("#sandbox").evaluate(
          (frame, html) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage(
              {
                method: "ui/notifications/sandbox-resource-ready",
                params: { html, renderId: "port" },
              },
              "*",
            ),
          app,
        );
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "port-app-ready" }));
        await page
          .locator("#sandbox")
          .evaluate((frame) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage({ probe: "navigate" }, "*"),
          );
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "replacement-executed" }));
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "replacement-admission-attempt" }));
        await page
          .locator("#sandbox")
          .evaluate((frame) =>
            (frame as HTMLIFrameElement).contentWindow?.postMessage({ probe: "queued-reply" }, "*"),
          );
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "replacement-executed" }));
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "host-delivery-attempt" }));
        const observed = await messages();
        expect(observed).not.toContainEqual(expect.objectContaining({ id: "replacement-request" }));
        expect(observed).not.toContainEqual(
          expect.objectContaining({ probe: "replacement-received" }),
        );
        expect(observed).not.toContainEqual(
          expect.objectContaining({ method: "ui/notifications/sandbox-inner-navigated" }),
        );
      },
    );
  });

  it("delivers to the installed App but not a replacement document", async () => {
    await suite.withPage(
      { serviceWorkers: "block", permissions: ["local-network-access"] },
      async ({ page }) => {
        // Match the Web Crypto API surface of a plain-HTTP LAN origin.
        await page.addInitScript(() => {
          Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined });
        });
        const metadata = sandbox("");
        const source = new URL(
          buildSandboxHostPath({
            blockDescendantFrames: true,
            frameDomains: [new URL(suite.server.baseUrl).origin],
          }),
          suite.server.baseUrl,
        );
        source.port = String(metadata.sandboxPort);
        const sandboxResponse = await page.request.get(source.href);
        expect(sandboxResponse.headers()["content-security-policy"]).toContain(
          `frame-src ${new URL(suite.server.baseUrl).origin}`,
        );
        await page.route("**/document-relay-proof", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<iframe id="sandbox" src="${source.href}"></iframe><script>
              window.received=[];
              addEventListener('message',e=>received.push(e.data));
            </script>`,
          }),
        );
        await page.route("**/document-relay-replacement*", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<script>
              if (location.search.includes('control')) {
                parent.postMessage({probe:'control-replacement-ready'},'*');
              } else {
                parent.postMessage({probe:'replacement-ready'},'*');
                addEventListener('message',e=>parent.postMessage({probe:'replacement-received',data:e.data},'*'));
                parent.postMessage({jsonrpc:'2.0',id:'replacement-request',method:'tools/call'},'*');
              }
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
        // Positive control: this destination runs in an opaque script-enabled
        // frame, and the proxy's frame-src above explicitly permits its origin.
        await page.evaluate((url) => {
          const control = document.createElement("iframe");
          control.sandbox.add("allow-scripts");
          control.src = url;
          document.body.append(control);
        }, new URL("document-relay-replacement?control=1", suite.server.baseUrl).href);
        await expect
          .poll(messages)
          .toContainEqual(expect.objectContaining({ probe: "control-replacement-ready" }));
        const app = `<script>
          const nativePortPost=MessagePort.prototype.postMessage;
          MessagePort.prototype.postMessage=function(...args){
            top.postMessage({probe:'private-port-exposed',packet:args[0]?.type},'*');
            return nativePortPost.apply(this,args);
          };
          const replyContext=[];
          const nativeDispatch=window.dispatchEvent;
          window.dispatchEvent=function(event){
            replyContext.push(["dispatch",window.event===undefined]);
            if(event.data?.nonce)parent.postMessage({probe:'nonce-leaked'},'*');
            return nativeDispatch.call(this,event);
          };
          const NativeMessageEvent=window.MessageEvent;
          window.MessageEvent=function(type,options){
            replyContext.push(["constructor",window.event===undefined]);
            if(options?.data?.nonce)parent.postMessage({probe:'nonce-leaked'},'*');
            return new NativeMessageEvent(type,options);
          };
          addEventListener('message',e=>{
            parent.postMessage({probe:'app-received',replyContext,data:e.data,sourceIsParent:e.source===parent,origin:e.origin},'*');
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
            replyContext: [
              ["constructor", true],
              ["dispatch", true],
            ],
            sourceIsParent: true,
            origin: source.origin,
          }),
        );
        expect(await messages()).not.toContainEqual(
          expect.objectContaining({ probe: "nonce-leaked" }),
        );
        expect(await messages()).not.toContainEqual(
          expect.objectContaining({ probe: "private-port-exposed" }),
        );
        await page.locator("#sandbox").evaluate((frame) => {
          const proxy = (frame as HTMLIFrameElement).contentWindow;
          proxy?.postMessage({ probe: "navigate" }, "*");
          proxy?.postMessage({ probe: "queued-reply" }, "*");
        });
        await expect.poll(messages).toContainEqual(
          expect.objectContaining({
            method: "ui/notifications/sandbox-inner-navigated",
            params: { reason: "navigation" },
          }),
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
