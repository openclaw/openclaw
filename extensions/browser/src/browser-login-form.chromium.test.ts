import { createServer } from "node:http";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { useAutoCleanupTempDirTracker } from "../test-support.js";
import * as control from "./browser-control-state.js";
import { browserLoginForm, clearLoginInputs } from "./browser-login-form.js";
import { refreshBrowserLoginTimeout } from "./browser-login.js";
import * as state from "./browser-runtime-state.js";
import { resolveBrowserConfig } from "./browser/config.js";
import { withChromiumPage } from "./browser/pw-chromium.test-support.js";
import { initializeBrowserSessionTabStore } from "./browser/session-tab-store.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
});

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "submits supported forms across normal redirects, keeps failures/2FA private, and clears sensitive inputs",
  async () => {
    let posts = 0;
    const form =
      '<form method="post"><input name="user"><input hidden name="extra"><input type="password" name="pass"><button name="action" value="login">Sign in</button></form>';
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      if (request.method !== "POST") {
        if (request.url === "/dashboard") {
          response.end('<h1>Dashboard</h1><input type="text" placeholder="Search">');
        } else if (request.url === "/logged-out") {
          response.setHeader("Set-Login", "logged-out").end("<p>Signed out</p>");
        } else if (request.url === "/challenge") {
          response.end('<iframe srcdoc="&lt;input name=code maxlength=6&gt;"></iframe>');
        } else {
          response.end(form);
        }
        return;
      }
      posts++;
      let data = "";
      request
        .setEncoding("utf8")
        .on("data", (chunk) => {
          data += chunk;
        })
        .on("end", () => {
          const fields = new URLSearchParams(data);
          if (fields.get("pass") === "needs-code") {
            response.writeHead(303, { Location: "/challenge" }).end();
            return;
          }
          if (fields.get("pass") === "logged-out") {
            response.writeHead(303, { Location: "/logged-out" }).end();
            return;
          }
          if (
            fields.get("user") === "member" &&
            fields.get("pass") === "test-only" &&
            fields.get("action") === "login"
          ) {
            response.writeHead(303, { Location: "/dashboard" }).end();
          } else {
            response.end('<p>Could not sign in</p><a href="/logout/help">Help</a>');
          }
        });
    });
    const port = await listenOnLoopback(server);
    try {
      await withChromiumPage(
        dirs.make("sign-in-"),
        "",
        async ({ page, target: { cdpUrl, targetId } }) => {
          const profile = "openclaw",
            sessionKey = "agent:main:chat",
            id = "sign-in";
          const resolved = resolveBrowserConfig({
            profiles: { openclaw: { cdpUrl, color: "#FF4500" } },
            ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
          });
          vi.spyOn(control, "getBrowserControlState").mockReturnValue({
            resolved,
            port: 0,
            profiles: new Map(),
          });
          const capture = vi.fn<PluginRuntime["system"]["captureSessionEventTarget"]>();
          const login: state.BrowserLoginRequest = {
            id,
            origin: `http://127.0.0.1:${port}`,
            sessionKey,
            agentId: "main",
            expectedTarget: await capture("main", sessionKey),
            tab: { profile, targetId, target: "host" },
          };
          const runtime = initializeBrowserSessionTabStore({
            state: {
              openKeyedStore: (options) => createPluginStateKeyedStoreForTests("browser", options),
            },
            system: {
              captureSessionEventTarget: capture,
              enqueueSessionEvent: () => ({
                id,
                cancel: () => false,
                accepted: Promise.resolve({ ok: true }),
                settled: Promise.resolve({
                  status: "completed",
                  executionStarted: true,
                  delivered: true,
                }),
              }),
            },
          });
          runtime.loginRequests = new Map([[targetId, login]]);

          const submit = (password = "test-only") =>
            browserLoginForm(sessionKey, "submit", { id, username: "member", password }, () => {});

          await page.goto(`http://127.0.0.1:${port}/login`);
          expect(await browserLoginForm(sessionKey, "prepare", undefined, () => {})).toEqual({
            canSubmit: true,
          });

          await page
            .locator("[name=pass]")
            .evaluate((el) => el.setAttribute("autocomplete", "new-password"));
          expect(await browserLoginForm(sessionKey, "prepare", undefined, () => {})).toBeNull();

          await page.reload();
          await page
            .locator("form")
            .evaluate((el) => el.setAttribute("action", "https://other.example/login"));
          expect(await submit()).toBeNull();
          expect(posts).toBe(0);

          await page.reload();
          expect(await submit("incorrect")).toBeNull();
          expect(await page.getByText("Could not sign in").isVisible()).toBe(true);

          await page.goto(`http://127.0.0.1:${port}/login`);
          expect(await submit("logged-out")).toBeNull();

          await page.goto(`http://127.0.0.1:${port}/login`);
          expect(await submit("needs-code")).toBeNull();
          const code = page.frameLocator("iframe").locator("[name=code]");
          await code.fill("123456");
          await clearLoginInputs(login.tab);
          expect(await code.inputValue()).toBe("");

          await page.goto(`http://127.0.0.1:${port}/login`);
          await page.evaluate(() => {
            document.body.insertAdjacentHTML(
              "beforeend",
              '<input name="passengerName" value="Test traveler"><input name="shipping" value="123 Main St"><input name="otp" value="654321">',
            );
          });
          await page.locator("[name=user]").fill("test member");
          await page.locator("[name=pass]").fill("secret-pw");
          await page.locator("[name=pass]").evaluate((input) => input.setAttribute("type", "text"));
          await clearLoginInputs(login.tab);
          expect.soft(await page.locator("[name=user]").inputValue()).toBe("");
          expect(await page.locator("[name=pass]").inputValue()).toBe("");
          expect(await page.locator("[name=otp]").inputValue()).toBe("");
          expect(await page.locator("[name=shipping]").inputValue()).toBe("123 Main St");
          expect(await page.locator("[name=passengerName]").inputValue()).toBe("Test traveler");

          await page.goto(`http://127.0.0.1:${port}/login`);
          expect(await submit()).toEqual({ readyToCheck: true });
          expect(await page.getByRole("heading", { name: "Dashboard" }).isVisible()).toBe(true);
          expect(posts).toBe(4);

          await page.goto(`http://127.0.0.1:${port}/login`);
          page.context().on("dialog", () => {});
          await page.evaluate(() => {
            document.forms[0]?.addEventListener("submit", (event) => {
              event.preventDefault();
              window.alert("Check the form");
            });
          });
          const opened = page.waitForEvent("dialog");
          const attempt = submit();
          const dialog = await opened;
          try {
            await expect.poll(() => login.submitting).toBe(false);
          } finally {
            await dialog.dismiss().catch(() => {});
          }
          expect(await attempt).toBeNull();

          login.manual = true;
          await page.locator("[name=user]").evaluate((input) => {
            input.setAttribute("type", "email");
            input.setAttribute("name", "identifier");
          });
          await page.locator("[name=identifier]").fill("member@example.test");
          await page.locator("[name=pass]").fill("test password");
          await page.evaluate(() => {
            document.body.insertAdjacentHTML("beforeend", '<input name="totp" value="123456">');
            const challenge = document.body.appendChild(document.createElement("div"));
            challenge.attachShadow({ mode: "open" }).innerHTML =
              '<input name="code" value="654321">';
          });
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            refreshBrowserLoginTimeout(login);
            await vi.advanceTimersToNextTimerAsync();
          } finally {
            vi.useRealTimers();
          }
          await expect.poll(() => state.browserLoginForTab(targetId)).toBeUndefined();
          expect.soft(await page.locator("[name=pass]").inputValue()).toBe("");
          expect.soft(await page.locator("[name=identifier]").inputValue()).toBe("");
          expect(await page.locator("[name=totp]").inputValue()).toBe("");
          expect(await page.locator("[name=code]").inputValue()).toBe("");
        },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  45000,
);
