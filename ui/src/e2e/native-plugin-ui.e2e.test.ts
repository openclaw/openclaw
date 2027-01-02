import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createBoardWidget } from "../lib/board/widget.test-support.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  createControlUiMockSameOriginGatewayScript,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import {
  captureUiProofEnabled,
  chatMessage,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";
import { board } from "./chat-layout-fixtures.test-support.ts";
import { expectTranscriptFailure } from "./chat-presentation.test-support.ts";
import { focusChatSidePanel, restoreChatAsMain } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  captureNativeWorkspaceFailure,
  catalog,
  expectComposerFooterLayout,
  installNativeWorkspaceLitErrorTrace,
  pluginId,
  pluginModule,
  waitForPendingPluginInitializer,
  type NativePluginWindow,
} from "./native-plugin-ui.test-support.ts";
import { openHomeFullPage } from "./sidebar-navigation.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Native plugin UI ownership" });
type PluginPageRun = Parameters<typeof suite.withPage>[1];
const withPluginPage = (run: PluginPageRun) =>
  suite.withPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" }, run);
const pluginFeatureMethods = [
  ...defaultControlUiFeatureMethods,
  "plugins.controlUi.list",
  "plugins.controlUi.report",
];
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const selection = (page: Page, name: string) => page.getByRole("combobox", { name, exact: true });
const heading = (page: Page, revision: string) =>
  page.getByRole("heading", { name: `Fixture revision ${revision}` });
const outcome = (page: Page) => expect.poll(() => page.getByLabel("Fixture outcome").textContent());
const text = (page: Page, name: string) => page.getByText(name, { exact: true });
const sidebar = (page: Page, name: string) =>
  page.locator("openclaw-app-sidebar").getByRole("button", { name, exact: true });
const pluginUrl = () => `${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`;
const composerView = "ui-fixture/composer";
async function expectAbsent(...locators: Locator[]) {
  for (const locator of locators) {
    expect(await locator.count()).toBe(0);
  }
}
async function expectPluginLoading(page: Page) {
  const panel = page.locator("openclaw-plugin-page");
  await panel.getByRole("status", { name: "Loading…", exact: true }).waitFor();
  await expectAbsent(panel.getByText("Plugin panel unavailable", { exact: true }));
}
type GatewayOptions = NonNullable<Parameters<typeof installMockGateway>[1]>;
function mockPlugin(page: Page, revision: string, options: GatewayOptions = {}) {
  return installMockGateway(page, {
    ...options,
    featureMethods: [...pluginFeatureMethods, ...(options.featureMethods ?? [])],
    methodResponses: {
      "plugins.controlUi.list": catalog(revision),
      "plugins.controlUi.report": { ok: true },
      ...options.methodResponses,
    },
  });
}
function routePlugin(page: Page, module?: string | ((revision: string) => string), peers = false) {
  return page.route(
    `**/__openclaw__/plugins/control-ui/${peers ? "*" : "ui-fixture"}/*/index.js`,
    (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const revision = parts.at(-2)!;
      const body =
        parts.at(-3) === "hung-ui"
          ? hungPluginModule
          : typeof module === "string"
            ? module
            : (module ?? pluginModule)(revision);
      return route.fulfill({ status: 200, contentType: "text/javascript", body });
    },
  );
}
function reloadPlugin(gateway: Awaited<ReturnType<typeof installMockGateway>>, revision: string) {
  return gateway
    .setMethodResponse("plugins.controlUi.list", catalog(revision))
    .then(() => gateway.emitGatewayEvent("plugins.controlUi.changed", { revision }));
}
const emptyCatalog = { revision: "empty", plugins: [], diagnostics: [] };
function withHungPeer(revision: string) {
  const result = catalog(revision);
  result.plugins.unshift({
    pluginId: "hung-ui",
    name: "Hung fixture",
    revision: "pending",
    entryUrl: "/__openclaw__/plugins/control-ui/hung-ui/pending/index.js",
    styles: [],
  });
  return result;
}
const sessionList = (keys: string[], fields: { agentId?: string; label?: string } = {}) => ({
  ts: 1,
  count: keys.length,
  defaults: {},
  sessions: keys.map((key) => ({ key, kind: "direct", label: key, updatedAt: 1, ...fields })),
});
const hungPluginModule = `export default { id:"hung-ui", async activate(host) {
  await host.request("fixture.peerStarted");
  await new Promise(resolve => { globalThis.nativePluginProof.release = resolve; });
  await host.request("fixture.latePeer");
} };`;

const actionPluginModule = `export default { id:"ui-fixture", activate(host) {
  const proof = globalThis.nativeActionProof = { runs: 0 };
  for (const placement of ["header", "composer", "session"]) {
    let unregister;
    const action = {
      id: placement, label: "Hold " + placement + " action", placement,
      async run(context) {
        const invocation = { signal: context.signal, done: false, outcome: "pending" };
        const gate = new Promise(resolve => { invocation.release = resolve; });
        invocation.withdraw = () => {
          unregister();
          unregister = host.ui.registerAction(action);
        };
        proof.current = invocation;
        proof.runs += 1;
        try {
          await gate;
          await context.host.request("fixture.actionContinuation", { placement });
          invocation.outcome = "completed";
        } catch (error) {
          invocation.outcome = error.message;
        } finally {
          invocation.done = true;
        }
      },
    };
    unregister = host.ui.registerAction(action);
  }
} };`;

async function selectView(page: Page, label: string, value: string) {
  await visitCustomizeUi(page);
  await page.getByRole("combobox", { name: label, exact: true }).selectOption(value);
  await returnFromCustomizeUi(page);
}

const customizationOrigins = new WeakMap<Page, string>();

async function visitCustomizeUi(page: Page) {
  const pluginsUrl = new URL("settings/plugins?tab=advanced", suite.server.baseUrl).href;
  if (page.url() !== pluginsUrl) {
    customizationOrigins.set(page, page.url());
    await page.evaluate((url) => {
      history.pushState(null, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, pluginsUrl);
    await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
  }
  await page.locator("openclaw-plugin-manager .settings-group").waitFor();
  await expectAbsent(page.getByRole("dialog"));
}

async function returnFromCustomizeUi(page: Page) {
  const origin = customizationOrigins.get(page);
  if (origin) {
    customizationOrigins.delete(page);
    await page.goBack();
    await page.waitForURL(origin);
  }
}

suite.define(() => {
  it("previews a managed chat attachment and preserves its file actions on renderer failure or removal", async () => {
    await withPluginPage(async ({ page }) => {
      const artifactId = "artifact_managed_media_11111111-1111-4111-8111-111111111111";
      const url =
        "/api/chat/media/outgoing/agent%3Amain%3Amain/11111111-1111-4111-8111-111111111111/full";
      const label = "fixture.json";
      const body = '{"kind":"fixture"}';
      await page.addInitScript({ content: createControlUiMockSameOriginGatewayScript() });
      const gateway = await mockPlugin(page, "one", {
        historyMessages: [
          {
            role: "assistant",
            content: [
              {
                type: "attachment",
                attachment: {
                  artifactId,
                  url,
                  kind: "document",
                  label,
                  mimeType: "application/json",
                  sizeBytes: body.length,
                },
              },
            ],
          },
        ],
        methodResponses: {
          "artifacts.download": {
            artifact: {
              id: artifactId,
              type: "attachment",
              title: label,
              download: { mode: "url" },
            },
            url: `${url}?mediaTicket=fixture`,
            expiresAt: "2099-01-01T00:00:00Z",
          },
        },
      });
      let reads = 0;
      await page.route(`**${url}?*`, (route) => {
        reads++;
        return route.fulfill({ contentType: "application/json", body });
      });
      await routePlugin(
        page,
        `export default { id: "ui-fixture", activate(host) {
          host.onEvent("fixture.enable", () => {
            const unregister = host.ui.registerFilePreviewRenderer({id:"json", extensions:["json"], mount(container, {name, bytes, reportError}) {
              const output = document.createElement("output");
              output.style.cssText = "display:block;height:100%;width:100%";
              output.textContent = name + " · " + JSON.parse(new TextDecoder().decode(bytes)).kind;
              container.append(output);
              const stop = host.onEvent("fixture.fail", () => reportError(new Error("fixture failed")));
              return stop;
            }});
            host.onEvent("fixture.disable", unregister);
          });
        }}`,
      );
      await page.goto(suite.server.baseUrl + "chat");
      const activated = await gateway.waitForRequest("plugins.controlUi.report");
      expect(activated.params, JSON.stringify(activated.params)).toMatchObject({
        reports: [{ pluginId, status: "activated" }],
      });
      const thread = page.locator(".chat-thread");
      const card = thread
        .locator(".chat-assistant-attachment-card--compact")
        .filter({ hasText: label });
      const downloadControl = card.getByRole("link", { name: /download/i });
      const openControl = card.locator(".chat-assistant-attachment-card__expand");
      const controls = [downloadControl, openControl];
      const preview = thread.getByText(`${label} · fixture`, { exact: true });
      const capture = async (stage: string) => {
        for (const control of controls) {
          await control.waitFor();
        }
        if (captureUiProofEnabled) {
          const targets = stage === "active" ? [...controls, preview] : controls;
          const frame = await takeControlUiScreenshotFrame(page, thread, targets, {
            animations: "disabled",
          });
          await writeFile(join(suite.artifactDir, `chat-file-plugin-${stage}.png`), frame.png);
        }
      };
      await capture("unregistered");
      expect(reads).toBe(0);
      const originalCard = await card.elementHandle();
      const originalDownload = await downloadControl.elementHandle();
      const originalOpen = await openControl.elementHandle();
      const focus = async (control: "download" | "open") => {
        await (control === "download" ? downloadControl : openControl).focus();
      };
      const expectRetainedCard = async (stage: string, control: "download" | "open") => {
        expect(
          await originalCard.evaluate(
            (element, { download, open, focused }) => ({
              card: element.isConnected,
              download: element.contains(download),
              open: element.contains(open),
              focused:
                element.ownerDocument.activeElement === (focused === "download" ? download : open),
            }),
            { download: originalDownload, open: originalOpen, focused: control },
          ),
          stage,
        ).toEqual({ card: true, download: true, open: true, focused: true });
      };
      await focus("download");
      await expectRetainedCard("before registration", "download");
      await gateway.emitGatewayEvent("fixture.enable", {});
      await preview.waitFor();
      await expectRetainedCard("renderer registered and mounted", "download");
      const frame = thread.locator(".chat-attachment-plugin-preview__frame");
      expect((await preview.boundingBox())?.height).toBeGreaterThan(0);
      expect((await preview.boundingBox())?.height).toBe((await frame.boundingBox())?.height);
      await capture("active");
      expect(reads).toBe(1);
      await focus("open");
      await gateway.emitGatewayEvent("fixture.disable", {});
      await preview.waitFor({ state: "detached" });
      await expectRetainedCard("renderer unregistered", "open");
      await capture("disabled");
      await gateway.emitGatewayEvent("fixture.enable", {});
      await preview.waitFor();
      await gateway.emitGatewayEvent("fixture.fail", {});
      await preview.waitFor({ state: "detached" });
      await expectRetainedCard("renderer reported a fatal error", "open");
      expect((await frame.boundingBox())?.height).toBe(0);
      await capture("failed");
      expect(reads).toBe(2);
      await expect.poll(() => downloadControl.getAttribute("href")).toBeTruthy();
      expect(await openControl.isEnabled()).toBe(true);
    });
  });

  it("mounts a native file preview for a selected workspace file and retires it on unload", async () => {
    await withPluginPage(async ({ page }) => {
      const name = "bracket.GLB";
      const url = "/api/artifacts/download/file-fixture/bracket.glb";
      const gateway = await mockPlugin(page, "preview", {
        historyMessages: [
          chatMessage("assistant", "Open [bracket.GLB](/workspace/bracket.GLB).", { timestamp: 1 }),
        ],
        methodResponses: {
          "fixture.ready": { ok: true },
          "fixture.released": { ok: true },
          "sessions.files.get": {
            sessionKey: "agent:main:main",
            root: "/workspace",
            file: {
              name,
              path: name,
              workspacePath: name,
              kind: "read",
              missing: false,
              previewKind: "unsupported",
              size: 4,
            },
          },
          "sessions.files.download": {
            url,
            filename: name,
            mimeType: "model/gltf-binary",
            expiresAt: "2099-01-01T00:00:00Z",
          },
        },
      });
      await page.route("**" + url, (route) =>
        route.fulfill({ body: Buffer.from([103, 108, 0, 255]) }),
      );
      await routePlugin(
        page,
        `export default { id: "ui-fixture", activate(host) {
        host.onEvent("fixture.enable", () => {
          const unregister = host.ui.registerFilePreviewRenderer({id:"model", extensions:["glb"], mount(container, {name, bytes, signal}) {
            const output = document.createElement("output");
            output.textContent = name + " · " + bytes.constructor.name + " [" + bytes.join(", ") + "]";
            container.append(output);
            return () => { void host.request("fixture.released", { aborted: signal.aborted }); };
          }});
          host.onEvent("fixture.disable", unregister);
        });
        void host.request("fixture.ready");
      }}`,
      );
      await page.goto(suite.server.baseUrl + "chat");
      await expect.poll(async () => (await gateway.getRequests("fixture.ready")).length).toBe(1);
      await page.locator('.chat-thread a[data-file-path="/workspace/bracket.GLB"]').click();
      const panel = page.locator("openclaw-chat-detail-panel");
      const fallback = panel.locator("openclaw-panel-empty-state");
      const capture = async (stage: string, target: Locator) => {
        await target.waitFor();
        if (captureUiProofEnabled) {
          const frame = await takeControlUiScreenshotFrame(page, panel, [target], {
            elements: [panel],
            animations: "disabled",
          });
          await writeFile(join(suite.artifactDir, `preview-${stage}.png`), frame.png);
        }
      };
      await capture("before", fallback);
      expect(await gateway.getRequests("sessions.files.download")).toHaveLength(0);
      await gateway.emitGatewayEvent("fixture.enable", {});
      const preview = panel.getByText("bracket.GLB · Uint8Array [103, 108, 0, 255]", {
        exact: true,
      });
      await capture("after", preview);
      expect(await gateway.getRequests("sessions.files.download")).toHaveLength(1);
      expect(await panel.getByRole("button", { name: "Download file", exact: true }).count()).toBe(
        1,
      );
      await gateway.emitGatewayEvent("fixture.disable", {});
      await fallback.waitFor();
      expect(await preview.count()).toBe(0);
      await expect
        .poll(async () =>
          (await gateway.getRequests("fixture.released")).map((event) => event.params),
        )
        .toEqual([{ aborted: true }]);
    });
  });

  it("activates plugin navigation on a cold New Session without loading Chat assets", async () => {
    await withPluginPage(async ({ page }) => {
      const gateway = await mockPlugin(page, "one");
      await routePlugin(page);
      const requests: string[] = [];
      page.on("request", (request) => {
        requests.push(new URL(request.url()).pathname);
      });
      await page.goto(new URL("new", suite.server.baseUrl).href);
      await page.locator(".new-session-page__message").waitFor();
      const activated = await gateway.waitForRequest("plugins.controlUi.report");
      expect(activated.params).toMatchObject({ reports: [{ pluginId, status: "activated" }] });
      await sidebar(page, "Pages").click();
      await page.getByRole("link", { name: "UI fixture", exact: true }).waitFor();
      expect(requests.some((path) => /\/control-ui-boot-new-/u.test(path))).toBe(true);
      expect(
        requests.filter((path) => /\/(?:control-ui-boot-chat|chat-route-entry)-/u.test(path)),
      ).toEqual([]);
    });
  });

  it.each([400, 820, 1280])(
    "aligns late plugin actions with the built-in answer buttons at %ipx",
    async (width) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const sessionKey = "agent:main:answer-actions";
          const gateway = await mockPlugin(page, "none", {
            sessionKey,
            historyMessages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "Saved answer" }],
                timestamp: 1000,
                __openclaw: { id: "answer-1", seq: 1 },
              },
            ],
          });
          await routePlugin(page, (revision) => {
            const labels =
              revision === "two"
                ? ["Bookmark", "Translate"]
                : revision === "one"
                  ? ["Bookmark"]
                  : [];
            return `export default { id: "ui-fixture", activate(host) {
          for (const label of ${JSON.stringify(labels)}) host.ui.registerAction({ id: label.toLowerCase(), label, placement: "message", icon: "star", run() {} });
        } };`;
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "chat"));
          const slot = page.locator(".chat-group.assistant .chat-message-plugins");
          const strip = page
            .locator(".chat-group.assistant [data-message-actions-for]")
            .filter({ has: page.locator(".chat-message-plugins") });
          await slot.waitFor({ state: "attached" });
          const height = () => strip.evaluate((element) => element.getBoundingClientRect().height);
          const glyphs = () =>
            strip.locator("button:visible").evaluateAll((buttons) =>
              buttons.map((element) => {
                const box = element.getBoundingClientRect();
                const icon = element.querySelector("svg")!;
                const glyph = icon.getBoundingClientRect();
                return {
                  y: box.y,
                  width: box.width,
                  height: box.height,
                  iconX: glyph.x + glyph.width / 2 - box.x,
                  iconY: glyph.y + glyph.height / 2 - box.y,
                  stroke: getComputedStyle(icon).strokeWidth,
                };
              }),
            );
          await expect.poll(height).toBe(24);
          const builtIn = await glyphs();
          expect(new Set(builtIn.map((glyph) => JSON.stringify(glyph))).size).toBe(1);
          for (const [revision, label] of [
            ["one", "Bookmark"],
            ["two", "More answer actions"],
          ] as const) {
            await reloadPlugin(gateway, revision);
            await strip.getByRole("button", { name: label, exact: true }).waitFor();
            expect(await height()).toBe(24);
            expect(await glyphs()).toEqual([...builtIn, builtIn[0]]);
          }
        },
      );
    },
  );

  it("retires withdrawn action registrations without reviving pending invocations on reuse", async () => {
    await withPluginPage(async ({ page }) => {
      const sessionKey = "agent:main:held-action";
      const gateway = await mockPlugin(page, "actions", {
        sessionKey,
        methodResponses: {
          "fixture.actionContinuation": { ok: true },
          "sessions.list": sessionList([sessionKey], { agentId: "main", label: "Held action" }),
        },
      });
      await routePlugin(page, actionPluginModule);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "chat"));
      let runs = 0;
      const start = async (placement: "header" | "composer" | "session") => {
        if (placement === "session") {
          await page
            .locator(`.sidebar-recent-session[data-session-key="${sessionKey}"]`)
            .click({ button: "right" });
          await page
            .locator("openclaw-session-menu")
            .getByRole("menuitem", { name: "Hold session action", exact: true })
            .click();
        } else {
          await button(page, `Hold ${placement} action`).click();
        }
        runs += 1;
        await page.waitForFunction(
          (expected) => (window as NativePluginWindow).nativeActionProof?.runs === expected,
          runs,
        );
      };
      const finish = async () => {
        await page.waitForFunction(
          () => (window as NativePluginWindow).nativeActionProof?.current?.done === true,
        );
        return page.evaluate(
          () => (window as NativePluginWindow).nativeActionProof?.current?.outcome,
        );
      };
      const release = (withdraw = false) =>
        page.evaluate((shouldWithdraw) => {
          const invocation = (window as NativePluginWindow).nativeActionProof?.current;
          if (!invocation) {
            throw new Error("Expected a running plugin action.");
          }
          if (shouldWithdraw) {
            invocation.withdraw();
          }
          const aborted = invocation.signal.aborted;
          invocation.release();
          return aborted;
        }, withdraw);
      const retired = [];
      for (const placement of ["header", "composer", "session"] as const) {
        await start(placement);
        const before = (await gateway.getRequests("fixture.actionContinuation")).length;
        const abortedBeforeResume = await release(true);
        const result = await finish();
        const after = (await gateway.getRequests("fixture.actionContinuation")).length;
        retired.push({ placement, abortedBeforeResume, outcome: result, requests: after - before });

        await start(placement);
        await release();
        expect(await finish()).toBe("completed");
        expect(await gateway.getRequests("fixture.actionContinuation")).toHaveLength(after + 1);
      }
      expect(retired).toEqual(
        ["header", "composer", "session"].map((placement) => ({
          placement,
          abortedBeforeResume: true,
          outcome: "This plugin UI view has ended.",
          requests: 0,
        })),
      );
    });
  });

  it("recovers native widgets from initialization failure and retains healthy reloads", async () => {
    await withPluginPage(async ({ page }) => {
      const sessionKey = "agent:main:native-widget";
      const gateway = await mockPlugin(page, "pending", {
        sessionKey,
        heldMethods: ["fixture.activationStarted"],
        controlUiWidgetKinds: [{ pluginId, kind: `${pluginId}:card`, label: "Fixture widget" }],
        featureMethods: ["board.get"],
        methodResponses: {
          "board.get": {
            sessionKey,
            revision: 1,
            tabs: [{ tabId: "main", title: "Main", position: 0, chatDock: "hidden" }],
            widgets: [
              createBoardWidget({
                name: "native-card",
                title: "Native card",
                contentKind: "plugin",
                pluginKind: `${pluginId}:card`,
              }),
            ],
          },
        },
      });
      await routePlugin(page);
      const cell = page.locator('[data-widget-name="native-card"]');
      const loading = cell.getByText("Loading plugin widget…", { exact: true });
      const disabled = cell.locator('[data-test-id="board-disabled-plugin"]');
      const error = cell.locator('[data-test-id="board-widget-error"]');
      const expectHealthy = async (revision: string) => {
        await cell.getByText(`Fixture widget ${revision}`, { exact: true }).waitFor();
        await expectAbsent(loading, disabled, error);
      };
      const reload = (revision: string) => reloadPlugin(gateway, revision);

      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "dashboard"));
      await gateway.waitForRequest("fixture.activationStarted");
      await cell.locator(".board-widget__body").waitFor();
      expect(await loading.count()).toBe(1);
      await expectAbsent(disabled);

      await gateway.rejectDeferred("fixture.activationStarted", {
        message: "Widget initialization failed",
      });
      await error.waitFor();
      expect(await error.locator("code").textContent()).toContain("Widget initialization failed");
      await expectAbsent(loading, disabled);
      await gateway.setMethodResponse("plugins.controlUi.list", catalog("one"));
      await error.getByRole("button", { name: "Retry", exact: true }).click();
      await expectHealthy("one");

      const started = (await gateway.getRequests("fixture.activationStarted")).length;
      await gateway.deferNext("fixture.activationStarted");
      await reload("pending");
      await gateway.waitForRequest("fixture.activationStarted", { after: started });
      await expectHealthy("one");
      const reports = (await gateway.getRequests("plugins.controlUi.report")).length;
      await gateway.rejectDeferred("fixture.activationStarted", {
        message: "Widget reload failed",
      });
      const failed = await gateway.waitForRequest("plugins.controlUi.report", { after: reports });
      expect(failed.params).toMatchObject({
        reports: [{ pluginId, revision: "pending", status: "failed" }],
      });
      await expectHealthy("one");

      await reload("two");
      await expectHealthy("two");
      await expectAbsent(cell.getByText("Fixture widget one", { exact: true }));
      await gateway.setMethodResponse("plugins.controlUi.list", emptyCatalog);
      await gateway.emitGatewayEvent("plugins.controlUi.changed", { revision: "empty" });
      await disabled.waitFor();
      await expectAbsent(cell.getByText("Fixture widget two", { exact: true }));
      expect(await disabled.getByRole("button", { name: "Delete", exact: true }).isEnabled()).toBe(
        true,
      );

      const listed = (await gateway.getRequests("plugins.controlUi.list")).length;
      await gateway.deferNext("plugins.controlUi.list");
      await gateway.emitGatewayEvent("plugins.controlUi.changed", { revision: "retry" });
      await gateway.waitForRequest("plugins.controlUi.list", { after: listed });
      await loading.waitFor();
      await gateway.rejectDeferred("plugins.controlUi.list", {
        message: "Widget catalog temporarily unavailable",
      });
      await error.waitFor();
      expect(await error.locator("code").textContent()).toContain(
        "Widget catalog temporarily unavailable",
      );
      await expectAbsent(disabled);
      await gateway.setMethodResponse("plugins.controlUi.list", catalog("two"));
      await error.getByRole("button", { name: "Retry", exact: true }).click();
      await expectHealthy("two");
    });
  });

  it("shows loading through first activation and opens the page while another plugin is pending", async () => {
    await withPluginPage(async ({ page }) => {
      const gateway = await mockPlugin(page, "pending", {
        heldMethods: ["plugins.controlUi.list", "fixture.peerStarted"],
        methodResponses: { "plugins.controlUi.list": withHungPeer("pending") },
      });
      const bootstrapRequested = createDeferred();
      const bootstrapGate = createDeferred();
      await page.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, async (route) => {
        bootstrapRequested.resolve();
        await bootstrapGate.promise;
        await route.fallback();
      });
      await routePlugin(page, pluginModule("pending"), true);
      const pluginPage = page.locator("openclaw-plugin-page");

      try {
        await page.clock.install();
        await page.goto(pluginUrl(), {
          waitUntil: "domcontentloaded",
        });
        await gateway.waitForRequest("plugins.controlUi.list");
        await expectPluginLoading(page);
        await button(page, "Pages").click();
        await page
          .locator(".sidebar-pages")
          .getByRole("link", { name: "Customize", exact: true })
          .waitFor();
        await gateway.resolveDeferred("plugins.controlUi.list");
        await bootstrapRequested.promise;
        await expectPluginLoading(page);
        bootstrapGate.resolve();
        await gateway.waitForRequest("fixture.activationStarted");
        await gateway.waitForRequest("fixture.peerStarted");
        await waitForPendingPluginInitializer(page);
        await expectPluginLoading(page);
        await page.evaluate(() => {
          const release = (window as NativePluginWindow).nativePluginProof?.release;
          if (!release) {
            throw new Error("The fixture initializer has not started.");
          }
          release();
        });
        await heading(page, "pending").waitFor();
        const navigationEntry = page.locator(
          '.sidebar-pages [data-sidebar-entry="plugin:ui-fixture/proof"]',
        );
        await navigationEntry.getByRole("link", { name: "UI fixture", exact: true }).waitFor();
        expect(
          await pluginPage.getByRole("status", { name: "Loading…", exact: true }).count(),
        ).toBe(0);
        await button(page, "Call current activation").click();
        await gateway.waitForRequest("fixture.current");
        await outcome(page).toBe("completed");
        await page.clock.fastForward(15_000);
        const activation = await gateway.waitForRequest("plugins.controlUi.report");
        expect(activation.params).toMatchObject({
          reports: expect.arrayContaining([
            expect.objectContaining({ pluginId, status: "activated" }),
            expect.objectContaining({ pluginId: "hung-ui", status: "failed" }),
          ]),
        });
        expect(await gateway.getRequests("plugins.controlUi.report")).toHaveLength(1);
      } finally {
        bootstrapGate.resolve();
      }
    });
  });

  it("activates a native plugin when its asset grant arrives after the first catalog", async () => {
    await withPluginPage(async ({ page }) => {
      const gateway = await mockPlugin(page, "one");
      let granted = false;
      await page.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, async (route) => {
        if (granted) {
          return route.fallback();
        }
        const response = await route.fetch();
        return route.fulfill({
          response,
          json: { ...(await response.json()), pluginFrameGrants: [] },
        });
      });
      await routePlugin(page);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main", "chat"));
      const failed = await gateway.waitForRequest("plugins.controlUi.report");
      expect(failed.params).toMatchObject({
        reports: [
          {
            pluginId,
            status: "failed",
            error: `Native plugin asset grant unavailable: ${pluginId}`,
          },
        ],
      });
      await sidebar(page, "Pages").click();
      await expectAbsent(page.getByRole("link", { name: "UI fixture", exact: true }));
      granted = true;
      await gateway.emitGatewayEvent("config.changed", {});
      const activated = await gateway.waitForRequest("plugins.controlUi.report", { after: 1 });
      expect(activated.params).toMatchObject({ reports: [{ pluginId, status: "activated" }] });
      await page.getByRole("link", { name: "UI fixture", exact: true }).click();
      await heading(page, "one").waitFor();
    });
  });

  it("loads without asset grants for auth:none and preserves canonical chat admission and view recovery", async () => {
    await withPluginPage(async ({ page }) => {
      await installNativeWorkspaceLitErrorTrace(page);
      const sessionKey = "agent:main:main";
      const otherSessionKey = "agent:main:accessory-peer";
      const draft = "Send through the canonical composer";
      const boardSnapshot = board(sessionKey);
      const gateway = await mockPlugin(page, "one", {
        sessionKey,
        pluginAssetsRequireAuth: false,
        featureMethods: ["board.get"],
        methodResponses: {
          "sessions.list": sessionList([sessionKey, otherSessionKey]),
          "board.get": {
            cases: [
              { match: { sessionKey }, response: boardSnapshot },
              {
                match: { sessionKey: otherSessionKey },
                response: { sessionKey: otherSessionKey, revision: 1, tabs: [], widgets: [] },
              },
            ],
          },
        },
      });
      await routePlugin(page, pluginModule("one"));
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "chat"));
      await sidebar(page, "Pages").click();
      await page.getByRole("link", { name: "UI fixture", exact: true }).waitFor();
      const accessories = page.locator("[data-fixture-session-accessory]");
      const accessory = accessories.filter({ hasText: sessionKey });
      const expectOneAccessory = async (key = sessionKey) => {
        await expect
          .poll(() => page.locator("[data-fixture-session-accessory]:visible").allTextContents())
          .toEqual([key]);
        expect(await accessories.filter({ hasText: key }).count()).toBe(1);
      };
      await expectOneAccessory();
      await gateway.waitForRequest("board.get");
      await gateway.emitGatewayEvent("board.command", {
        sessionKey,
        command: { kind: "focus_tab", tabId: "main" },
      });
      await page.locator(".board-session-surface:not([hidden])").waitFor();
      await expectOneAccessory();
      await focusChatSidePanel(page);
      expect(await accessory.count()).toBe(1);
      await expect.poll(() => accessory.isVisible()).toBe(false);
      await page.locator('openclaw-app-sidebar [data-navigation-view="sessions"]').click();
      await selectChatLayoutAction(page, "Restore split");
      await restoreChatAsMain(page);
      await expectOneAccessory();
      await sidebar(page, "Collapse sidebar").click();
      await selectChatLayoutAction(page, "Minimize side panel");
      await expect.poll(() => page.locator(".board-session-surface").isVisible()).toBe(false);
      await expectOneAccessory();
      await expectAbsent(page.getByRole("heading", { name: "Customize UI", exact: true }));
      for (const replacement of [
        "",
        "ui-fixture/delegated-composer",
        "ui-fixture/failing-composer",
      ]) {
        await selectView(page, "Composer", replacement);
        const composer = page.locator(".agent-chat__composer-shell");
        await composer.waitFor();
        expect(
          await composer.evaluate((element) =>
            Boolean(element.closest("openclaw-plugin-view[data-plugin-composer]")),
          ),
        ).toBe(replacement !== "");
        if (replacement === "ui-fixture/failing-composer") {
          await page.getByRole("alert").filter({ hasText: "Fixture composer failed" }).waitFor();
        }
        await expectComposerFooterLayout(page, composer, replacement || "Built-in");
      }
      await selectView(page, "Composer", composerView);
      const fixtureDraft = page.getByLabel("Fixture draft", { exact: true });
      await fixtureDraft.fill(draft);
      await visitCustomizeUi(page);
      const composerSelect = selection(page, "Composer");
      expect(await composerSelect.inputValue()).toBe(composerView);
      await composerSelect.selectOption("");
      await returnFromCustomizeUi(page);
      await expect
        .poll(() => page.locator(".agent-chat__composer-combobox textarea").inputValue())
        .toBe(draft);
      await expectAbsent(fixtureDraft);
      await selectView(page, "Composer", composerView);
      expect(await fixtureDraft.inputValue()).toBe(draft);
      await button(page, "Fixture send").click();
      const sent = await gateway.waitForRequest("chat.send");
      expect(sent.params).toMatchObject({ message: draft, sessionKey });
      await expect.poll(() => page.getByLabel("Send outcome").textContent()).toBe("accepted");
      await gateway.emitGatewayEvent("chat", {
        sessionKey,
        runId: requireString(requireRecord(sent.params).idempotencyKey, "sent run ID"),
        state: "error",
        errorMessage: "The fixture run failed. Please try again.",
      });
      await expectTranscriptFailure(page, "The fixture run failed. Please try again.");
      await selectView(page, "Chat", "ui-fixture/failing-transcript");
      const transcriptError = page
        .getByRole("alert")
        .filter({ hasText: "Fixture transcript failed" });
      await transcriptError
        .getByRole("button", { name: "Retry plugin view", exact: true })
        .waitFor();
      await selectView(page, "Workspace", "ui-fixture/default-workspace");
      await selectView(page, "Workspace", "");
      await selectView(page, "Workspace", "ui-fixture/workspace");
      try {
        await page.getByRole("heading", { name: "Custom workspace" }).waitFor();
      } catch (failure) {
        await captureNativeWorkspaceFailure(page).catch(() => {});
        throw failure;
      }
      await visitCustomizeUi(page);
      await selection(page, "Workspace").selectOption("");
      await returnFromCustomizeUi(page);
      await sidebar(page, "Pages").click();
      await page.getByRole("link", { name: "UI fixture", exact: true }).waitFor();
      await page.getByRole("link", { name: "UI fixture", exact: true }).click();
      await heading(page, "one").waitFor();
      await button(page, "Call retired composer").click();
      await outcome(page).toContain("view has ended");
      await openHomeFullPage(page);
      await expectOneAccessory();
      await page.locator('openclaw-app-sidebar [data-navigation-view="sessions"]').click();
      await page
        .locator(`.sidebar-recent-session[data-session-key="${otherSessionKey}"] a`)
        .click();
      await expectOneAccessory(otherSessionKey);
      await expect.poll(() => accessory.getAttribute("data-presented")).toBe("false");
      expect(await accessory.isVisible()).toBe(false);
      await openHomeFullPage(page);
      await expectOneAccessory();
      expect(await accessory.getAttribute("data-presented")).toBe("true");
    });
  });

  it("commits reloads atomically and revokes pending or retired activations", async () => {
    await withPluginPage(async ({ page }) => {
      const gateway = await mockPlugin(page, "one", {
        deferredMethods: ["plugins.controlUi.report"],
        featureMethods: ["plugins.controlUi.reload"],
        methodResponses: {
          "plugins.controlUi.reload": catalog("two"),
        },
      });
      await routePlugin(page);
      await page.goto(pluginUrl());
      const activation = await gateway.waitForRequest("plugins.controlUi.report");
      expect(activation.params).toMatchObject({
        reports: [{ pluginId, revision: "one", status: "activated" }],
      });
      await heading(page, "one").waitFor();
      await gateway.waitForRequest("plugins.controlUi.report");
      const listed = (await gateway.getRequests("plugins.controlUi.list")).length;
      await gateway.emitGatewayEvent("plugins.controlUi.changed", { revision: "one" });
      await gateway.waitForRequest("plugins.controlUi.list", { after: listed });
      await button(page, "Call current activation").click();
      await outcome(page).toBe("completed");
      expect(await gateway.getRequests("fixture.current")).toHaveLength(1);
      await gateway.resolveDeferred("plugins.controlUi.report", { ok: true });
      const reload = (revision: string) => reloadPlugin(gateway, revision);
      const readComposerSelection = async () => {
        await visitCustomizeUi(page);
        const selected = await selection(page, "Composer").inputValue();
        await returnFromCustomizeUi(page);
        return selected;
      };
      await gateway.setMethodResponse("plugins.controlUi.list", catalog("two"));
      await visitCustomizeUi(page);
      await button(page, "Reload plugin UI").click();
      await gateway.waitForRequest("plugins.controlUi.reload");
      await returnFromCustomizeUi(page);
      await heading(page, "two").waitFor();
      await expectAbsent(heading(page, "one"));
      await button(page, "Call previous activation").click();
      await outcome(page).toContain("activation has ended");
      expect(await gateway.getRequests("fixture.stale")).toHaveLength(0);
      await selectView(page, "Composer", composerView);
      const sameRevisionListed = (await gateway.getRequests("plugins.controlUi.list")).length;
      await visitCustomizeUi(page);
      const reloadButton = button(page, "Reload plugin UI");
      await reloadButton.click();
      await gateway.waitForRequest("plugins.controlUi.list", { after: sameRevisionListed });
      await expect.poll(() => reloadButton.isEnabled()).toBe(true);
      expect(await selection(page, "Composer").inputValue()).toBe(composerView);
      await returnFromCustomizeUi(page);
      await reload("broken");
      await expect
        .poll(async () =>
          (await gateway.getRequests("plugins.controlUi.report")).some((request) =>
            (request.params as { reports: Array<{ status: string }> }).reports.some(
              (report) => report.status === "failed",
            ),
          ),
        )
        .toBe(true);
      await heading(page, "two").waitFor();
      expect(await readComposerSelection()).toBe(composerView);
      await selectView(page, "Composer", "");
      const revisions = [
        ["withdrawn", "activated"],
        ["invalid-selection", "failed"],
        ["invalid-selection", "failed"],
      ] as const;
      for (const [revision, status] of revisions) {
        const reported = (await gateway.getRequests("plugins.controlUi.report")).length;
        await reload(revision);
        const receipt = await gateway.waitForRequest("plugins.controlUi.report", {
          after: reported,
        });
        expect(receipt.params).toMatchObject({ reports: [{ pluginId, revision, status }] });
        await heading(page, "withdrawn").waitFor();
        const calls = (await gateway.getRequests("fixture.current")).length;
        await button(page, "Call current activation").click();
        await gateway.waitForRequest("fixture.current", { after: calls });
        await outcome(page).toBe("completed");
        await visitCustomizeUi(page);
        for (const surface of ["Composer", "Workspace"]) {
          expect(
            await page.getByRole("combobox", { name: surface, exact: true }).inputValue(),
          ).toBe("");
        }
        if (status === "failed") {
          const { error } = (receipt.params as { reports: Array<{ error: string }> }).reports[0]!;
          expect(error).toEqual(expect.stringMatching(/\S/));
          await page
            .getByRole("alert")
            .filter({ hasText: pluginId })
            .filter({ hasText: error })
            .waitFor();
        }
        await returnFromCustomizeUi(page);
      }
      await reload("pending");
      await gateway.waitForRequest("fixture.activationStarted");
      await waitForPendingPluginInitializer(page);
      await reload("three");
      await heading(page, "three").waitFor();
      await button(page, "Release pending initializer").click();
      await outcome(page).toBe("released");
      expect(await gateway.getRequests("fixture.staleInitializer")).toHaveLength(0);
      const retiredSelections: Record<string, string> = {};
      await selectView(page, "Composer", composerView);
      await button(page, "Unregister composer").click();
      await outcome(page).toBe("completed");
      await button(page, "Register composer").click();
      retiredSelections.registration = await readComposerSelection();
      await selectView(page, "Composer", composerView);
      await button(page, "Unregister retired composer").click();
      await outcome(page).toBe("completed");
      expect(await readComposerSelection()).toBe(composerView);
      await gateway.setMethodResponse("plugins.controlUi.list", emptyCatalog);
      await gateway.emitGatewayEvent("plugins.controlUi.changed", { revision: "empty" });
      await text(page, "Plugin panel unavailable").waitFor();
      await expectAbsent(page.getByRole("link", { name: "UI fixture", exact: true }));
      await reload("three");
      await heading(page, "three").waitFor();
      retiredSelections.removal = await readComposerSelection();
      await selectView(page, "Composer", composerView);
      const connected = (await gateway.getRequests("connect")).length;
      const reported = (await gateway.getRequests("plugins.controlUi.report")).length;
      await gateway.deferNext("connect");
      await gateway.closeLatest();
      await gateway.waitForRequest("connect", { after: connected });
      await page.locator("openclaw-app-sidebar .sidebar-rail").waitFor({ state: "visible" });
      expect(await page.locator("#control-ui-main").getAttribute("inert")).toBeNull();
      expect(await page.locator("openclaw-router-outlet").getAttribute("inert")).toBeNull();
      const navigationSidebar = page.locator("openclaw-app-sidebar");
      await navigationSidebar.locator("[data-rail-more]").click();
      const pagesMenu = page.locator(".sidebar-pages-menu");
      await pagesMenu.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await pagesMenu.waitFor({ state: "hidden" });
      expect(await heading(page, "three").isVisible()).toBe(true);
      type Proof = { nativePluginProof: { host?: unknown; beforeReconnect?: unknown } };
      await page.evaluate(() => {
        const { nativePluginProof } = window as unknown as Proof;
        nativePluginProof.beforeReconnect = nativePluginProof.host;
      });
      await gateway.resolveDeferred("connect");
      const reconnected = await gateway.waitForRequest("plugins.controlUi.report", {
        after: reported,
      });
      expect(reconnected.params).toMatchObject({
        reports: [{ pluginId, revision: "three", status: "activated" }],
      });
      await page.waitForFunction(() => {
        const { nativePluginProof } = window as unknown as Proof;
        return nativePluginProof.host !== nativePluginProof.beforeReconnect;
      });
      await heading(page, "three").waitFor();
      expect(await readComposerSelection()).toBe(composerView);
      expect(retiredSelections).toEqual({ registration: "", removal: "" });
    });
  });

  it("times out a hung initializer and releases the reload control", async () => {
    await withPluginPage(async ({ page }) => {
      const gateway = await mockPlugin(page, "one", {
        featureMethods: ["plugins.controlUi.reload"],
      });
      await routePlugin(page, undefined, true);
      await page.goto(pluginUrl());
      const activation = await gateway.waitForRequest("plugins.controlUi.report");
      expect(activation.params).toMatchObject({
        reports: [{ pluginId, revision: "one", status: "activated" }],
      });
      await heading(page, "one").waitFor();
      await page.clock.install();
      const next = withHungPeer("two");
      await gateway.setMethodResponse("plugins.controlUi.list", next);
      await gateway.setMethodResponse("plugins.controlUi.reload", next);
      await visitCustomizeUi(page);
      const reload = button(page, "Reload plugin UI");
      await reload.click();
      await gateway.waitForRequest("fixture.peerStarted");
      expect(await reload.isDisabled()).toBe(true);
      await waitForPendingPluginInitializer(page);
      await page.clock.fastForward(15_000);
      await page
        .getByText(
          "The plugin’s interface took too long to load. Check the plugin and select Retry.",
          {
            exact: false,
          },
        )
        .waitFor();
      await expect.poll(() => reload.isEnabled()).toBe(true);
      await returnFromCustomizeUi(page);
      await heading(page, "two").waitFor();
      await button(page, "Release pending initializer").click();
      await outcome(page).toBe("released");
      expect(await gateway.getRequests("fixture.latePeer")).toHaveLength(0);
      expect(
        (await gateway.getRequests("plugins.controlUi.report")).flatMap(
          (request) => requireRecord(request.params).reports,
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ pluginId, revision: "two", status: "activated" }),
          expect.objectContaining({ pluginId: "hung-ui", status: "failed" }),
        ]),
      );
    });
  });
});
