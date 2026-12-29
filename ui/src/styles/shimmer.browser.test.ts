import { expect, it } from "vitest";
import { withBrowserPage } from "../test-helpers/browser-page.ts";
import { readStyles, styleDocument, styleFixture, traceCss } from "./style-fixture.test-support.ts";

const fixture = styleFixture("shimmer-", { ignoreCloseErrors: true });

const skeletons = ["skeleton-line", "usage-skeleton-block", "memory-import__skeleton"] as const;
const skeletonFixture = styleDocument(
  readStyles(
    "styles/base",
    "styles/chat/layout",
    "styles/chat/composer",
    "styles/memory-import",
    "styles/usage",
  ),
  skeletons.map((name) => `<div class="skeleton ${name}"></div>`).join(""),
);

fixture.describe("Control UI shimmer", () => {
  it.each(["normal", "reduced", "forced-colors"] as const)(
    "keeps panel skeleton styles inside a shadow parent in %s mode",
    async (mode) => {
      await withBrowserPage(
        fixture.page({
          reducedMotion: mode === "reduced" ? "reduce" : "no-preference",
          forcedColors: mode === "forced-colors" ? "active" : "none",
        }),
        async (page) => {
          await page.setContent(
            styleDocument(
              readStyles("styles/base"),
              `<div id="reference" class="skeleton"></div><openclaw-panel-loading-skeleton><style>${readStyles("styles/panel-loading-skeleton")}</style><div class="skeleton line"></div></openclaw-panel-loading-skeleton>`,
            ),
          );
          const result = await page.evaluate(() => {
            const host = document.querySelector("openclaw-panel-loading-skeleton")!;
            const child = host.querySelector(".skeleton")!;
            const probe = document.createElement("span");
            probe.style.backgroundColor = "var(--skeleton-base-raised)";
            host.append(probe);
            const raisedBackground = getComputedStyle(probe).backgroundColor;
            probe.remove();
            const hostStyle = getComputedStyle(host);
            const read = () => {
              const style = getComputedStyle(child);
              const highlight = getComputedStyle(child, "::after");
              const animations = child.getAnimations({ subtree: true });
              const sweep = animations.find(
                (animation) =>
                  animation instanceof CSSAnimation && animation.animationName === "shimmer",
              );
              const effect = sweep?.effect;
              return {
                background: style.backgroundColor,
                overflow: style.overflow,
                radius: style.borderRadius,
                gradient: highlight.backgroundImage,
                animation: highlight.animationName,
                duration: highlight.animationDuration,
                easing: highlight.animationTimingFunction,
                iterations: highlight.animationIterationCount,
                properties:
                  effect instanceof KeyframeEffect
                    ? [...new Set(effect.getKeyframes().flatMap(Object.keys))].filter(
                        (key) => !["composite", "computedOffset", "easing", "offset"].includes(key),
                      )
                    : [],
                running: animations.some((animation) => animation.playState === "running"),
              };
            };
            const before = read();
            const container = document.createElement("div");
            host.before(container);
            container.attachShadow({ mode: "open" }).append(host);
            return {
              before,
              after: read(),
              raisedBackground,
              baseToken: hostStyle.getPropertyValue("--skeleton-base").trim(),
              raisedToken: hostStyle.getPropertyValue("--skeleton-base-raised").trim(),
              radius: hostStyle.getPropertyValue("--radius-md").trim(),
              canonicalGradient: getComputedStyle(document.querySelector("#reference")!, "::after")
                .backgroundImage,
            };
          });
          expect(result.raisedToken).not.toBe("");
          expect(result.radius).not.toBe("");
          expect(result.radius).not.toBe("0px");
          expect(result.baseToken).toBe(result.raisedToken);
          for (const styles of [result.before, result.after]) {
            expect(styles).toMatchObject({ overflow: "hidden", radius: result.radius });
            if (mode !== "forced-colors") {
              expect(styles.background).toBe(result.raisedBackground);
              expect(styles.background).not.toBe("rgba(0, 0, 0, 0)");
            }
            if (mode === "normal") {
              expect(styles).toMatchObject({
                animation: "shimmer",
                duration: "2s",
                easing: "ease-in-out",
                iterations: "infinite",
                properties: ["transform"],
                gradient: result.canonicalGradient,
              });
            } else {
              expect(styles).toMatchObject({ animation: "none", running: false });
            }
          }
          expect(result.after).toEqual(result.before);
        },
      );
    },
  );
  it.each(["standalone", "gallery"])(
    "clips %s attachment shimmer without clipping status text",
    async (context) => {
      await withBrowserPage(
        fixture.page({ viewport: { width: 390, height: 844 } }),
        async (page) => {
          await page.setContent(
            styleDocument(
              readStyles("styles/base", "styles/chat/message-layout"),
              `<div class="${context === "gallery" ? "chat-message-images--gallery" : ""}"><div class="chat-video-preview"><div class="chat-assistant-attachment-card chat-assistant-attachment-card--blocked">
            <span class="chat-assistant-attachment-card__status-meta skeleton skeleton-line"></span>
            <span class="chat-assistant-attachment-card__status-meta">
              <span class="chat-assistant-attachment-card__status-reason">File unavailable. Retry to load this attachment.</span>
            </span>
          </div></div></div>`,
            ),
          );
          const status = page.locator(".chat-assistant-attachment-card__status-meta");
          expect(
            await status.first().evaluate((element) => getComputedStyle(element).overflow),
          ).toBe("hidden");
          expect(
            await status.last().evaluate((element) => getComputedStyle(element).overflow),
          ).toBe("visible");
        },
      );
    },
  );
  it.each(["no-preference", "reduce"] as const)(
    "keeps skeleton shimmer compositor-safe with motion=%s",
    async (reducedMotion) => {
      await withBrowserPage(fixture.page({ reducedMotion }), async (page) => {
        await page.setContent(skeletonFixture);
        for (const name of skeletons) {
          const styles = await page.locator("." + name).evaluate((element) => {
            const host = getComputedStyle(element);
            const highlight = getComputedStyle(element, "::after");
            const animations = element.getAnimations({ subtree: true });
            const effect = animations[0]?.effect;
            const keyframes = effect instanceof KeyframeEffect ? effect.getKeyframes() : [];
            return {
              host: [host.animationName, host.backgroundImage, host.overflow],
              highlight: [highlight.animationName, highlight.animationIterationCount],
              highlightBackground: highlight.backgroundImage,
              highlightDuration: highlight.animationDuration,
              highlightWillChange: highlight.willChange,
              animatedProperties: [...new Set(keyframes.flatMap(Object.keys))].filter(
                (key) => !["composite", "computedOffset", "easing", "offset"].includes(key),
              ),
              running: animations.some((item) => item.playState === "running"),
              settledX: Number.parseFloat(highlight.transform.split(",")[4] ?? "NaN"),
              width: element.clientWidth,
            };
          });
          if (reducedMotion === "reduce") {
            expect(styles).toMatchObject({ highlight: ["none", "1"], running: false });
            expect(Number.parseFloat(styles.highlightDuration)).toBeLessThanOrEqual(0.00001);
            expect(Math.abs(styles.settledX + styles.width)).toBeLessThanOrEqual(1);
          } else {
            expect(styles).toMatchObject({
              host: ["none", "none", "hidden"],
              highlight: ["shimmer", "infinite"],
              highlightDuration: "2s",
              highlightWillChange: "transform",
              animatedProperties: ["transform"],
            });
            expect(styles.highlightBackground).toContain("linear-gradient");
          }
        }
      });
    },
  );
  const light = (text: string) =>
    `<span class="shimmer-light" inert><span><span data-text="${text}"></span></span></span>`;
  it("shimmers only running tool narration without moving its layout", async () => {
    const row = (modifier: string, part: string) =>
      `<div><button class="chat-inline-disclosure chat-tool-msg-summary chat-tool-row ${modifier}"><span class="chat-tool-disclosure__content"><span class="${part} ${modifier ? "text-shimmer" : ""}">Search sessions for release notes${modifier ? light("Search sessions for release notes") : ""}</span></span></button></div>`;
    const headline = (modifier: string) =>
      `<div><button class="chat-inline-disclosure chat-activity-group__summary"><span class="chat-tool-disclosure__content"><span class="chat-activity-group__label chat-activity-group__label--live ${modifier} ${modifier ? "text-shimmer" : ""}">Search sessions for release notes${modifier ? light("Search sessions for release notes") : ""}</span></span></button></div>`;
    const parts = [
      "chat-tool-row__title",
      "chat-tool-msg-summary__label",
      "chat-tool-msg-summary__names",
    ];
    await withBrowserPage(fixture.page({ reducedMotion: "no-preference" }), async (page) => {
      await page.setContent(
        styleDocument(
          readStyles("styles/base", "styles/chat/tool-cards"),
          [
            ...parts.flatMap((part) => [row("chat-tool-row--running", part), row("", part)]),
            headline("chat-activity-group__label--running"),
            headline(""),
          ].join(""),
        ),
      );
      const read = () =>
        page
          .locator(".chat-tool-disclosure__content > span")
          .evaluateAll((elements) =>
            elements.map((element) => [
              element
                .getAnimations({ subtree: true })
                .filter((mark) => (mark as CSSAnimation).animationName === "text-shimmer")
                .length === 2,
              [...element.querySelectorAll(".shimmer-light")].some(
                (sweep) => getComputedStyle(sweep).display !== "none",
              ),
              element.getBoundingClientRect().width,
              element.getBoundingClientRect().height,
            ]),
          );
      const active = await read();
      expect(active.map(([shimmer]) => shimmer)).toEqual([
        true,
        false,
        true,
        false,
        true,
        false,
        true,
        false,
      ]);
      expect(active.map(([, lit]) => lit)).toEqual(active.map(([shimmer]) => shimmer));
      const dimensions = active.map((state) => state.slice(2));
      expect(dimensions.filter((_, index) => index % 2 === 0)).toEqual(
        dimensions.filter((_, index) => index % 2 === 1),
      );
      for (const media of [
        { reducedMotion: "reduce" },
        { reducedMotion: "no-preference", forcedColors: "active" },
      ] as const) {
        await page.emulateMedia(media);
        const quiet = await read();
        expect(quiet.some(([shimmer, lit]) => shimmer || lit)).toBe(false);
      }
    });
  });
  it("aligns intrinsic typing stacks and shimmers only active text, including names", async () => {
    await withBrowserPage(fixture.page({ reducedMotion: "no-preference" }), async (page) => {
      for (const count of [1, 2, 5]) {
        await page.setContent(
          `<style>${readStyles("styles/base", "styles/chat/grouped")}</style><div style="padding:16px;width:360px"><span id="preview">A</span><span class="agent-chat__typing-state agent-chat__typing-text text-shimmer" data-typing>is typing…${light("is typing…")}</span><span id="draft" class="agent-chat__typing-state agent-chat__typing-text">Draft</span><div class="agent-chat__typing-overflow"><span class="agent-chat__typing-identities">${'<span class="agent-chat__typing-person">C</span>'.repeat(count)}</span><span class="agent-chat__typing-summary"><span class="agent-chat__typing-text text-shimmer" data-typing><bdi class="agent-chat__typing-name">Camila</bdi> is typing…${light("Camila is typing…")}</span></span></div><span class="agent-chat__typing-text text-shimmer" data-typing>Several people are typing…${light("Several people are typing…")}</span></div>`,
        );
        const result = await page.evaluate(() => {
          const element = (selector: string) => {
            const found = document.querySelector(selector);
            if (!found) {
              throw new Error(`Missing typing fixture: ${selector}`);
            }
            return found;
          };
          const rect = (selector: string) => element(selector).getBoundingClientRect();
          return {
            offset: rect(".agent-chat__typing-person").x - rect("#preview").x,
            gap:
              rect(".agent-chat__typing-summary").x - rect(".agent-chat__typing-identities").right,
            width: rect(".agent-chat__typing-identities").width,
            animated: [...document.querySelectorAll(".agent-chat__typing-text[data-typing]")].map(
              (e) => getComputedStyle(e.querySelector(".shimmer-light > span")!).animationName,
            ),
            draftAnimation: getComputedStyle(element("#draft")).animationName,
            nameDimmed:
              getComputedStyle(element(".agent-chat__typing-name")).webkitTextFillColor ===
              getComputedStyle(element(".text-shimmer")).webkitTextFillColor,
            avatarAnimations: element(".agent-chat__typing-person").getAnimations({ subtree: true })
              .length,
          };
        });
        expect(result).toMatchObject({
          offset: 0,
          gap: 8,
          width: 20 + (count - 1) * 14,
          animated: ["text-shimmer", "text-shimmer", "text-shimmer"],
          draftAnimation: "none",
          nameDimmed: true,
          avatarAnimations: 0,
        });
      }
      for (const media of [
        { reducedMotion: "reduce" },
        { reducedMotion: "no-preference", forcedColors: "active" },
      ] as const) {
        await page.emulateMedia(media);
        const texts = await page.locator(".agent-chat__typing-text").evaluateAll((elements) =>
          elements.map((e) => ({
            animations: e.getAnimations({ subtree: true }).length,
            light: [...e.querySelectorAll(".shimmer-light")].map(
              (l) => getComputedStyle(l).display,
            ),
          })),
        );
        for (const text of texts) {
          expect(text.animations).toBe(0);
          expect(text.light.every((display) => display === "none")).toBe(true);
        }
      }
    });
  });
  it("never makes a fitting label measure as overflowing", async () => {
    await withBrowserPage(fixture.page({ reducedMotion: "no-preference" }), async (page) => {
      await page.setContent(
        styleDocument(
          readStyles("styles/base"),
          `<div id="text" class="text-shimmer" style="width:160px;overflow:hidden;white-space:nowrap">Working${light("Working")}</div>`,
        ),
      );
      const overflow = await page.evaluate(() => {
        const text = document.querySelector("#text")!;
        const sweeps = text.getAnimations({ subtree: true });
        return [0, 0.25, 0.5, 0.75, 0.99].map((progress) => {
          for (const sweep of sweeps) {
            sweep.pause();
            sweep.currentTime = Number(sweep.effect!.getTiming().duration) * progress;
          }
          return text.scrollWidth - text.clientWidth;
        });
      });
      expect(overflow).toEqual([0, 0, 0, 0, 0]);
    });
  });
  it.each(["ltr", "rtl"])("draws the light exactly over its %s label", async (dir) => {
    await withBrowserPage(fixture.page({ reducedMotion: "no-preference" }), async (page) => {
      const text = "Reviewing every release note and checking each screenshot against main";
      const label = (style: string) =>
        `<div class="text-shimmer" style="overflow:hidden;white-space:nowrap;text-overflow:${style}">${text}${light(text)}</div>`;
      const fitting = `<div><span class="text-shimmer" style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Checking main${light("Checking main")}</span></div>`;
      const pieces = `<span>2</span> <bdi style="display:inline-block;max-width:70px;overflow:hidden;text-overflow:ellipsis">مراجعة كل ملاحظات الإصدار</bdi>`;
      const split = `<div class="text-shimmer" style="display:inline-flex;gap:9px;white-space:nowrap">${pieces}<span class="shimmer-light" inert><span><span>${pieces}</span></span></span></div>`;
      const wrapped = `<div>Now <span class="text-shimmer">${text}${light(text)}</span> 4m</div>`;
      const recap = (spinner: string) =>
        `<div class="activity-feed__session-row">${spinner}<p class="activity-feed__recap-text text-shimmer">${text}${light(text)}</p></div>`;
      await page.setContent(
        styleDocument(
          `${readStyles("styles/base", "styles/activity")}
          #labels { width: 200px; --muted: #888; --text: #888; }
          .shimmer-light > span, .shimmer-light > span > span { animation: none !important; mask: none !important; transform: translateX(calc(var(--shimmer-travel) / 2)); }
          .activity-feed__session-row { position: relative; }
          #labels > .activity-feed__session-row::after { content: ""; position: absolute; inset: 0; inset-inline-start: auto; width: 22px; height: auto; background: #000; }
          .lit .text-shimmer.text-shimmer { -webkit-text-fill-color: transparent; }
          .plain .shimmer-light { display: none; }`,
          `<div id="labels" dir="${dir}" class="activity-feed plain">${label("clip")}${label("ellipsis")}${fitting}${split}${wrapped}${recap("")}${recap('<i class="session-row__spinner"></i>')}</div>`,
        ),
      );
      const labels = page.locator("#labels");
      const plain = await labels.screenshot();
      await labels.evaluate((element) => element.classList.replace("plain", "lit"));
      expect((await labels.screenshot()).equals(plain)).toBe(true);
    });
  });
  it("runs both sweeps on compositor properties and stops them in forced colors", async () => {
    await withBrowserPage(fixture.page({ reducedMotion: "no-preference" }), async (page) => {
      await page.setContent(
        styleDocument(
          readStyles("styles/base"),
          `<span id="text" class="text-shimmer">Working${light("Working")}</span><div id="block" class="skeleton" style="width:120px;height:12px"></div>`,
        ),
      );
      const read = () =>
        page.evaluate(() => {
          const properties = (element: Element) => [
            ...new Set(
              element.getAnimations({ subtree: true }).flatMap((animation) =>
                (animation.effect as KeyframeEffect)
                  .getKeyframes()
                  .flatMap(Object.keys)
                  .filter(
                    (key) => !["composite", "computedOffset", "easing", "offset"].includes(key),
                  ),
              ),
            ),
          ];
          const text = document.querySelector("#text")!;
          const block = document.querySelector("#block")!;
          const style = getComputedStyle(text.querySelector(".shimmer-light > span")!);
          const highlight = getComputedStyle(block, "::after");
          return {
            text: style.animationName,
            block: highlight.animationName,
            textProperties: properties(text),
            blockProperties: properties(block),
            parkedX: Number.parseFloat(highlight.transform.split(",")[4] ?? "NaN"),
          };
        });
      expect(await read()).toMatchObject({
        text: "text-shimmer",
        block: "shimmer",
        textProperties: ["transform"],
        blockProperties: ["transform"],
      });
      const stop = await traceCss(page);
      await page.waitForTimeout(500);
      expect((await stop()).length, "style recalculations while only sweeps run").toBeLessThan(5);
      await page.emulateMedia({ forcedColors: "active" });
      const forced = await read();
      expect(forced.text).toBe("none");
      expect(forced.block).toBe("none");
      expect(forced.parkedX).toBe(-120);
    });
  });
});
