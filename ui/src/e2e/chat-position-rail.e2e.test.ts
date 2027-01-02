import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import { SIDEBAR_GEOMETRY_COMMIT_EVENT } from "../pages/chat/sidebar-layout.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  createControlUiMockSameOriginGatewayScript,
} from "../test-helpers/control-ui-e2e.ts";
import {
  createChatFlowE2eSuite,
  installMockGateway,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

const scrollTop = (locator: Locator) => locator.evaluate((element) => element.scrollTop);
const readStyle = (locator: Locator, property: string) =>
  locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);
const readStyles = (locator: Locator, properties: string[]) =>
  locator.evaluateAll(
    (elements, names) =>
      elements.map((element) => {
        const css = getComputedStyle(element);
        return names.map((name) => css.getPropertyValue(name));
      }),
    properties,
  );
async function press(target: Page["keyboard"] | Locator, ...keys: string[]) {
  for (const key of keys) {
    await target.press(key);
  }
}
const railCount = (rail: Locator) =>
  rail.evaluate((element) =>
    Number((element as HTMLElement).style.getPropertyValue("--chat-position-rail-count")),
  );
const relativeBounds = (locator: Locator, parent: string) =>
  locator.evaluate((element, ancestor) => {
    const rect = element.getBoundingClientRect();
    const container = element.closest(ancestor)!;
    const viewport = container.getBoundingClientRect();
    return {
      top: rect.top - viewport.top,
      bottom: rect.bottom - viewport.top,
      height: viewport.height,
      clientHeight: container.clientHeight,
    };
  }, parent);
const fits = async (locator: Locator, parent: string, clientHeight = false) => {
  const bounds = await relativeBounds(locator, parent);
  return bounds.top >= 0 && bounds.bottom <= (clientHeight ? bounds.clientHeight : bounds.height);
};
const setScrollTop = (locator: Locator, offset: number) =>
  locator.evaluate((element, top) => {
    element.scrollTop = top;
  }, offset);
const setStyle = (locator: Locator, name: string, value = "") =>
  locator.evaluate((element, style) => element.style.setProperty(style.name, style.value), {
    name,
    value,
  });
async function prepareRailPage(page: Page, colorScheme: "dark" | "light") {
  await page.addInitScript(createControlUiMockSameOriginGatewayScript());
  await page.addInitScript(
    ({ key, mode }) => {
      const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
      settings.theme = settings.themeMode = mode;
      localStorage.setItem(key, JSON.stringify(settings));
    },
    { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), mode: colorScheme },
  );
  await page.goto(`${suite.server.baseUrl}chat`);
}

async function trackReader(page: Page) {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const messages = Array.from({ length: 240 }, (_, index) => ({
    __openclaw: { id: `position-rail-${index}`, seq: index + 1 },
    content:
      index === 0
        ? [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=",
              },
            },
          ]
        : [
            {
              type: "text",
              text:
                index === 1
                  ? "![Preview](data:image/gif;base64,R0lGODlhAAQABIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7)"
                  : `Transcript **checkpoint ${index}** with \`code\` and *emphasis*.`,
            },
          ],
    role: index % 2 === 0 ? "user" : "assistant",
    timestamp: Date.UTC(2026, 8, 4, 12, index),
  }));
  const gateway = await installMockGateway(page, { historyMessages: messages });
  await prepareRailPage(page, "dark");
  const checkThemes = async (run: () => Promise<void>) => {
    for (const mode of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: mode });
      await evaluateControlUiContext(page, (context, value) => context.theme.setMode(value), mode);
      await expect.poll(() => page.locator("html").getAttribute("data-theme-mode")).toBe(mode);
      await run();
    }
  };
  const transcript = page.locator(".chat-thread");
  await transcript
    .locator(".chat-virtual-row")
    .getByText("Transcript checkpoint 239 with code and emphasis.", { exact: true })
    .waitFor();

  const rail = page.locator(".chat-position-rail");
  const markers = rail.locator(".chat-position-rail__marker");
  const markerForIndex = (index: number) =>
    rail.locator(`[data-position-marker-id="position-rail-${index}"]`);
  const logicalCount = () => railCount(rail);
  const showMarker = async (index: number) => {
    await setScrollTop(rail.locator(".chat-position-rail__marks"), index * 10);
    await markerForIndex(index).waitFor();
  };
  const preview = rail.locator(".chat-position-rail__preview-copy");
  await markers.first().waitFor();
  await expect.poll(logicalCount).toBe(240);
  expect(await markers.count()).toBeLessThan(100);
  const track = rail.locator(".chat-position-rail__track");
  await checkThemes(async () => {
    const trackBounds = (await track.boundingBox())!;
    const transcriptBounds = (await transcript.boundingBox())!;
    const contentBounds = (await transcript.locator(".chat-thread-inner").boundingBox())!;
    const conversationBounds = (await page.locator(".chat-main__conversation").boundingBox())!;
    expect(trackBounds.x).toBeGreaterThanOrEqual(transcriptBounds.x);
    expect(trackBounds.x + trackBounds.width).toBeLessThan(contentBounds.x);
    expect(trackBounds.height).toBeCloseTo(900 * 0.45, 2);
    const centerY = ({ y, height }: { y: number; height: number }) => y + height / 2;
    expect(Math.abs(centerY(trackBounds) - centerY(conversationBounds))).toBeLessThan(2);
    expect(await markerForIndex(239).getAttribute("aria-label")).toContain("240 of 240");
    expect(await preview.count()).toBe(0);
    expect(await rail.locator('[role="status"]').count()).toBe(0);
  });

  const focusedMarkerId = () =>
    page.evaluate(() => document.activeElement?.getAttribute("data-position-marker-id"));
  const currentMarkerId = () =>
    rail.locator('[aria-current="true"]').getAttribute("data-position-marker-id");
  const tabIntoCurrentPosition = async () => {
    const entry = await rail.evaluateHandle((element) => {
      const ids = (selector: string) =>
        [...element.querySelectorAll(selector)].map((marker) =>
          marker.getAttribute("data-position-marker-id"),
        );
      let currentIds: Array<string | null> = [],
        tabStopIds: Array<string | null> = [];
      const captureEntry = (event: KeyboardEvent) => {
        if (event.key !== "Tab" || event.shiftKey) {
          return;
        }
        currentIds = ids('[aria-current="true"]');
        tabStopIds = ids('[tabindex="0"]');
      };
      element.ownerDocument.addEventListener("keydown", captureEntry, true);
      return {
        read: () => ({ currentIds, tabStopIds }),
        dispose: () => element.ownerDocument.removeEventListener("keydown", captureEntry, true),
      };
    });
    try {
      await page.keyboard.press("Tab");
      const { currentIds, tabStopIds } = await entry.evaluate((probe) => probe.read());
      expect(currentIds).toHaveLength(1);
      expect(currentIds[0]).not.toBeNull();
      expect(tabStopIds).toEqual(currentIds);
      await expect.poll(focusedMarkerId).toBe(currentIds[0]);
    } finally {
      await entry.evaluate((probe) => probe.dispose());
      await entry.dispose();
    }
  };
  await expect.poll(() => rail.locator('[aria-current="true"]').count()).toBe(1);
  await transcript.focus();
  await tabIntoCurrentPosition();
  await press(page.keyboard, "Home", "ArrowDown");
  await expect.poll(focusedMarkerId).toBe("position-rail-1");
  await expect.poll(() => preview.count()).toBe(1);
  await page.keyboard.press("ArrowUp");
  await expect.poll(focusedMarkerId).toBe("position-rail-0");
  await expect.poll(() => rail.locator('[tabindex="0"]').count()).toBe(1);
  await page.keyboard.press("Tab");
  expect(await focusedMarkerId()).toBeNull();
  await transcript.focus();
  await tabIntoCurrentPosition();
  await page.keyboard.press("Shift+Tab");
  await browserExpect(transcript).toBeFocused();
  await press(page.keyboard, "Tab", "Home", "Enter");
  await expect.poll(() => scrollTop(transcript)).toBe(0);
  await page.keyboard.press("Escape");
  await browserExpect(transcript).toBeFocused();
  await expect.poll(() => preview.count()).toBe(0);
  await press(page.keyboard, "Tab", "End", " ");
  await expect.poll(currentMarkerId).toBe("position-rail-239");
  await page.keyboard.press("Escape");

  const currentMarkerIndex = async () => Number((await currentMarkerId())!.split("-").at(-1));
  const scroller = rail.locator(".chat-position-rail__marks");
  const fades = () =>
    scroller.evaluate((element) => ({
      top: element.hasAttribute("data-overflow-top"),
      bottom: element.hasAttribute("data-overflow-bottom"),
    }));
  const currentIsVisible = () =>
    fits(scroller.locator('[aria-current="true"]'), ".chat-position-rail__marks");
  const visibilityMatchesViewport = () =>
    transcript.evaluate((element) => {
      const viewport = element.getBoundingClientRect();
      const marks = [...element.querySelectorAll<HTMLElement>(".chat-position-rail__marker")];
      const ids = new Set(marks.map((mark) => mark.dataset.positionMarkerId));
      const expected = [...element.querySelectorAll<HTMLElement>(".chat-bubble[data-entry-id]")]
        .filter((bubble) => {
          const rect = bubble.getBoundingClientRect();
          return (
            ids.has(bubble.dataset.entryId) &&
            rect.height > 0 &&
            rect.bottom > viewport.top &&
            rect.top < viewport.bottom
          );
        })
        .map((bubble) => bubble.dataset.entryId);
      const actual = new Set(
        [...element.querySelectorAll<HTMLElement>(".chat-position-rail__marker[data-visible]")].map(
          (mark) => mark.dataset.positionMarkerId,
        ),
      );
      return (
        expected.length > 1 &&
        expected.length === actual.size &&
        expected.every((id) => actual.has(id))
      );
    });
  await expect.poll(visibilityMatchesViewport).toBe(true);
  await expect.poll(currentMarkerIndex).toBe(239);
  const invisibleTick = rail
    .locator(".chat-position-rail__marker:not([data-visible]) .chat-position-rail__tick")
    .first();
  await checkThemes(async () => {
    expect(await readStyle(invisibleTick, "background-color")).toMatch(/\/ 0\.4\)$/);
  });
  await expect.poll(fades).toEqual({ top: true, bottom: false });
  await expect.poll(currentIsVisible).toBe(true);
  await transcript.evaluate((element) => {
    element.scrollTop = Math.round((element.scrollHeight - element.clientHeight) / 2);
  });
  await expect.poll(currentMarkerIndex).toBeGreaterThan(50);
  await expect.poll(currentMarkerIndex).toBeLessThan(200);
  await expect.poll(fades).toEqual({ top: true, bottom: true });
  await expect.poll(visibilityMatchesViewport).toBe(true);
  await expect.poll(currentIsVisible).toBe(true);

  await waitForChatScrollIdle(page);
  const messageFromCenter = (moveTo?: number) =>
    transcript.evaluate((element, target) => {
      const row = element
        .querySelector('[data-entry-id="position-rail-121"]')!
        .closest(".chat-virtual-row")!;
      const fromCenter = () =>
        row.getBoundingClientRect().top -
        element.getBoundingClientRect().top -
        element.clientHeight / 2;
      if (target !== undefined) {
        element.scrollTop += fromCenter() - target;
      }
      return fromCenter();
    }, moveTo);
  const visibleMarkerIds = () =>
    markers.evaluateAll((items) =>
      items
        .filter((item) => item.hasAttribute("data-visible"))
        .map((item) => item.getAttribute("data-position-marker-id")),
    );
  await messageFromCenter(2);
  await expect.poll(currentMarkerIndex).toBe(120);
  await expect.poll(visibilityMatchesViewport).toBe(true);
  const cohort = await visibleMarkerIds();
  await messageFromCenter(-2);
  await expect.poll(currentMarkerIndex).toBe(121);
  expect(await visibleMarkerIds()).toEqual(cohort);
  await messageFromCenter(2);
  await expect.poll(currentMarkerIndex).toBe(120);
  expect(await visibleMarkerIds()).toEqual(cohort);

  const readingPosition = await messageFromCenter();
  await scroller.hover();
  await page.mouse.wheel(0, -6000);
  await expect.poll(() => scrollTop(scroller)).toBe(0);
  await expect.poll(fades).toEqual({ top: false, bottom: true });
  await markerForIndex(1).hover();
  const previewImage = preview.locator("img");
  await checkThemes(async () => {
    await expect
      .poll(() => previewImage.evaluate((image: HTMLImageElement) => image.naturalHeight))
      .toBe(1024);
    expect(
      await preview.evaluate(
        (element) =>
          element.getBoundingClientRect().height /
          Number.parseFloat(getComputedStyle(element).lineHeight),
      ),
    ).toBeLessThanOrEqual(3.01);
  });
  await page.mouse.move(600, 100);

  await markerForIndex(4).hover();
  await expect.poll(() => preview.textContent()).toContain("Transcript checkpoint 4");
  expect(await preview.locator("strong, code, em").allTextContents()).toEqual([
    "checkpoint 4",
    "code",
    "emphasis",
  ]);
  expect(await messageFromCenter()).toBe(readingPosition);
  expect(await scrollTop(scroller)).toBe(0);
  await showMarker(60);
  const edgeBounds = (await markerForIndex(60).boundingBox())!;
  await page.mouse.move(edgeBounds.x + 5, edgeBounds.y + edgeBounds.height / 2);
  await page.mouse.down();
  const pressedBounds = (await markerForIndex(60).boundingBox())!;
  await page.mouse.up();
  expect(pressedBounds.y).toBeCloseTo(edgeBounds.y, 2);
  const edgeTarget = transcript.locator('.chat-bubble[data-entry-id="position-rail-60"]');
  await expect.poll(() => fits(edgeTarget, ".chat-thread")).toBe(true);
  await transcript.hover();
  await page.mouse.wheel(0, -100000);
  await expect.poll(() => scrollTop(transcript)).toBe(0);
  await expect.poll(currentMarkerIndex).toBeLessThan(10);
  await expect.poll(currentIsVisible).toBe(true);

  const composer = page.locator(".agent-chat__composer-combobox textarea");
  await composer.focus();
  await expect.poll(visibilityMatchesViewport).toBe(true);
  await markerForIndex(4).hover();
  await expect.poll(() => preview.textContent()).toContain("Transcript checkpoint 4");
  const ticks = markers.locator(".chat-position-rail__tick");
  const waveWidths = async () =>
    (await readStyles(ticks, ["width"])).slice(0, 9).map(([width]) => Number.parseFloat(width!));
  const expectWave = async () => {
    await expect.poll(waveWidths).toEqual([8, 12, 16, 24, 32, 24, 16, 12, 8]);
  };
  await checkThemes(expectWave);

  const previewBounds = await preview.boundingBox();
  expect(previewBounds).not.toBeNull();
  await page.mouse.move(
    previewBounds!.x + previewBounds!.width / 2,
    previewBounds!.y + previewBounds!.height / 2,
    { steps: 20 },
  );
  expect(await preview.textContent()).toContain("Transcript checkpoint 4");
  await expectWave();
  await page.keyboard.press("Escape");
  await expect.poll(() => preview.count()).toBe(0);
  await browserExpect(composer).toBeFocused();

  await page.mouse.move(600, 100);
  await markerForIndex(4).hover();
  await expect.poll(() => preview.textContent()).toContain("Transcript checkpoint 4");
  await page.mouse.move(600, 100);
  await expect.poll(() => preview.count()).toBe(0);
  await expect.poll(visibilityMatchesViewport).toBe(true);
  await markers.first().hover();
  await expect.poll(async () => (await preview.textContent())?.trim()).toBe("Preview unavailable");
  expect(await preview.boundingBox()).not.toBeNull();
  await page.mouse.move(600, 100);
  await markerForIndex(5).focus();
  await expect.poll(() => preview.textContent()).toContain("Transcript checkpoint 5");
  await markerForIndex(5).press("ArrowDown");
  await expect.poll(focusedMarkerId).toBe("position-rail-6");
  await expect.poll(() => preview.textContent()).toContain("Transcript checkpoint 6");
  await expect
    .poll(() => readStyle(markerForIndex(6).locator(".chat-position-rail__tick"), "width"))
    .toBe("8px");
  await showMarker(120);
  await markerForIndex(120).focus();
  await expect.poll(() => preview.textContent()).toContain("Transcript checkpoint 120");
  expect(await scrollTop(transcript)).toBe(0);
  const focusedBounds = await relativeBounds(markerForIndex(120), ".chat-position-rail__marks");
  expect(focusedBounds.top).toBeGreaterThan(60);
  expect(focusedBounds.bottom).toBeLessThan(focusedBounds.height - 60);
  const flashPaint = (index: number) =>
    transcript
      .locator(`.chat-bubble[data-entry-id="position-rail-${index}"]`)
      .evaluate((element) => {
        const overlay = getComputedStyle(element, "::after");
        return overlay.content !== "none" && Number.parseFloat(overlay.opacity) > 0;
      });
  const clickAndObserveFlash = async (index: number, animated: boolean) => {
    const observation = await transcript.evaluateHandle((element: HTMLElement, position) => {
      const id = `position-rail-${position}`;
      let clicked = false;
      let animationStarted = false;
      let paint: { visible: boolean; animated: boolean; outline: string } | null = null;
      const sample = () => {
        const bubble = clicked && element.querySelector(`.chat-bubble[data-entry-id="${id}"]`);
        if (!bubble) {
          return;
        }
        const overlay = getComputedStyle(bubble, "::after");
        const rect = bubble.getBoundingClientRect();
        const viewport = element.getBoundingClientRect();
        if (
          overlay.content !== "none" &&
          Number.parseFloat(overlay.opacity) > 0 &&
          (overlay.animationName === "none" || animationStarted) &&
          rect.top >= viewport.top &&
          rect.bottom <= viewport.bottom
        ) {
          paint = {
            visible: true,
            animated: overlay.animationName !== "none",
            outline: getComputedStyle(bubble).outlineStyle,
          };
        }
      };
      const onEvent = (event: Event) => {
        const target = event.target;
        if (
          event.type === "click" &&
          target instanceof Element &&
          target.closest("[data-position-marker-id]")?.getAttribute("data-position-marker-id") ===
            id
        ) {
          clicked = true;
        }
        const ownAnimation =
          clicked &&
          event instanceof AnimationEvent &&
          target instanceof Element &&
          target.getAttribute("data-entry-id") === id &&
          event.pseudoElement === "::after";
        if (ownAnimation) {
          animationStarted = true;
        }
        if (ownAnimation || event.type === "scroll") {
          sample();
        }
      };
      const mutations = new MutationObserver(sample);
      mutations.observe(element, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class"],
      });
      const events = ["click", "animationstart", "scroll"];
      events.forEach((type) => element.addEventListener(type, onEvent, true));
      return {
        read: () => paint,
        disconnect: () => {
          mutations.disconnect();
          events.forEach((type) => element.removeEventListener(type, onEvent, true));
        },
      };
    }, index);
    try {
      await markerForIndex(index).click();
      await expect
        .poll(() => observation.evaluate((entry) => entry.read()))
        .toEqual({ visible: true, animated, outline: "none" });
      await expect.poll(() => flashPaint(index)).toBe(false);
    } finally {
      try {
        await observation.evaluate((entry) => entry.disconnect());
      } finally {
        await observation.dispose();
      }
    }
  };
  await checkThemes(async () => {
    for (const index of [120, 121]) {
      await clickAndObserveFlash(index, true);
    }
  });
  await markerForIndex(120).press("Escape");
  await expect.poll(() => preview.count()).toBe(0);
  await markerForIndex(120).press("Home");
  await browserExpect(markerForIndex(0)).toBeFocused();
  await markerForIndex(0).press(" ");
  await expect.poll(() => scrollTop(transcript)).toBe(0);
  await markerForIndex(0).press("End");
  await markerForIndex(239).press("Enter");
  await expect.poll(currentMarkerIndex).toBe(239);

  await checkThemes(async () => {
    await setStyle(transcript, "width", "800px");
    await markers.first().waitFor({ state: "hidden" });
    await setStyle(transcript, "width");
    await markers.first().waitFor({ state: "visible" });

    await page.setViewportSize({ height: 900, width: 900 });
    await markers.first().waitFor({ state: "hidden" });
    await page.setViewportSize({ height: 844, width: 390 });
    await markers.first().waitFor({ state: "hidden" });
    await page.setViewportSize({ height: 900, width: 1440 });
    await markers.first().waitFor({ state: "visible" });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await checkThemes(async () => {
    expect(
      Number.parseFloat(
        await readStyle(
          markers.first().locator(".chat-position-rail__tick"),
          "transition-duration",
        ),
      ),
    ).toBeLessThanOrEqual(0.00001);

    await showMarker(239);
    await clickAndObserveFlash(239, false);
  });

  for (const width of ["95%", "48rem"]) {
    await transcript.evaluate(
      (element, { columnWidth, eventName }) => {
        element.style.setProperty("--chat-thread-max-width", columnWidth);
        element.dispatchEvent(
          new CustomEvent(eventName, {
            bubbles: true,
            detail: { widthChanged: false },
          }),
        );
      },
      { columnWidth: width, eventName: SIDEBAR_GEOMETRY_COMMIT_EVENT },
    );
    await markers.first().waitFor({ state: width === "48rem" ? "visible" : "hidden" });
  }
  await setStyle(transcript, "--chat-thread-max-width");
  await transcript.hover();
  await page.mouse.wheel(0, -100000);
  await expect.poll(() => scrollTop(transcript)).toBe(0);
  await transcript.focus();
  await press(page.keyboard, "Tab", "End");
  const exploredMarker = markerForIndex(239);
  await expect.poll(focusedMarkerId).toBe("position-rail-239");
  const exploredTop = (await exploredMarker.boundingBox())!.y;
  await gateway.setHistoryMessages([
    ...messages,
    {
      role: "assistant",
      content: [{ type: "text", text: "A new checkpoint arrived." }],
      __openclaw: { id: "incoming-checkpoint", seq: 241, runId: "incoming-rail-run" },
    },
  ]);
  await gateway.emitChatFinal({
    runId: "incoming-rail-run",
    text: "A new checkpoint arrived.",
  });
  await expect.poll(logicalCount).toBe(241);
  expect(await focusedMarkerId()).toBe("position-rail-239");
  expect((await exploredMarker.boundingBox())!.y).toBe(exploredTop);
  expect(await preview.isVisible()).toBe(true);
  expect(await preview.textContent()).toContain("checkpoint 239");
  expect(await scrollTop(transcript)).toBe(0);
  expect(pageErrors).toEqual([]);
}

suite.define(() => {
  it("tracks reader position and keyboard jumps with both theme presentations", async () => {
    await suite.withPage(
      {
        colorScheme: "dark",
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { height: 900, width: 1440 },
      },
      ({ page }) => trackReader(page),
    );
  });

  it.each(["keyboard", "pointer", "scroll to latest"])(
    "honors the last destination across history pages: %s",
    async (input) => {
      await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
        const messages = Array.from({ length: 90 }, (_, index) => ({
          __openclaw: { id: `entry-${index}`, seq: index + 1 },
          role: index % 2 ? "assistant" : "user",
          content: `Checkpoint ${index}`,
          timestamp: 1000 + index,
        }));
        const history = (start: number, end: number) => ({
          messages: messages.slice(start, end),
          sessionId: "rail-history",
          totalMessages: messages.length,
          hasMore: start > 0,
          ...(start ? { olderCursor: `before-${start}`, nextOffset: messages.length - start } : {}),
        });
        const gateway = await installMockGateway(page, {
          sessionKey: "agent:main:main",
          sessions: [{ key: "agent:main:main", sessionId: "rail-history" }],
          methodResponses: {
            "chat.startup": history(10, 90),
            "chat.history": {
              cases: [
                { match: { cursor: "before-10" }, response: history(5, 10) },
                { match: { cursor: "before-5" }, response: history(0, 5) },
              ],
            },
          },
        });
        await prepareRailPage(page, "dark");
        const thread = page.locator(".chat-thread");
        const start = thread.getByRole("button", { name: "Jump to start of conversation" });
        const latest = thread.getByText("Checkpoint 89", { exact: true });
        await browserExpect(latest).toBeInViewport();
        if (input === "scroll to latest") {
          await gateway.deferNext("chat.history");
          await start.click();
          await gateway.waitForRequest("chat.history");
          await page.getByRole("button", { name: "Scroll to latest" }).click();
          await browserExpect(latest).toBeInViewport();
          await gateway.resolveDeferred("chat.history");
          await expect.poll(() => railCount(thread.locator(".chat-position-rail"))).toBe(85);
          await waitForChatScrollIdle(page);
          await browserExpect(latest).toBeInViewport();
          return;
        }
        if (input === "keyboard") {
          await gateway.deferNext("chat.history");
          await thread.focus();
          await press(page.keyboard, "Tab", "Home", "Enter");
          await gateway.waitForRequest("chat.history");
          await page.keyboard.press("Tab");
          expect(await thread.locator(".chat-position-rail:focus-within").count()).toBe(0);
          await gateway.resolveDeferred("chat.history");
        } else {
          await start.click();
        }
        await browserExpect(thread.getByText("Checkpoint 0", { exact: true })).toBeInViewport();
        expect(await gateway.getRequests("chat.history")).toMatchObject([
          { params: { cursor: "before-10" } },
          { params: { cursor: "before-5" } },
        ]);
        if (input === "keyboard") {
          await thread.focus();
          await press(page.keyboard, "Tab", "Home");
          await browserExpect(thread.locator('[data-position-marker-id="entry-0"]')).toBeFocused();
          await page.keyboard.press("ArrowUp");
          await browserExpect(start).toBeFocused();
        }
      });
    },
  );

  it("jumps to a message that is still waiting to be sent", async () => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        historyMessages: Array.from({ length: 24 }, (_, index) => ({
          __openclaw: { id: `sent-${index}`, seq: index + 1 },
          role: index % 2 ? "assistant" : "user",
          content: `Sent checkpoint ${index}${"\n\nA line of this message.".repeat(6)}`,
          timestamp: 1000 + index,
        })),
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const transcript = page.locator(".chat-thread");
      await transcript.getByText("Sent checkpoint 23", { exact: true }).waitFor();
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await gateway.deferNext("chat.send");
      await composer.fill("Still on its way");
      await composer.press("Enter");
      await gateway.waitForRequest("chat.send");
      await gateway.setOnline(false);
      await page.locator('.chat-send-status[data-send-state="waiting-reconnect"]').waitFor();
      const pending = transcript.locator(".chat-group.user", { hasText: "Still on its way" });
      await browserExpect(pending).toBeInViewport();

      await transcript.hover();
      await page.mouse.wheel(0, -100_000);
      await transcript.getByText("Sent checkpoint 0", { exact: true }).waitFor();
      await browserExpect(pending).not.toBeInViewport();
      await waitForChatScrollIdle(page);
      await page.locator('.chat-position-rail__marker[aria-label*="25 of 25"]').click();
      await browserExpect(pending).toBeInViewport();
    });
  });
});
