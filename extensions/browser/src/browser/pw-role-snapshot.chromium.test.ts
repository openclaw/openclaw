import http from "node:http";
import type { BrowserContext, CDPSession } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import type { CdpProtocolSend } from "./cdp-ax.js";
import { snapshotRoleViaCdpSession } from "./cdp-role-snapshot.js";
import { snapshotAria, snapshotRoleViaCdp } from "./cdp.js";
import { assertBrowserFramesAllowed } from "./navigation-guard.js";
import { blockPasswordMarkerSetter, withChromiumPage } from "./pw-chromium.test-support.js";
import { isPolicyDenyNavigationError } from "./pw-session-navigation.js";
import {
  getDocumentIdentitiesViaPlaywright,
  getPageForTargetId,
  refLocator,
  restoreRoleRefsForTarget,
} from "./pw-session.js";
import { BROWSER_REF_MARKER_ATTRIBUTE } from "./pw-session.page-cdp.js";
import { clickViaPlaywright, typeViaPlaywright } from "./pw-tools-core.interactions.actions.js";
import {
  snapshotAriaViaPlaywright,
  snapshotRoleViaPlaywright,
  storeSnapshotRefsViaPlaywright,
} from "./pw-tools-core.snapshot.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const controlsHtml =
  "<style>button{min-width:30px;min-height:25px}</style><main></main><output></output>";

function withSnapshotPage(html: string, run: Parameters<typeof withChromiumPage>[2]) {
  return withChromiumPage(tempDirs.make("openclaw-role-snapshot-"), html, run);
}

async function expectPolicyDenied(capture: Promise<unknown>) {
  const error = await capture.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(isPolicyDenyNavigationError(error)).toBe(true);
}

function appendControls(controls: { id: string; name: string; native?: boolean }[]) {
  for (const { id, name, native } of controls) {
    const button = document.createElement("button");
    if (!native) {
      button.setAttribute("aria-label", name);
    }
    button.textContent = native ? name : name ? "control" : "";
    button.addEventListener("click", () => {
      document.querySelector("output")!.textContent = id;
    });
    document.querySelector("main")!.append(button);
  }
}

async function withCdpSend(
  context: BrowserContext,
  intercept: (send: CdpProtocolSend) => CdpProtocolSend,
  run: () => Promise<void>,
) {
  const newSession = context.newCDPSession.bind(context);
  const spy = vi.spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    const session = await newSession(page);
    const send = session.send.bind(session);
    vi.spyOn(session, "send").mockImplementation(intercept(send) as CDPSession["send"]);
    return session;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
}

describe.runIf(process.env.OPENCLAW_BROWSER_SNAPSHOT_E2E === "1")(
  "Chromium snapshot-to-action name fidelity",
  () => {
    it.each(["injection", "lookup"] as const)(
      "clears cursor discovery markers after a failed %s reply",
      async (phase) => {
        await withSnapshotPage(
          '<div style="cursor:pointer" onclick="void 0">Cursor control</div>',
          async ({ page }) => {
            const session = await page.context().newCDPSession(page);
            const nativeSend = session.send.bind(session);
            let failed = false;
            const send: CdpProtocolSend = async (method, params) => {
              if (!failed && phase === "lookup" && method === "DOM.getDocument") {
                expect(await page.locator("[data-openclaw-cdp-ci]").count()).toBe(1);
                failed = true;
                throw new Error("Synthetic DOM lookup failure");
              }
              const result = await nativeSend(method, params);
              if (!failed && phase === "injection" && method === "Runtime.evaluate") {
                expect(await page.locator("[data-openclaw-cdp-ci]").count()).toBe(1);
                failed = true;
                throw new Error("Synthetic lost injection reply");
              }
              return result;
            };
            try {
              await snapshotRoleViaCdpSession({ send });
              expect(failed).toBe(true);
              expect(await page.locator("[data-openclaw-cdp-ci]").count()).toBe(0);
            } finally {
              await session.detach();
            }
          },
        );
      },
    );

    it.each(["Accessibility.getFullAXTree", "DOM.getDocument"])(
      "rejects raw ARIA refs when navigation replaces the document during %s",
      async (interruptedMethod) => {
        await withSnapshotPage("<button>Save</button>", async ({ page, target }) => {
          const capturedPage = await getPageForTargetId({ ...target, cdpPolicy: {} });
          const replacement = "data:text/html,<button>Save replacement</button>";
          let interrupted = false;
          await withCdpSend(
            capturedPage.context(),
            (send) => async (method, params) => {
              const result = await send(method, params);
              if (method === interruptedMethod && !interrupted) {
                interrupted = true;
                await page.goto(replacement);
                await expect.poll(() => capturedPage.url()).toBe(replacement);
              }
              return result;
            },
            async () => {
              await expect(snapshotAriaViaPlaywright({ ...target, cdpPolicy: {} })).rejects.toThrow(
                "Frame changed",
              );
              expect(interrupted).toBe(true);
              expect(() => refLocator(capturedPage, "ax1")).toThrow("Unknown ref");
            },
          );
        });
      },
      30_000,
    );

    it("returns selector no-match snapshots without waiting for the snapshot timeout", async () => {
      await withSnapshotPage(
        '<main><button id="present">Present</button><a href="https://example.test/docs">Docs</a></main>',
        async ({ target }) => {
          const request = { ...target, cdpPolicy: {}, timeoutMs: 30_000 };
          const startedAt = performance.now();
          const missing = await snapshotRoleViaPlaywright({
            ...request,
            selector: "#missing",
            urls: true,
          });
          const elapsedMs = performance.now() - startedAt;
          const present = await snapshotRoleViaPlaywright({ ...request, selector: "#present" });
          const refFree = await snapshotRoleViaPlaywright({
            ...request,
            selector: "main",
            options: { maxDepth: 0 },
            urls: true,
          });
          expect(missing.snapshot).toBe("(empty)");
          expect(missing.snapshot).not.toContain("https://example.test/docs");
          expect(missing.refs).toEqual({});
          expect(elapsedMs).toBeLessThan(1_000);
          expect(present.snapshot).toContain('button "Present"');
          expect(refFree.refs).toEqual({});
          expect(refFree.snapshot).toContain("https://example.test/docs");
        },
      );
    }, 30_000);

    it("does not retarget CDP refs after marker writes fail", async () => {
      await withSnapshotPage(
        [
          "<button onclick=\"document.querySelector('output').textContent='first'\">Native</button>",
          "<button onclick=\"document.querySelector('output').textContent='second'\">Native</button>",
          "<div style=\"cursor:pointer\" onclick=\"document.querySelector('output').textContent='cursor'\">Cursor card</div>",
          "<output></output>",
          '<iframe srcdoc="<button>Child frame</button>"></iframe>',
        ].join(""),
        async ({ page, context, target }) => {
          await page.frameLocator("iframe").getByRole("button").waitFor();
          const { cdpUrl, targetId } = target;
          const targets = (await fetch(`${cdpUrl}/json/list`).then((res) => res.json())) as Array<{
            id?: string;
            webSocketDebuggerUrl?: string;
          }>;
          const wsUrl = targets.find((entry) => entry.id === targetId)?.webSocketDebuggerUrl;
          expect(wsUrl).toBeTypeOf("string");
          const snapshot = await snapshotRoleViaCdp({
            wsUrl: wsUrl!,
            options: { interactive: true },
            recurseIframes: false,
          });
          const nativeRefs = Object.entries(snapshot.refs).filter(
            ([, info]) => info.name === "Native",
          );
          const cursorRef = Object.entries(snapshot.refs).find(
            ([, info]) => info.name === "Cursor card",
          )?.[0];

          expect(nativeRefs).toHaveLength(2);
          expect(cursorRef).toBeDefined();
          expect(Object.values(snapshot.refs).some((info) => info.name === "Child frame")).toBe(
            false,
          );
          const { mainFrame: expectedDocumentIdentity } = await getDocumentIdentitiesViaPlaywright({
            ...target,
            cdpPolicy: {},
          });
          const nativeRefSet = new Set(nativeRefs.map(([ref]) => ref));
          await withCdpSend(
            context,
            (send) => async (method, params) => {
              const value = params && "value" in params ? params.value : undefined;
              if (
                method === "DOM.setAttributeValue" &&
                typeof value === "string" &&
                nativeRefSet.has(value)
              ) {
                throw new Error("marker write blocked");
              }
              return await send(method, params);
            },
            () =>
              storeSnapshotRefsViaPlaywright({
                ...target,
                cdpPolicy: {},
                page,
                refs: snapshot.refs,
                expectedDocumentIdentity,
              }),
          );

          for (const [ref] of nativeRefs) {
            expect(await page.locator(`[${BROWSER_REF_MARKER_ATTRIBUTE}="${ref}"]`).count()).toBe(
              0,
            );
          }
          for (const [ref] of nativeRefs) {
            await expect(
              clickViaPlaywright({ ...target, cdpPolicy: {}, ref, timeoutMs: 500 }),
            ).rejects.toThrow();
            expect(await page.locator("output").textContent()).toBe("");
          }
          await clickViaPlaywright({ ...target, cdpPolicy: {}, ref: cursorRef!, timeoutMs: 1_000 });
          expect(await page.locator("output").textContent()).toBe("cursor");
        },
      );
    }, 30_000);

    it("resolves encoded and omitted names, raw AX names, and native frame refs", async () => {
      await withSnapshotPage(
        `${controlsHtml}<iframe title="Nested"></iframe>`,
        async ({ page, target }) => {
          const buttonName = 'Save: "owner\'s" C:\\draft 🦞';
          const inputName = 'Project "path"';
          const nameControls = [
            { id: "short", name: "Named control" },
            { id: "empty", name: "" },
            { id: "empty-again", name: "" },
            { id: "name-900", name: "x".repeat(900) },
            { id: "name-901", name: "x".repeat(901) },
            { id: "surrogates-900", name: "😀".repeat(450) },
            { id: "surrogates-901", name: "😀".repeat(450) + "x" },
            { id: "normalized-empty", name: "\u200b\u00ad" },
            { id: "normalized-899", name: "  x \n".repeat(450) },
            { id: "normalized-901", name: "  x \n".repeat(451) },
          ];
          await page.evaluate(
            ({ inputName: label }) => {
              const input = document.createElement("input");
              input.setAttribute("aria-label", label);
              document.querySelector("main")!.append(input);
              document.querySelector("iframe")!.srcdoc =
                "<button onclick=\"this.textContent='Frame clicked'\">Frame: action</button>";
            },
            { inputName },
          );
          await page.evaluate(appendControls, [
            ...["first", "second"].map((id) => ({ id, name: buttonName, native: true })),
            { id: "/", name: "/", native: true },
            ...nameControls,
          ]);
          await page.frameLocator("iframe").getByRole("button").waitFor();
          for (const mode of ["role", "interactive", "ai", "interactive-aria"] as const) {
            const snapshot = await snapshotRoleViaPlaywright({
              ...target,
              cdpPolicy: {},
              refsMode: mode === "ai" || mode === "interactive-aria" ? "aria" : "role",
              options: mode === "ai" ? undefined : { interactive: mode !== "role" },
            });
            const buttons = Object.entries(snapshot.refs).filter(
              ([, value]) => value.role === "button" && value.name !== "Frame: action",
            );
            const expectedButtons = ["first", "second", "/", ...nameControls.map(({ id }) => id)];
            expect(buttons, mode).toHaveLength(expectedButtons.length);
            for (const [index, [ref]] of buttons.entries()) {
              await clickViaPlaywright({ ...target, cdpPolicy: {}, ref, timeoutMs: 1_000 });
              expect(await page.locator("output").textContent(), mode).toBe(expectedButtons[index]);
            }
            const input = Object.entries(snapshot.refs).find(
              ([, value]) => value.role === "textbox" && value.name === inputName,
            );
            expect(input, mode).toBeDefined();
            await typeViaPlaywright({
              ...target,
              cdpPolicy: {},
              ref: input![0],
              text: mode,
              timeoutMs: 1_000,
            });
            expect(await page.getByRole("textbox").inputValue()).toBe(mode);
          }
          const snapshot = await snapshotRoleViaPlaywright({
            ...target,
            cdpPolicy: {},
            refsMode: "aria",
          });
          const nested = Object.entries(snapshot.refs).find(
            ([, value]) => value.name === "Frame: action",
          );
          expect(nested).toBeDefined();
          await clickViaPlaywright({ ...target, cdpPolicy: {}, ref: nested![0], timeoutMs: 1_000 });
          expect(await page.frameLocator("iframe").getByRole("button").textContent()).toBe(
            "Frame clicked",
          );

          await page.setContent(controlsHtml);
          const rawControls = [
            { id: "raw-short", name: "Raw named control" },
            { id: "raw-empty", name: "" },
            { id: "raw-long", name: "x".repeat(901) },
            { id: "raw-short-again", name: "Raw named control" },
          ];
          await page.evaluate(appendControls, rawControls);
          const aria = await snapshotAriaViaPlaywright({ ...target, cdpPolicy: {} });
          const rawButtons = aria.nodes.filter((node) => node.role.toLowerCase() === "button");
          expect(rawButtons).toHaveLength(rawControls.length);
          expect(
            await page
              .getByRole("button", { name: "", exact: true })
              .getAttribute(BROWSER_REF_MARKER_ATTRIBUTE),
          ).toBe(rawButtons[1]!.ref);
          await clickViaPlaywright({
            ...target,
            cdpPolicy: {},
            ref: rawButtons[1]!.ref,
            timeoutMs: 1_000,
          });
          expect(await page.locator("output").textContent()).toBe("raw-empty");
          await storeSnapshotRefsViaPlaywright({
            ...target,
            cdpPolicy: {},
            nodes: aria.nodes.map(({ backendDOMNodeId: _backendId, ...node }) => node),
          });
          expect(await page.locator(`[${BROWSER_REF_MARKER_ATTRIBUTE}]`).count()).toBe(0);
          restoreRoleRefsForTarget({ ...target, page });
          for (const [index, node] of rawButtons.entries()) {
            await refLocator(page, node.ref).click({ timeout: 1_000 });
            expect(await page.locator("output").textContent()).toBe(rawControls[index]!.id);
          }
        },
      );
    }, 30_000);

    it("masks credential and payment field values in every snapshot format", async () => {
      await withSnapshotPage(
        `<form>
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
          <p id="hint">Code SECRET-OTP-123</p>
          <input aria-label="PIN" type="password" value="SECRET-PIN">
          <button><span>SECRET-</span><span>PIN</span></button>
          <input autocomplete="one-time-code" value="123456">
          <button><strong>Step 2 </strong><em>123</em><strong>456</strong></button>
          <button aria-label="Step 2 123 456"></button>
          <div role="combobox" aria-label="Choice" tabindex="0">Step 2 123 456</div>
          <div role="combobox" aria-label="Other" tabindex="0">Ordinary</div>
          <h2 aria-label="Account"><img alt="123"><span role="group" aria-label="4567"><strong>456</strong><em>7</em></span></h2>
          <button>Order 91234567</button>
          <input type="password" value="SeparateWords">
          <button>Separate</button><span>Words</span>
          <button><strong><em>SECRET-</em></strong><strong>PIN</strong></button>
          <input type="password" value="ShortKey"><input type="password" value="ShortKeyLongTail">
          <button><strong>ShortKey</strong><em>LongTail</em></button>
          <div onclick="void 0"><strong>Alpha</strong><em>BetaGamma</em></div>
          <button><strong>SECRET-</strong><em>PIN</em></button>
          <select aria-label="Action"><option>Normal</option><option selected>Copy SECRET-PIN</option></select>
          <button aria-label="Copy SECRET-PIN" aria-description="Info SECRET-PIN"></button>
          <div onclick="void 0"><strong>SECRET-</strong><em>PIN</em></div>
          <input type="password" value="Alpha BetaGamma">
          <button><img alt="Alpha"><img alt="BetaGamma"></button>
          <a href="/help"><img alt="Alpha"><img alt="BetaGamma"></a>
          <section aria-label="Account 123456"><p>Region content</p></section>
          <h2>Unrelated heading</h2>
          <input type="password" value="RiverSpruce">
          <span id="private-name" hidden>RiverSpruce</span>
          <a href="/one" aria-labelledby="private-name">River <span aria-hidden="true">↗</span></a>
          <a href="/two" aria-labelledby="private-name">Spruce <span aria-hidden="true">↗</span></a>
          <button aria-label="RiverSpruce">Copy River</button>
          <button aria-label="RiverSpruce">Spruce now</button>
          <button aria-label="RiverSpruce"><strong>Copy River</strong></button>
          <button aria-label="RiverSpruce"><em>Spruce now</em></button>
          <h2 aria-label="Store"><span role="group" aria-label="River"><strong>Riv</strong><em>er details</em></span><span role="group" aria-label="Spruce"><strong>Spr</strong><em>uce details</em></span></h2>
          <h2 aria-label="Store"><span role="group" aria-label="River"><strong>River details</strong></span><span role="group" aria-label="Spruce"><em>Spruce details</em></span></h2>
          <h2 aria-label="Store"><span role="group" aria-label="River"><strong>Details</strong></span><img alt="Spruce"></h2>
          <h2><span role="group" aria-label="River"><strong>Details</strong></span><img alt="Spruce"></h2>
          <h2 aria-label="Account"><strong>River</strong><span role="group" aria-label="Details"><em>Spruce</em></span></h2>
          <h2 aria-label="Store"><span role="group" aria-label="First River"><strong>River</strong></span><span role="group" aria-label="Second Spruce"><em>Spruce</em></span></h2>
          <input autocomplete="one-time-code" value="321321">
          <button>321</button>
          <button aria-label="Code 321">321</button>
          <h2 aria-label="Store"><span role="group" aria-label="First River"><strong>Start River</strong></span><span role="group" aria-label="Second Spruce"><em>Spruce End</em></span></h2>
          <h2 aria-label="Store"><span role="group" aria-label="First River"><strong>RiverSpruce Start River</strong></span><span role="group" aria-label="Second Spruce"><em>Spruce End</em></span></h2>
          <input type="password" value="AlphaBetaGammaDelta">
          <h2 aria-label="Records"><span role="group" aria-label="AlphaBeta"><strong>Alpha</strong><em>Beta</em></span><span role="group" aria-label="GammaDelta"><strong>Gamma</strong><em>Delta</em></span></h2>
          <input type="password" value="RedRedBlueSky">
          <h2 aria-label="Weather"><img alt="Red"><strong><img alt="Red"></strong><span role="group" aria-label="Blue"><strong>Blue</strong></span><img alt="Sky"></h2>
          <input type="password" value="OfficeMaple">
          <input aria-label="Office" value="Maple">
          <button aria-label="Alpha">BetaGamma</button>
          <input type="password" value="RedBlueSunSunSky">
          <h2 aria-label="Weather"><img alt="Red"><span role="group" aria-label="Blue">Blue</span><img alt="Sun"><img alt="Sun"><img alt="Sky"></h2>
          <h2 aria-label="Account"><span role="group" aria-label="Alpha">Alpha</span><span role="group" aria-label="BetaGamma">BetaGamma</span></h2>
          <h2 aria-label="Records"><span role="group" aria-label="Alpha">Beta</span><img alt="Gamma"></h2>
          <h2><img alt="Alpha"><img alt="BetaGamma"></h2>
          <h2 aria-label="Account"><a href="/help">Help</a><img alt="Alpha"><img alt="BetaGamma"></h2>
          <h2 aria-label="Alpha BetaGamma"><img alt="Alpha"><a href="/help">Help</a><img alt="BetaGamma"></h2>
          <input autocomplete="one-time-code" value="987654">
          <p>987</p><p>654</p>
          <button><strong>Alpha</strong> <em>Beta</em><strong>Gamma</strong></button>
          <input aria-label="SECRET-CODE" autocomplete="one-time-code" value="SECRET-CODE">
          <input autocomplete="one-time-code" aria-label="765&#8203;4&shy;32" value="765&#8203;4&shy;32">
          <input aria-label="Hint" placeholder="SECRET-PIN">
          <input aria-label="Email" value="visible@example.test">
          <input id="pw" aria-label="Password" type="password" placeholder="Your password">
          <h2 aria-labelledby="pw">Account</h2>
          <table><tr><th>Login</th><td>
            <input aria-label="Code" aria-describedby="hint" autocomplete="one-time-code" value="SECRET-OTP-123">
          </td></tr></table>
          <input aria-label="Card" autocomplete="billing cc-number" value="SECRET-CARD-4242">
        </form>`,
        async ({ page, target }) => {
          await page.evaluate(() => {
            document.title = "Account 123456";
          });
          await page.getByLabel("Password").fill("SECRET-PASSWORD:  O'Brien\u0001xyz");
          const targets = (await fetch(`${target.cdpUrl}/json/list`).then((res) =>
            res.json(),
          )) as Array<{ id?: string; webSocketDebuggerUrl?: string }>;
          const wsUrl = targets.find(
            (entry) => entry.id === target.targetId,
          )!.webSocketDebuggerUrl!;
          const capture = async () => ({
            aiFull: await snapshotRoleViaPlaywright({
              ...target,
              cdpPolicy: {},
              refsMode: "aria",
              urls: true,
            }),
            aiInteractive: await snapshotRoleViaPlaywright({
              ...target,
              cdpPolicy: {},
              refsMode: "aria",
              options: { interactive: true },
            }),
            playwrightRole: await snapshotRoleViaPlaywright({
              ...target,
              cdpPolicy: {},
              urls: true,
            }),
            cdpRole: await snapshotRoleViaCdp({ wsUrl }),
            playwrightAria: await snapshotAriaViaPlaywright({ ...target, cdpPolicy: {} }),
            cdpAria: await snapshotAria({ wsUrl }),
          });
          await page.getByLabel("PIN", { exact: true }).evaluate((element) => {
            Object.defineProperty(element, "value", { get: () => "decoy" });
          });
          const masked = await capture();
          expect(masked.aiFull.snapshot).not.toMatch(/"(?:123|456|4567)"/);
          for (const result of [masked.aiFull, masked.cdpRole]) {
            expect(result.snapshot).toContain('link "Help"');
            expect(result.snapshot).not.toMatch(/Alpha|BetaGamma/);
          }
          for (const part of ["987", "654"]) {
            expect(masked.aiFull.snapshot).toContain(`: "${part}"`);
            expect(masked.cdpRole.snapshot).toContain(`StaticText "${part}"`);
          }
          for (const result of [masked.aiFull, masked.cdpRole]) {
            expect(result.snapshot).toContain('button "321"');
            expect(result.snapshot).toContain('button "Code 321"');
            expect(result.snapshot).toContain('group "Details"');
            expect(JSON.stringify(result)).not.toMatch(/Riv|Spr|uce details/);
          }
          expect(masked.aiFull.snapshot).toContain("Step 2");
          expect(masked.aiFull.snapshot).toContain("Maple");
          expect(masked.aiFull.snapshot).toContain("Ordinary");
          expect(masked.aiFull.snapshot).toContain("Order 91234567");
          for (const text of ["Unrelated heading", "Region content"]) {
            expect(masked.cdpRole.snapshot).toContain(text);
          }
          expect(masked.cdpRole.snapshot).toContain('StaticText "Words"');
          expect(masked.aiFull.snapshot).toContain("/placeholder: [redacted]");
          expect(masked.aiFull.snapshot).toContain("/placeholder: Your password");
          for (const result of [masked.aiFull, masked.playwrightRole]) {
            expect(result.snapshot).toContain("1. [redacted] -> https://example.test/");
            expect(result.snapshot).toContain("[redacted] -> https://example.test/one");
            expect(result.snapshot).toContain("[redacted] -> https://example.test/two");
            expect(result.snapshot).toContain("Proceed -> https://example.test/clean");
            expect(result.snapshot).toContain("Account settings -> https://example.test/d");
            expect(result.snapshot).not.toMatch(/Frost|Cedar|Snow|Birch|Gold|Pine|Oak|Cloud/);
          }
          await page.locator("#pw").evaluate((input) => input.setAttribute("type", "text"));
          await page
            .getByLabel("PIN", { exact: true })
            .evaluate((input) => input.setAttribute("type", "tel"));
          const revealed = await capture();
          for (const [state, snapshots] of Object.entries({ masked, revealed })) {
            for (const [format, snapshot] of Object.entries(snapshots)) {
              const output = JSON.stringify(snapshot);
              expect(output, `${state} ${format}`).not.toMatch(
                /SECRET-|Alpha|Beta|Gamma|Delta|ShortKey|LongTail|123 456|Red|Blue|Sun|Sky|River|Spruce/,
              );
              expect(output.replace(/[\u200b\u00ad]/g, ""), format).not.toContain("765432");
              expect(output, format).toContain("visible@example.test");
            }
          }
          await page.evaluate(() => {
            document.body.insertAdjacentHTML(
              "beforeend",
              `<div onclick="void 0">${"a".repeat(92)}SECRET-OTP-123</div><div onclick="void 0">Copy email</div>`,
            );
          });
          const clickable = await snapshotRoleViaCdp({ wsUrl, options: { interactive: true } });
          expect(JSON.stringify(clickable)).not.toContain("SECRET-");
          expect(Object.values(clickable.refs).map((ref) => ref.name)).toContain("Copy email");
        },
      );
    }, 30_000);

    it("remembers unnamed empty passwords before fill and reveal", async () => {
      await withSnapshotPage("<main></main>", async ({ page, target }) => {
        for (const refsMode of ["role", "aria"] as const) {
          await page.setContent(
            '<input type=password><input type=email value="visible@example.test"><button>Copy</button>',
          );
          const capture = () => snapshotRoleViaPlaywright({ ...target, cdpPolicy: {}, refsMode });
          const password = page.locator("input[type=password]");
          await password.evaluate((input) => {
            input.setAttribute("style", "pointer-events:none");
            Object.defineProperty(input, "setAttribute", { value: null });
          });
          if (refsMode === "aria") {
            await blockPasswordMarkerSetter(page, "throw");
            await page.locator("body").evaluate((body) => body.setAttribute("aria-hidden", "true"));
          }
          const initial = await capture();
          expect(initial.snapshot).not.toContain("[redacted]");
          if (refsMode === "aria") {
            expect(initial.snapshot).toMatch(/- textbox$/m);
            await page.locator("body").evaluate((body) => body.removeAttribute("aria-hidden"));
          }
          await password.evaluate((input) => input.removeAttribute("style"));
          await password.fill("SECRET-PIN");
          await password.evaluate((input) => {
            Element.prototype.setAttribute.call(input, "type", "text");
            Element.prototype.setAttribute.call(input, "role", "button");
          });
          await page
            .locator("button")
            .evaluate((button) => button.setAttribute("aria-label", "Copy SECRET-PIN"));
          const revealed = await capture();
          expect(JSON.stringify(revealed)).not.toContain("SECRET-PIN");
          expect(revealed.snapshot).toContain("visible@example.test");
          if (refsMode === "aria") {
            const input = page.locator("input[type=text]");
            await input.evaluate((node) => {
              Element.prototype.setAttribute.call(node, "style", "pointer-events:none");
            });
            const withoutRef = await capture();
            await input.evaluate((node) => {
              node.removeAttribute("style");
              Element.prototype.setAttribute.call(node, "aria-label", "SECRET-PIN");
            });
            const mergedName = await capture();
            for (const result of [withoutRef, mergedName]) {
              expect(JSON.stringify(result)).not.toContain("SECRET-PIN");
              expect(result.snapshot).toContain("visible@example.test");
            }
          }
          await page.locator("input[type=text]").evaluate((input) => {
            input.removeAttribute("role");
            input.removeAttribute("aria-label");
            Element.prototype.setAttribute.call(input, "type", "button");
          });
          for (const role of ["button", "link"]) {
            await page.locator("input[type=button]").evaluate((input, nextRole) => {
              Element.prototype.setAttribute.call(input, "role", nextRole);
            }, role);
            for (const result of [
              await capture(),
              await snapshotAriaViaPlaywright({ ...target, cdpPolicy: {} }),
            ]) {
              expect(JSON.stringify(result)).not.toContain("SECRET-PIN");
              expect(JSON.stringify(result)).toContain("visible@example.test");
            }
          }
        }
      });
    }, 30_000);

    it("only inspects live sensitive values and preserves native CDP metadata on lookup failure", async () => {
      await withSnapshotPage("<main></main>", async ({ page }) => {
        const session = await page.context().newCDPSession(page);
        const nativeSend = session.send.bind(session);
        try {
          for (const failure of [
            undefined,
            "DOM.describeNode",
            "DOM.resolveNode",
            "Runtime.callFunctionOn",
            "setAttribute",
          ]) {
            await page.setContent(
              '<input type=email value="visible@example.test"><input type=password value="SECRET-PIN"><button aria-label="Copy SECRET-PIN"></button>',
            );
            if (failure === "setAttribute") {
              await page.evaluate(() => {
                const fail = () => {
                  throw new Error("Marker unavailable");
                };
                Element.prototype.setAttribute = fail;
                Element.prototype.toggleAttribute = fail;
              });
            }
            const replies: unknown[] = [];
            const send: CdpProtocolSend = async (method, params) => {
              if (method === failure) {
                throw new Error("Synthetic lookup failure");
              }
              const reply = await nativeSend(method, params);
              if (method === "Runtime.callFunctionOn") {
                replies.push(reply);
              }
              return reply;
            };
            const result = await snapshotRoleViaCdpSession({ send });
            expect(result.snapshot).toContain("visible@example.test");
            expect(JSON.stringify(result)).not.toContain("SECRET-PIN");
            if (failure) {
              await page.locator("input[type=password]").evaluate((input: HTMLInputElement) => {
                input.type = "text";
              });
              const revealed = await snapshotRoleViaCdpSession({ send });
              expect(revealed.snapshot).toContain("visible@example.test");
              expect(JSON.stringify(revealed)).not.toContain("SECRET-PIN");
              const recovered = await snapshotRoleViaCdpSession({ send: nativeSend });
              expect(JSON.stringify(recovered)).not.toContain("SECRET-PIN");
              expect(recovered.snapshot).toContain("visible@example.test");
            } else {
              expect(JSON.stringify(replies)).toContain("SECRET-PIN");
              expect(JSON.stringify(replies)).not.toContain("visible@example.test");
            }
          }
        } finally {
          await session.detach();
        }
      });
    }, 30_000);

    it("distinguishes ordinary labels from merged values without actionable refs", async () => {
      await withSnapshotPage(
        `<input aria-label="Email" style="pointer-events:none"><button>Email us</button>
         <input aria-label="Contact" value="Email" style="pointer-events:none">
         <input autocomplete="one-time-code" aria-label="654321" value="654321" style="pointer-events:none">
         <button>Copy 654321</button>
         <input autocomplete="one-time-code" value="Email" hidden>
         <input type=password style="width:0;height:0;padding:0;border:0">`,
        async ({ page, target }) => {
          const capture = () =>
            snapshotRoleViaPlaywright({ ...target, cdpPolicy: {}, refsMode: "aria" });
          const initial = await capture();
          expect(initial.snapshot).toContain('- textbox "Email"\n');
          expect(initial.snapshot).toContain('button "Email us"');
          expect(JSON.stringify(initial)).not.toContain("654321");
          await page.locator("input[type=password]").evaluate((input) => {
            if (input instanceof HTMLInputElement) {
              input.removeAttribute("style");
              input.value = "SECRET-PIN";
              input.type = "text";
            }
          });
          const revealed = await capture();
          expect(JSON.stringify(revealed)).not.toContain("SECRET-PIN");
          expect(revealed.snapshot).toContain('button "Email us"');
          await page.setContent(
            '<input type=password style="pointer-events:none" value="SECRET-PIN"><button>Copy SECRET-PIN</button><input type=password hidden><input autocomplete="one-time-code" style="pointer-events:none" value="654321"><button>Copy 654321</button>',
          );
          const restoreVisibility = await page.evaluateHandle(() => {
            const original = Object.getOwnPropertyDescriptors(Element.prototype).checkVisibility;
            Element.prototype.checkVisibility = () => {
              throw new Error("Visibility unavailable");
            };
            return () => {
              Object.defineProperty(Element.prototype, "checkVisibility", original);
            };
          });
          expect(JSON.stringify(await capture())).not.toMatch(/654321|SECRET-PIN/);
          await restoreVisibility.evaluate((restore) => restore());
          await restoreVisibility.dispose();
          await page
            .locator("input")
            .first()
            .evaluate((input) => input.setAttribute("type", "text"));
          expect(JSON.stringify(await capture())).not.toMatch(/654321|SECRET-PIN/);
          expect(
            await page.locator("input[hidden]").getAttribute("data-openclaw-password"),
          ).toBeNull();
        },
      );
    }, 30_000);

    it("only compares passwords from frames rendered in the AI snapshot", async () => {
      await withSnapshotPage(
        `<button>Order 123456</button>
         <iframe style="visibility:hidden" srcdoc="<input type=password value=123456>"></iframe>
         <iframe srcdoc="<input type=password value=SECRET-CHILD>"></iframe>
         <button>Copy SECRET-CHILD</button>`,
        async ({ page, target }) => {
          const hidden = page.frameLocator("iframe").first().locator("input");
          await hidden.waitFor({ state: "attached" });
          const result = await snapshotRoleViaPlaywright({
            ...target,
            cdpPolicy: {},
            refsMode: "aria",
          });
          expect(result.snapshot).toContain("Order 123456");
          expect(JSON.stringify(result)).not.toContain("SECRET-CHILD");
          expect(await hidden.getAttribute("data-openclaw-password")).toBeNull();
        },
      );
    }, 30_000);

    it("masks copies across included frames before rendering role text and refs", async () => {
      await withSnapshotPage(
        `<input type=password value="SECRET-PARENT">
        <button aria-label="Copy SECRET-CHILD"></button>
        <iframe srcdoc="<input type=password value=SECRET-CHILD><button aria-label='Copy SECRET-PARENT'></button>"></iframe>
        <button>Continue</button>`,
        async ({ page }) => {
          await page.frameLocator("iframe").locator("input").waitFor();
          const session = await page.context().newCDPSession(page);
          try {
            const result = await snapshotRoleViaCdpSession({ send: session.send.bind(session) });
            expect(JSON.stringify(result)).not.toContain("SECRET-");
            expect(
              Object.values(result.refs)
                .filter((ref) => ref.role === "button")
                .map((ref) => ref.name),
            ).toEqual(["[redacted]", "Continue", "[redacted]"]);
            expect(result.snapshot.match(/button "\[redacted\]"/g)).toHaveLength(2);
          } finally {
            await session.detach();
          }
        },
      );
    }, 30_000);

    it("masks copied names when Chromium cannot inspect a masked password", async () => {
      await withSnapshotPage(
        '<input type=password value="SECRET-PIN"><input aria-label="Contact" placeholder="Address" value="visible@example.test"><button aria-label="Copy SECRET-PIN" onclick="document.title=1"></button>',
        async ({ page, target }) => {
          await page.locator("input[type=password]").evaluate((element) => {
            Object.defineProperty(element, "getAttribute", { value: null });
            Object.defineProperty(HTMLInputElement.prototype, "value", {
              get() {
                throw new Error("Value unavailable");
              },
            });
            Object.preventExtensions(element);
          });
          const opts = { ...target, cdpPolicy: {} };
          const guarded = await snapshotRoleViaPlaywright({ ...opts, refsMode: "aria" });
          expect(JSON.stringify(guarded)).not.toContain("SECRET-PIN");
          expect(guarded.snapshot).toContain("[redacted]");
          expect(guarded.snapshot).toContain("text: visible@example.test");
          const aria = await snapshotAriaViaPlaywright(opts);
          const role = await snapshotRoleViaPlaywright(opts);
          expect(JSON.stringify([aria, role])).not.toContain("SECRET-PIN");
          expect(role.snapshot).toContain('button "[redacted]"');
          expect(aria.nodes.find((node) => node.role === "button")?.name).toBe("[redacted]");
          const ref = Object.keys(role.refs).find((key) => role.refs[key]?.role === "button");
          await clickViaPlaywright({ ...opts, ref: ref!, timeoutMs: 2500 });
          expect(await page.title()).toBe("1");
          await page.locator("input[type=password]").evaluate((element) => {
            element.setAttribute("type", "text");
          });
          const revealed = await snapshotRoleViaPlaywright(opts);
          const revealedAria = await snapshotAriaViaPlaywright(opts);
          expect(JSON.stringify([revealed, revealedAria])).not.toContain("SECRET-PIN");
          expect(revealed.snapshot).toContain('button "[redacted]"');

          await page.setContent(
            '<input autocomplete="one-time-code" aria-label="654321" value="654321">',
          );
          const ai = await snapshotRoleViaPlaywright({ ...opts, refsMode: "aria" });
          expect(JSON.stringify(ai)).not.toContain("654321");
          expect(ai.snapshot).toContain('textbox "[redacted]"');
        },
      );
    }, 30_000);

    it("rejects selector traversal and proxy-denied frames before marking inputs", async () => {
      await withSnapshotPage("<main></main>", async ({ page, target }) => {
        await page.route("http://8.8.8.8/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: '<input type=password value="SECRET-PIN">',
          }),
        );
        await page.setContent('<iframe id="main" src="http://8.8.8.8/test"></iframe>');
        const opts = {
          ...target,
          cdpPolicy: {},
          ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
        };
        const input = page.frameLocator("iframe#main").locator("input");
        await input.waitFor();
        await expect(
          snapshotRoleViaPlaywright({
            ...opts,
            selector: "iframe#main >> internal:control=enter-frame >> body",
          }),
        ).rejects.toThrow("crossed a frame boundary");
        await expect(
          snapshotRoleViaPlaywright({
            ...opts,
            frameSelector: "iframe#main",
            browserProxyMode: "explicit-browser-proxy",
          }),
        ).rejects.toThrow("proxy-routed");
        expect(await input.getAttribute("data-openclaw-password")).toBeNull();
      });
    }, 30_000);

    it("refuses page-wide snapshots when a frame under an allowed tab is policy-denied", async () => {
      const served = (body: string) =>
        http.createServer((_request, response) => {
          response.setHeader("content-type", "text/html");
          response.end(body);
        });
      const listen = async (server: http.Server) => {
        await new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", () => resolve());
        });
        return (server.address() as { port: number }).port;
      };
      const internal = served(
        '<h1>INTERNAL-SECRET</h1><input type=password value=SECRET-PIN><input value="visible@example.test"><button>Copy SECRET-PIN</button>',
      );
      const internalPort = await listen(internal);
      const embedder = served(
        `<p>host</p><iframe id="main" src="http://127.0.0.1:${internalPort}/"></iframe><iframe src="http://b.example.localhost:${internalPort}/"></iframe>`,
      );
      const embedderPort = await listen(embedder);
      try {
        await withSnapshotPage("<p>blank</p>", async ({ page, target }) => {
          await page.goto(`http://a.example.localhost:${embedderPort}/`);
          await expect.poll(() => page.frames().length).toBe(3);
          const strict = { dangerouslyAllowPrivateNetwork: false };
          const ssrfPolicy = { ...strict, allowedHostnames: ["a.example.localhost"] };
          const wsUrl = (
            (await (await fetch(`${target.cdpUrl}/json/list`)).json()) as {
              id: string;
              webSocketDebuggerUrl?: string;
            }[]
          ).find((entry) => entry.id === target.targetId)!.webSocketDebuggerUrl!;
          const assertFramesAllowed = (urls: string[]) =>
            assertBrowserFramesAllowed({ urls, ssrfPolicy });
          await expectPolicyDenied(
            snapshotRoleViaPlaywright({ ...target, cdpPolicy: {}, ssrfPolicy, refsMode: "aria" }),
          );
          await expectPolicyDenied(snapshotRoleViaCdp({ wsUrl, assertFramesAllowed }));
          const selected = { ...target, cdpPolicy: {}, frameSelector: "iframe#main" };
          const input = page.frameLocator("iframe#main").locator("input[type=password]");
          await expectPolicyDenied(snapshotRoleViaPlaywright({ ...selected, ssrfPolicy }));
          expect(await input.getAttribute("data-openclaw-password")).toBeNull();
          const scoped = await snapshotRoleViaPlaywright({
            ...selected,
            ssrfPolicy: { ...strict, allowedHostnames: ["a.example.localhost", "127.0.0.1"] },
          });
          expect(JSON.stringify(scoped)).not.toContain("SECRET-PIN");
          expect(scoped.snapshot).toContain("visible@example.test");
          expect(await input.getAttribute("data-openclaw-password")).toBe("");
          const unguarded = await snapshotRoleViaPlaywright({
            ...target,
            cdpPolicy: {},
            refsMode: "aria",
          });
          expect(unguarded.snapshot).toContain("INTERNAL-SECRET");
          expect((await snapshotRoleViaCdp({ wsUrl })).snapshot).toContain("INTERNAL-SECRET");
          const allowAll = {
            ...strict,
            allowedHostnames: ["a.example.localhost", "127.0.0.1", "b.example.localhost"],
          };
          const allowed = await snapshotRoleViaPlaywright({
            ...target,
            cdpPolicy: {},
            ssrfPolicy: allowAll,
            refsMode: "aria",
          });
          expect(allowed.snapshot).toContain("INTERNAL-SECRET");
        });
      } finally {
        internal.close();
        embedder.close();
      }
    }, 60_000);
  },
);
