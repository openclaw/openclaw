import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { pathForSession } from "../app-session-path-builder.ts";
import { recordControlUiE2eFailureFacts } from "../test-helpers/control-ui-e2e-diagnostics.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { readOutboxQueue } from "./chat-outbox-payloads.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

const suite = createControlUiE2eSuite({ name: "Snapshot route admission" });
const id = "b1c2cd3c-1234-4321-9876-123456789abc";
const sessionKey = `agent:main:chat:${id}`;
const transcript = "The cached conversation is ready before route resolution.";
const row = createControlUiSessionRow(sessionKey, "Snapshot conversation", 1);

async function openCachedRoute(page: Page, afterInitScript?: string) {
  const gateway = await installMockGateway(
    page,
    {
      subscriptionInitialHistory: false,
      sessionKey,
      authMethod: "trusted-proxy",
      authMode: "trusted-proxy",
      sessions: [],
      heldMethods: ["sessions.resolve", "chat.startup", "chat.send"],
      sessionTranscripts: {
        [sessionKey]: { messages: [{ role: "assistant", content: transcript }] },
      },
      methodResponses: {
        "sessions.describe": { session: row },
        "sessions.resolve": { ok: true, ...row },
      },
    },
    afterInitScript ? { afterInitScript } : {},
  );
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await gateway.waitForRequest("chat.startup");
  await gateway.resolveDeferred("chat.startup");
  await page.getByText(transcript, { exact: true }).waitFor();
  await page.waitForFunction(() =>
    Object.keys(localStorage).some((key) => key.startsWith("openclaw.control.bootRecord.v1:")),
  );
  await page.evaluate(async () => {
    const pane = document.querySelector(".chat-pane-cache__pane--active");
    await Reflect.get(pane!, "sessionSnapshotStore").flush();
  });
  return gateway;
}

suite.define(() => {
  it("keeps live metadata actions available while only message delivery waits for confirmation", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openCachedRoute(page);
        await page.goto(new URL(`/chat/main/${id}`, suite.server.baseUrl).href);
        await page.getByText(transcript, { exact: true }).waitFor();
        await gateway.waitForRequest("sessions.resolve");
        await gateway.waitForRequest("chat.startup");
        await gateway.resolveDeferred("chat.startup", {
          messages: [{ role: "assistant", content: transcript }],
          sessionInfo: { ...row, unread: true, sharingRole: "owner" },
        });
        const pane = page.locator(".chat-pane-cache__pane--active");
        await pane
          .getByText("Snapshot conversation", { exact: true })
          .filter({ visible: true })
          .first()
          .waitFor();
        await pane.locator(".chat-header-session-menu__trigger").click();
        const rename = page.getByRole("menuitem", { name: "Rename…", exact: true });
        expect(await rename.isEnabled()).toBe(true);
        await rename.click();
        const name = pane.locator(".chat-pane__session-title-input");
        await name.fill("Renamed from live metadata");
        await name.press("Enter");
        const patch = await gateway.waitForRequest("sessions.patch");
        expect(patch.params).toMatchObject({
          key: sessionKey,
          expectedSessionId: row.sessionId,
          label: "Renamed from live metadata",
        });
        expect(await pane.locator(".chat-send-btn--send").isDisabled()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
        await pane.locator(".chat-header-session-menu__trigger").click();
        expect(await rename.isEnabled()).toBe(true);
      },
    );
  });

  it("rejects stale route confirmation across reconnect while cached rows are admitted", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openCachedRoute(page);
        await page.goto(new URL(`/chat/main/${id}`, suite.server.baseUrl).href);
        await page.getByText(transcript, { exact: true }).waitFor();
        await gateway.waitForRequest("sessions.resolve");
        const composer = page.locator(
          ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
        );
        await composer.fill("Keep this draft across route admission reconnect");
        const connects = (await gateway.getRequests("connect")).length;
        await gateway.deferNext("connect");
        await gateway.closeLatest(4000, "synthetic reconnect during route confirmation");
        await gateway.waitForRequest("connect", { after: connects });
        await gateway.resolveDeferred("sessions.resolve", {
          ok: true,
          ...row,
          key: `agent:other:chat:${id}`,
          agentId: "other",
        });
        expect(new URL(page.url()).pathname).toBe(`/chat/main/${id}`);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.setMethodResponse("sessions.resolve", { ok: true, ...row });
        await gateway.deferNext("sessions.resolve");
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("sessions.resolve", { after: 1 });
        await composer.waitFor({ state: "hidden" });
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
        await gateway.resolveDeferred("chat.startup");
        await page.getByText(transcript, { exact: true }).waitFor();
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
        expect(new URL(page.url()).pathname).toMatch(/^\/chat\/main\//);
        expect((await composer.inputValue()).trimEnd()).toBe(
          "Keep this draft across route admission reconnect",
        );
        await composer.press("Enter");
        const sent = await gateway.waitForRequest("chat.send");
        expect(sent.params).toMatchObject({
          sessionKey,
          message: "Keep this draft across route admission reconnect",
        });
      },
    );
  });

  it.each(["same", "deleted", "moved"] as const)(
    "holds a restored outbox across reload until %s route confirmation",
    async (outcome) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await openCachedRoute(page);
          await gateway.setOnline(false);
          await page.locator(".agent-chat__input--offline").waitFor();
          const message = "Restore this queued message only after route confirmation";
          await page.locator(".agent-chat__composer-combobox textarea").fill(message);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await page.locator(".chat-queue").getByText(message, { exact: true }).waitFor();
          const [queued] = await readOutboxQueue(page);
          expect(queued?.sendAttempts).toBe(0);
          await page.goto(new URL(`/chat/main/${id}`, suite.server.baseUrl).href);
          await gateway.setOnline(true);
          await page.getByText(transcript, { exact: true }).waitFor();
          await gateway.waitForRequest("sessions.resolve");
          await gateway.waitForRequest("chat.startup");
          await gateway.resolveDeferred("chat.startup", { messages: [], sessionInfo: row });
          await page.locator(".chat-queue").getByText(message, { exact: true }).waitFor();
          const [restored] = await readOutboxQueue(page);
          expect(restored?.sendRunId).toBe(queued?.sendRunId);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await gateway.setMethodResponse("chat.history", {
            messages: [],
            sessionId: row.sessionId,
            sessionInfo: row,
          });
          const resolution =
            outcome === "deleted"
              ? { ok: false }
              : {
                  ok: true,
                  ...row,
                  ...(outcome === "moved"
                    ? { key: `agent:other:chat:${id}`, agentId: "other" }
                    : {}),
                };
          await gateway.setMethodResponse("sessions.resolve", resolution);
          await gateway.resolveDeferred("sessions.resolve", resolution);
          if (outcome === "same") {
            await page.waitForFunction(
              () => window.openclawControlUi?.snapshot().routeReady === true,
            );
            const sent = await gateway.waitForRequest("chat.send");
            expect(sent.params).toMatchObject({
              sessionKey,
              message,
              idempotencyKey: queued?.sendRunId,
            });
            expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          } else {
            if (outcome === "deleted") {
              await page.locator(".session-route-not-found").waitFor();
            } else {
              await page.waitForURL((url) => url.pathname.startsWith("/chat/other/"));
            }
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          }
        },
      );
    },
  );

  it.each(["same", "deleted", "moved", "mismatch"] as const)(
    "renders off-roster cached rows before resolve and reconciles %s authority",
    async (outcome) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await openCachedRoute(page);
          const reference = outcome === "same" ? id : id.replaceAll("-", "");
          await page.goto(new URL(`/chat/main/${reference}`, suite.server.baseUrl).href);
          await page.getByText(transcript, { exact: true }).waitFor();
          await gateway.waitForRequest("sessions.resolve");
          await gateway.waitForRequest("chat.startup");
          if (outcome === "moved") {
            await gateway.resolveDeferred("chat.startup", {
              messages: [{ role: "assistant", content: transcript }],
              sessionInfo: {
                ...row,
                displayName: "Live snapshot conversation",
                label: "Live snapshot conversation",
                updatedAt: 2,
              },
            });
            await page
              .locator(".chat-pane-cache__pane--active")
              .getByText("Live snapshot conversation", { exact: true })
              .filter({ visible: true })
              .first()
              .waitFor();
            expect(new URL(page.url()).pathname).toBe(`/chat/main/${reference}`);
          }
          if (captureUiProof) {
            await page.screenshot({ path: path.join(suite.artifactDir, `cached-${outcome}.png`) });
          }
          const movedKey =
            outcome === "mismatch"
              ? "agent:main:chat:98765432-1234-4321-9876-123456789abc"
              : `agent:other:chat:${id}`;
          const movedAgent = outcome === "mismatch" ? "main" : "other";
          if (outcome === "moved" || outcome === "mismatch") {
            await gateway.setMethodResponse("sessions.describe", {
              session: { ...row, key: movedKey, agentId: movedAgent },
            });
          }
          const resolution =
            outcome === "deleted"
              ? { ok: false }
              : {
                  ok: true,
                  ...row,
                  ...(outcome === "moved" || outcome === "mismatch"
                    ? { key: movedKey, agentId: movedAgent }
                    : {}),
                };
          await gateway.setMethodResponse("sessions.resolve", resolution);
          const preReleasePathname = new URL(page.url()).pathname;
          await gateway.resolveDeferred("sessions.resolve", resolution);
          if (outcome === "deleted") {
            await page.locator(".session-route-not-found").waitFor();
            expect(await page.getByText(transcript, { exact: true }).count()).toBe(0);
          } else if (outcome === "moved" || outcome === "mismatch") {
            const targetPath = pathForSession(
              "chat",
              movedAgent,
              movedKey,
              new URL(suite.server.baseUrl).pathname,
              { displayName: row.displayName },
            );
            const routeFacts = (url: URL) => ({
              expectedAgentPathMatches: url.pathname.startsWith(`/chat/${movedAgent}/`),
              expectedCanonicalPathMatches: url.pathname === targetPath,
              originalDashedIdPresent: url.pathname.includes(id),
              matchesPreReleasePath: url.pathname === preReleasePathname,
            });
            let urlChecksUpTo32 = 0;
            let lastUrlCheck: ReturnType<typeof routeFacts> | null = null;
            try {
              await page.waitForURL((url) => {
                urlChecksUpTo32 = Math.min(urlChecksUpTo32 + 1, 32);
                lastUrlCheck = routeFacts(url);
                return url.pathname === targetPath;
              });
            } catch (error) {
              recordControlUiE2eFailureFacts(page, {
                snapshotRoute: {
                  outcome,
                  resolutionReleaseReturned: true,
                  urlChecksUpTo32,
                  lastUrlCheck,
                  atFailure: routeFacts(new URL(page.url())),
                },
              });
              throw error;
            }
            const paneSelector = '.chat-pane-cache__pane--active[aria-hidden="false"]:not([inert])';
            await page.waitForFunction(
              ({ key, selector }) =>
                [...document.querySelectorAll(selector)].some(
                  (pane) =>
                    pane.checkVisibility({ visibilityProperty: true }) &&
                    Reflect.get(pane, "sessionKey") === key,
                ),
              { key: movedKey, selector: paneSelector },
            );
            await page
              .locator(paneSelector)
              .filter({ visible: true })
              .getByText(transcript, { exact: true })
              .waitFor({ state: "hidden" });
          } else {
            await gateway.resolveDeferred("chat.startup");
            await page.getByText(transcript, { exact: true }).waitFor();
            await page.waitForFunction(
              () => window.openclawControlUi?.snapshot().routeReady === true,
            );
            expect(await gateway.getRequests("sessions.resolve")).toHaveLength(1);
          }
        },
      );
    },
  );

  it("holds an early Enter until route authority settles, then sends it once", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openCachedRoute(page);
        await page.goto(new URL(`/chat/main/${id}`, suite.server.baseUrl).href);
        await page.getByText(transcript, { exact: true }).waitFor();
        await gateway.waitForRequest("sessions.resolve");
        await gateway.waitForRequest("chat.startup");
        await gateway.resolveDeferred("chat.startup", { messages: [] });
        const pane = page.locator(".chat-pane-cache__pane--active");
        await page.waitForFunction(() => {
          const active = document.querySelector(".chat-pane-cache__pane--active");
          return active && Reflect.get(active, "transcriptReady") === true;
        });
        const draft = "Keep this draft until the route is confirmed";
        await pane.locator(".agent-chat__composer-combobox textarea").fill(draft);
        const send = pane.locator(".chat-send-btn--send");
        expect(await send.isDisabled()).toBe(true);
        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        await composer.press("Enter");
        expect(await composer.inputValue()).toBe(draft);
        expect(await pane.locator(".agent-chat__input--submit-queued").count()).toBe(1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        const resolution = { ok: true, ...row };
        await gateway.setMethodResponse("sessions.resolve", resolution);
        await gateway.resolveDeferred("sessions.resolve", resolution);
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          message: draft,
        });
        await expect.poll(() => composer.inputValue()).toBe("");
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      },
    );
  });

  it("shows the saved chat for a short address before sign-in and removes it when sign-in is refused", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
      async ({ page }) => {
        const shortPath = `/chat/main/snapshot-conversation-${id.slice(0, 8)}`;
        const gateway = await openCachedRoute(
          page,
          `;if (location.pathname === ${JSON.stringify(shortPath)}) window.openclawControlUiE2eGateway.deferNext("connect");`,
        );
        await page.goto(new URL(shortPath, suite.server.baseUrl).href);
        const saved = page.getByText(transcript, { exact: true });
        await saved.waitFor();
        await gateway.waitForRequest("connect");
        await gateway.rejectDeferred("connect", {
          code: "UNAUTHORIZED",
          message: "unauthorized",
          details: { code: ConnectErrorDetailCodes.AUTH_TOKEN_MISMATCH },
        });
        await page.locator("openclaw-login-gate").waitFor();
        expect(await saved.count()).toBe(0);
      },
    );
  });

  async function openPreview(page: Page, link: string) {
    const gateway = await openCachedRoute(page);
    await page.goto(new URL(link, suite.server.baseUrl).href);
    const preview = page.locator("[data-saved-chat-preview]");
    await preview.getByRole("log").getByText(transcript, { exact: true }).waitFor();
    await gateway.waitForRequest("sessions.resolve");
    expect(await preview.evaluate((element) => element.closest("[inert]") === null)).toBe(true);
    expect(await page.locator("openclaw-chat-page").count()).toBe(0);
    const mentions = (await gateway.getRequests()).filter((request) =>
      JSON.stringify(request.params ?? null).includes(id.slice(0, 8)),
    );
    expect(mentions.map((request) => request.method)).toEqual(["sessions.resolve"]);
    expect(new URL(page.url()).searchParams.get("draft")).toBe("Check the totals");
    return { gateway, preview };
  }

  it("shows a short link's saved chat read-only and opens only the chat the Gateway names", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
      async ({ page }) => {
        const budgetKey = `agent:main:chat:${id.slice(0, 8)}-0000-4000-8000-000000000000`;
        const budget = createControlUiSessionRow(budgetKey, "Budget review", 2);
        const { gateway, preview } = await openPreview(
          page,
          `/chat/main/budget-review-${id.slice(0, 8)}?draft=Check+the+totals`,
        );
        expect((await gateway.getRequests("sessions.resolve"))[0]?.params).toMatchObject({
          shortId: id.slice(0, 8),
          slugHint: "budget-review",
        });
        const bootComposer = page.locator("#openclaw-boot-composer");
        await bootComposer.fill("A reply to the saved chat");
        await bootComposer.press("Enter");
        expect(await bootComposer.getAttribute("data-submit-queued")).toBeNull();
        await gateway.setMethodResponse("sessions.resolve", { ok: true, ...budget });
        await gateway.resolveDeferred("sessions.resolve", { ok: true, ...budget });
        const composer = page.locator(".chat-pane-cache__pane--active .agent-chat__input textarea");
        await expect.poll(() => composer.inputValue()).toContain("A reply to the saved chat");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await preview.waitFor({ state: "detached" });
        expect(
          (await gateway.getRequests("chat.startup")).map((request) => request.params),
        ).toEqual([expect.objectContaining({ sessionKey: budgetKey })]);
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      },
    );
  });

  it("replaces a short link's saved-chat preview with the chooser when several chats match", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
      async ({ page }) => {
        const { gateway, preview } = await openPreview(
          page,
          `/chat/main/${id.slice(0, 8)}?draft=Check+the+totals`,
        );
        const other = createControlUiSessionRow(
          `agent:main:chat:${id.slice(0, 8)}-0000-4000-8000-000000000000`,
          "Budget review",
          2,
        );
        await page.locator(".topbar-nav-toggle").click();
        await page.locator(".shell-nav").filter({ visible: true }).waitFor();
        expect(
          await page
            .locator(".shell-nav")
            .evaluate((element) => element.closest("[inert]") === null),
        ).toBe(true);
        expect(await preview.isVisible()).toBe(true);
        const answer = { ok: false, candidates: [row, other] };
        await gateway.setMethodResponse("sessions.resolve", answer);
        await gateway.resolveDeferred("sessions.resolve", answer);
        await page.getByRole("heading", { name: "Choose a session" }).waitFor();
        await preview.waitFor({ state: "detached" });
        expect(await gateway.getRequests("chat.startup")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      },
    );
  });

  it("opens the saved chat with the link's draft once the Gateway names that chat", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
      async ({ page }) => {
        const { gateway } = await openPreview(
          page,
          `/chat/main/snapshot-conversation-${id.slice(0, 8)}?draft=Check+the+totals`,
        );
        await page.evaluate((text) => {
          const watch = window as typeof window & { handoverGaps?: number; handoverDone?: boolean };
          watch.handoverGaps = 0;
          const frame = () => {
            if (!document.body.innerText.includes(text)) {
              watch.handoverGaps = (watch.handoverGaps ?? 0) + 1;
            }
            if (!watch.handoverDone) {
              requestAnimationFrame(frame);
            }
          };
          requestAnimationFrame(frame);
        }, transcript);
        await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
        await gateway.waitForRequest("chat.startup");
        await gateway.resolveDeferred("chat.startup", {
          messages: [{ role: "assistant", content: transcript }],
          sessionInfo: { ...row, sharingRole: "owner" },
        });
        const pane = page.locator(".chat-pane-cache__pane--active");
        await expect
          .poll(() => pane.locator(".agent-chat__input textarea").inputValue())
          .toBe("Check the totals");
        await expect.poll(() => new URL(page.url()).searchParams.get("draft")).toBeNull();
        expect(new URL(page.url()).pathname).toContain(id.slice(0, 8));
        await pane
          .getByText("Snapshot conversation", { exact: true })
          .filter({ visible: true })
          .first()
          .waitFor();
        expect(await pane.getByText(transcript, { exact: true }).isVisible()).toBe(true);
        expect(
          await page.evaluate(() => {
            const watch = window as typeof window & {
              handoverGaps?: number;
              handoverDone?: boolean;
            };
            watch.handoverDone = true;
            return watch.handoverGaps;
          }),
        ).toBe(0);
        await pane.locator(".chat-header-session-menu__trigger").click();
        await page.getByRole("menuitem").first().waitFor();
      },
    );
  });
});
