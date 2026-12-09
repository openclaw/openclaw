import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import {
  configSchema,
  configSnapshot,
  objectSchema,
} from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Talk settings redesign" });
const capture = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
type Mode = "realtime" | "stt-tts" | "transcription";

function fixture(mode: Mode, withRoute = false) {
  const config = {
    talk: {
      realtime: { mode, provider: "openai", model: "saved-live-model", speakerVoice: "marin" },
      provider: "elevenlabs",
      providers: { elevenlabs: { voiceId: "saved-speech-voice" } },
      transcription: { provider: "deepgram" },
      silenceTimeoutMs: 1700,
    },
  };
  const catalog = {
    modes: ["realtime", "stt-tts", "transcription"],
    transports: ["gateway-relay"],
    brains: ["agent-consult"],
    realtime: {
      ready: true,
      activeProvider: "openai",
      providers: [
        {
          id: "openai",
          label: "OpenAI",
          configured: true,
          models: ["default-live-model", "saved-live-model"],
          defaultModel: "default-live-model",
          voices: ["marin"],
          transports: ["gateway-relay"],
          ...(withRoute ? { authRoute: "chatgpt-sign-in" as const } : {}),
        },
      ],
    },
    transcription: {
      ready: true,
      activeProvider: "deepgram",
      source: "talk",
      providers: [{ id: "deepgram", label: "Deepgram", configured: true }],
    },
    speech: {
      ready: true,
      activeProvider: "elevenlabs",
      providers: [{ id: "elevenlabs", label: "ElevenLabs", configured: true }],
    },
  } satisfies TalkCatalogResult;
  const schema = configSchema(
    objectSchema("", {
      talk: objectSchema("Talk", {
        realtime: objectSchema("", {
          mode: { type: "string", enum: ["realtime", "stt-tts", "transcription"] },
          provider: { type: "string" },
          model: { type: "string" },
          speakerVoice: { type: "string" },
        }),
        provider: { type: "string" },
        providers: {
          type: "object",
          additionalProperties: { type: "object", additionalProperties: true },
        },
        transcription: objectSchema("", { provider: { type: "string" } }),
        silenceTimeoutMs: { type: "integer", minimum: 1 },
      }),
    }),
  );
  const scenario: ControlUiMockGatewayScenario = {
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      "talk.catalog",
      "voicewake.get",
      "config.set",
    ],
    methodResponses: {
      "config.get": configSnapshot(config, "talk-before", true),
      "config.schema": schema,
      "talk.catalog": catalog,
      "voicewake.get": { triggers: [] },
    },
  };
  return { config, catalog, scenario };
}

async function proof(page: Page, target: Locator, scope: string) {
  if (!capture) {
    return;
  }
  const dir = createControlUiE2eArtifactDir(`talk-redesign-${scope}`);
  const frame = await takeControlUiScreenshotFrame(page, target, [target], {
    elements: [target],
    animations: "disabled",
    scrollTo: target,
  });
  const annotation = {
    viewport: page.viewportSize()!,
    scale: await page.evaluate(() => window.devicePixelRatio),
    annotations: [
      {
        kind: "outline" as const,
        rect: frame.elements[0]!.bounds,
        text: scope.endsWith("-initial")
          ? (await target.textContent())?.trim() === "Conversation mode"
            ? "Mode and services first"
            : "Mode buried in raw settings"
          : scope.startsWith("catalog-")
            ? "Talk readiness"
            : "Saved Talk settings",
        labelAt: { x: 16, y: 24 },
        color: "#4B89DC",
      },
    ],
  };
  await writeFile(path.join(dir, "clean.png"), frame.png);
  await writeFile(path.join(dir, "annotations.json"), JSON.stringify(annotation, null, 2));
  await writeFile(
    path.join(dir, "annotated.png"),
    await rasterizeProofAnnotations(suite.browser, {
      ...annotation,
      image: frame.png,
    }),
  );
}

function liveSection(page: Page) {
  return page.locator(".talk-page .settings-section").filter({
    has: page.getByRole("heading", { name: "Live voice", exact: true }),
  });
}

suite.define(() => {
  for (const width of [1440, 390]) {
    for (const mode of ["realtime", "stt-tts", "transcription"] as const) {
      it(`retains saved Talk values and switches ${mode} at ${width}px`, async () => {
        await suite.withPage(
          { viewport: { width, height: 1000 }, locale: "en-US", colorScheme: "light" },
          async ({ page }) => {
            const withRoute = width === 390;
            const { config, scenario } = fixture(mode, withRoute);
            const gateway = await installMockGateway(page, scenario);
            await page.goto(suite.server.baseUrl + "settings/talk");
            await gateway.waitForRequest("talk.catalog");
            await gateway.waitForRequest("voicewake.get");
            const talk = page.locator(".talk-page");
            const heading = talk.getByRole("heading").first();
            await heading.waitFor();
            await expect.poll(() => talk.textContent()).toContain("Deepgram");
            // Intentionally capture the old page too, before the redesign-only assertion.
            await proof(page, heading, `${mode}-${width}-initial`);
            expect(
              await talk.getByRole("heading", { name: "Conversation mode", exact: true }).count(),
            ).toBe(1);
            const modeControl = talk.getByRole("combobox", { name: "Mode", exact: true });
            expect(await modeControl.inputValue()).toBe(mode);
            const inactiveTitle = mode === "realtime" ? "Speech to text + voice" : "Live voice";
            const inactive = talk.locator("details").filter({
              has: page.locator("summary").filter({ hasText: inactiveTitle }),
            });
            expect(await inactive.getAttribute("open")).toBeNull();
            if (mode === "realtime") {
              expect(await liveSection(page).isVisible()).toBe(true);
              expect(
                await talk.getByRole("heading", { name: "Voice", exact: true }).isVisible(),
              ).toBe(false);
            } else {
              if (mode === "stt-tts") {
                await talk.getByRole("heading", { name: "Voice", exact: true }).waitFor();
                expect(
                  await talk
                    .locator(".settings-section")
                    .filter({
                      has: page.getByRole("heading", { name: "Voice", exact: true }),
                    })
                    .textContent(),
                ).toContain("ElevenLabs");
              } else {
                expect(
                  await talk.getByRole("heading", { name: "Voice", exact: true }).count(),
                ).toBe(0);
                expect(await talk.locator(".settings-section").first().textContent()).toContain(
                  "Deepgram",
                );
              }
              expect(await liveSection(page).isVisible()).toBe(false);
              if (mode === "stt-tts") {
                expect(
                  await talk
                    .getByRole("spinbutton", { name: "Silence before sending (ms)", exact: true })
                    .inputValue(),
                ).toBe("1700");
              }
              await inactive.locator(":scope > summary").click();
            }
            const live = liveSection(page);
            await expect.poll(() => live.textContent()).toContain("saved-live-model");
            expect(await live.textContent()).toContain("OpenAI");
            const route = live.getByText("ChatGPT sign-in · saved-live-model", { exact: true });
            if (withRoute) {
              await route.waitFor();
              expect(await route.locator("input, select, button").count()).toBe(0);
            } else {
              expect(await live.getByText(/API key|ChatGPT sign-in/).count()).toBe(0);
            }
            await proof(
              page,
              live.getByRole("heading", { name: "Live voice", exact: true }),
              `${mode}-${width}-saved-live`,
            );
            if (mode !== "realtime") {
              await inactive.locator(":scope > summary").click();
            }
            expect(await gateway.getRequests("config.set")).toHaveLength(0);
            const nextMode =
              mode === "realtime" ? "stt-tts" : mode === "stt-tts" ? "transcription" : "realtime";
            await gateway.deferNext("config.set");
            await modeControl.selectOption(nextMode);
            const request = await gateway.waitForRequest("config.set");
            const params = request.params;
            if (
              !params ||
              typeof params !== "object" ||
              !("raw" in params) ||
              typeof params.raw !== "string"
            ) {
              throw new Error("Expected config.set to carry the edited Talk config");
            }
            const submitted = JSON.parse(params.raw);
            expect(submitted).toEqual({
              ...config,
              talk: { ...config.talk, realtime: { ...config.talk.realtime, mode: nextMode } },
            });
            const saved = configSnapshot(submitted, "talk-after", true);
            await gateway.setMethodResponse("config.get", saved);
            await gateway.resolveDeferred("config.set", { ok: true, ...saved });
            await expect.poll(() => modeControl.inputValue()).toBe(nextMode);
            await page.reload();
            await expect.poll(() => modeControl.inputValue()).toBe(nextMode);
            const activeHeading = talk.getByRole("heading", {
              name:
                nextMode === "realtime"
                  ? "Live voice"
                  : nextMode === "stt-tts"
                    ? "Voice"
                    : "Speech to text",
              exact: true,
            });
            await activeHeading.waitFor();
            await proof(page, activeHeading, `${mode}-${width}-saved-mode`);
            if (nextMode !== "realtime") {
              await talk.locator("summary").filter({ hasText: "Live voice" }).click();
            }
            await expect.poll(() => liveSection(page).textContent()).toContain("saved-live-model");
            expect(await liveSection(page).textContent()).toContain("OpenAI");
          },
        );
      });
    }
  }

  it("distinguishes identically named speech-to-text models by their exact provider references", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const { config, scenario } = fixture("transcription");
        const model = "shared-family/transcription-violet";
        const first = `openai/${model}`;
        const second = `groq/${model}`;
        const models = ["openai", "groq"].map((provider) => ({
          provider,
          model,
          capabilities: ["audio"],
        }));
        const withPreference = (preferredModel: string) => ({
          ...config,
          tools: { media: { models, audio: { preferredModel } } },
        });
        const gateway = await installMockGateway(page, {
          ...scenario,
          methodResponses: {
            ...scenario.methodResponses,
            "config.get": configSnapshot(withPreference(first), "talk-before", true),
          },
        });
        await page.goto(suite.server.baseUrl + "settings/talk");
        const picker = page.locator('[id="tools.media.audio.preferredModel"]');
        await picker
          .getByRole("button", { name: `Speech-to-text model: ${first}`, exact: true })
          .tap();
        await picker.getByRole("option", { name: first, exact: true }).waitFor();
        await gateway.deferNext("config.set");
        await picker.getByRole("option", { name: second, exact: true }).tap();
        const { params } = await gateway.waitForRequest("config.set");
        expect(params).toMatchObject({ baseHash: "talk-before", raw: expect.any(String) });
        expect(JSON.parse((params as { raw: string }).raw)).toEqual(withPreference(second));
        await gateway.resolveDeferred("config.set", {
          ok: true,
          ...configSnapshot(withPreference(second), "talk-after", true),
        });
        await picker
          .getByRole("button", { name: `Speech-to-text model: ${second}`, exact: true })
          .waitFor();
      },
    );
  });

  it.each(["loading", "failed", "unavailable"] as const)(
    "shows %s catalog readiness in the Conversation mode card",
    async (state) => {
      await suite.withPage(
        { viewport: { width: 390, height: 844 }, locale: "en-US", colorScheme: "light" },
        async ({ page }) => {
          await page.clock.install();
          const { scenario } = fixture("realtime");
          const gateway = await installMockGateway(page, {
            ...scenario,
            deferredMethods: ["talk.catalog"],
          });
          await page.goto(suite.server.baseUrl + "settings/appearance");
          await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
          const talkLink = page.getByRole("link", { name: "Talk", exact: true });
          await talkLink.waitFor({ state: "visible" });
          // Boot normally, then hold the catalog deadline before entering Talk.
          await pauseVirtualClock(page);
          await talkLink.click();
          await gateway.waitForRequest("talk.catalog");
          const card = page.locator(".talk-page .settings-section").filter({
            has: page.getByRole("heading", { name: "Conversation mode", exact: true }),
          });
          const readiness = card.locator(".settings-row").filter({ hasText: "Hearing and voice" });
          await readiness.waitFor();
          if (state === "failed") {
            await gateway.rejectDeferred("talk.catalog", {
              code: "UNAVAILABLE",
              message: "Synthetic Talk catalog failure",
            });
            await expect
              .poll(() => readiness.textContent())
              .toContain("Synthetic Talk catalog failure");
          } else if (state === "unavailable") {
            await gateway.setOnline(false);
            await gateway.closeLatest();
            await expect.poll(() => readiness.textContent()).toContain("Connect to the Gateway");
          } else {
            await expect.poll(() => readiness.textContent()).toContain("Loading");
          }
          expect(await readiness.textContent()).not.toContain("Not configured");
          if (state !== "loading") {
            expect(await readiness.textContent()).toContain("Unavailable");
          }
          await proof(page, readiness, `catalog-${state}-390`);
          expect(await gateway.getRequests("config.set")).toHaveLength(0);
        },
      );
    },
  );
});
