import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { waitForCommittedComposerDraft } from "../../e2e/settle.test-support.ts";
import type { PluginCatalogItem } from "../../lib/plugins/index.ts";
import { createControlUiE2eArtifactDir } from "../../test-helpers/control-ui-e2e-artifacts.ts";
import { evaluateControlUiContext } from "../../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, waitForControlUiRoute } from "../../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../../test-helpers/control-ui-layout-shift.ts";
import {
  calendarDiscoveryPlugin,
  calendarInspection,
  calendarPlugin,
  describeControlUiE2e,
  enabledWorkboardCapabilities,
  initialInventory,
  installMockGateway,
  inventory,
  mobileViewport,
  newContext,
  pluginMethodResponses,
  pluginMethods,
  server,
  setupPluginsE2e,
  teardownPluginsE2e,
} from "./plugins.e2e.test-support.ts";

const prompts: [string, string, string] = [
  "Plan my week — keep the author's exact wording & punctuation.",
  "Find free time for a project review.",
  "Summarize tomorrow’s meetings.\nKeep preparation notes separate.",
];
const installed = {
  ...calendarPlugin,
  clawhubPackage: "calendar-plus",
  catalogId: calendarDiscoveryPlugin.id,
  recommendedPrompts: prompts,
};
const detail = {
  plugin: {
    ...calendarDiscoveryPlugin,
    catalog: { ...calendarDiscoveryPlugin.catalog, family: "bundle-plugin" },
  },
  detail: {
    origin: "clawhub",
    packageName: "calendar-plus",
    topics: [],
    configuration: [],
    mcpServers: [],
    skills: [],
    versions: [],
    selectedRelease: { version: installed.version },
    recommendedPrompts: prompts,
  },
};
function releaseFact(
  version: string,
  recommendedPrompts: string[],
  packageName = installed.clawhubPackage,
) {
  return { packageName, version, recommendedPrompts };
}
function cachedInstalled(recommendedPrompts: string[] = prompts) {
  return {
    ...installed,
    recommendedPrompts,
    clawhubRelease: releaseFact(installed.version, recommendedPrompts),
  };
}
function publishedRelease(version: string, recommendedPrompts: string[] = prompts) {
  return {
    ...detail,
    plugin: {
      ...detail.plugin,
      local: { ...detail.plugin.local, pluginId: installed.id, installed: true },
    },
    detail: { ...detail.detail, recommendedPrompts, selectedRelease: { version } },
  };
}
const methods = [
  ...pluginMethods,
  "sessions.create",
  "chat.send",
  "chat.history",
  "users.mentionable",
];
const capture = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const recommendation = (page: Page) => page.locator(".plugin-recommended-prompts__prompt");
const composer = (page: Page) => page.getByRole("textbox", { name: "Chat composer", exact: true });
const catalogPath = `/plugins/${calendarDiscoveryPlugin.id}`;
const tryPath = (prompt: string) =>
  `${catalogPath}?tryPrompt=${createHash("sha256").update(prompt, "utf8").digest("hex")}`;
const navigate = (page: Page, pathname: string) =>
  evaluateControlUiContext(
    page,
    (app, path) =>
      app.navigate(path.startsWith("/settings/") ? "plugin-settings" : "plugins", {
        pathname: path,
      }),
    pathname,
  );

const followExample = (page: Page, prompt: string) => {
  const url = new URL(tryPath(prompt), page.url());
  return evaluateControlUiContext(page, (app, location) => app.navigate("plugins", location), {
    pathname: url.pathname,
    search: url.search,
  });
};

const settleLaunch = (page: Page) =>
  page.evaluate(async () => {
    await new Promise<number>(requestAnimationFrame);
    await new Promise<number>(requestAnimationFrame);
  });

function responses(plugin: PluginCatalogItem = installed) {
  return {
    ...pluginMethodResponses(),
    "plugins.catalog.get": detail,
    "plugins.inspect": { ...calendarInspection, plugin },
    "users.mentionable": { users: [], truncated: false },
  };
}

async function proof(page: Page, stage: string) {
  if (!capture) {
    return;
  }
  const dir = createControlUiE2eArtifactDir(`recommended-prompts-${stage}`);
  for (const viewport of [1440, 1366, 768, 390].map((width) => ({
    width,
    height: width === 390 ? mobileViewport.height : 1000,
  }))) {
    const panel = page.locator(".plugin-recommended-prompts");
    const content = (await panel.count()) ? [panel] : [composer(page)];
    const frame = await takeControlUiScreenshotFrame(
      page,
      page.locator("#control-ui-main"),
      content,
      {
        animations: "disabled",
        viewport,
        scrollTo: content[0],
      },
    );
    writeFileSync(`${dir}/${stage}-${viewport.width}.png`, frame.png);
  }
}

async function observePluginPages(page: Page) {
  const pluginPages: string[] = [];
  await page.exposeFunction("recordPluginPage", (path: string) => pluginPages.push(path));
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector("openclaw-plugins-page")) {
        observer.disconnect();
        if (!("recordPluginPage" in window) || typeof window.recordPluginPage !== "function") {
          throw new Error("Missing plugin page observer binding");
        }
        void window.recordPluginPage(location.pathname);
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  return pluginPages;
}

async function expectUnsent(
  page: Page,
  gateway: Awaited<ReturnType<typeof installMockGateway>>,
  prompt = prompts[0],
) {
  await expect.poll(() => composer(page).inputValue()).toBe(`@calendar-plus ${prompt}`);
  await waitForControlUiRoute(page, { routeId: "chat" });
  expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
  expect(await gateway.getRequests("chat.send")).toHaveLength(0);
  expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(0);
  const overlay = page.locator(".agent-chat__plugin-draft-overlay");
  await overlay.waitFor();
  await expect.poll(() => overlay.textContent()).toBe(`@Calendar Plus ${prompt}`);
  await expect
    .poll(() => composer(page).evaluate((el) => getComputedStyle(el).textIndent))
    .not.toBe("0px");
  const people = page.getByRole("listbox", { name: "Mention a person", exact: true });
  expect((await composer(page).getAttribute("aria-controls")) ?? "").not.toContain(
    "mention-menu-listbox",
  );
  expect(await people.count()).toBe(0);
  await composer(page).focus();
  await composer(page).press("ControlOrMeta+End");
  await page.keyboard.insertText(" Edited before sending.");
  await expect
    .poll(() => composer(page).inputValue())
    .toBe(`@calendar-plus ${prompt} Edited before sending.`);
  expect((await composer(page).getAttribute("aria-controls")) ?? "").not.toContain(
    "mention-menu-listbox",
  );
  expect(await people.count()).toBe(0);
  expect(await gateway.getRequests("chat.send")).toHaveLength(0);
}

describeControlUiE2e("recommended plugin prompts (mock Gateway boundary)", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);
  it("shows recovery when the desktop example lookup fails but the plugin page is available", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: responses(),
    });
    try {
      await page.goto(new URL(catalogPath, server.baseUrl).href);
      await recommendation(page).first().waitFor();
      const after = await gateway.deferNext("plugins.catalog.get", {
        id: calendarDiscoveryPlugin.id,
      });
      const url = new URL(tryPath(prompts[1]), page.url());
      const openExample = () =>
        evaluateControlUiContext(page, (app, location) => app.navigate("plugins", location), {
          pathname: url.pathname,
          search: url.search,
        });
      await openExample();
      await gateway.waitForRequest("plugins.catalog.get", { after });
      await gateway.rejectDeferred("plugins.catalog.get", {
        code: "UNAVAILABLE",
        message: "Synthetic example lookup unavailable",
      });
      await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
      const notice = page.getByRole("alert").filter({ hasText: "Reopen the example in ClawHub" });
      await notice.waitFor({ timeout: 2500 });
      expect(new URL(page.url()).searchParams.has("tryPrompt")).toBe(false);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      if (capture) {
        const dir = createControlUiE2eArtifactDir("desktop-example-lookup-failed");
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator("#control-ui-main"),
          [notice, page.locator(".plugin-recommended-prompts")],
          { animations: "disabled" },
        );
        writeFileSync(dir + "/lookup-failed.png", frame.png);
      }
      await openExample();
      await page.getByRole("button", { name: "Install and continue", exact: true }).waitFor();
      expect(await notice.count()).toBe(0);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it.each(["current", "stale"] as const)(
    "reports an installed bundle's catalog fallback only for the current example: %s",
    async (state) => {
      const context = await newContext();
      const page = await context.newPage();
      const plugin = {
        ...installed,
        clawhubFamily: "bundle-plugin" as const,
        recommendedPrompts: undefined,
      };
      const exact = publishedRelease(plugin.version, [prompts[1]]);
      const fallback = {
        ...exact,
        plugin: { ...exact.plugin, catalog: { ...exact.plugin.catalog, family: undefined } },
        detail: {
          ...exact.detail,
          origin: "local",
          selectedRelease: null,
          recommendedPrompts: undefined,
          remoteError: "ClawHub details are unavailable",
        },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(plugin),
          "plugins.list": inventory([plugin]),
          "plugins.catalog.get": fallback,
        },
      });
      try {
        await page.goto(new URL("/new", server.baseUrl).href);
        await waitForControlUiRoute(page, { routeId: "new-session" });
        const after = await gateway.deferNext("plugins.catalog.get");
        await followExample(page, prompts[1]);
        await gateway.waitForRequest("plugins.catalog.get", { after });
        if (state === "stale") {
          await navigate(page, "/plugins");
          await waitForControlUiRoute(page, { routeId: "plugins", pathname: "/plugins" });
        }
        await gateway.resolveDeferred("plugins.catalog.get");
        const notice = page.getByRole("alert").filter({ hasText: "Reopen the example in ClawHub" });
        if (state === "current") {
          await notice.waitFor();
        } else {
          await settleLaunch(page);
          expect(await notice.count()).toBe(0);
        }
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        if (state === "current") {
          await page
            .getByRole("switch", { name: "Calendar Plus", checked: true, exact: true })
            .waitFor();
          await gateway.setMethodResponse("plugins.catalog.get", exact);
          await gateway.setMethodResponse("plugins.inspect", {
            ...calendarInspection,
            plugin: { ...plugin, clawhubRelease: releaseFact(plugin.version, [prompts[1]]) },
            overview: { recommendedPrompts: [prompts[1]] },
          });
          await followExample(page, prompts[1]);
          await expectUnsent(page, gateway, prompts[1]);
        }
      } finally {
        await context.close();
      }
    },
  );
  it("consumes the desktop example before creating a chat so reload cannot replay it", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: { ...responses(), "plugins.list": inventory([cachedInstalled()]) },
    });
    try {
      await page.goto(new URL(catalogPath, server.baseUrl).href);
      await recommendation(page).first().waitFor();
      const reads = (await gateway.getRequests("plugins.catalog.get")).length;
      await gateway.deferNext("sessions.create");
      const url = new URL(tryPath(prompts[0]), page.url());
      await evaluateControlUiContext(page, (app, location) => app.navigate("plugins", location), {
        pathname: url.pathname,
        search: url.search,
      });
      await gateway.waitForRequest("sessions.create");
      expect(await gateway.getRequests("plugins.catalog.get")).toHaveLength(reads + 1);
      expect(new URL(page.url()).searchParams.has("tryPrompt")).toBe(false);
      await page.reload();
      await recommendation(page).first().waitFor();
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("opens the installed release's published example from the desktop handoff without sending", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "plugins.list": inventory([cachedInstalled([prompts[1]])]),
        "plugins.catalog.get": {
          cases: [
            {
              match: { id: calendarDiscoveryPlugin.id, version: installed.version },
              response: publishedRelease(installed.version, [prompts[1]]),
            },
            {
              match: { id: calendarDiscoveryPlugin.id },
              response: publishedRelease("2.0.0", [prompts[0]]),
            },
          ],
        },
      },
    });
    try {
      const pluginPages = await observePluginPages(page);
      const origin = new URL("/new", server.baseUrl).href;
      await page.goto(origin);
      await waitForControlUiRoute(page, { routeId: "new-session" });
      await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
      await expectUnsent(page, gateway, prompts[1]);
      expect(pluginPages).toEqual([]);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
      expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
      await proof(page, "desktop-handoff-draft");
      expect((await gateway.getRequests("plugins.catalog.get")).map((read) => read.params)).toEqual(
        [{ id: calendarDiscoveryPlugin.id }],
      );
      expect(await gateway.getRequests("plugins.inspect")).toHaveLength(0);
      expect(new URL(page.url()).searchParams.has("tryPrompt")).toBe(false);
      await page.reload();
      await waitForControlUiRoute(page, { routeId: "chat" });
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "new-session" });
      expect(new URL(page.url()).pathname).toBe("/new");
      expect(pluginPages).toEqual([]);
      await settleLaunch(page);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it.each(["latest available", "latest unavailable"] as const)(
    "opens the verified installed example without its oversized README: %s",
    async (preview) => {
      const context = await newContext();
      const page = await context.newPage();
      const owner = { ...cachedInstalled([prompts[1]]), recommendedPrompts: [prompts[2]] };
      const latest = publishedRelease("2.0.0", [prompts[0], prompts[1]]);
      const unavailable = {
        ...latest,
        plugin: { ...latest.plugin, catalog: { ...latest.plugin.catalog, family: undefined } },
        detail: {
          ...latest.detail,
          origin: "local",
          remoteError: "ClawHub README preview returned HTTP 413",
          selectedRelease: null,
          recommendedPrompts: undefined,
        },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(owner),
          "plugins.list": inventory([owner]),
          "plugins.catalog.get": {
            cases: [
              { match: { id: owner.catalogId, version: owner.version }, response: unavailable },
              {
                match: { id: owner.catalogId },
                response: preview === "latest available" ? latest : unavailable,
              },
            ],
          },
        },
      });
      try {
        if (preview === "latest available") {
          for (const other of [prompts[0], prompts[2]]) {
            await page.goto(new URL(tryPath(other), server.baseUrl).href);
            const displayed = recommendation(page).first();
            await displayed.or(composer(page)).first().waitFor();
            expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
            expect(await displayed.textContent()).toContain(prompts[1]);
          }
        }
        await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
        await composer(page).or(recommendation(page).first()).first().waitFor();
        expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
        await expectUnsent(page, gateway, prompts[1]);
        expect(
          (await gateway.getRequests("plugins.catalog.get")).map((read) => read.params),
        ).toEqual([{ id: owner.catalogId }]);
      } finally {
        await context.close();
      }
    },
  );
  it.each(["settings", "desktop"] as const)(
    "targets the selected installed child when siblings share one catalog ID: %s",
    async (entry) => {
      const context = await newContext();
      const page = await context.newPage();
      const child = cachedInstalled([prompts[1]]);
      const sibling = {
        ...cachedInstalled([prompts[0]]),
        id: "calendar-reports",
        name: "Calendar Reports",
        recommendedPrompts: [prompts[0]],
      };
      const catalog = publishedRelease(installed.version, [prompts[1]]);
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(child),
          "plugins.list": inventory([sibling, child]),
          "plugins.catalog.get": catalog,
          "plugins.inspect": { ...calendarInspection, plugin: child, catalog },
        },
      });
      try {
        if (entry === "settings") {
          await page.goto(new URL("/settings/plugins/calendar-plus", server.baseUrl).href);
          await gateway.waitForRequest("plugins.catalog.get");
          await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
          const promptTexts = recommendation(page).locator(
            ".plugin-recommended-prompts__text > span:last-child",
          );
          await expect.poll(() => promptTexts.allTextContents()).toEqual([prompts[1]]);
          await recommendation(page).first().click();
        } else {
          await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
        }
        await expectUnsent(page, gateway, prompts[1]);
        expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
        expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
      } finally {
        await context.close();
      }
    },
  );
  it.each(["settings", "desktop"])(
    "keeps a listed npm installation's catalog example in %s",
    async (surface) => {
      const context = await newContext({ width: 400, height: 1040 });
      const page = await context.newPage();
      const npm = { ...installed, recommendedPrompts: undefined };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(npm),
          "plugins.list": inventory([npm]),
          "plugins.inspect": {
            ...calendarInspection,
            plugin: npm,
            source: { kind: "npm", packageName: npm.packageName },
          },
          "plugins.catalog.get": publishedRelease(npm.version, [prompts[1]]),
        },
      });
      try {
        await page.goto(
          new URL(
            surface === "desktop" ? tryPath(prompts[1]) : "/settings/plugins/calendar-plus",
            server.baseUrl,
          ).href,
        );
        await gateway.waitForRequest("plugins.catalog.get");
        const tool = page.getByText("calendar_create", { exact: true });
        await tool.or(composer(page)).first().waitFor({ timeout: 7000 });
        await settleLaunch(page);
        if (capture) {
          const dir = createControlUiE2eArtifactDir(`listed-npm-${surface}`);
          const shot = await takeControlUiScreenshotFrame(
            page,
            page.locator("#control-ui-main"),
            [tool.or(composer(page)).first()],
            { animations: "disabled" },
          );
          writeFileSync(`${dir}/result.png`, shot.png);
        }
        if (surface === "settings") {
          const button = recommendation(page);
          expect(await button.allTextContents()).toEqual([expect.stringContaining(prompts[1])]);
          await button.click();
        }
        await expectUnsent(page, gateway, prompts[1]);
        expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
        expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
      } finally {
        await context.close();
      }
    },
  );
  it.each(["unknown source", "different npm package", "different installed version"])(
    "does not authorize a listed bundle link after inspection reports a %s",
    async (reason) => {
      const context = await newContext();
      const page = await context.newPage();
      const owner = { ...installed, recommendedPrompts: [prompts[0]] };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(owner),
          "plugins.list": inventory([owner]),
          "plugins.inspect": {
            ...calendarInspection,
            plugin:
              reason === "different installed version" ? { ...owner, version: "9.0.0" } : owner,
            source:
              reason === "unknown source"
                ? undefined
                : {
                    kind: "npm",
                    packageName: reason === "different npm package" ? "other" : owner.packageName,
                  },
          },
          "plugins.catalog.get": publishedRelease(owner.version, [prompts[1]]),
        },
      });
      try {
        await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
        await gateway.waitForRequest("plugins.inspect");
        await recommendation(page).or(composer(page)).first().waitFor();
        await settleLaunch(page);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      } finally {
        await context.close();
      }
    },
  );
  it("preserves native published links even when their catalog and local examples differ", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const release = publishedRelease("2.0.0", [prompts[1]]);
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "plugins.list": inventory([{ ...installed, recommendedPrompts: [prompts[0]] }]),
        "plugins.catalog.get": {
          ...release,
          plugin: {
            ...release.plugin,
            catalog: { ...release.plugin.catalog, family: "code-plugin" },
          },
        },
      },
    });
    try {
      await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
      await expectUnsent(page, gateway, prompts[1]);
    } finally {
      await context.close();
    }
  });
  it.each(["native-only", "installed release"] as const)(
    "uses the installed bundle family after its listing becomes native: %s",
    async (example) => {
      const context = await newContext();
      const page = await context.newPage();
      const plugin = {
        ...installed,
        clawhubFamily: "bundle-plugin" as const,
        recommendedPrompts: undefined,
      };
      const nativeListing = (version: string, examples: string[]) => {
        const release = publishedRelease(version, examples);
        return {
          ...release,
          plugin: {
            ...release.plugin,
            catalog: { ...release.plugin.catalog, family: "code-plugin" },
          },
        };
      };
      const valid = example === "installed release";
      const latest = nativeListing("2.0.0", [prompts[0]]);
      const pinned = { id: plugin.catalogId, version: plugin.version };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(plugin),
          "plugins.list": inventory([plugin]),
          "plugins.inspect": {
            ...calendarInspection,
            plugin: {
              ...plugin,
              ...(valid ? { clawhubRelease: releaseFact(plugin.version, [prompts[1]]) } : {}),
            },
            overview: valid ? { recommendedPrompts: [prompts[1]] } : {},
          },
          "plugins.catalog.get": {
            cases: [
              {
                match: pinned,
                response: valid ? nativeListing(plugin.version, [prompts[1]]) : latest,
              },
              { match: { id: plugin.catalogId }, response: latest },
            ],
          },
        },
      });
      try {
        await page.goto(new URL(tryPath(valid ? prompts[1] : prompts[0]), server.baseUrl).href);
        if (valid) {
          await expectUnsent(page, gateway, prompts[1]);
          expect(
            (await gateway.getRequests("plugins.catalog.get")).map((read) => read.params),
          ).toEqual([{ id: plugin.catalogId }]);
        } else {
          await gateway.waitForRequest("plugins.catalog.get", { match: pinned });
          await page
            .getByRole("switch", { name: "Calendar Plus", checked: true, exact: true })
            .waitFor();
          await settleLaunch(page);
          expect(await recommendation(page).count()).toBe(0);
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        }
      } finally {
        await context.close();
      }
    },
  );
  it.each(["catalog-only prompt", "wrong release"] as const)(
    "rejects a stale desktop link (%s) and launches the displayed installed prompt instead",
    async (stale) => {
      const context = await newContext();
      const page = await context.newPage();
      const owner = cachedInstalled([prompts[0]]);
      if (stale === "wrong release") {
        owner.clawhubRelease.version = "2.0.0";
      }
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(),
          "plugins.list": inventory([owner]),
          "plugins.catalog.get": publishedRelease(
            stale === "wrong release" ? "2.0.0" : installed.version,
          ),
        },
      });
      try {
        await page.goto(
          new URL(tryPath(stale === "wrong release" ? prompts[0] : prompts[1]), server.baseUrl)
            .href,
        );
        const displayed = recommendation(page);
        await displayed.first().waitFor();
        await expect.poll(() => displayed.first().isEnabled()).toBe(true);
        expect(
          await displayed
            .locator(".plugin-recommended-prompts__text > span:last-child")
            .allTextContents(),
        ).toEqual([prompts[0]]);
        expect(new URL(page.url()).searchParams.has("tryPrompt")).toBe(false);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        await displayed.first().click();
        await expectUnsent(page, gateway);
      } finally {
        await context.close();
      }
    },
  );
  it.each(["archive mismatch", "no published prompts", "missing installed sibling"] as const)(
    "keeps the same local and registry prompt available only in Settings: %s",
    async (reason) => {
      const context = await newContext();
      const page = await context.newPage();
      const owner = {
        ...installed,
        clawhubFamily: "bundle-plugin" as const,
        recommendedPrompts: [prompts[1]],
        ...(reason === "missing installed sibling"
          ? { clawhubRelease: releaseFact(installed.version, [prompts[1]]) }
          : {}),
      };
      const catalog = publishedRelease(owner.version, [prompts[1]]);
      if (reason === "missing installed sibling") {
        catalog.plugin.local.pluginId = "calendar-reports";
      }
      const release = { packageName: owner.clawhubPackage, version: owner.version };
      const read = {
        ...calendarInspection,
        plugin: {
          ...owner,
          ...(reason === "no published prompts" ? { clawhubRelease: release } : {}),
        },
        source: {
          kind: "clawhub",
          packageName: owner.clawhubPackage,
          integrity: "a".repeat(64),
          integrityKind: "sha256",
        },
        overview: { recommendedPrompts: [prompts[1]] },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(owner),
          "plugins.list": inventory([owner]),
          "plugins.inspect": read,
          "plugins.catalog.get": catalog,
        },
      });
      try {
        await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
        const displayed = recommendation(page).first();
        await displayed.or(composer(page)).first().waitFor();
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await displayed.textContent()).toContain(prompts[1]);
        await displayed.click();
        await expectUnsent(page, gateway, prompts[1]);
      } finally {
        await context.close();
      }
    },
  );
  it("does not borrow catalog examples when the installed plugin has no prompts", async () => {
    const context = await newContext();
    const page = await context.newPage();
    await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "plugins.inspect": { ...calendarInspection, catalog: detail },
        "plugins.list": inventory([{ ...installed, recommendedPrompts: undefined }]),
      },
    });
    try {
      await page.goto(new URL(catalogPath, server.baseUrl).href);
      await page
        .getByRole("switch", { name: "Calendar Plus", checked: true, exact: true })
        .waitFor();
      await settleLaunch(page);
      expect(await recommendation(page).count()).toBe(0);
    } finally {
      await context.close();
    }
  });
  it("shows the inspected legacy release prompt and opens its desktop link without sending", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const legacy = { ...installed, recommendedPrompts: [prompts[0]] };
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(legacy),
        "plugins.list": inventory([legacy]),
        "plugins.inspect": {
          ...calendarInspection,
          plugin: { ...legacy, clawhubRelease: releaseFact(legacy.version, [prompts[1]]) },
          overview: { recommendedPrompts: [prompts[1]] },
        },
        "plugins.catalog.get": {
          cases: [
            {
              match: { id: calendarDiscoveryPlugin.id, version: legacy.version },
              response: publishedRelease(legacy.version, [prompts[1]]),
            },
            {
              match: { id: calendarDiscoveryPlugin.id },
              response: publishedRelease("2.0.0", [prompts[0]]),
            },
          ],
        },
      },
    });
    try {
      await page.goto(new URL(catalogPath, server.baseUrl).href);
      const displayed = recommendation(page);
      await displayed.first().waitFor();
      expect(
        await displayed
          .locator(".plugin-recommended-prompts__text > span:last-child")
          .allTextContents(),
      ).toEqual([prompts[1]]);
      await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
      await expectUnsent(page, gateway, prompts[1]);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("uses the inspected published version instead of the legacy embedded version for details and desktop links", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const legacy = { ...installed, version: "1.2.3", recommendedPrompts: undefined };
    const version = "1.2.5";
    const description = "Installed 1.2.5 release details";
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(legacy),
        "plugins.list": inventory([legacy]),
        "plugins.inspect": {
          ...calendarInspection,
          plugin: {
            ...legacy,
            version,
            description,
            clawhubRelease: releaseFact(version, [prompts[1]]),
          },
          source: {
            ...calendarInspection.source,
            integrity: "a".repeat(64),
            integrityKind: "sha256",
          },
          overview: { recommendedPrompts: [prompts[1]] },
        },
        "plugins.catalog.get": {
          cases: [
            {
              match: { id: calendarDiscoveryPlugin.id, version },
              response: publishedRelease(version, [prompts[1]]),
            },
            {
              match: { id: calendarDiscoveryPlugin.id },
              response: publishedRelease(legacy.version, [prompts[0]]),
            },
          ],
        },
      },
    });
    try {
      await page.goto(new URL(tryPath(prompts[0]), server.baseUrl).href);
      const displayed = recommendation(page);
      await displayed.first().waitFor();
      expect(
        await displayed
          .locator(".plugin-recommended-prompts__text > span:last-child")
          .allTextContents(),
      ).toEqual([prompts[1]]);
      await page.getByText(description, { exact: true }).waitFor();
      await page.getByText(version, { exact: true }).first().waitFor();
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      expect(
        (await gateway.getRequests("plugins.catalog.get")).map((read) => read.params),
      ).not.toContainEqual({ id: calendarDiscoveryPlugin.id, version: legacy.version });
      await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
      await expectUnsent(page, gateway, prompts[1]);
      expect((await gateway.getRequests("plugins.catalog.get")).map((read) => read.params)).toEqual(
        [{ id: calendarDiscoveryPlugin.id }],
      );
    } finally {
      await context.close();
    }
  });
  it("keeps a versionless local prompt in Settings without admitting it from a desktop link", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const owner = {
      ...installed,
      version: undefined,
      clawhubFamily: "bundle-plugin" as const,
      recommendedPrompts: undefined,
    };
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(owner),
        "plugins.list": inventory([owner]),
        "plugins.inspect": {
          ...calendarInspection,
          plugin: owner,
          source: {
            kind: "clawhub",
            packageName: owner.clawhubPackage,
            integrity: "a".repeat(64),
            integrityKind: "sha256",
          },
          overview: { recommendedPrompts: [prompts[1]] },
        },
        "plugins.catalog.get": {
          ...detail,
          detail: {
            ...detail.detail,
            remoteError: "offline",
            selectedRelease: null,
            recommendedPrompts: undefined,
          },
        },
      },
    });
    try {
      await page.goto(new URL(`/settings/plugins/${owner.id}`, server.baseUrl).href);
      await gateway.waitForRequest("plugins.catalog.get");
      await recommendation(page).first().waitFor();
      expect(await recommendation(page).allTextContents()).toEqual([
        expect.stringContaining(prompts[1]),
      ]);
      await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
      await gateway.waitForRequest("plugins.inspect");
      await settleLaunch(page);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it.each([
    [400, "first example"],
    [1280, "first example"],
    [400, "no examples at inspection"],
    [1280, "no examples at inspection"],
    [400, "saved"],
    [1280, "saved"],
    [400, "none"],
    [820, "none"],
    [1280, "none"],
    [400, "recovered"],
    [1280, "recovered"],
  ] as const)(
    "keeps installed prose independent of a populated sidebar at %ipx: %s",
    async (width, examples) => {
      const context = await newContext({ width, height: 1400 });
      const page = await context.newPage();
      const firstExample = examples === "first example";
      const saved = examples === "saved" ? [prompts[1]] : [];
      const published = firstExample || examples === "recovered" ? [prompts[1]] : saved;
      const plugin =
        firstExample || examples === "recovered"
          ? { ...installed, recommendedPrompts: undefined, clawhubFamily: "bundle-plugin" as const }
          : cachedInstalled(saved);
      const remote = publishedRelease(plugin.version, published);
      const inspection = {
        ...calendarInspection,
        plugin: firstExample ? cachedInstalled(published) : plugin,
        overview: { readme: "# Local guide\n\nChoose a shared calendar to plan your week." },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(plugin),
          "plugins.list": inventory([plugin]),
          "plugins.inspect": inspection,
          "plugins.catalog.get": {
            ...remote,
            plugin: {
              ...remote.plugin,
              catalog: {
                ...remote.plugin.catalog,
                categories: ["tools", "productivity", "channels"],
                downloads: 1200,
              },
            },
            detail: {
              ...remote.detail,
              createdAt: 1710000000000,
              updatedAt: 1720000000000,
              repositoryUrl: "https://github.com/acme/calendar",
              documentationUrl: "https://example.org/calendar/docs",
              security: {
                status: "clean",
                verdict: "review",
                auditUrl: "https://clawhub.ai/acme/plugins/calendar/security-audit?version=1.2.3",
              },
            },
          },
        },
      });
      try {
        await page.goto(new URL("/new", server.baseUrl).href);
        await waitForControlUiRoute(page, { routeId: "new-session" });
        const holdInspection = firstExample || examples === "no examples at inspection";
        if (holdInspection) {
          await gateway.deferNext("plugins.inspect");
        }
        await gateway.deferNext("plugins.catalog.get");
        await navigate(page, "/settings/plugins/calendar-plus");
        const summary = page.locator(".plugin-catalog-detail__summary");
        const dir = capture
          ? createControlUiE2eArtifactDir(`full-rail-${examples}-${width}`)
          : undefined;
        let initialSummary;
        if (holdInspection) {
          await gateway.waitForRequest("plugins.inspect");
          await summary.waitFor({ timeout: 5000 });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await settleLaunch(page);
          initialSummary = await summary.boundingBox();
          expect(initialSummary).not.toBeNull();
          if (dir) {
            const shot = await takeControlUiScreenshotFrame(
              page,
              page.locator("#control-ui-main"),
              [summary],
              { animations: "disabled" },
            );
            writeFileSync(`${dir}/inspection.png`, shot.png);
          }
          await gateway.resolveDeferred("plugins.inspect");
        }
        await gateway.waitForRequest("plugins.catalog.get");
        const guide = page.getByText("Local guide", { exact: true });
        const sidebar = page.locator(".plugin-catalog-detail__sidebar");
        await guide.waitFor({ timeout: 5000 });
        await summary.waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const measure = async (stage: string) => {
          await settleLaunch(page);
          if (dir) {
            const shot = await takeControlUiScreenshotFrame(
              page,
              page.locator("#control-ui-main"),
              [guide, summary],
              { animations: "disabled" },
            );
            writeFileSync(`${dir}/${stage}.png`, shot.png);
          }
          return {
            summary: await summary.boundingBox(),
            guide: await guide.boundingBox(),
            rail: await sidebar.boundingBox(),
          };
        };
        const before = await measure("pending");
        expect(await recommendation(page).count()).toBe(firstExample ? 1 : saved.length);
        if (examples === "recovered") {
          await gateway.setMethodResponse("plugins.inspect", {
            ...inspection,
            plugin: cachedInstalled(published),
          });
        }
        await gateway.resolveDeferred("plugins.catalog.get");
        await page.getByRole("link", { name: /Security audit/iu }).waitFor({ timeout: 5000 });
        const after = await measure("resolved");
        if (dir) {
          writeFileSync(`${dir}/geometry.json`, JSON.stringify({ initialSummary, before, after }));
        }
        expect(await recommendation(page).count()).toBe(published.length);
        if (holdInspection) {
          await page.getByText("calendar_create", { exact: true }).waitFor({ timeout: 5000 });
          expect(before.summary).toEqual(initialSummary);
        }
        expect(after.rail!.height).toBeGreaterThan(before.rail!.height);
        expect(after.summary).toEqual(before.summary);
        expect(after.guide).toEqual(before.guide);
      } finally {
        await context.close();
      }
    },
  );
  it.each([
    [400, "readme"],
    [1280, "readme"],
    [400, "inspection"],
    [1280, "inspection"],
    [400, "summary"],
    [1280, "summary"],
    [400, "versioned"],
    [1280, "versioned"],
    [400, "sidebar"],
    [1280, "sidebar"],
    [400, "name"],
    [1280, "name"],
    [400, "more"],
    [1280, "more"],
    [400, "empty"],
    [1280, "empty"],
  ] as const)(
    "keeps a visible installed example stationary when details arrive at %ipx: %s",
    async (width, scenario) => {
      const sidebar = scenario === "sidebar";
      const holdInspection = sidebar || scenario === "versioned";
      const inspectionOnly = scenario === "inspection";
      const expands = scenario !== "readme" && !inspectionOnly;
      const context = await newContext({ width, height: 1100 });
      const page = await context.newPage();
      const replacements =
        scenario === "more"
          ? ["Check the team calendar.", "Find a time to meet.", "Prepare a meeting agenda."]
          : scenario === "empty"
            ? []
            : [prompts[1]];
      const verified = cachedInstalled(replacements);
      const plugin = expands
        ? {
            ...verified,
            recommendedPrompts: [prompts[1]],
            version: sidebar ? undefined : verified.version,
            clawhubRelease: undefined,
            clawhubFamily: "bundle-plugin" as const,
          }
        : verified;
      const releaseName =
        scenario === "name"
          ? "Calendar Plus for cross-time-zone planning and shared project availability across your entire organization"
          : verified.name;
      const longDescription =
        "Find shared calendar availability for a project review, compare working hours across time zones, and suggest times when everyone on the team can join.";
      const remote = publishedRelease(verified.version, replacements);
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(plugin),
          "plugins.list": inventory([
            inspectionOnly
              ? {
                  ...plugin,
                  recommendedPrompts: undefined,
                  clawhubRelease: undefined,
                  clawhubFamily: "bundle-plugin" as const,
                }
              : plugin,
          ]),
          "plugins.inspect": {
            ...calendarInspection,
            plugin,
            source: { ...calendarInspection.source, integrity: "a".repeat(64) },
          },
          "plugins.catalog.get": {
            ...remote,
            detail: {
              ...remote.detail,
              readme:
                "# Calendar workflows\n\nPlan the week with your team. Find shared availability and schedule a review without leaving the conversation.",
            },
          },
        },
      });
      try {
        await page.goto(new URL("/new", server.baseUrl).href);
        await waitForControlUiRoute(page, { routeId: "new-session" });
        if (holdInspection) {
          await gateway.deferNext("plugins.inspect");
        }
        await gateway.deferNext("plugins.catalog.get");
        await navigate(page, "/settings/plugins/calendar-plus");
        await gateway.waitForRequest(holdInspection ? "plugins.inspect" : "plugins.catalog.get");
        const example = recommendation(page).first();
        await example.waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await settleLaunch(page);
        const actions = page.locator(".plugin-catalog-detail__actions");
        const initialActions = await actions.boundingBox();
        expect(initialActions).not.toBeNull();
        const before = await example.boundingBox();
        expect(before).not.toBeNull();
        const readme = page.getByText("Calendar workflows", { exact: true });
        expect(await readme.count()).toBe(0);
        const dir = capture
          ? createControlUiE2eArtifactDir(`late-${scenario}-${width}`)
          : undefined;
        const frame = async (stage: string) => {
          if (dir && scenario !== "empty") {
            const shot = await takeControlUiScreenshotFrame(
              page,
              page.locator("#control-ui-main"),
              [example],
              { animations: "disabled" },
            );
            writeFileSync(`${dir}/${stage}.png`, shot.png);
          }
        };
        await frame("pending");
        const summary = page.locator(".plugin-catalog-detail__summary");
        const initialSummary = await summary.boundingBox();
        let loading = before;
        let loadingSummary = initialSummary;
        if (holdInspection) {
          if (sidebar) {
            expect(await page.locator(".plugin-catalog-detail__sidebar").count()).toBe(0);
          }
          expect(initialSummary).not.toBeNull();
          await gateway.resolveDeferred("plugins.inspect");
          await gateway.waitForRequest("plugins.catalog.get");
          await page.locator(".plugin-catalog-detail__sidebar").waitFor();
          await settleLaunch(page);
          loading = await example.boundingBox();
          loadingSummary = await summary.boundingBox();
          await frame("loading");
        }
        const tool = page.getByText("calendar_create", { exact: true });
        await tool.waitFor();
        const initialTool = await tool.boundingBox();
        expect(initialTool).not.toBeNull();
        if (expands) {
          await gateway.setMethodResponse("plugins.inspect", {
            ...calendarInspection,
            plugin: { ...verified, name: releaseName, description: longDescription },
            source: { ...calendarInspection.source, integrity: "a".repeat(64) },
          });
        }
        await gateway.resolveDeferred("plugins.catalog.get");
        if (expands) {
          await page.getByText(longDescription, { exact: true }).waitFor({ timeout: 5000 });
        }
        await readme.waitFor();
        await settleLaunch(page);
        expect(await recommendation(page).count()).toBe(replacements.length);
        const after = replacements.length ? await example.boundingBox() : null;
        await frame("resolved");
        if (dir) {
          writeFileSync(
            `${dir}/geometry.json`,
            JSON.stringify({
              width,
              before,
              loading,
              after,
              initialActions,
              finalActions: await actions.boundingBox(),
              initialSummary,
              loadingSummary,
              finalSummary: await summary.boundingBox(),
              initialTool,
              finalTool: await tool.boundingBox(),
            }),
          );
        }
        await page
          .getByRole("heading", { name: releaseName, exact: true })
          .waitFor({ timeout: 5000 });
        expect(await actions.boundingBox()).toEqual(initialActions);
        expect(loading).toEqual(before);
        expect(await tool.boundingBox()).toEqual(initialTool);
        if (sidebar || scenario === "more" || scenario === "empty") {
          const refreshed = {
            ...verified,
            description: "Refreshed inventory summary",
            clawhubFamily: "bundle-plugin" as const,
          };
          const reads = (await gateway.getRequests("plugins.inspect")).length;
          await gateway.setMethodResponse("plugins.list", inventory([refreshed], 2));
          await gateway.setMethodResponse("plugins.inspect", {
            ...calendarInspection,
            plugin: refreshed,
            source: { ...calendarInspection.source, integrity: "a".repeat(64) },
          });
          await gateway.setMethodResponse("plugins.uiDescriptors", {
            ...enabledWorkboardCapabilities(),
            methods,
            generation: 2,
            controlUiTabs: [],
          });
          await gateway.emitGatewayEvent("plugins.changed", { generation: 2 });
          await gateway.waitForRequest("plugins.inspect", { after: reads });
          await page.getByText(refreshed.description, { exact: true }).waitFor({ timeout: 5000 });
          await settleLaunch(page);
          const refreshedTool = await tool.boundingBox();
          const refreshedSummary = await summary.boundingBox();
          await frame("refreshed");
          if (dir) {
            writeFileSync(
              `${dir}/refresh.json`,
              JSON.stringify({ initialTool, refreshedTool, initialSummary, refreshedSummary }),
            );
          }
          expect(refreshedTool).toEqual(initialTool);
          expect(refreshedSummary?.y).toBe(initialSummary?.y);
          expect(await recommendation(page).count()).toBe(replacements.length);
          if (sidebar) {
            expect(await example.boundingBox()).toEqual(before);
          }
        }
        if (scenario === "more") {
          const last = recommendation(page).last();
          await last.scrollIntoViewIfNeeded();
          expect(await last.textContent()).toContain(replacements[2]);
          await last.click({ trial: true });
        } else if (scenario !== "empty") {
          expect(after).toEqual(before);
        }
        const finalSummary = await summary.boundingBox();
        expect(loadingSummary).toEqual(initialSummary);
        expect(finalSummary?.y).toBe(initialSummary?.y);
        expect(initialSummary?.x).toBe(finalSummary?.x);
        expect(initialSummary?.width).toBe(finalSummary?.width);
        expect(initialSummary?.y).toBeGreaterThan(before!.y + before!.height);
        expect((await readme.boundingBox())?.y).toBeGreaterThan(before!.y + before!.height);
      } finally {
        await context.close();
      }
    },
  );
  it.each([
    ["mirror", 820],
    ["missing embedded release", 1280],
    ["no saved version", 400],
    ["first inspection prepared", 1280],
  ] as const)(
    "refreshes local Settings artwork without moving controls when the verified release arrives: %s at %ipx",
    async (scenario, width) => {
      const context = await newContext({ width, height: 1000 });
      const page = await context.newPage();
      const alreadyPrepared = scenario === "first inspection prepared";
      const mirror = scenario === "mirror";
      const versionless = scenario === "no saved version";
      const localDescription = versionless ? undefined : "Local install details";
      const releaseDescription = alreadyPrepared
        ? "Verified installed release details"
        : "Find shared calendar availability for a project review, compare working hours across time zones, and suggest times when everyone on the team can join.";
      const localId = "local_Y2FsZW5kYXItcGx1cw";
      const plugin = {
        ...installed,
        hasIcon: true,
        description: localDescription,
        recommendedPrompts: undefined,
        version: versionless ? undefined : "1.2.3",
        ...(versionless ? { clawhubFamily: "bundle-plugin" as const } : {}),
        catalogId: mirror ? localId : installed.catalogId,
        clawhubPackage: mirror ? undefined : installed.clawhubPackage,
      };
      const source = {
        ...calendarInspection.source,
        packageName: mirror ? "@mirror/calendar" : installed.clawhubPackage,
        ...(versionless ? { spec: "clawhub:calendar-plus@1.2.5" } : {}),
        integrity: "a".repeat(64),
        integrityKind: "sha256",
      };
      const local = {
        ...calendarInspection,
        plugin,
        source,
      };
      const version = "1.2.5";
      const recovered = {
        ...local,
        plugin: {
          ...plugin,
          version,
          description: releaseDescription,
          clawhubRelease: releaseFact(version, [prompts[1]], source.packageName),
        },
        overview: { recommendedPrompts: [prompts[1]] },
      };
      const remote = publishedRelease(version, [prompts[1]]);
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(plugin),
          "plugins.list": inventory([plugin]),
          "plugins.inspect": alreadyPrepared ? recovered : local,
          "plugins.catalog.get": mirror
            ? {
                cases: [
                  {
                    match: { id: localId },
                    response: {
                      ...remote,
                      plugin: { ...remote.plugin, id: localId },
                      detail: {
                        ...remote.detail,
                        origin: "local",
                        selectedRelease: null,
                        recommendedPrompts: undefined,
                      },
                    },
                  },
                  { match: { id: installed.catalogId }, response: remote },
                ],
              }
            : versionless
              ? {
                  cases: [
                    { match: { id: plugin.catalogId, version }, response: remote },
                    {
                      match: { id: plugin.catalogId },
                      response: {
                        ...remote,
                        plugin: {
                          ...remote.plugin,
                          catalog: {
                            ...remote.plugin.catalog,
                            family: "code-plugin",
                            latestVersion: undefined,
                          },
                        },
                        detail: {
                          ...remote.detail,
                          selectedRelease: null,
                          recommendedPrompts: undefined,
                        },
                      },
                    },
                  ],
                }
              : remote,
        },
      });
      const iconPath = `/__openclaw__/plugin-icon/${plugin.id}`;
      const isIcon = (response: { url: () => string }) =>
        new URL(response.url()).pathname === iconPath;
      await page.route(`**${iconPath}*`, async (route) => {
        await route.fulfill({
          contentType: "image/png",
          body: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zb0YAAAAASUVORK5CYII=",
            "base64",
          ),
        });
      });
      try {
        await page.goto(new URL("/new", server.baseUrl).href);
        await waitForControlUiRoute(page, { routeId: "new-session" });
        if (alreadyPrepared) {
          // Another client has prepared this release since this browser loaded inventory.
          await gateway.deferNext("plugins.inspect");
          const original = page.waitForResponse(isIcon);
          await navigate(page, "/settings/plugins/calendar-plus");
          await gateway.waitForRequest("plugins.inspect");
          expect((await original).ok()).toBe(true);
          const refreshed = page.waitForResponse(isIcon, { timeout: 5000 });
          await gateway.resolveDeferred("plugins.inspect");
          await page.getByText(releaseDescription, { exact: true }).waitFor();
          expect((await refreshed).ok()).toBe(true);
          expect(await gateway.getRequests("plugins.inspect")).toHaveLength(1);
          return;
        }
        const params = {
          id: plugin.catalogId,
          ...(!mirror && plugin.version ? { version: plugin.version } : {}),
        };
        await gateway.deferNext("plugins.catalog.get", params);
        const localIcon = page.waitForResponse(isIcon);
        await navigate(page, "/settings/plugins/calendar-plus");
        await gateway.waitForRequest("plugins.catalog.get", { match: params });
        if (localDescription) {
          await page.getByText(localDescription, { exact: true }).waitFor();
        } else {
          await page.getByText("calendar_create", { exact: true }).waitFor();
          expect(await page.locator(".plugin-catalog-detail__summary").count()).toBe(0);
        }
        expect(await recommendation(page).count()).toBe(0);
        expect((await localIcon).ok()).toBe(true);
        const tool = page.getByText("calendar_create", { exact: true });
        await tool.waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await settleLaunch(page);
        const initialToolBounds = await tool.boundingBox();
        expect(initialToolBounds).not.toBeNull();
        const shifts = await observeLayoutShifts(page);
        const refreshedIcon = page.waitForResponse(isIcon);
        await gateway.setMethodResponse("plugins.inspect", recovered);
        if (mirror || versionless) {
          await gateway.resolveDeferred("plugins.catalog.get");
        } else {
          await gateway.rejectDeferred("plugins.catalog.get", {
            code: "UNAVAILABLE",
            message: "No such embedded release",
          });
        }
        await page.getByText(releaseDescription, { exact: true }).waitFor();
        expect((await refreshedIcon).ok()).toBe(true);
        await page.getByText(version, { exact: true }).first().waitFor();
        const displayed = recommendation(page);
        await displayed.first().waitFor();
        expect(
          await displayed
            .locator(".plugin-recommended-prompts__text > span:last-child")
            .allTextContents(),
        ).toEqual([prompts[1]]);
        await settleLaunch(page);
        expect(await tool.boundingBox()).toEqual(initialToolBounds);
        const descriptionBounds = await page
          .getByText(releaseDescription, { exact: true })
          .boundingBox();
        expect(descriptionBounds?.y).toBeGreaterThan(
          initialToolBounds!.y + initialToolBounds!.height,
        );
        const layoutShifts = await shifts.evaluate((probe) => probe.read());
        await shifts.evaluate((probe) => probe.stop());
        await shifts.dispose();
        expect(layoutShifts.entries).toEqual([]);
        expect(
          (await gateway.getRequests("plugins.catalog.get")).map((read) => read.params),
        ).toEqual(mirror ? [params] : [params, { id: plugin.catalogId, version }]);
        if (versionless) {
          await followExample(page, prompts[1]);
          await expectUnsent(page, gateway, prompts[1]);
        } else if (mirror) {
          await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
          await waitForControlUiRoute(page, { routeId: "plugins", pathname: "/plugins" });
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        }
      } finally {
        await context.close();
      }
    },
  );
  it.each(["install", "enable", "cancel", "failure", "policy", "supersede"] as const)(
    "uses the existing activation flow for a desktop prompt handoff: %s",
    async (outcome) => {
      const context = await newContext();
      const page = await context.newPage();
      const disabled = { ...cachedInstalled(), enabled: false, state: "disabled" as const };
      const enabling = outcome === "enable";
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: {
          ...responses(enabling ? disabled : installed),
          "plugins.catalog.get": enabling ? publishedRelease(disabled.version) : detail,
          "plugins.list": enabling ? inventory([disabled]) : initialInventory,
        },
      });
      try {
        const pluginPages = await observePluginPages(page);
        const method = enabling ? "plugins.setEnabled" : "plugins.install";
        const confirm = page.getByRole("button", {
          name: enabling ? "Enable and continue" : "Install and continue",
          exact: true,
        });
        const url = new URL(tryPath(prompts[1]), server.baseUrl);
        await page.goto(
          outcome === "supersede" ? new URL(tryPath(prompts[0]), url).href : url.href,
        );
        await confirm.waitFor();
        if (outcome === "supersede") {
          const oldConfirm = await confirm.elementHandle();
          await evaluateControlUiContext(
            page,
            (app, location) => app.navigate("plugins", location),
            { pathname: url.pathname, search: url.search },
          );
          await oldConfirm.waitForElementState("hidden");
          await confirm.waitFor();
        }
        expect(await gateway.getRequests(method)).toHaveLength(0);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        if (outcome === "cancel") {
          await page.getByRole("button", { name: "Cancel", exact: true }).click();
          await recommendation(page).first().waitFor();
          await page.reload();
          await recommendation(page).first().waitFor();
          expect(await confirm.count()).toBe(0);
        } else {
          await gateway.deferNext(method);
          await confirm.click();
          await gateway.waitForRequest(method);
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
          if (outcome === "failure" || outcome === "policy") {
            await gateway.rejectDeferred(method, {
              code: outcome === "policy" ? "INVALID_REQUEST" : "UNAVAILABLE",
              message:
                outcome === "policy"
                  ? "Synthetic policy blocked install"
                  : "Synthetic download failed",
              details: { pluginInstallRejected: true },
            });
            await page.locator('.plugins-row-message[role="alert"]').waitFor();
          } else {
            await gateway.setMethodResponse("plugins.list", inventory([installed], 1));
            await gateway.resolveDeferred(method, {
              ok: true,
              plugin: installed,
              restartRequired: false,
            });
            await expectUnsent(page, gateway, prompts[1]);
            expect(pluginPages).toEqual([]);
            return;
          }
        }
        expect(new URL(page.url()).pathname).toBe(catalogPath);
        expect(new URL(page.url()).searchParams.has("tryPrompt")).toBe(false);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      } finally {
        await context.close();
      }
    },
  );

  it.each(["stale", "invalid", "legacy"] as const)(
    "stays on the plugin page without substituting an example: %s",
    async (kind) => {
      const context = await newContext();
      const page = await context.newPage();
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: responses(),
      });
      try {
        await page.goto(
          new URL(
            kind === "legacy"
              ? catalogPath
              : kind === "invalid"
                ? catalogPath + "?tryPrompt=invalid"
                : tryPath("A removed published example."),
            server.baseUrl,
          ).href,
        );
        await recommendation(page).first().waitFor();
        await expect.poll(() => new URL(page.url()).searchParams.has("tryPrompt")).toBe(false);
        await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
        expect(new URL(page.url()).pathname).toBe(catalogPath);
        expect(
          await page.getByRole("button", { name: "Install and continue", exact: true }).count(),
        ).toBe(0);
        expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        expect(
          await page
            .getByRole("alert")
            .filter({ hasText: "Reopen the example in ClawHub" })
            .count(),
        ).toBe(0);
        if (kind === "legacy") {
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await proof(page, "legacy-link-listing");
        }
      } finally {
        await context.close();
      }
    },
  );

  it("omits absent metadata, keeps header/actions, waits for install and preserves another chat draft", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "plugins.catalog.get": {
          ...detail,
          detail: { ...detail.detail, recommendedPrompts: undefined },
        },
      },
    });
    try {
      await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
      await page.getByRole("button", { name: "Install", exact: true }).waitFor();
      expect(await page.locator(".plugin-recommended-prompts").count()).toBe(0);
      expect(await page.locator(".plugin-catalog-detail__summary").textContent()).toBe(
        calendarPlugin.description,
      );
      await gateway.setMethodResponse("plugins.catalog.get", detail);
      await page.goto(controlUiSessionUrl(server.baseUrl, "agent:main:main"));
      await composer(page).fill("Existing private planning draft");
      await waitForCommittedComposerDraft(
        page,
        "chat:v3:agent:main:main\u0000agent:main",
        "Existing private planning draft",
        0,
      );
      await navigate(page, `/plugins/${calendarDiscoveryPlugin.id}`);
      await recommendation(page).first().waitFor();
      expect(await recommendation(page).count()).toBe(3);
      expect(
        await recommendation(page)
          .locator(".plugin-recommended-prompts__text > span:last-child")
          .allTextContents(),
      ).toEqual(prompts);
      expect(
        await recommendation(page)
          .first()
          .locator(".plugin-prompt-mention > span:last-child")
          .textContent(),
      ).toBe("Calendar Plus");
      const geometry = await page.locator(".plugin-recommended-prompts").evaluate((panel) => {
        return {
          inMain: panel.parentElement?.classList.contains("plugin-catalog-detail__main"),
          afterHeader: panel
            .closest(".plugin-catalog-detail__content")
            ?.previousElementSibling?.classList.contains("plugin-catalog-detail__hero"),
          fits: panel.scrollWidth <= panel.clientWidth,
        };
      });
      await proof(page, "before-install");
      expect(geometry).toMatchObject({
        inMain: true,
        afterHeader: true,
        fits: true,
      });
      await gateway.deferNext("plugins.install");
      await recommendation(page).first().click();
      await page.getByRole("button", { name: "Install and continue", exact: true }).click();
      expect((await gateway.waitForRequest("plugins.install")).params).toEqual({
        source: "clawhub",
        packageName: "calendar-plus",
      });
      await expect
        .poll(() => page.locator('.plugin-recommended-prompts__list[aria-busy="true"]').count())
        .toBe(1);
      expect(await recommendation(page).first().isDisabled()).toBe(true);
      const spinner = recommendation(page).first().locator(".btn__spinner");
      expect(await spinner.isVisible()).toBe(true);
      expect(await spinner.evaluate((el) => getComputedStyle(el).animationName)).not.toBe("none");
      await recommendation(page)
        .first()
        .evaluate((button: HTMLButtonElement) => {
          button.click();
          button.click();
        });
      expect(await gateway.getRequests("plugins.install")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await proof(page, "install-pending");
      const needsSetup = { ...installed, enabled: false, state: "needs-setup" as const };
      await gateway.setMethodResponse(
        "plugins.list",
        inventory([...initialInventory.plugins, needsSetup], 1),
      );
      await gateway.resolveDeferred("plugins.install", {
        ok: true,
        plugin: needsSetup,
        restartRequired: false,
      });
      await expectUnsent(page, gateway);
      expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
      await proof(page, "after-install-editable");
      const existingPath = new URL(controlUiSessionUrl(server.baseUrl, "agent:main:main")).pathname;
      await evaluateControlUiContext(
        page,
        (app, pathname) => app.navigate("chat", { pathname }),
        existingPath,
      );
      await expect.poll(() => composer(page).inputValue()).toBe("Existing private planning draft");
    } finally {
      await context.close();
    }
  });
  it("keeps chat-creation failure visible after installation changes to the runtime identity", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "sessions.create": {
          __mockError: { code: "UNAVAILABLE", message: "Synthetic chat creation failed" },
        },
      },
    });
    try {
      await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
      await gateway.deferNext("plugins.install");
      await recommendation(page).first().click();
      await page.getByRole("button", { name: "Install and continue", exact: true }).click();
      await gateway.waitForRequest("plugins.install");
      await gateway.setMethodResponse("plugins.list", inventory([installed], 1));
      await gateway.resolveDeferred("plugins.install", {
        ok: true,
        plugin: installed,
        restartRequired: false,
      });
      await gateway.waitForRequest("sessions.create");
      await page
        .getByRole("switch", { name: "Calendar Plus", checked: true, exact: true })
        .waitFor();
      await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
      expect(new URL(page.url()).pathname).toBe(`/plugins/${calendarDiscoveryPlugin.id}`);
      expect(await page.locator('.plugins-row-message[role="alert"]').allTextContents()).toEqual(
        expect.arrayContaining([expect.stringContaining("Synthetic chat creation failed")]),
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("retains an install failure and lets recommendation retry open exactly one unsent chat", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: responses(),
    });
    try {
      await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
      await gateway.deferNext("plugins.install");
      await recommendation(page).first().click();
      await page.getByRole("button", { name: "Install and continue", exact: true }).click();
      await gateway.waitForRequest("plugins.install");
      await gateway.rejectDeferred("plugins.install", {
        code: "UNAVAILABLE",
        message: "Synthetic download failed",
        details: { pluginInstallRejected: true },
      });
      await page.locator('.plugins-row-message[role="alert"]').waitFor();
      await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
      expect(new URL(page.url()).pathname).toBe(`/plugins/${calendarDiscoveryPlugin.id}`);
      expect(await page.getByRole("button", { name: "Retry install", exact: true }).count()).toBe(
        1,
      );
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await proof(page, "install-failure");
      await gateway.deferNext("plugins.install");
      await recommendation(page).first().click();
      await page.getByRole("button", { name: "Install and continue", exact: true }).click();
      await gateway.waitForRequest("plugins.install", { after: 1 });
      await gateway.setMethodResponse("plugins.list", inventory([installed], 1));
      await gateway.resolveDeferred("plugins.install", {
        ok: true,
        plugin: installed,
        restartRequired: false,
      });
      await expectUnsent(page, gateway);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(2);
    } finally {
      await context.close();
    }
  });
  it("requires activation approval before enable and capability-consent, then opens an unsent chat", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const disabled = { ...installed, enabled: false, state: "disabled" as const };
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: { ...responses(disabled), "plugins.list": inventory([disabled]) },
    });
    try {
      await page.goto(controlUiSessionUrl(server.baseUrl, "agent:main:main"));
      await composer(page).waitFor();
      await navigate(page, "/settings/plugins/calendar-plus");
      await recommendation(page).first().waitFor();
      await page.evaluate(() => {
        const get = customElements.get.bind(customElements);
        customElements.get = function (tag) {
          if (tag !== "openclaw-modal-dialog") {
            return get(tag);
          }
          customElements.get = get;
          throw new Error("Synthetic confirmation preparation failed");
        };
      });
      await recommendation(page).first().click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Synthetic confirmation preparation failed" })
        .waitFor();
      await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
      await recommendation(page).first().click();
      const activation = page.getByRole("dialog", {
        name: "Enable Calendar Plus before opening chat?",
        exact: true,
      });
      await activation.waitFor();
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat" });
      await expect.poll(() => activation.count()).toBe(0);
      expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await navigate(page, "/settings/plugins/calendar-plus");
      await recommendation(page).first().click();
      await activation.getByRole("button", { name: "Cancel", exact: true }).click();
      const dialog = page.locator("[data-plugin-consent]");
      const enable = dialog.getByRole("button", { name: "Enable Calendar Plus", exact: true });
      for (const attempt of [0, 1]) {
        await gateway.deferNext("plugins.setEnabled");
        await recommendation(page).first().click();
        await activation.getByRole("button", { name: "Enable and continue", exact: true }).click();
        expect(
          (await gateway.waitForRequest("plugins.setEnabled", { after: attempt })).params,
        ).toEqual({ pluginId: "calendar-plus", enabled: true });
        await gateway.rejectDeferred("plugins.setEnabled", {
          code: "INVALID_REQUEST",
          message: "Review new capabilities",
          details: {
            capabilityConsentCode: "PLUGIN_CAPABILITY_CONSENT_REQUIRED",
            pluginId: "calendar-plus",
            reviewToken: calendarInspection.reviewToken,
            widened: { tools: ["calendar_create"] },
          },
        });
        await expect.poll(() => enable.isEnabled()).toBe(true);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        if (attempt === 0) {
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          await expect.poll(() => recommendation(page).first().isEnabled()).toBe(true);
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        }
      }
      await proof(page, "enable-consent");
      await gateway.deferNext("plugins.setEnabled");
      await enable.evaluate((original) => {
        const record = (event?: Event) => {
          const target = event?.composedPath()[0];
          const element = target instanceof Element ? target : null;
          const control = element?.closest("button, [role=switch]");
          const label = control?.getAttribute("aria-label") ?? control?.textContent;
          const panel = document.querySelector("[data-plugin-consent]");
          const confirm = panel?.querySelector("button.primary");
          console.debug(
            "[plugin-consent]",
            JSON.stringify({
              event: event?.type ?? "armed",
              target: element?.localName,
              classes: element?.getAttribute("class")?.slice(0, 100),
              control: label?.trim().slice(0, 80),
              dialogOpen: panel?.closest("dialog")?.open ?? false,
              confirmDisabled: confirm?.matches(":disabled, [aria-disabled=true]") ?? null,
              originalConfirm: confirm === original,
            }),
          );
        };
        record();
        for (const type of ["pointerdown", "pointerup", "click"]) {
          window.addEventListener(type, record, { capture: true, once: true });
        }
      });
      await enable.click();
      expect((await gateway.waitForRequest("plugins.setEnabled", { after: 2 })).params).toEqual({
        pluginId: "calendar-plus",
        enabled: true,
        acknowledgeCapabilities: { reviewToken: calendarInspection.reviewToken },
      });
      await gateway.setMethodResponse("plugins.list", inventory([installed], 1));
      await gateway.resolveDeferred("plugins.setEnabled", {
        ok: true,
        plugin: installed,
        restartRequired: false,
      });
      await expectUnsent(page, gateway);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("launches installed local inspection prompts directly and deduplicates held session creation", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      presenceUsers: [
        {
          self: true,
          id: "synthetic-viewer",
          identity: { type: "profile", id: "synthetic-viewer" },
          name: "Synthetic Viewer",
        },
      ],
      methodResponses: {
        ...responses(),
        "plugins.list": inventory([calendarPlugin]),
        "plugins.inspect": {
          ...calendarInspection,
          plugin: calendarPlugin,
          source: { kind: "path" },
          overview: { recommendedPrompts: prompts },
        },
      },
    });
    try {
      await page.goto(`${server.baseUrl}settings/plugins/calendar-plus`);
      await gateway.deferNext("sessions.create");
      await recommendation(page).nth(2).click();
      await gateway.waitForRequest("sessions.create");
      await recommendation(page)
        .nth(2)
        .evaluate((button: HTMLButtonElement) => {
          button.click();
          button.click();
        });
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
      expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
      await gateway.resolveDeferred("sessions.create");
      await expectUnsent(page, gateway, prompts[2]);
      await proof(page, "multiline-composer");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await composer(page).fill("");
      await page.keyboard.insertText("@");
      await page.getByRole("listbox", { name: "Mention a person", exact: true }).waitFor();
      await gateway.waitForRequest("users.mentionable");
    } finally {
      await context.close();
    }
  });
  it("keeps the native draft readable when the plugin name cannot fit", async () => {
    const context = await newContext(mobileViewport);
    const page = await context.newPage();
    const wide = {
      ...cachedInstalled(),
      name: "Calendar Plus for large teams and shared workspace schedules ".repeat(3),
    };
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: { ...responses(wide), "plugins.list": inventory([wide]) },
    });
    try {
      await page.goto(new URL(tryPath(prompts[1]), server.baseUrl).href);
      const input = composer(page);
      await expect.poll(() => input.inputValue()).toBe(`@calendar-plus ${prompts[1]}`);
      const overlay = page.locator(".agent-chat__plugin-draft-overlay");
      await overlay.waitFor({ state: "attached" });
      await input.press("ControlOrMeta+End");
      await settleLaunch(page);
      expect(await overlay.isVisible()).toBe(false);
      expect(await input.evaluate((el) => getComputedStyle(el).color)).not.toBe("rgba(0, 0, 0, 0)");
      expect(await input.evaluate((el) => getComputedStyle(el).textIndent)).toBe("0px");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("keeps native text visible while multiline drafts scroll and during synthetic composition", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: { ...responses(), "plugins.list": inventory([installed]) },
    });
    try {
      await page.goto(`${server.baseUrl}settings/plugins/calendar-plus`);
      await recommendation(page).first().click();
      await expectUnsent(page, gateway);
      const input = composer(page);
      const overlay = page.locator(".agent-chat__plugin-draft-overlay");
      await input.focus();
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
      await expect
        .poll(() => input.evaluate((el: HTMLTextAreaElement) => el.selectionStart))
        .toBe(0);
      await expect.poll(() => overlay.isVisible()).toBe(false);
      expect(await input.evaluate((el) => getComputedStyle(el).textIndent)).toBe("0px");
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 9));
      await settleLaunch(page);
      expect(await overlay.isVisible()).toBe(false);
      await input.evaluate((el: HTMLTextAreaElement) =>
        el.setSelectionRange(el.value.length, el.value.length),
      );
      await expect.poll(() => overlay.isVisible()).toBe(true);
      const longDraft = `@calendar-plus ${Array.from({ length: 70 }, (_, index) => `Line ${index}: retain every editable author word.`).join("\n")}`;
      await input.fill(longDraft);
      await expect.poll(() => input.getAttribute("data-composer-overflow")).toBe("");
      expect(await input.evaluate((el) => getComputedStyle(el).color)).not.toBe("rgba(0, 0, 0, 0)");
      expect(await overlay.isVisible()).toBe(false);
      expect(
        await input.evaluate((el: HTMLTextAreaElement) => {
          el.scrollTop = el.scrollHeight;
          el.dispatchEvent(new Event("scroll", { bubbles: true }));
          return el.scrollTop > 0;
        }),
      ).toBe(true);
      expect(await input.inputValue()).toBe(longDraft);
      const shortDraft = "@calendar-plus Short editable draft.";
      await input.fill(shortDraft);
      await expect.poll(() => input.getAttribute("data-composer-overflow")).toBeNull();
      await expect.poll(() => overlay.isVisible()).toBe(true);
      await input.focus();
      const composition = await input.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "に" }));
        return { composing: el.hasAttribute("data-composing"), color: getComputedStyle(el).color };
      });
      expect(composition.composing).toBe(true);
      expect(composition.color).not.toBe("rgba(0, 0, 0, 0)");
      await input.evaluate((el) =>
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "に" })),
      );
      await expect.poll(() => input.getAttribute("data-composing")).toBeNull();
      await expect.poll(() => overlay.isVisible()).toBe(true);
      await input.evaluate((el: HTMLTextAreaElement) => {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "に" }));
        el.blur();
      });
      await expect.poll(() => input.getAttribute("data-composing")).toBeNull();
      expect(await input.inputValue()).toBe(shortDraft);
      await input.fill("A plain draft without a plugin.");
      await expect.poll(() => input.evaluate((el) => getComputedStyle(el).textIndent)).toBe("0px");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("does not follow a superseded agent selection after session creation was submitted", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "plugins.list": inventory([installed]),
        "agents.list": {
          agents: [
            { id: "main", name: "Main" },
            { id: "other", name: "Other" },
          ],
          defaultId: "main",
          mainKey: "main",
          scope: "agent",
        },
      },
    });
    try {
      await page.goto(`${server.baseUrl}settings/plugins/calendar-plus`);
      await gateway.deferNext("sessions.create");
      await recommendation(page).first().click();
      await gateway.waitForRequest("sessions.create");
      await evaluateControlUiContext(page, (app) => app.agentSelection.set("other"));
      expect(
        await evaluateControlUiContext(page, (app) => app.agentSelection.state.selectedId),
      ).toBe("other");
      const lists = (await gateway.getRequests("sessions.list")).length;
      await gateway.resolveDeferred("sessions.create");
      await gateway.waitForRequest("sessions.list", { after: lists });
      await expect
        .poll(async () => {
          if (new URL(page.url()).pathname.startsWith("/chat/")) {
            return true;
          }
          return recommendation(page).first().isEnabled();
        })
        .toBe(true);
      expect(new URL(page.url()).pathname).toBe("/settings/plugins/calendar-plus");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("permanently retires a held chat launch after leaving and returning to its plugin page", async () => {
    const context = await newContext();
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      featureMethods: methods,
      methodResponses: {
        ...responses(),
        "plugins.list": inventory([installed]),
        "plugins.catalog.get": {
          ...detail,
          plugin: {
            ...detail.plugin,
            local: {
              ...detail.plugin.local,
              present: true,
              installed: true,
              enabled: true,
              state: "enabled",
              pluginId: installed.id,
              action: "manage",
            },
          },
        },
      },
    });
    try {
      const pathname = `/plugins/${calendarDiscoveryPlugin.id}`;
      await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
      await gateway.deferNext("sessions.create");
      await recommendation(page).first().click();
      await gateway.waitForRequest("sessions.create");
      await navigate(page, "/plugins");
      await waitForControlUiRoute(page, { routeId: "plugins", pathname: "/plugins" });
      await navigate(page, pathname);
      await recommendation(page).first().waitFor();
      const lists = (await gateway.getRequests("sessions.list")).length;
      await gateway.resolveDeferred("sessions.create");
      await gateway.waitForRequest("sessions.list", { after: lists });
      await settleLaunch(page);
      expect(new URL(page.url()).pathname).toBe(pathname);
      expect(await recommendation(page).first().isEnabled()).toBe(true);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    } finally {
      await context.close();
    }
  });

  it.each(["navigate", "reconnect"] as const)(
    "does not open chat after stale %s during installation",
    async (retirement) => {
      const context = await newContext();
      const page = await context.newPage();
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: responses(),
      });
      try {
        await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
        await gateway.deferNext("plugins.install");
        await recommendation(page).first().click();
        await page.getByRole("button", { name: "Install and continue", exact: true }).click();
        await gateway.waitForRequest("plugins.install");
        if (retirement === "navigate") {
          await navigate(page, "/plugins");
          await waitForControlUiRoute(page, { routeId: "plugins", pathname: "/plugins" });
        } else {
          const connects = (await gateway.getRequests("connect")).length;
          await gateway.closeLatest(1012, "Synthetic reconnect");
          await gateway.waitForRequest("connect", { after: connects });
        }
        await gateway.setMethodResponse("plugins.list", inventory([installed], 1));
        await gateway.resolveDeferred("plugins.install", {
          ok: true,
          plugin: installed,
          restartRequired: false,
        });
        await settleLaunch(page);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        expect(new URL(page.url()).pathname).toBe(
          retirement === "navigate" ? "/plugins" : `/plugins/${calendarDiscoveryPlugin.id}`,
        );
      } finally {
        await context.close();
      }
    },
  );
});
