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

            // Real mouse wheel scroll up while reply is still streaming.
            await page.locator(".chat-pane-cache__pane--active .chat-thread").hover();
            await page.mouse.wheel(0, -480);
            await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeGreaterThan(8);
            await waitForChatScrollIdle(page);

            const anchorInfo = await page.evaluate(() => {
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
              if (!visible) {
                return null;
              }
              visible.setAttribute("data-proof-anchor", "1");
              return {
                text: visible.textContent?.slice(0, 40) ?? "",
                topBefore: visible.getBoundingClientRect().top,
              };
            });
            expect(anchorInfo).not.toBeNull();

            // Expand delayed content above the viewport while streaming continues.
            await page.evaluate(() => {
              const thread = document.querySelector(".chat-pane-cache__pane--active .chat-thread");
              const firstP = thread?.querySelector(".chat-bubble p");
              if (firstP instanceof HTMLElement) {
                const spacer = document.createElement("div");
                spacer.style.height = "120px";
                spacer.textContent = "Delayed expansion above viewport";
                firstP.prepend(spacer);
              }
            });
            await turn.append("Stream section 15: trailing delta while user reads above.\n\n");
            await expect.poll(() => observer.hasDeltaWith("Stream section 15:")).toBe(true);
            await page.waitForTimeout(120);

            const topAfter = await page.evaluate(() => {
              const el = document.querySelector('[data-proof-anchor="1"]');
              return el instanceof HTMLElement ? el.getBoundingClientRect().top : -1;
            });

            await turn.finish();
            await page
              .getByRole("button", { name: "Stop", exact: true })
              .waitFor({ state: "detached" });

            const driftPx = Math.abs(topAfter - anchorInfo!.topBefore);
            if (process.env.OPENCLAW_READING_SCAN_PROOF === "1") {
              console.log(
                "REAL_GW_PROOF=" +
                  JSON.stringify({
                    indexAsset,
                    chatChunkAsset,
                    chatChunkStatus: observer.fetchedAssets.get(chatChunkAsset) ?? null,
                    fetchedAssetCount: observer.fetchedAssets.size,
                    getComputedStyleCalls: streamStats.total,
                    anchoredParagraph: anchorInfo!.text,
                    topBefore: Number(anchorInfo!.topBefore.toFixed(2)),
                    topAfter: Number(topAfter.toFixed(2)),
                    driftPx: Number(driftPx.toFixed(2)),
                  }),
              );
            }
            expect(driftPx).toBeLessThan(1);
          },
        );
      },
    });
  });
});
