import { createServer } from "node:http";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { useAutoCleanupTempDirTracker } from "../test-support.js";
import * as control from "./browser-control-state.js";
import { browserLoginForm } from "./browser-login-form.js";
import * as state from "./browser-runtime-state.js";
import { resolveBrowserConfig } from "./browser/config.js";
import { withChromiumPage } from "./browser/pw-chromium.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
});

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "binds the card to a single document and clears only edited sign-in controls",
  async () => {
    let posts = 0;
    let challenge = false;
    const form =
      '<iframe></iframe><form method="post"><input name="user"><input hidden name="extra"><input type="password" autocomplete="current-password" name="pass"><button name="action" value="login">Sign in</button></form>';
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      if (request.method !== "POST") {
        if (request.url === "/account") {
          response.setHeader("Set-Login", "logged-in").end("<h1>Account</h1>");
        } else if (request.url === "/verify") {
          response.end("<p>Approve on your phone</p>");
        } else if (challenge) {
          challenge = false;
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
          if (fields.get("pass") === "needs-code" || fields.get("pass") === "needs-approval") {
            challenge = fields.get("pass") === "needs-code";
            response.writeHead(303, { Location: challenge ? "/" : "/verify" }).end();
            return;
          }
          if (
            fields.get("user") === "member" &&
            fields.get("pass") === "test-only" &&
            fields.get("action") === "login"
          ) {
            response.writeHead(303, { Location: "/account" }).end();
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
          const currentLogin = vi.spyOn(state, "browserLoginForSession").mockReturnValue(login);
          await page.goto(`http://127.0.0.1:${port}/`);
          const request = (body?: unknown) =>
            browserLoginForm(sessionKey, body ? "submit" : "prepare", body, () => {});
          const prepare = async (password = "test-only") => {
            const view = await request();
            if (!view || !("publicKey" in view) || typeof view.publicKey !== "string") {
              throw new Error("Expected a private form");
            }
            const key = await crypto.subtle.importKey(
              "jwk",
              { kty: "RSA", e: "AQAB", n: view.publicKey },
              { name: "RSA-OAEP", hash: "SHA-256" },
              false,
              ["encrypt"],
            );

            const answers = await Promise.all(
              ["member", password].map(async (value, i) => {
                const encrypted = await crypto.subtle.encrypt(
                  { name: "RSA-OAEP", label: Buffer.from(id + ":" + i) },
                  key,
                  Buffer.from(value),
                );
                return Buffer.from(encrypted).toString("base64");
              }),
            );
            return { id, answers };
          };
          await page
            .locator("[name=pass]")
            .evaluate((el) => el.setAttribute("autocomplete", "new-password"));
          await page.locator("button").evaluate((el) => {
            el.textContent = "Create account";
          });
          expect(await request()).toBeNull();
          await page.reload();
          const stale = await prepare();
          await page.reload();
          expect(await request(stale)).toBeNull();
          const changed = await prepare();
          await page.locator("form").evaluate((el) => el.setAttribute("action", "/changed"));
          expect(await request(changed)).toBeNull();
          expect(posts).toBe(0);
          await page.reload();
          const wrong = await prepare("incorrect");
          expect(await request(wrong)).toBeNull();
          expect(await page.getByText("Could not sign in").isVisible()).toBe(true);
          expect(await request(wrong)).toBeNull();
          expect(posts).toBe(1);
          await page.goto(`http://127.0.0.1:${port}/`);
          await browserLoginForm(sessionKey, "view", undefined, () => {});
          await page.evaluate(() => {
            document.body.insertAdjacentHTML(
              "beforeend",
              '<input name="username"><input type="tel" name="code"><input name="otp" inputmode="numeric"><input name="username" value="member"><input type="email" name="contact"><input type="email" name="delivery"><form><input name="code" placeholder="Discount"></form><form><input type="email" name="identifier" autocomplete="email"><input type="password" autocomplete="current-password"></form>',
            );
          });
          await page.locator("[name=contact]").evaluate((input) => {
            if (input instanceof HTMLInputElement) {
              input.value = "billing@example.test";
            }
          });
          await page.locator("[name=username]").first().fill("unfinished");
          await page.locator("[name=delivery]").fill("delivery@example.test");
          await page
            .locator("form")
            .first()
            .evaluate((loginForm) => {
              loginForm.insertAdjacentHTML(
                "beforeend",
                '<input name="shipping" autocomplete="street-address">',
              );
            });
          await page.locator("[name=shipping]").fill("Sample Street");
          await page.locator("[name=otp]").fill("987654");
          await page.locator("[type=tel]").fill("123456");
          await page.getByPlaceholder("Discount").fill("discount");
          await page
            .locator("[name=user]")
            .evaluate((input) => input.setAttribute("name", "email"));
          await page.locator("[name=pass]").evaluate((input) => {
            input.removeAttribute("autocomplete");
            input.setAttribute("type", "text");
          });
          await page
            .locator("[name=identifier] + input")
            .evaluate((input) => input.setAttribute("type", "text"));
          await page.locator("[name=identifier] + input").fill("revealed-password");
          await page.locator("[name=email]").fill("member@example.test");
          await page.locator("[name=identifier]").fill("member@example.test");
          await page.locator("[name=pass]").fill("test-only");
          await login.clearInputs?.();
          expect.soft(await page.locator("[name=username]").last().inputValue()).toBe("member");
          expect
            .soft(await page.locator("[name=contact]").inputValue())
            .toBe("billing@example.test");
          expect
            .soft(await page.locator("[name=delivery]").inputValue())
            .toBe("delivery@example.test");
          expect.soft(await page.locator("[type=tel]").inputValue()).toBe("");
          expect.soft(await page.getByPlaceholder("Discount").inputValue()).toBe("discount");
          expect.soft(await page.locator("[name=email]").inputValue()).toBe("");
          expect.soft(await page.locator("[name=identifier]").inputValue()).toBe("");
          expect.soft(await page.locator("[name=identifier] + input").inputValue()).toBe("");
          expect.soft(await page.locator("[name=otp]").inputValue()).toBe("");
          expect.soft(await page.locator("[name=shipping]").inputValue()).toBe("Sample Street");

          expect(await page.locator("[name=username]").first().inputValue()).toBe("");
          expect(await page.locator("[name=pass]").inputValue()).toBe("");
          await page.reload();
          expect.soft(await request(await prepare("needs-approval"))).toBeNull();
          expect(await page.getByText("Approve on your phone").isVisible()).toBe(true);
          await page.goto(`http://127.0.0.1:${port}/`);
          expect.soft(await request(await prepare("needs-code"))).toBeNull();
          const verification: state.BrowserLoginRequest = { ...login, clearInputs: undefined };
          currentLogin.mockReturnValue(verification);
          await browserLoginForm(sessionKey, "view", undefined, () => {});
          const code = page.frameLocator("iframe").locator("[name=code]");
          await code.fill("123456");
          await verification.clearInputs?.();
          expect(await code.inputValue()).toBe("");
          await page.goto(`http://127.0.0.1:${port}/`);
          expect(await request(await prepare())).toEqual({ readyToCheck: true });
          expect(await page.getByRole("heading", { name: "Account" }).isVisible()).toBe(true);
          expect(posts).toBe(4);
        },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  45000,
);
