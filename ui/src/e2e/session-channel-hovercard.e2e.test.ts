import { expect, it } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  chatSessionListResponse,
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
} from "./chat-flow.test-support.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { openSidebarMenu } from "./sidebar-session-menu.test-support.ts";

const suite = createChatFlowE2eSuite();
const now = Date.now();
const selected = sessionRow("agent:main:selected", "Planning desk", now);
type Page = Parameters<typeof installMockGateway>[0];
type Session = ReturnType<typeof sessionRow>;
const rowFor = (page: Page, key: string) =>
  page.locator(`.sidebar-recent-session[data-session-key="${key}"]`);
const channelVisible = (row: ReturnType<typeof rowFor>, name: string) =>
  row.getByRole("img", { name: `Linked to ${name}`, exact: true }).isVisible();
const pageOptions = {
  colorScheme: "dark" as const,
  hasTouch: false,
  locale: "en-US",
  serviceWorkers: "block" as const,
  viewport: { height: 1000, width: 1280 },
};
const whatsappOrigin = (chatType: "direct" | "group", from: string) => ({
  provider: "whatsapp",
  chatType,
  from,
  accountId: "personal",
});

async function withSessions(
  sessions: [Session, ...Session[]],
  run: (context: {
    page: Page;
    gateway: Awaited<ReturnType<typeof installMockGateway>>;
  }) => Promise<void>,
  showPreview?: boolean,
  hasTouch = false,
) {
  await suite.withPage({ ...pageOptions, hasTouch }, async ({ page }) => {
    if (showPreview !== undefined) {
      await seedChatSettings(page, suite.server.baseUrl, { navWidth: 300 });
      await page.addInitScript((enabled) => {
        localStorage.setItem("openclaw:sidebar:sessions:show-preview", String(enabled));
      }, showPreview);
    }
    await page.addInitScript(() => {
      localStorage.setItem("openclaw:sidebar:sessions:collapsed-sections", "[]");
    });
    const gateway = await installMockGateway(page, {
      sessionKey: sessions[0].key,
      sessions,
      featureMethods: ["chat.metadata", "chat.startup", "progressCard.get"],
      methodResponses: { "progressCard.get": { card: null } },
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessions[0].key));
    await run({ page, gateway });
  });
}

suite.define(() => {
  it.each([false, true])(
    "names the linked channel once on an adopted catalog row (icons: %s)",
    async (enabled) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        const key = "agent:main:telegram:direct:123";
        const thread = sessionRow(key, "Workshop", now, { channel: "telegram" });
        await page.addInitScript((show) => {
          localStorage.setItem("openclaw:sidebar:sessions:show-source-icons", String(show));
        }, enabled);
        const host = {
          hostId: "gateway",
          kind: "gateway",
          label: "Shared transcripts",
          connected: true,
          sessions: [
            {
              threadId: "a".repeat(32),
              name: "Original",
              status: "stored",
              canContinue: true,
              canArchive: false,
              sessionKey: key,
            },
          ],
        };
        await installMockGateway(page, {
          sessionKey: key,
          sessions: [thread, selected],
          featureMethods: [
            "chat.metadata",
            "chat.startup",
            "sessions.catalog.list",
            "sessions.catalog.read",
          ],
          methodResponses: {
            "sessions.catalog.list": {
              catalogs: [
                {
                  id: "beam",
                  label: "Beam",
                  capabilities: { continueSession: true, archive: false },
                  hosts: [host],
                },
              ],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        const row = rowFor(page, key).and(page.locator("[data-catalog-session-key]"));
        await row.waitFor();
        expect(await row.locator(".session-source-icon").count()).toBe(enabled ? 1 : 0);
        expect(await row.getByRole("link", { name: /Linked to Telegram/ }).count()).toBe(1);
        expect(
          await row.getByRole("link", { name: /Linked to Telegram.*Linked to Telegram/ }).count(),
        ).toBe(0);
        expect(await row.getByText("Telegram", { exact: true }).count()).toBe(0);
      });
    },
  );

  it.each([false, true])(
    "keeps a selected channel clear of agent roster actions for All owners (previews: %s)",
    async (preview) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        const key = "agent:main:telegram:direct:123";
        const child = sessionRow("agent:main:chat:child", "Draft agenda", now - 1, {
          parentSessionKey: key,
          spawnedBy: key,
        });
        const parent = sessionRow(
          key,
          "Workshop plans and conference schedule for next week",
          now,
          {
            channel: "telegram",
            lastMessagePreview: "The schedule is ready.",
            childSessions: [child.key],
          },
        );
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 300,
          sidebarAgentsMode: "roster",
        });
        await page.addInitScript((enabled) => {
          localStorage.setItem("openclaw:sidebar:sessions:show-preview", String(enabled));
        }, preview);
        const sessions = [parent, child, selected];
        const owners = ["Coral", "Jade"].map((label) => ({ type: "human", id: label, label }));
        await installMockGateway(page, {
          sessionKey: key,
          sessions,
          methodResponses: { "sessions.list": { ...chatSessionListResponse(sessions), owners } },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        const group = page.locator('[data-agent-group="main"]');
        const row = group.locator(`.sidebar-recent-session[data-session-key="${key}"]`);
        const link = row.getByRole("link", { name: /Linked to Telegram/ });
        await link.waitFor();
        expect(await page.locator("#sidebar-session-owner-title").getAttribute("aria-label")).toBe(
          "Owners: All owners",
        );
        expect(await link.getAttribute("aria-current")).toBe("page");
        const pin = row.locator("[data-sidebar-session-pin]");
        const archive = row.locator("[data-sidebar-session-archive]");
        const children = row.locator("[data-child-session-toggle]");
        const bounds = (item: ReturnType<typeof rowFor>) =>
          item.evaluate((el) => {
            const { left, right, top, bottom } = el.getBoundingClientRect();
            const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
            return { left, right, reachable: el.contains(hit) };
          });
        for (const enabled of [false, true]) {
          if (enabled) {
            const menu = await openSidebarMenu(page);
            await menu.getByRole("switch", { name: "Show source icons" }).click();
            await page.keyboard.press("Escape");
            await row.locator(".session-source-icon .session-css-icon").waitFor();
          }
          expect(await channelVisible(row, "Telegram")).toBe(enabled);
          expect(await link.isVisible()).toBe(true);
          expect(await row.locator(".sidebar-recent-session__details").textContent()).not.toContain(
            "Telegram",
          );
          const badge = children.locator(".sidebar-child-session-toggle__count");
          expect(await badge.isVisible()).toBe(true);
          expect(await badge.textContent()).toBe("1");
          for (const focus of [false, true]) {
            if (focus) {
              await page.mouse.move(900, 700);
              await pin.focus();
            } else {
              await row.hover();
            }
            const [title, first, last, count] = await Promise.all([
              bounds(row.locator(".sidebar-recent-session__name")),
              bounds(pin),
              bounds(archive),
              bounds(children),
            ]);
            expect(title.right).toBeLessThanOrEqual(first.left);
            expect(first.right).toBeLessThanOrEqual(last.left);
            expect(last.right).toBeLessThanOrEqual(count.left);
            expect(first.reachable && last.reachable && count.reachable).toBe(true);
          }
        }
      });
    },
  );

  it.each([false, true])(
    "keeps source icons, titles and hover actions separate at 300px (previews: %s)",
    async (preview) => {
      const web = sessionRow("agent:main:dashboard:desk", "Planning desk", now, {
        createdVia: "operator",
      });
      const unknown = sessionRow("agent:main:dashboard:unknown", "Planning desk", now - 2);
      const linked = sessionRow(
        "agent:main:telegram:direct:123",
        "Workshop plans and conference schedule for next week",
        now - 1,
        {
          channel: "telegram",
          icon: "🔥",
          lastMessagePreview: "The schedule is ready.",
        },
      );
      await withSessions(
        [web, linked, unknown],
        async ({ page, gateway }) => {
          await gateway.waitForRequest("sessions.list");
          const row = rowFor(page, linked.key);
          const name = ".sidebar-recent-session__name";
          const webRow = rowFor(page, web.key);
          const source = row.getByRole("img", { name: "Linked to Telegram" });
          const linkedName = row.getByRole("link", { name: /Linked to Telegram/ });
          await linkedName.waitFor();
          expect(await row.locator(".session-source-icon").count()).toBe(0);
          expect(await webRow.locator(".session-source-icon").count()).toBe(0);
          const webTitle = await webRow
            .locator(name)
            .evaluate((el) => el.getBoundingClientRect().left);
          expect(await row.locator(name).evaluate((el) => el.getBoundingClientRect().left)).toBe(
            webTitle,
          );
          expect(
            await webRow.getByRole("link", { name: "Planning desk", exact: true }).count(),
          ).toBe(1);
          const menu = await openSidebarMenu(page);
          const toggle = menu.getByRole("switch", { name: "Show source icons" });
          expect(await toggle.getAttribute("aria-checked")).toBe("false");
          await toggle.click();
          await page.keyboard.press("Escape");
          await source.waitFor({ state: "visible" });
          await row.hover();
          const title = await row.locator(name).evaluate((el) => {
            const { left, right } = el.getBoundingClientRect();
            return { left, right };
          });
          const actions = row.locator(".session-row-actions");
          expect(await actions.isVisible()).toBe(true);
          expect(await row.getByText("The schedule is ready.").isVisible()).toBe(preview);
          expect(await source.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThan(
            title.left,
          );
          expect(webTitle).toBe(await source.evaluate((el) => el.getBoundingClientRect().left));
          expect(webTitle).toBeLessThan(title.left);
          expect(title.right).toBeLessThanOrEqual(
            await actions.evaluate((el) => el.getBoundingClientRect().left),
          );
          const icon = webRow.locator(".session-source-icon");
          await icon.waitFor({ state: "visible" });
          expect(await icon.getAttribute("title")).toBe("OpenClaw");
          expect(await webRow.getByRole("img", { name: "OpenClaw", exact: true }).count()).toBe(1);
          expect(
            await webRow.getByRole("link", { name: "OpenClaw Planning desk", exact: true }).count(),
          ).toBe(1);
          expect(
            await rowFor(page, unknown.key)
              .getByRole("link", { name: "Planning desk", exact: true })
              .count(),
          ).toBe(1);
          expect(await rowFor(page, unknown.key).locator(".session-source-icon").count()).toBe(0);
          expect(await webRow.locator(name).evaluate((el) => el.getBoundingClientRect().left)).toBe(
            title.left,
          );
          expect(await source.isVisible()).toBe(true);
          expect(await linkedName.count()).toBe(1);
          await openSidebarMenu(page);
          await menu.getByRole("button", { name: "Reset", exact: true }).click();
          await expect.poll(() => row.locator(".session-source-icon").count()).toBe(0);
          expect(await webRow.locator(".session-source-icon").count()).toBe(0);
          expect(
            await webRow.getByRole("link", { name: "Planning desk", exact: true }).count(),
          ).toBe(1);
          expect(await linkedName.count()).toBe(1);
          expect(await row.locator(name).evaluate((el) => el.getBoundingClientRect().left)).toBe(
            webTitle,
          );
        },
        preview,
      );
    },
  );

  it.each([false, true])(
    "keeps linked sessions usable when source artwork fails to load (updated build: %s)",
    async (updated) => {
      const chat = sessionRow("agent:main:telegram:direct:123", "Workshop", now, {
        channel: "telegram",
      });
      const desk = sessionRow("agent:main:dashboard:desk", "Planning desk", now - 1, {
        createdVia: "operator",
      });
      await withSessions(
        [chat, desk],
        async ({ page }) => {
          const row = rowFor(page, chat.key);
          const link = row.getByRole("link", { name: /Linked to Telegram/ });
          await link.waitFor();
          const href = await link.getAttribute("href");
          const timeOrigin = await page.evaluate(() => performance.timeOrigin);
          if (updated) {
            await page.route("**/index.html", (route) =>
              route.request().headers()["x-openclaw-reachability-probe"] === "1"
                ? route.fulfill({
                    contentType: "text/html",
                    body: '<script>globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO={"buildId":"replacement-test-build"};</script>',
                  })
                : route.fallback(),
            );
          }
          const probe = page.waitForResponse(
            (response) => response.request().headers()["x-openclaw-reachability-probe"] === "1",
          );
          const failed = page.waitForEvent("requestfailed", (request) =>
            request.url().includes("session-source-icon-"),
          );
          await page.route("**/session-source-icon-*.js", (route) => route.abort());
          const menu = await openSidebarMenu(page);
          await menu.getByRole("switch", { name: "Show source icons" }).click();
          await page.keyboard.press("Escape");
          await failed;
          expect(await (await probe).finished()).toBeNull();
          await expect
            .poll(() =>
              row.getByRole("img", { name: "Linked to Telegram" }).textContent({ timeout: 1000 }),
            )
            .toBe("T");
          expect(await link.getAttribute("href")).toBe(href);
          expect(await link.textContent()).toContain("Workshop");
          await row.hover();
          const pin = row.locator("[data-sidebar-session-pin]");
          await pin.focus();
          expect(await pin.evaluate((el) => document.activeElement === el)).toBe(true);
          expect(await row.locator("[data-sidebar-session-archive]").isVisible()).toBe(true);
          expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
          const other = rowFor(page, desk.key).getByRole("link", {
            name: "OpenClaw Planning desk",
            exact: true,
          });
          expect(await other.count()).toBe(1);
          await other.click();
          await expect
            .poll(() => page.url())
            .toBe(controlUiSessionUrl(suite.server.baseUrl, desk.key));
          expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
        },
        false,
      );
    },
  );

  it.each([false, true])(
    "paints a Slack cue after loading the artwork module (broken SVG: %s)",
    async (broken) => {
      const chat = sessionRow("agent:main:slack:direct:123", "Workshop", now - 1, {
        channel: "slack",
      });
      await withSessions(
        [selected, chat],
        async ({ page }) => {
          const row = rowFor(page, chat.key);
          const link = row.getByRole("link", { name: /Linked to Slack/ });
          await link.waitFor();
          const titleLeft = () =>
            row
              .locator(".sidebar-recent-session__name")
              .evaluate((el) => el.getBoundingClientRect().left);
          const off = await titleLeft();
          const hold = createDeferred();
          const module = page.waitForResponse("**/session-source-icon-*.js");
          const request = page.waitForRequest("**/activity-*.svg");
          await page.route("**/activity-*.svg", async (route) => {
            await hold.promise;
            if (broken) {
              await route.abort();
            } else {
              await route.continue();
            }
          });
          const toggle = async () => {
            const menu = await openSidebarMenu(page);
            await menu.getByRole("switch", { name: "Show source icons" }).click();
            await page.keyboard.press("Escape");
          };
          const cue = row.getByRole("img", { name: "Linked to Slack", exact: true });
          try {
            await toggle();
            expect((await module).ok()).toBe(true);
            const svg = await request;
            const pending = await titleLeft();
            expect(pending - off).toBeCloseTo(20);
            const settled = broken
              ? page.waitForEvent("requestfailed", (req) => req === svg)
              : page.waitForEvent("requestfinished", (req) => req === svg);
            hold.resolve();
            await settled;
            if (!broken) {
              await cue.locator(".session-css-icon").waitFor();
            }
            const state = broken ? "failed" : "loaded";
            await row.screenshot({
              path: `${suite.artifactDir}/slack-${state}.png`,
              animations: "disabled",
            });
            const painted = await cue.screenshot({
              animations: "disabled",
              path: `${suite.artifactDir}/mark-${state}.png`,
            });
            const blank = await cue.screenshot({
              animations: "disabled",
              style: ".session-source-icon > span { opacity: 0 !important; }",
            });
            expect(painted.equals(blank)).toBe(false);
            expect(await cue.textContent()).toBe(broken ? "S" : "");
            expect(await titleLeft()).toBe(pending);
            expect(await link.count()).toBe(1);
            expect(await row.getByRole("link", { name: /Slack.*Slack/ }).count()).toBe(0);
            await toggle();
            expect(await titleLeft()).toBe(off);
            expect(await cue.count()).toBe(0);
            await link.click();
            await expect
              .poll(() => page.url())
              .toBe(controlUiSessionUrl(suite.server.baseUrl, chat.key));
          } finally {
            hold.resolve();
          }
        },
        false,
      );
    },
  );

  it("keeps source positions through delayed artwork and a cached reload", async () => {
    const chat = sessionRow("agent:main:telegram:direct:123", "Workshop", now, {
      channel: "telegram",
    });
    const text = sessionRow("agent:main:campfire:direct:234", "Weekly update", now - 1, {
      channel: "campfire",
    });
    const desk = sessionRow("agent:main:dashboard:desk", "Planning desk", now - 2, {
      createdVia: "operator",
    });
    await suite.withPage(pageOptions, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, { navWidth: 300 });
      const gateway = await installMockGateway(page, {
        authMethod: "token",
        authMode: "token",
        awaitInitialRoster: false,
        sessionKey: chat.key,
        sessions: [chat, text, desk],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, chat.key) + "#token=test-token");
      await rowFor(page, chat.key)
        .getByRole("link", { name: /Linked to Telegram/ })
        .waitFor();
      const hold = createDeferred();
      const requested = createDeferred();
      await page.route("**/session-source-icon-*.js", async (route) => {
        requested.resolve();
        await hold.promise;
        await route.continue();
      });
      const row = rowFor(page, chat.key);
      const source = row.locator(".session-source-icon .session-css-icon");
      const titles = () =>
        Promise.all(
          [chat, text, desk].map((session) =>
            rowFor(page, session.key)
              .locator(".sidebar-recent-session__name")
              .evaluate((el) => el.getBoundingClientRect().left),
          ),
        );
      const menu = await openSidebarMenu(page);
      await menu.getByRole("switch", { name: "Show source icons" }).click();
      await page.keyboard.press("Escape");
      try {
        await requested.promise;
        const pending = await titles();
        expect(
          await rowFor(page, text.key)
            .getByRole("img", { name: "Linked to Campfire" })
            .textContent(),
        ).toBe("Campfire");
        hold.resolve();
        await source.waitFor();
        expect(await titles()).toEqual(pending);
      } finally {
        hold.resolve();
      }
      const live = await titles();
      await page
        .locator('aside.sidebar[data-snapshot-state="live"][data-snapshot-saved="true"]')
        .waitFor();
      await page.addInitScript(() => {
        const mock: MockGatewayWindow = window;
        mock.openclawControlUiE2eGateway?.deferNext("connect");
      });
      await page.reload();
      await gateway.waitForRequest("connect");
      await page.locator('aside.sidebar[data-snapshot-state="cached"]').waitFor();
      expect(await titles()).toEqual(live);
      expect(await channelVisible(row, "Telegram")).toBe(true);
      await gateway.resolveDeferred("connect");
      await page.locator('aside.sidebar[data-snapshot-state="live"]').waitFor();
      expect(await titles()).toEqual(live);
      await page.emulateMedia({ forcedColors: "active" });
      await source.waitFor();
      const paint = await source.evaluate((el) => {
        const palette = document.createElement("span");
        palette.style.color = "CanvasText";
        document.body.append(palette);
        const foreground = getComputedStyle(palette).color;
        palette.remove();
        return { foreground, mask: getComputedStyle(el).backgroundColor };
      });
      expect(paint.mask).toBe(paint.foreground);
    });
  });

  it("distinguishes linked channels without hover on touch", async () => {
    const linked = (channel: string) =>
      sessionRow(`agent:main:${channel}:direct:123`, "Project notes", now - 1, { channel });
    const clickClack = linked("clickclack");
    const campfire = linked("campfire");
    const relay = linked("relay");
    await withSessions(
      [selected, clickClack, campfire, relay],
      async ({ page }) => {
        await rowFor(page, clickClack.key)
          .getByRole("link", { name: /Linked to ClickClack/ })
          .waitFor();
        expect(await rowFor(page, campfire.key).locator(".session-source-icon").count()).toBe(0);
        const menu = await openSidebarMenu(page);
        await menu.getByRole("switch", { name: "Show source icons" }).tap();
        await page.keyboard.press("Escape");
        const badge = (session: Session, channel: string) =>
          rowFor(page, session.key).getByRole("img", { name: `Linked to ${channel}`, exact: true });
        const artwork = badge(clickClack, "ClickClack").locator(".session-css-icon");
        await artwork.waitFor({ state: "visible" });
        expect(await artwork.evaluate((el) => getComputedStyle(el).maskImage)).not.toBe("none");
        for (const [session, channel] of [
          [campfire, "Campfire"],
          [relay, "Relay"],
        ] as const) {
          const source = badge(session, channel);
          expect(await source.textContent()).toBe(channel);
          expect(await source.isVisible()).toBe(true);
          const title = rowFor(page, session.key).locator(".sidebar-recent-session__name");
          expect(await source.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThan(
            await title.evaluate((el) => el.getBoundingClientRect().left),
          );
        }
      },
      false,
      true,
    );
  });

  it("distinguishes same-title channel sessions and keeps session contributors separate from chat identity", async () => {
    const groupKey = "agent:main:whatsapp:group:120363000001@g.us";
    const group = sessionRow(groupKey, "Weekend plans", now - 1, {
      kind: "group",
      channel: "whatsapp",
      origin: whatsappOrigin("group", "120363000001@g.us"),
      createdActor: {
        type: "human",
        id: "cli",
        label: "cli",
        identity: { type: "profile", id: "cli" },
      },
      participants: [{ identity: { type: "profile", id: "profile-ada" }, label: "Ada" }],
      participantCount: 1,
      lastMessagePreview: "The picnic is booked for Saturday.",
    });
    const imessage = sessionRow("agent:main:imessage:group:chat123", "Weekend plans", now - 2, {
      kind: "group",
      channel: "imessage",
      origin: { provider: "imessage", chatType: "group", label: "Weekend plans" },
    });
    const direct = sessionRow("agent:main:whatsapp:direct:+15555550123", "Ada", now - 3, {
      channel: "whatsapp",
      origin: whatsappOrigin("direct", "15555550123@s.whatsapp.net"),
    });

    await withSessions([selected, group, imessage, direct], async ({ page, gateway }) => {
      const groupRow = rowFor(page, group.key);
      const imessageRow = rowFor(page, imessage.key);
      await groupRow.getByRole("link", { name: /Linked to WhatsApp/ }).waitFor();
      expect(await channelVisible(groupRow, "WhatsApp")).toBe(false);
      await groupRow.hover();
      const linked = page.locator(".session-progress-hovercard .session-hovercard__channel");
      await expect
        .poll(async () => (await linked.textContent())?.trim())
        .toBe("Linked to WhatsApp");
      const menu = await openSidebarMenu(page);
      await menu.getByRole("switch", { name: "Show source icons" }).click();
      await page.keyboard.press("Escape");
      await expect.poll(() => channelVisible(groupRow, "WhatsApp")).toBe(true);
      expect(await groupRow.getByRole("link", { name: /Linked to WhatsApp/ }).count()).toBe(1);
      expect(await channelVisible(imessageRow, "iMessage")).toBe(true);
      expect(await imessageRow.getByRole("link", { name: /Linked to iMessage/ }).count()).toBe(1);

      await groupRow.hover();
      const card = page.locator(".session-progress-hovercard");
      const detail = (part: string) => card.locator(`.session-hovercard__${part}`).textContent();
      await card.waitFor({ state: "visible" });
      await expect.poll(async () => (await detail("channel"))?.trim()).toBe("Linked to WhatsApp");
      expect(await detail("conversation")).toContain("Group chat");
      expect(await detail("conversation")).toContain("Via personal");
      expect(await detail("header")).not.toContain("cli");
      expect(await card.textContent()).toContain("In this session");
      expect(await detail("attribution")).toContain("cli");
      expect(await card.textContent()).not.toMatch(/members|120363000001/);
      expect(await card.textContent()).not.toContain("The picnic is booked for Saturday.");
      await gateway.waitForRequest("progressCard.get", { match: { sessionKey: group.key } });

      await imessageRow.hover();
      await expect.poll(async () => (await detail("channel"))?.trim()).toBe("Linked to iMessage");
      expect(await detail("title")).toBe("Weekend plans");

      await rowFor(page, direct.key).hover();
      await expect.poll(() => detail("title")).toBe("Ada");
      expect(await detail("conversation")).toContain("+15555550123");
      expect(await card.textContent()).not.toContain("@s.whatsapp.net");
    });
  });

  it("refreshes channel details in an already-open hovercard when Gateway metadata changes", async () => {
    const linkedKey = "agent:main:discord:channel:123456789012345678";
    const origin = {
      provider: "discord",
      chatType: "channel",
      label: "Example community #planning channel id:123456789012345678",
      accountId: "community",
    };
    const linked = sessionRow(linkedKey, "Launch checklist", now - 1, {
      kind: "group",
      channel: "discord",
      origin,
    });
    await withSessions([selected, linked], async ({ page, gateway }) => {
      await rowFor(page, linked.key).hover();
      const card = page.locator(".session-progress-hovercard");
      const conversation = () => card.locator(".session-hovercard__conversation").textContent();
      await expect.poll(conversation).toContain("Example community #planning");
      const revised = {
        ...linked,
        origin: {
          ...origin,
          label: "Example community #release channel id:123456789012345678",
          threadId: "987654321098765432",
        },
      };
      await gateway.setSessionsListResponse(chatSessionListResponse([selected, revised]));
      await gateway.emitGatewayEvent("sessions.changed", { agentId: "main", reason: "update" });
      await expect.poll(conversation).toContain("Example community #release");
      expect(await conversation()).toContain("Thread");
      expect(await card.textContent()).not.toContain("#planning");
    });
  });

  it("does not call a dashboard session channel-linked just because it has delivery metadata", async () => {
    const origin = whatsappOrigin("direct", "+15555550123");
    const main = sessionRow("agent:main:main", "Main", now, { channel: "whatsapp", origin });
    const dashboard = sessionRow("agent:main:dashboard:example", "Research desk", now - 1, {
      channel: "whatsapp",
      origin,
    });
    await withSessions([main, dashboard], async ({ page }) => {
      const menu = await openSidebarMenu(page);
      await menu.getByRole("switch", { name: "Show source icons" }).click();
      await page.keyboard.press("Escape");
      const row = rowFor(page, dashboard.key);
      await row.waitFor({ state: "visible" });
      expect(await row.getByRole("img", { name: "Web", exact: true }).count()).toBe(0);
      expect(await row.locator(".session-source-icon").count()).toBe(0);
      expect(await channelVisible(row, "WhatsApp")).toBe(false);
      await row.hover();
      const card = page.locator(".session-progress-hovercard");
      await card.waitFor({ state: "visible" });
      await expect
        .poll(() => card.locator(".session-hovercard__title").textContent())
        .toBe(dashboard.label);
      expect(await card.locator(".session-hovercard__channel").count()).toBe(0);
      expect(await card.textContent()).not.toContain("+15555550123");
    });
  });
});
