import { createServer } from "node:http";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { useAutoCleanupTempDirTracker } from "../test-support.js";
import * as control from "./browser-control-state.js";
import { browserLoginForm } from "./browser-login-form.js";
import * as state from "./browser-runtime-state.js";
import { resolveBrowserConfig } from "./browser/config.js";
import { withChromiumPage } from "./browser/pw-chromium.test-support.js";
import { ensurePageState, getPageForTargetId } from "./browser/pw-session.js";
import { withSnapshotFrameGuard } from "./browser/pw-snapshot-page.js";
import { traceStartViaPlaywright } from "./browser/pw-tools-core.trace.js";
import { type BrowserPageObservation, withBrowserRequestScope } from "./browser/request-scope.js";
import { runRoute } from "./browser/routes/agent-route.test-support.js";
import { registerBrowserAgentSnapshotRoutes } from "./browser/routes/agent.snapshot.js";
import { createBrowserRouteApp } from "./browser/routes/test-helpers.js";
import { createBrowserRouteContext } from "./browser/server-context.js";
import { initializeBrowserSessionTabStore } from "./browser/session-tab-store.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
});

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "only treats an email field as sign-in on open when marked as a username",
  async () => {
    await withChromiumPage(
      dirs.make("sign-in-"),
      '<main><h1>Newsletter</h1><form method="post"><input type="email" name="email"></form></main>',
      async ({ page }) => {
        const probe = async () => {
          const observed: BrowserPageObservation = {
            read: false,
            startedOrOpened: false,
            signInForm: "probe",
          };
          await withBrowserRequestScope({ observed }, () =>
            withSnapshotFrameGuard({ page, run: async () => "" }),
          );
          return observed.signInForm;
        };
        expect(await probe()).toBe(false);
        await page
          .locator("input")
          .evaluate((input) => input.setAttribute("autocomplete", "username"));
        expect(await probe()).toBe(true);
      },
    );
  },
);

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "binds private answers to one form and never submits during a trace",
  async () => {
    let posts = 0;
    let outcome = '<a href="/">Retry</a>';
    const server = createServer((request, response) => {
      if (request.url === "/step") {
        setTimeout(() => response.end("ready"), 150);
        return;
      }
      if (request.method === "POST") {
        posts++;
        request.resume();
        response.setHeader("Content-Type", "text/html").end(
          posts === 1
            ? `<main></main><script>fetch("/step").then(() => {
                document.querySelector("main").innerHTML = '<form method="post"><input name="code" autocomplete="one-time-code"></form>';
              });</script>`
            : outcome,
        );
        return;
      }
      request.resume();
      response
        .setHeader("Content-Type", "text/html")
        .end('<form method="post"><input type="password" name="pass"></form>');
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
            sessionKey,
            agentId: "main",
            expectedTarget: await capture("main", sessionKey),
            tab: { profile, targetId, target: "host" },
          });
          await page.goto(`http://127.0.0.1:${port}/`);
          const request = (body?: unknown) => browserLoginForm(sessionKey, body, () => {});
          const prepare = async () => {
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
            const answer = await crypto.subtle.encrypt(
              { name: "RSA-OAEP", label: Buffer.from("0") },
              key,
              Buffer.from("synthetic"),
            );
            return { id, answers: [Buffer.from(answer).toString("base64")] };
          };
          const stale = await prepare();
          await page.reload();
          await expect(request(stale)).rejects.toThrow();
          expect(posts).toBe(0);
          const valid = await prepare();
          await expect(Promise.all([request(valid), request()])).resolves.toMatchObject([
            { inputs: ["one-time-code"] },
            { id },
          ]);
          await expect(request(await prepare())).resolves.toEqual({ id });
          expect(posts).toBe(2);
          const submitTo = async (html: string) => {
            outcome = html;
            await page.goto(`http://127.0.0.1:${port}/`);
            return request(await prepare());
          };
          for (const ambiguous of [
            "<p>Approve on your phone</p>",
            "<main><h1>Verify your identity</h1><p>Approve on your phone</p></main>",
            "<main><h1>Account</h1><p>Order 47</p></main>",
            '<div role="alert">Try again</div><form method="post"><input type="password" name="pass"></form>',
            '<footer><form method="post"><input type="email" name="subscribe"></form></footer>',
          ]) {
            expect.soft(await submitTo(ambiguous)).toEqual({ id });
          }
          await expect(
            submitTo("<main><h1>Account</h1><p>Current order</p><strong>47</strong></main>"),
          ).resolves.toMatchObject({ submitted: true });
          await page.goto(`http://127.0.0.1:${port}/`);
          const beforeTrace = posts;
          const pending = await prepare();
          await traceStartViaPlaywright({ cdpUrl, cdpPolicy: {}, targetId });
          await expect(request(pending)).resolves.toEqual({ id, recording: true });
          expect(posts).toBe(beforeTrace);
        },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  30000,
);

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "keeps private activity and the operator view out of retained browser data",
  async () => {
    const server = createServer((_req, res) =>
      res.setHeader("Content-Type", "text/html").end("<p>Sample</p>"),
    );
    const port = await listenOnLoopback(server);
    try {
      await withChromiumPage(
        dirs.make("private-"),
        "",
        async ({ target: { cdpUrl, targetId } }) => {
          const runtime = initializeBrowserSessionTabStore({
            state: {
              openKeyedStore: (options) => createPluginStateKeyedStoreForTests("browser", options),
            },
          });
          const profile = "openclaw";
          const page = await getPageForTargetId({ cdpUrl, cdpPolicy: {}, targetId });
          const observed = ensurePageState(page);
          const visit = async (marker: string, tab = page) => {
            await tab.goto(`http://127.0.0.1:${port}/${marker}`);
            const error = tab.waitForEvent("pageerror");
            await tab.evaluate((name) => {
              console.info(name);
              setTimeout(() => {
                throw new Error(name);
              }, 0);
            }, marker);
            await error;
          };
          await visit("before-entry");
          const viewer = new AbortController().signal;
          const capture = vi.fn<PluginRuntime["system"]["captureSessionEventTarget"]>();
          runtime.loginRequests = new Map([
            [
              targetId,
              {
                id: "request",
                sessionKey: "agent:main:chat",
                agentId: "main",
                tab: { target: "host", profile, targetId },
                viewer,
                expectedTarget: await capture("main", "agent:main:chat"),
              },
            ],
          ]);
          await visit("during-entry");
          const other = await page.context().newPage();
          await visit("other-tab", other);
          const activity = ensurePageState(other);
          expect.soft(activity.console.at(-1)?.text).toBe("other-tab");
          expect.soft(activity.errors.at(-1)?.message).toBe("other-tab");
          await other.close();
          const routes = createBrowserRouteApp();
          const browser = {
            port: 0,
            profiles: new Map(),
            resolved: resolveBrowserConfig({
              profiles: { openclaw: { cdpUrl, color: "#FF4500", attachOnly: true } },
              ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
            }),
          };
          registerBrowserAgentSnapshotRoutes(
            routes.app,
            createBrowserRouteContext({ getState: () => browser }),
          );
          const shot = await runRoute(routes.postHandlers.get("/screenshot"), {
            query: { profile, operatorInput: false },
            body: { targetId },
            requester: { operatorUi: true, signal: viewer, isCurrent: () => true },
          });
          expect.soft(shot.body).not.toHaveProperty("path");
          runtime.loginRequests.delete(targetId);
          await visit("after-entry");
          for (const records of [
            observed.console,
            observed.errors,
            observed.readNetworkRequests?.(),
          ]) {
            const text = JSON.stringify(records);
            expect(text).toContain("before-entry");
            expect(text).toContain("after-entry");
            expect.soft(text).not.toContain("during-entry");
          }
        },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  30000,
);
