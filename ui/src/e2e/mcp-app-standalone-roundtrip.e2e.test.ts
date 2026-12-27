import { createServer } from "node:http";
import { chromium } from "playwright";
import { expect, inject, it } from "vitest";
import { createSandboxHostHttpServer } from "../../../src/gateway/mcp-app-sandbox-http.js";
import {
  issueTicket,
  mocks,
  policyContext,
  resetStandaloneMcpAppTestState,
  runtime,
  startStandaloneHttp,
  view,
} from "../../../src/gateway/mcp-app-standalone.http.test-support.js";
import { listenLoopback } from "../../../test/helpers/gateway-integration-fixtures.js";
import { readMcpAppModule } from "../test-helpers/mcp-app-conformance-fixture.ts";

it("connects the MCP Apps SDK through the Gateway sandbox and reads a resource", async () => {
  resetStandaloneMcpAppTestState();
  await using sandbox = createSandboxHostHttpServer();
  const sandboxPort = Number(new URL(await listenLoopback(sandbox)).port);
  const sdk = await readMcpAppModule();
  // Serve the real SDK like the conformance fixture, without relying on Playwright
  // intercepting a module request from a newly attached sandbox frame.
  await using sdkServer = createServer((request, response) => {
    if (request.url !== "/app.js") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "text/javascript; charset=utf-8",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    response.end(sdk);
  });
  const sdkOrigin = await listenLoopback(sdkServer);
  const appView = {
    ...view,
    csp: { resourceDomains: [sdkOrigin] },
    html: `<!doctype html><p id="input"></p><p id="result"></p><p id="resource"></p>
<script type="module">
import { App } from "${sdkOrigin}/app.js";
const app = new App({ name: "Roundtrip", version: "1.0.0" });
app.ontoolinput = ({ arguments: args }) => document.querySelector("#input").textContent = args.city;
app.ontoolresult = ({ content }) => document.querySelector("#result").textContent = content[0].text;
await app.connect();
const response = await app.readServerResource({ uri: "ui://demo/state" });
document.querySelector("#resource").textContent = response.contents[0].text;
</script>`,
  };
  mocks.getMcpAppViewLease.mockReturnValue(appView);
  const { ticket } = issueTicket({ sessionKey: runtime.sessionKey, view: appView });
  const { executablePath, wsEndpoint } = inject("controlUiE2eChromium");
  await using browser = wsEndpoint
    ? await chromium.connect(wsEndpoint, { timeout: 30_000 })
    : await chromium.launch({ executablePath });
  const gateway = await startStandaloneHttp({ sandboxPort, policyContext });
  try {
    await using context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${gateway.origin}/__openclaw__/mcp-app#${ticket}`);
    const app = page.frameLocator("iframe").frameLocator("iframe");
    await expect
      .poll(() => app.locator("#input, #result, #resource").allTextContents(), { timeout: 10_000 })
      .toEqual(["Paris", "sunny", "demo:ui://demo/state"]);
    expect(runtime.readResource).toHaveBeenCalledOnce();
  } finally {
    await gateway.close();
  }
});
