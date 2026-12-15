import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { callTargetTool, resolveChromeMcpSnapshotRef } from "./chrome-mcp-routing.js";
import * as fixture from "./chrome-mcp.chromium.test-support.js";
import {
  clickChromeMcpCoords,
  clickChromeMcpElement,
  evaluateChromeMcpScript,
  listChromeMcpTabs,
  navigateChromeMcpPage,
  openChromeMcpTab,
  selectChromeMcpOption,
  takeChromeMcpSnapshot,
  uploadChromeMcpFile,
} from "./chrome-mcp.js";
import { takeChromeMcpLabeledScreenshot } from "./chrome-mcp.snapshot-page.js";
import {
  buildAiSnapshotFromChromeMcpSnapshot,
  flattenChromeMcpSnapshotToAriaResult,
  type ChromeMcpSnapshotNode,
} from "./chrome-mcp.snapshot.js";
import { DEFAULT_UPLOAD_DIR } from "./paths.js";
import { blockPasswordMarkerSetter } from "./pw-chromium.test-support.js";
import { createBrowserRouteResponse } from "./routes/test-helpers.js";
import { REDACTED_FIELD_VALUE } from "./sensitive-field-values.js";
import { getFreePort } from "./test-port.js";

async function act(routes: ReturnType<typeof fixture.mcpRoutes>, body: Record<string, unknown>) {
  const response = await fixture.routePost(routes, "/act", body);
  expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
}

function snapshotRef(root: ChromeMcpSnapshotNode, role: string, name: string): string {
  const node = flattenChromeMcpSnapshotToAriaResult(root).nodes.find(
    (candidate) => candidate.role === role && candidate.name === name,
  );
  if (!node?.ref) {
    throw new Error(`Snapshot has no ${role} named "${name}"`);
  }
  return node.ref;
}

describe.runIf(process.env.OPENCLAW_BROWSER_MCP_E2E === "1")(
  "pinned Chrome MCP in Chromium",
  () => {
    it("uploads supplied bytes through direct inputs and frame-owned choosers without changing path uploads", async () => {
      await fs.mkdir(DEFAULT_UPLOAD_DIR, { recursive: true });
      const directory = await fs.mkdtemp(path.join(DEFAULT_UPLOAD_DIR, "stream-proof-"));
      onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
      const logPath = path.join(directory, "mcp.log");
      const files = [
        {
          name: "notes-π.txt",
          mimeType: "text/plain",
          lastModified: 1700000000000,
          bytes: Buffer.from("Controller-only UTF-8: π, 🦞\n"),
        },
        {
          name: "data.bin",
          mimeType: "application/octet-stream",
          lastModified: 1700000001000,
          bytes: Buffer.from(Array.from({ length: 4097 }, (_, i) => i % 256)),
        },
      ];
      await fixture.withMcpBrowser(async ({ page, context, profile: baseProfile, profileName }) => {
        const profile = {
          mcpCommand: baseProfile.mcpCommand,
          mcpArgs: ["--browserUrl", baseProfile.cdpUrl, "--logFile", logPath],
        };
        const sourcePaths = await Promise.all(
          files.map(async (file) => {
            const filePath = path.join(directory, file.name);
            await fs.writeFile(filePath, file.bytes);
            await fs.utimes(filePath, file.lastModified / 1000, file.lastModified / 1000);
            return filePath;
          }),
        );
        const expected = files.map(({ bytes, mimeType, ...metadata }) => ({
          ...metadata,
          type: mimeType,
          size: bytes.length,
          bytes: [...bytes],
        }));
        const port = await getFreePort();
        const mainUrl = `http://127.0.0.1:${port}/upload`;
        const frameUrl = `http://127.0.0.1:${port}/frame`;
        await fixture.serveHtml(
          context,
          frameUrl,
          `<!doctype html>
          <input id="chosen" type="file" multiple hidden>
          <button onclick="document.querySelector('#chosen').click()">Choose files</button>
          <button onclick="document.querySelector('#chosen').value = ''; setTimeout(() => document.querySelector('#chosen').click(), 3200)">Choose delayed files</button>`,
        );
        await fixture.serveHtml(
          context,
          mainUrl,
          `<!doctype html>
          <input id="direct" type="file" multiple aria-label="Direct files">
          <input id="single" type="file" aria-label="Single file">
          <input id="decoy" type="file" multiple hidden>
          <iframe src="${frameUrl}"></iframe>
          <script>
            for (const type of ['input', 'change']) {
              document.querySelector('#direct').addEventListener(type, () => {
                document.body.dataset.events = (document.body.dataset.events || '') + type + ',';
              });
            }
          </script>`,
        );
        await page.goto(mainUrl);
        await page.frameLocator("iframe").getByRole("button", { name: "Choose files" }).waitFor();
        const [tab] = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
        const target = { profileName, profile, targetId: tab!.targetId, timeoutMs: 10_000 };
        const root = await takeChromeMcpSnapshot(target);
        const direct = snapshotRef(root, "button", "Direct files");
        const single = snapshotRef(root, "button", "Single file");
        const chooser = snapshotRef(root, "button", "Choose files");
        const delayedChooser = snapshotRef(root, "button", "Choose delayed files");
        const upload = (ref: string, args: Record<string, unknown>) =>
          callTargetTool(target, "upload_file", (session) => ({
            uid: resolveChromeMcpSnapshotRef(session, target.targetId, ref).uid,
            ...args,
          }));
        const uploadFiles = (ref: string, filePaths: string[]) =>
          uploadChromeMcpFile({ ...target, uid: ref, filePaths });
        const readFiles = async (input: import("playwright-core").Locator) =>
          input.evaluate(async (element) => {
            if (!(element instanceof HTMLInputElement)) {
              throw new Error("Not a file input");
            }
            return Promise.all(
              [...element.files!].map(async (file) => ({
                name: file.name,
                type: file.type,
                lastModified: file.lastModified,
                size: file.size,
                bytes: [...new Uint8Array(await file.arrayBuffer())],
              })),
            );
          });

        await uploadFiles(direct, sourcePaths);
        expect(await readFiles(page.locator("#direct"))).toEqual(expected);
        expect(await page.locator("body").getAttribute("data-events")).toBe("input,change,");
        await uploadFiles(chooser, sourcePaths);
        expect(await readFiles(page.frameLocator("iframe").locator("#chosen"))).toEqual(expected);
        expect(await readFiles(page.locator("#decoy"))).toEqual([]);
        await uploadFiles(delayedChooser, sourcePaths);
        expect(await readFiles(page.frameLocator("iframe").locator("#chosen"))).toEqual(expected);
        await uploadFiles(single, sourcePaths.slice(0, 1));
        await expect(uploadFiles(single, sourcePaths)).rejects.toThrow(/Multiple file uploads/);
        expect(await readFiles(page.locator("#single"))).toEqual([expected[0]]);
        await expect(
          uploadFiles(direct, [sourcePaths[0]!, path.join(directory, "missing.bin")]),
        ).rejects.toThrow();
        expect(await readFiles(page.locator("#direct"))).toEqual(expected);
        expect(await page.locator("body").getAttribute("data-events")).toBe("input,change,");

        await upload(direct, { filePaths: sourcePaths });
        expect(await readFiles(page.locator("#direct"))).toEqual(expected);
        await upload(chooser, { filePaths: sourcePaths.slice(0, 1) });
        expect(await readFiles(page.frameLocator("iframe").locator("#chosen"))).toEqual(
          expected.slice(0, 1),
        );

        await page.goto(mainUrl);
        await expect(uploadFiles(direct, sourcePaths)).rejects.toThrow(
          /no longer exists|not found/,
        );
        expect(await readFiles(page.locator("#direct"))).toEqual([]);
      });
      const logs = await fs.readFile(logPath, "utf8");
      expect(logs).toContain("upload_file request:");
      for (const file of files) {
        expect(logs).not.toContain(file.bytes.toString("base64"));
      }
      const staged = [...logs.matchAll(/"localFilePaths": (\[[\s\S]*?\])/g)].flatMap(
        (match) => JSON.parse(match[1]!) as string[],
      );
      expect(staged.length).toBeGreaterThan(0);
      for (const stagedPath of staged) {
        await expect(fs.stat(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }, 120_000);

    it("admits the owning frame before inspecting a password", async () => {
      await fixture.withMcpBrowser(async ({ page, profile, profileName }) => {
        await page.setContent(
          `<iframe srcdoc="<input type=password value=SECRET-PIN><button>Copy SECRET-PIN</button>"></iframe>`,
        );
        const password = page.frameLocator("iframe").locator("input");
        await password.waitFor();
        const [tab] = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
        const target = { profileName, profile, targetId: tab!.targetId, timeoutMs: 10_000 };
        await expect(
          takeChromeMcpSnapshot({
            ...target,
            assertCurrentUrlAllowed: async (url) => {
              if (url === "about:srcdoc") {
                throw new Error("Child denied");
              }
            },
          }),
        ).rejects.toThrow("Child denied");
        expect(await password.getAttribute("data-openclaw-password")).toBeNull();
        const admitted = await takeChromeMcpSnapshot({
          ...target,
          assertCurrentUrlAllowed: async () => {},
        });
        expect(JSON.stringify(admitted)).not.toContain("SECRET-PIN");
        expect(await password.getAttribute("data-openclaw-password")).toBe("");
      });
    }, 30_000);

    it("redacts sensitive field values while preserving a benign input", async () => {
      await fixture.withMcpBrowser(async ({ page, profile, profileName }) => {
        await page.setContent(`<!doctype html>
        <a href="https://example.test/" aria-label="${"a".repeat(112)}SECRET-PIN"></a>
        <input type="password" value="FrostCedar">
        <a href="https://example.test/first"><img alt="Frost">Cedar</a>
        <a href="https://example.test/second">Frost<img alt="Cedar"></a>
        <input type="password" value="SnowBirch">
        <a href="https://example.test/one" aria-label="SnowBirch">Snow</a>
        <a href="https://example.test/two" aria-label="SnowBirch">Birch</a>
        <input type="password" value="GoldPine">
        <a href="https://example.test/a" aria-label="GoldPine">Gold ↗</a>
        <a href="https://example.test/b" aria-label="GoldPine">Pine ↗</a>
        <a href="https://example.test/c" aria-label="GoldPine Account">Account</a>
        <a href="https://example.test/d">Account settings</a>
        <input type="password" value="OakCloud">
        <a href="https://example.test/e" aria-label="OakCloud">Oak<span aria-hidden="true"> ↗</span></a>
        <a href="https://example.test/f" aria-label="OakCloud">Cloud<span aria-hidden="true"> ↗</span></a>
        <a href="https://example.test/clean">Proceed</a>
        <input aria-label="PIN" type="password" value="SECRET-PIN">
        <select aria-label="Action">
          <option>Normal</option>
          <option selected>Copy SECRET-PIN</option>
        </select>
        <button aria-label="Copy SECRET-PIN" aria-description="Info SECRET-PIN"></button>
        <div onclick="void 0"><strong>SECRET-</strong><em>PIN</em></div>
        <input type="password" value="Alpha BetaGamma">
        <h2 aria-label="Account"><a href="/help">Help</a><img alt="Alpha"><img alt="BetaGamma"></h2>
        <h2 aria-label="Alpha BetaGamma"><img alt="Alpha"><a href="/help">Help</a><img alt="BetaGamma"></h2>
        <button><strong>Alpha</strong> <em>Beta</em><strong>Gamma</strong></button>
        <input aria-label="SECRET-CODE" autocomplete="one-time-code" value="SECRET-CODE">
        <input aria-label="Email" autocomplete="username" value="visible@example.test">
        <input aria-label="Password" type="password" value="SECRET-PASSWORD">
        <div role="button" aria-labelledby="code">
          <input id="code" aria-label="Code" autocomplete="one-time-code" value="123456">
        </div>
        <button aria-label="Step 2 123 456"></button>
        <button>Order 91234567</button>
        <input aria-label="Card" autocomplete="cc-number" value="4242424242424242">
        <input aria-label="Security code" autocomplete="cc-csc" value="837">`);
        const [tab] = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
        const target = { profileName, profile, targetId: tab!.targetId, timeoutMs: 10_000 };
        const screenshot = await takeChromeMcpLabeledScreenshot(target);
        expect(screenshot.labels).toBeGreaterThan(0);
        expect(await page.locator("[data-openclaw-password]").count()).toBe(0);
        const capture = () => takeChromeMcpSnapshot(target);
        await page.getByLabel("PIN", { exact: true }).evaluate((element) => {
          Object.defineProperty(element, "value", { get: () => "decoy" });
        });
        const root = await capture();
        const routes = fixture.mcpRoutes(profileName, profile);
        const response = createBrowserRouteResponse();
        await routes.getHandlers.get("/snapshot")!(
          { params: {}, query: { format: "ai", urls: "1", targetId: tab!.targetId } },
          response.res,
        );
        expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
        expect(JSON.stringify(response.body)).toContain("1. [redacted] -> https://example.test/");
        expect(JSON.stringify(response.body)).toContain("Proceed -> https://example.test/clean");
        expect(JSON.stringify(response.body)).toContain(
          "Account settings -> https://example.test/d",
        );
        expect(JSON.stringify(response.body)).not.toMatch(
          /SECRET-|Alpha|Beta|Gamma|123 456|Frost|Cedar|Snow|Birch|Gold|Pine|Oak|Cloud/,
        );
        await page.getByLabel("Password").evaluate((input) => input.setAttribute("type", "text"));
        await page
          .getByLabel("PIN", { exact: true })
          .evaluate((input) => input.setAttribute("type", "tel"));
        const revealed = await capture();
        for (const tree of [root, revealed]) {
          const ai = buildAiSnapshotFromChromeMcpSnapshot({ root: tree });
          expect(ai.snapshot).toContain("Order 91234567");
          expect(ai.snapshot).toContain("Help");
          expect(ai.snapshot).toContain("visible@example.test");
          expect(ai.snapshot).not.toMatch(/4242424242424242|value="837"/);
          expect(JSON.stringify([tree, ai])).not.toMatch(/SECRET-|\b123 ?456\b/);
        }
        const nodes = flattenChromeMcpSnapshotToAriaResult(root).nodes;
        const value = (name: string) => nodes.find((node) => node.name === name)?.value;

        expect(value("Action")).toBe(REDACTED_FIELD_VALUE);
        expect(value("Normal")).toBe("Normal");
        expect(JSON.stringify(nodes)).not.toContain("SECRET-");
        expect(value("Email")).toBe("visible@example.test");
        expect(value("Password")).toBe(REDACTED_FIELD_VALUE);
        expect(value("Code")).toBe(REDACTED_FIELD_VALUE);
        expect(value("Card")).toBe(REDACTED_FIELD_VALUE);
        expect(value("Security code")).toBe(REDACTED_FIELD_VALUE);

        await page.setContent(
          '<input type=password><input type=email value="visible@example.test"><button>Copy</button>',
        );
        await blockPasswordMarkerSetter(page, "ignore");
        expect(JSON.stringify(await capture())).not.toContain(REDACTED_FIELD_VALUE);
        const password = page.locator("input[type=password]");
        await password.fill("SECRET-PIN");
        await password.evaluate((input) => {
          input.setAttribute("type", "text");
          input.setAttribute("role", "button");
        });
        await page
          .locator("button")
          .evaluate((button) => button.setAttribute("aria-label", "Copy SECRET-PIN"));
        const filled = await capture();
        expect(JSON.stringify(filled)).not.toContain("SECRET-PIN");
        expect(JSON.stringify(filled)).toContain("visible@example.test");
        await page.locator("input[type=text]").evaluate((input) => {
          input.removeAttribute("role");
          input.setAttribute("type", "button");
        });
        for (const role of ["button", "link"]) {
          await page
            .locator("input[type=button]")
            .evaluate((input, nextRole) => input.setAttribute("role", nextRole), role);
          const caption = await capture();
          expect(JSON.stringify(caption)).not.toContain("SECRET-PIN");
          expect(JSON.stringify(caption)).toContain("visible@example.test");
        }

        for (const initial of ["", "SECRET-PIN"]) {
          await page.setContent(
            '<input type=password><button onclick="document.title=2">Copy</button><input type=email value="visible@example.test">',
          );
          const unresolved = page.locator("input[type=password]");
          await unresolved.fill(initial);
          await unresolved.evaluate((input) => {
            Object.defineProperty(input, "nodeType", {
              configurable: true,
              get() {
                throw new Error("unavailable");
              },
            });
          });
          await expect(capture()).rejects.toThrow(/retry.*before revealing/i);
          await unresolved.evaluate((input) => Reflect.deleteProperty(input, "nodeType"));
          expect(JSON.stringify(await capture())).not.toContain("SECRET-PIN");
          expect(await unresolved.getAttribute("data-openclaw-password")).toBe("");
          await unresolved.fill("SECRET-PIN");
          await unresolved.evaluate((input) => input.setAttribute("type", "text"));
          await page.locator("button").evaluate((button) => {
            button.textContent = "Copy SECRET-PIN";
          });
          const afterRetry = await capture();
          expect(JSON.stringify(afterRetry)).not.toContain("SECRET-PIN");
          expect(JSON.stringify(afterRetry)).toContain("visible@example.test");
          await clickChromeMcpElement({
            ...target,
            uid: snapshotRef(afterRetry, "button", REDACTED_FIELD_VALUE),
          });
          expect(await page.title()).toBe("2");
        }

        await page.setContent(
          `<input id="bad" value="stale">
           <input id="pin" type=password value="SECRET-PIN">
           <input type=password value="SECRET-LATER">
           <button aria-label="Copy SECRET-PIN" onclick="document.title=1">Copy</button>
           <input value="visible@example.test">`,
        );
        await page.locator("#bad").evaluate((element) => {
          Object.defineProperty(element, "nodeType", {
            configurable: true,
            get() {
              throw new Error("unavailable");
            },
          });
        });
        await page.locator("#pin").evaluate((element) => {
          Object.defineProperty(element, "getAttribute", { value: null });
          Object.defineProperty(HTMLInputElement.prototype, "value", {
            get() {
              throw new Error("Value unavailable");
            },
          });
          Object.preventExtensions(element);
        });
        const failed = await capture();
        expect(JSON.stringify(failed)).not.toContain("SECRET-");
        expect(JSON.stringify(failed)).toContain("visible@example.test");
        await clickChromeMcpElement({
          profileName,
          profile,
          targetId: tab!.targetId,
          uid: snapshotRef(failed, "button", REDACTED_FIELD_VALUE),
        });
        expect(await page.title()).toBe("1");
        await page.locator("input").evaluateAll((elements) => {
          for (const element of elements) {
            Reflect.deleteProperty(element, "nodeType");
            element.setAttribute("type", "text");
          }
        });
        expect(JSON.stringify(await capture())).not.toContain("SECRET-");
      });
    }, 120_000);

    it("preserves native input, option values, and operation outcomes", async () => {
      await fixture.withMcpBrowser(async ({ page, profile, profileName }) => {
        await page.setContent(`<!doctype html>
        <input id="focus" style="position:absolute;left:10px;top:10px;width:100px;height:30px">
        <iframe style="position:absolute;left:200px;top:10px;width:100px;height:80px;border:0"
          srcdoc="<button style='width:80px;height:50px' onclick='parent.document.body.dataset.frame = event.isTrusted'>Frame</button>"></iframe>
        <div id="shadow" style="position:absolute;left:400px;top:10px"></div>
        <select aria-label="Country" style="position:absolute;left:10px;top:120px">
          <option value="CA">Region</option><option value="US">Region</option>
          <option value="">Empty</option><option value="  spaced  ">Spaced</option>
        </select>
        <script>
          document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML =
            '<button style="width:80px;height:50px">Shadow</button>';
          document.querySelector('#shadow').shadowRoot.querySelector('button').onclick =
            (event) => { document.body.dataset.shadow = event.isTrusted; };
          document.querySelector('select').addEventListener('change', () => {
            document.body.dataset.selected = document.querySelector('select').value;
          });
        </script>`);
        const tabs = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
        const target = { profileName, profile, targetId: tabs[0]!.targetId, timeoutMs: 10_000 };
        await clickChromeMcpCoords({ ...target, x: 30, y: 25 });
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("focus");
        await clickChromeMcpCoords({ ...target, x: 230, y: 35 });
        await clickChromeMcpCoords({ ...target, x: 430, y: 35 });
        expect(
          await page.evaluate(() => ({
            frame: document.body.dataset.frame,
            shadow: document.body.dataset.shadow,
          })),
        ).toMatchObject({
          frame: "true",
          shadow: "true",
        });
        const root = await takeChromeMcpSnapshot(target);
        const uid = snapshotRef(root, "combobox", "Country");
        for (const value of ["US", "", "  spaced  "]) {
          await selectChromeMcpOption({ ...target, uid, value });
          expect(await page.locator("select").inputValue()).toBe(value);
          expect(await page.evaluate(() => document.body.dataset.selected)).toBe(value);
        }
        await expect(
          evaluateChromeMcpScript({
            ...target,
            fn: "() => { document.body.dataset.evaluations = String(Number(document.body.dataset.evaluations ?? 0) + 1); }",
          }),
        ).resolves.toBeUndefined();
        expect(await page.evaluate(() => document.body.dataset.evaluations)).toBe("1");

        const unreachableUrl = `http://127.0.0.1:${await getFreePort()}/unreachable`;
        await expect(navigateChromeMcpPage({ ...target, url: unreachableUrl })).rejects.toThrow(
          "ERR_CONNECTION_REFUSED",
        );
        await expect(
          openChromeMcpTab(profileName, unreachableUrl, profile, {
            timeoutMs: 10_000,
            cdpPolicy: { dangerouslyAllowPrivateNetwork: true },
          }),
        ).rejects.toThrow("ERR_CONNECTION_REFUSED");
        expect(await listChromeMcpTabs(profileName, profile)).toHaveLength(1);
      });
    }, 120_000);

    it("preserves controls through polling and recaptures after cross-origin navigation", async () => {
      await fixture.withMcpBrowser(
        async ({ page, context: browserContext, profile, profileName }) => {
          const fixturePort = await getFreePort();
          const originalUrl = `http://127.0.0.1:${fixturePort}/original`;
          const replacementUrl = `http://localhost:${fixturePort}/replacement`;
          for (const { url, phase } of [
            { url: originalUrl, phase: "original" },
            { url: replacementUrl, phase: "replacement" },
          ]) {
            await fixture.serveHtml(
              browserContext,
              url,
              `<!doctype html><body data-phase="${phase}">${fixture.controls(
                32,
                (index) =>
                  `<button onclick="document.body.dataset.clicked = '${phase}'">${index === 0 ? "Run" : `${phase} ${index}`}</button>`,
              )}</body>`,
            );
          }
          await page.goto(originalUrl);
          const routes = fixture.mcpRoutes(profileName, profile, true);
          const snapshot = await fixture.routeSnapshot(routes);
          const target = { profileName, profile, targetId: snapshot.targetId };
          const ref = Object.entries(snapshot.refs).find(([, value]) => value.name === "Run")?.[0];
          expect(ref).toBeTypeOf("string");
          await act(routes, {
            kind: "wait",
            targetId: snapshot.targetId,
            timeoutMs: 10_000,
            fn: `() => {
            const polls = Number(document.body.dataset.polls ?? 0) + 1;
            document.body.dataset.polls = String(polls);
            return polls >= 2;
          }`,
          });
          await act(routes, { kind: "click", targetId: snapshot.targetId, ref });
          expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("original");
          expect(
            Number(await page.evaluate(() => document.body.dataset.polls)),
          ).toBeGreaterThanOrEqual(2);

          await page.goto(replacementUrl);
          await expect(
            evaluateChromeMcpScript({
              ...target,
              timeoutMs: 10_000,
              args: [ref!],
              fn: `(element) => {
              element.ownerDocument.body.dataset.staleRefExecuted = "true";
              return element.textContent;
            }`,
            }),
          ).rejects.toThrow(/Element (?:with )?uid .* (?:not found|no longer exists)/);
          expect(await page.evaluate(() => document.body.dataset.staleRefExecuted)).toBeUndefined();

          await act(routes, {
            kind: "wait",
            targetId: snapshot.targetId,
            timeoutMs: 10_000,
            fn: '() => document.body.dataset.phase === "replacement"',
          });
          await expect(
            evaluateChromeMcpScript({
              ...target,
              args: [ref!],
              fn: "(element) => element.textContent",
            }),
          ).rejects.toThrow(/Unknown ref/);

          const replacementSnapshot = await fixture.routeSnapshot(routes, snapshot.targetId);
          expect(replacementSnapshot.targetId).toBe(snapshot.targetId);
          const replacementRef = Object.entries(replacementSnapshot.refs).find(
            ([, value]) => value.name === "Run",
          )?.[0];
          expect(replacementRef).toBeTypeOf("string");
          expect(replacementRef).not.toBe(ref);
          await act(routes, { kind: "click", targetId: snapshot.targetId, ref: replacementRef });
          expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("replacement");
        },
      );
    }, 120_000);

    it("keeps CSS lookup bound to the captured renderer and document", async () => {
      await fixture.withMcpBrowser(async ({ page, context, profile, profileName }) => {
        const fixturePort = await getFreePort();
        const mainUrl = `http://127.0.0.1:${fixturePort}/styles`;
        const frameUrl = `http://localhost:${fixturePort}/frame`;
        const replacementUrl = `http://localhost:${fixturePort}/replacement`;
        await fixture.serveHtml(
          context,
          mainUrl,
          `<!doctype html><style>.top { color: red; }</style>${fixture.controls(
            64,
            (index) => `<button class="top">Top ${index}</button>`,
          )}<iframe src="${frameUrl}"></iframe>`,
        );
        await fixture.serveHtml(
          context,
          frameUrl,
          `<!doctype html><style>.frame { color: blue; }</style>${fixture.controls(
            32,
            (index) => `<button class="frame">Frame ${index}</button>`,
          )}`,
        );
        await fixture.serveHtml(
          context,
          replacementUrl,
          '<!doctype html><button class="replacement">Replacement</button>',
        );
        await page.goto(mainUrl);

        const [tab] = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
        const target = {
          profileName,
          profile,
          targetId: tab!.targetId,
          timeoutMs: 10_000,
        };
        const snapshot = await takeChromeMcpSnapshot(target);
        const topRef = snapshotRef(snapshot, "button", "Top 0");
        const frameRef = snapshotRef(snapshot, "button", "Frame 0");
        const styles = (ref: string) =>
          callTargetTool(target, "get_css_styles", (session) => ({
            uid: resolveChromeMcpSnapshotRef(session, target.targetId, ref).uid,
            pageSize: 10,
            pageIdx: 0,
          }));

        await expect(styles(topRef)).resolves.toBeDefined();
        await expect(styles(frameRef)).rejects.toThrow(/detached or no longer exists/);

        await page.goto(replacementUrl);
        await expect(styles(topRef)).rejects.toThrow(/no longer exists/);
      });
    }, 120_000);

    it("retires canceled session handles and reconnects to the same browser", async () => {
      await fixture.withMcpBrowser(async ({ page, profile, profileName }) => {
        await page.setContent(
          "<button onclick=\"document.body.dataset.clicked = 'true'\">Run</button>",
        );
        const [tab] = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
        const target = { profileName, profile, targetId: tab!.targetId, timeoutMs: 10_000 };
        const oldRef = snapshotRef(await takeChromeMcpSnapshot(target), "button", "Run");
        const controller = new AbortController();
        const cancellation = new Error("Canceled browser evaluation");
        const evaluation = evaluateChromeMcpScript({
          ...target,
          signal: controller.signal,
          fn: `() => {
            document.body.dataset.evaluationStarted = "true";
            return new Promise(() => {});
          }`,
        }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        try {
          const started = await page.waitForFunction(
            () => document.body.dataset.evaluationStarted === "true",
            undefined,
            { timeout: 10_000 },
          );
          await started.dispose();
          controller.abort(cancellation);
          expect(await evaluation).toEqual({ error: cancellation });

          const tabs = await listChromeMcpTabs(profileName, profile, { timeoutMs: 30_000 });
          expect(tabs).toHaveLength(1);
          const reconnected = { ...target, targetId: tabs[0]!.targetId };
          expect(reconnected.targetId).not.toBe(target.targetId);
          await expect(takeChromeMcpSnapshot(target)).rejects.toThrow(/tab not found/);
          await expect(clickChromeMcpElement({ ...reconnected, uid: oldRef })).rejects.toThrow(
            /Unknown ref/,
          );
          const freshRef = snapshotRef(await takeChromeMcpSnapshot(reconnected), "button", "Run");
          await clickChromeMcpElement({ ...reconnected, uid: freshRef });
          expect(await page.evaluate(() => document.body.dataset.clicked)).toBe("true");
        } finally {
          controller.abort(cancellation);
          await evaluation;
        }
      });
    }, 120_000);
  },
);
