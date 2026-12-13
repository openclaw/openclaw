import { readFile } from "node:fs/promises";
import { asOptionalRecord as record } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import type { ViteDevServer } from "vite";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.ts";
import { setDisplayName } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { startScrollInferenceFixture } from "./chat-collaborator-scroll.real-gateway.test-support.ts";
import { chatThreadDistanceFromBottom, waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { createGatewayProxy, gatewayProxyRoute } from "./gateway-proxy.test-support.ts";

const sessionKey = "agent:main:reading-scan-proof";
const person = { name: "Reader One", email: "reader.one@example.test" };
let instance: OpenClawTestInstance;
let provider: Awaited<ReturnType<typeof startScrollInferenceFixture>>;
let proxy: ViteDevServer | undefined;
let baseUrl = "";

const suite = createControlUiE2eSuite({
  name: "Real Gateway Control UI streaming reading scan",
  startServerBeforeBrowser: true,
  async startServer() {
    provider = await startScrollInferenceFixture();
    const close = async () => {
      await runQaGatewayFixture(
        async () => {},
        () => proxy?.close(),
        () => instance?.cleanup(),
        () => provider.close(),
      );
    };
    try {
      instance = await createOpenClawTestInstance({
        name: "reading-scan-real-gateway",
        env: { VITEST: undefined, OPENCLAW_TEST_MINIMAL_GATEWAY: undefined },
        config: {
          gateway: {
            controlUi: { enabled: true },
            trustedProxies: ["127.0.0.1", "::1"],
            auth: {
              mode: "trusted-proxy",
              trustedProxy: {
                allowLoopback: true,
                allowUsers: [person.email],
                userHeader: "x-forwarded-user",
                requiredHeaders: ["x-forwarded-proto"],
                deviceAutoApprove: {
                  enabled: true,
                  scopes: ["operator.admin", "operator.read", "operator.write"],
                },
              },
            },
          },
          cron: { enabled: false },
          agents: {
            ownership: "explicit",
            defaults: {
              model: "scroll-fixture/echo",
              modelPolicy: { allow: ["scroll-fixture/*"] },
            },
            entries: { main: { identity: { name: "Scroll Fixture" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "scroll-fixture": {
                api: "openai-responses",
                apiKey: "synthetic-fixture-key",
                baseUrl: "http://127.0.0.1:" + provider.port + "/v1",
                models: [{ id: "echo", name: "Scroll fixture" }],
              },
            },
          },
          messages: { queue: { mode: "followup", byChannel: { webchat: "followup" } } },
          plugins: { allow: [] },
        },
      });
      const profile = ensureProfileForEmail(person.email, { env: instance.env });
      setDisplayName(profile.id, person.name, { env: instance.env });
      proxy = await createGatewayProxy(instance.state.workspaceDir, {
        "/": gatewayProxyRoute(instance.port, person.email, "192.0.2.10"),
      });
      await proxy.listen();
      const url = proxy.resolvedUrls?.local[0];
      if (!url) {
        throw new Error("Fixed-user loopback proxy did not expose a URL");
      }
      baseUrl = url;
      const config = JSON.parse(await readFile(instance.configPath, "utf8"));
      delete config.gateway.auth.token;
      config.gateway.controlUi.allowedOrigins = [new URL(url).origin];
      await instance.state.writeConfig(config);
      await instance.startGateway();
      return { baseUrl: url, close };
    } catch (error) {
      return await runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

function observe(page: Page) {
  const received: GatewayFrame[] = [];
  const fetchedAssets = new Map<string, number>();
  page.on("websocket", (socket) => {
    socket.on("framereceived", (frame) => received.push(JSON.parse(frame.payload.toString())));
  });
  page.on("response", (response) => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.startsWith("/assets/") && pathname.endsWith(".js")) {
      fetchedAssets.set(pathname, response.status());
    }
  });
  return {
    fetchedAssets,
    hasDeltaWith: (text: string) =>
      received.some(
        (frame) =>
          frame.type === "event" &&
          frame.event === "chat" &&
          record(frame.payload)?.sessionKey === sessionKey &&
          record(frame.payload)?.state === "delta" &&
          JSON.stringify(frame.payload).includes(text),
      ),
  };
}

suite.define(() => {
  it("keeps manual wheel handoff anchored while skipping streaming end-follow scans", async (context) => {
    await suite.runScenario(context, {
      retainedState: () => instance.stateDir,
      run: async () => {
        await suite.withPage(
          {
            locale: "en-US",
            serviceWorkers: "block" as const,
            viewport: { width: 1440, height: 900 },
          },
          async ({ page }) => {
            const observer = observe(page);
            await page.addInitScript(() =>
              localStorage.setItem(
                "openclaw:control-ui:community-invite:v2",
                JSON.stringify({ dismissedAtMs: 1770000000000 }),
              ),
            );
            const docRes = await page.goto(new URL("settings/profile", baseUrl).href);
            expect(docRes?.status()).toBe(200);
            await waitForControlUiGatewayReady(page);
            await evaluateControlUiContext(
              page,
              async (application, key) => {
                const client = application.gateway.snapshot.client;
                if (!client) {
                  throw new Error("Authenticated client missing");
                }
                return await client.request("sessions.create", {
                  key,
                  agentId: "main",
                  label: "Reading scan proof",
                  visibility: "shared",
                });
              },
              sessionKey,
            );
            await page.goto(controlUiSessionUrl(baseUrl, sessionKey));
            await waitForControlUiGatewayReady(page);

            const indexAsset =
              [...observer.fetchedAssets.keys()].find((asset) =>
                /^\/assets\/index-[^/]+\.js$/.test(asset),
              ) ?? "unknown";
            const chatChunkAsset =
              [...observer.fetchedAssets.keys()].find((asset) =>
                /^\/assets\/control-ui-boot-chat-(?!styles-)[^/]+\.js$/.test(asset),
              ) ?? "unknown";
            expect(observer.fetchedAssets.get(chatChunkAsset)).toBe(200);

            await page.evaluate(() => {
              const target = window as unknown as {
                readingScanStats?: { total: number; counting: boolean };
              };
              const stats = { total: 0, counting: false };
              target.readingScanStats = stats;
              const orig = window.getComputedStyle.bind(window);
              window.getComputedStyle = ((elt: Element, pseudoElt?: string | null) => {
                if (stats.counting) {
                  stats.total += 1;
                }
                return orig(elt, pseudoElt);
              }) as typeof window.getComputedStyle;
            });

            const turn = provider.plan();
            const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
            await composer.fill("Stream a long multi-paragraph markdown reply");
            await page.getByRole("button", { name: /^(Send|Queue) message$/ }).click();
            await expect.poll(provider.requests).toBe(turn.index);

            await page.evaluate(() => {
              const target = window as unknown as {
                readingScanStats?: { total: number; counting: boolean };
              };
              if (target.readingScanStats) {
                target.readingScanStats.total = 0;
                target.readingScanStats.counting = true;
              }
            });

            const filler =
              "Long markdown paragraph content to ensure overflow and reading anchor candidates across the chat thread viewport. ";
            for (let i = 1; i <= 14; i++) {
              const chunk = `Stream section ${i}: ${filler.repeat(2)}\n\n`;
              await turn.append(chunk);
              await expect.poll(() => observer.hasDeltaWith(`Stream section ${i}:`)).toBe(true);
              await page.waitForTimeout(40);
            }

            const streamStats = await page.evaluate(() => {
              const target = window as unknown as {
                readingScanStats?: { total: number; counting: boolean };
              };
              const total = target.readingScanStats?.total ?? -1;
              if (target.readingScanStats) {
                target.readingScanStats.counting = false;
              }
              return { total };
            });

            // Verify we are following the bottom while still streaming before the wheel gesture.
            const stopButton = page.getByRole("button", { name: "Stop", exact: true });
            await stopButton.waitFor({ state: "visible" });
            const distanceFromBottomBeforeWheel = await chatThreadDistanceFromBottom(page);
            expect(distanceFromBottomBeforeWheel).toBeLessThanOrEqual(4);

            // Real mouse wheel scroll up while reply is still streaming.
            await page.locator(".chat-pane-cache__pane--active .chat-thread").hover();
            await page.mouse.wheel(0, -480);
            await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeGreaterThan(8);
            await waitForChatScrollIdle(page);
            const distanceFromBottomAfterWheel = await chatThreadDistanceFromBottom(page);
            const stillStreamingAfterWheel = await stopButton.isVisible();
            expect(stillStreamingAfterWheel).toBe(true);

            const beforeGrowth = await page.evaluate(() => {
              const thread = document.querySelector(".chat-pane-cache__pane--active .chat-thread");
              if (!(thread instanceof HTMLElement)) {
                return null;
              }
              const threadRect = thread.getBoundingClientRect();
              const paragraphs = Array.from(thread.querySelectorAll(".chat-bubble p")).filter(
                (el): el is HTMLElement => el instanceof HTMLElement,
              );
              const visible = paragraphs.find((p) => {
                const r = p.getBoundingClientRect();
                return r.top >= threadRect.top + 80 && r.bottom <= threadRect.bottom - 80;
              });
              const growthTarget = thread.querySelector(".chat-group.user .chat-bubble");
              if (!visible || !(growthTarget instanceof HTMLElement)) {
                return null;
              }
              const visibleRect = visible.getBoundingClientRect();
              const targetRect = growthTarget.getBoundingClientRect();
              if (targetRect.bottom > visibleRect.top) {
                return null;
              }
              visible.setAttribute("data-proof-anchor", "1");
              growthTarget.setAttribute("data-proof-growth-target", "1");
              return {
                text: visible.textContent?.slice(0, 40) ?? "",
                topBefore: visibleRect.top,
                targetBottomBefore: targetRect.bottom,
                targetHeightBefore: targetRect.height,
                scrollHeightBefore: thread.scrollHeight,
                scrollTopBefore: thread.scrollTop,
              };
            });
            expect(beforeGrowth).not.toBeNull();
            expect(beforeGrowth!.targetBottomBefore).toBeLessThanOrEqual(beforeGrowth!.topBefore);

            // Expand delayed content strictly above the reading point while streaming continues.
            await page.evaluate(() => {
              const target = document.querySelector('[data-proof-growth-target="1"]');
              if (!(target instanceof HTMLElement)) {
                throw new Error("Missing above-reader growth target");
              }
              const spacer = document.createElement("div");
              spacer.setAttribute("data-proof-expansion", "1");
              spacer.style.height = "120px";
              spacer.textContent = "Delayed expansion above viewport";
              target.append(spacer);
            });
            await page.evaluate(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                      resolve();
                    });
                  });
                }),
            );
            await page.waitForTimeout(80);

            const afterGrowth = await page.evaluate(() => {
              const thread = document.querySelector(".chat-pane-cache__pane--active .chat-thread");
              const anchor = document.querySelector('[data-proof-anchor="1"]');
              const target = document.querySelector('[data-proof-growth-target="1"]');
              const expansion = document.querySelector('[data-proof-expansion="1"]');
              if (
                !(thread instanceof HTMLElement) ||
                !(anchor instanceof HTMLElement) ||
                !(target instanceof HTMLElement) ||
                !(expansion instanceof HTMLElement)
              ) {
                return null;
              }
              return {
                expansionConnected: expansion.isConnected,
                expansionHeight: expansion.getBoundingClientRect().height,
                targetHeightAfter: target.getBoundingClientRect().height,
                scrollHeightAfter: thread.scrollHeight,
                scrollTopAfter: thread.scrollTop,
                topAfterGrowth: anchor.getBoundingClientRect().top,
              };
            });
            expect(afterGrowth).not.toBeNull();
            expect(afterGrowth!.expansionConnected).toBe(true);
            expect(afterGrowth!.expansionHeight).toBeGreaterThanOrEqual(120);
            expect(
              afterGrowth!.targetHeightAfter - beforeGrowth!.targetHeightBefore,
            ).toBeGreaterThanOrEqual(115);
            expect(
              afterGrowth!.scrollHeightAfter - beforeGrowth!.scrollHeightBefore,
            ).toBeGreaterThanOrEqual(115);
            expect(
              afterGrowth!.scrollTopAfter - beforeGrowth!.scrollTopBefore,
            ).toBeGreaterThanOrEqual(100);
            const driftAfterGrowthPx = Math.abs(
              afterGrowth!.topAfterGrowth - beforeGrowth!.topBefore,
            );
            expect(driftAfterGrowthPx).toBeLessThan(1);

            const trailingText = "Stream section 15: trailing delta while user reads above.";
            await turn.append(`${trailingText}\n\n`);
            await expect.poll(() => observer.hasDeltaWith("Stream section 15:")).toBe(true);
            await expect
              .poll(() => page.locator(".chat-pane-cache__pane--active .chat-thread").textContent())
              .toContain(trailingText);
            await page.evaluate(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                      resolve();
                    });
                  });
                }),
            );

            const afterDelta = await page.evaluate((expectedText) => {
              const thread = document.querySelector(".chat-pane-cache__pane--active .chat-thread");
              const anchor = document.querySelector('[data-proof-anchor="1"]');
              const expansion = document.querySelector('[data-proof-expansion="1"]');
              if (
                !(thread instanceof HTMLElement) ||
                !(anchor instanceof HTMLElement) ||
                !(expansion instanceof HTMLElement)
              ) {
                return null;
              }
              return {
                trailingDeltaRendered: (thread.textContent ?? "").includes(expectedText),
                expansionSurvivedDelta: expansion.isConnected,
                expansionHeightAfterDelta: expansion.getBoundingClientRect().height,
                topAfterDelta: anchor.getBoundingClientRect().top,
              };
            }, trailingText);
            expect(afterDelta).not.toBeNull();
            expect(afterDelta!.trailingDeltaRendered).toBe(true);
            expect(afterDelta!.expansionSurvivedDelta).toBe(true);
            expect(afterDelta!.expansionHeightAfterDelta).toBeGreaterThanOrEqual(120);

            await turn.finish();
            await stopButton.waitFor({ state: "detached" });

            const driftAfterDeltaPx = Math.abs(afterDelta!.topAfterDelta - beforeGrowth!.topBefore);
            if (process.env.OPENCLAW_READING_SCAN_PROOF === "1") {
              console.log(
                "REAL_GW_PROOF=" +
                  JSON.stringify({
                    indexAsset,
                    chatChunkAsset,
                    chatChunkStatus: observer.fetchedAssets.get(chatChunkAsset) ?? null,
                    fetchedAssetCount: observer.fetchedAssets.size,
                    getComputedStyleCalls: streamStats.total,
                    distanceFromBottomBeforeWheel: Number(distanceFromBottomBeforeWheel.toFixed(2)),
                    distanceFromBottomAfterWheel: Number(distanceFromBottomAfterWheel.toFixed(2)),
                    stillStreamingAfterWheel,
                    anchoredParagraph: beforeGrowth!.text,
                    growthTargetHeightDeltaPx: Number(
                      (afterGrowth!.targetHeightAfter - beforeGrowth!.targetHeightBefore).toFixed(
                        2,
                      ),
                    ),
                    scrollHeightDeltaPx: Number(
                      (afterGrowth!.scrollHeightAfter - beforeGrowth!.scrollHeightBefore).toFixed(
                        2,
                      ),
                    ),
                    scrollTopDeltaPx: Number(
                      (afterGrowth!.scrollTopAfter - beforeGrowth!.scrollTopBefore).toFixed(2),
                    ),
                    trailingDeltaRendered: afterDelta!.trailingDeltaRendered,
                    expansionSurvivedDelta: afterDelta!.expansionSurvivedDelta,
                    topBefore: Number(beforeGrowth!.topBefore.toFixed(2)),
                    topAfterGrowth: Number(afterGrowth!.topAfterGrowth.toFixed(2)),
                    topAfterDelta: Number(afterDelta!.topAfterDelta.toFixed(2)),
                    driftAfterGrowthPx: Number(driftAfterGrowthPx.toFixed(2)),
                    driftAfterDeltaPx: Number(driftAfterDeltaPx.toFixed(2)),
                  }),
              );
            }
            expect(driftAfterDeltaPx).toBeLessThan(1);
          },
        );
      },
    });
  });
});
