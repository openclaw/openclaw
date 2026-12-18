import { createServer } from "node:http";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { useAutoCleanupTempDirTracker } from "../test-support.js";
import * as control from "./browser-control-state.js";
import { browserLoginForm, clearBrowserLoginInputs } from "./browser-login-form.js";
import * as state from "./browser-runtime-state.js";
import { resolveBrowserConfig } from "./browser/config.js";
import { withChromiumPage } from "./browser/pw-chromium.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
});

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "binds the card to a single document and returns the tab only after sign-in",
  async () => {
    let posts = 0;
    const form =
      '<iframe></iframe><form method="post"><input name="user"><input hidden name="extra"><input type="password" name="pass"><button name="action" value="login">Sign in</button></form>';
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      if (request.method !== "POST") {
        response.end(form);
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
          response.end(
            fields.get("user") === "member" &&
              fields.get("pass") === "test-only" &&
              fields.get("action") === "login"
              ? '<a href="/logout">Sign out</a>'
              : form,
          );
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
          vi.spyOn(state, "browserLoginForSession").mockReturnValue({
            id,
            origin: `http://127.0.0.1:${port}`,
            sessionKey,
            agentId: "main",
            expectedTarget: await capture("main", sessionKey),
            tab: { profile, targetId, target: "host" },
          });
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
          expect(await request(wrong)).toBeNull();
          expect(posts).toBe(1);
          await page.locator("[name=user]").fill("unfinished");
          await page.locator("[name=pass]").fill("test-only");
          const pending = state.browserLoginForSession(sessionKey);
          if (!pending) {
            throw new Error("Expected pending sign-in");
          }
          await page.evaluate(() => {
            document.body.insertAdjacentHTML(
              "beforeend",
              '<form><input name="username"></form><input type="email"><form><input type="email" name="contact" value="billing@example.test"></form>',
            );
          });
          await page.locator("[name=username]").fill("unfinished");
          await page.locator("[type=email]").first().fill("unused@example.test");
          await clearBrowserLoginInputs(pending);
          expect.soft(await page.locator("[name=username]").inputValue()).toBe("");
          expect
            .soft(await page.locator("[name=contact]").inputValue())
            .toBe("billing@example.test");
          expect(await page.locator("[type=email]").first().inputValue()).toBe("");
          expect(await page.locator("[name=user]").inputValue()).toBe("");
          expect(await page.locator("[name=pass]").inputValue()).toBe("");
          expect(await request(await prepare())).toEqual({ submitted: true });
          expect(posts).toBe(2);
        },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  45000,
);
