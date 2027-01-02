import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { FileChooser, Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  FAKE_MEDIA_LAUNCH_OPTIONS,
  captureComposerProof,
} from "./browser-talk-start-stop.fixtures.ts";
import {
  attachmentBrowser,
  attachmentImage,
  attachmentOption,
  installAttachmentBrowserIdentity,
} from "./chat-attachment-menu.test-support.ts";
import { recordingScenario } from "./chat-runtime-fixtures.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Platform attachment menu",
  browserLaunchOptions: FAKE_MEDIA_LAUNCH_OPTIONS,
});

type ChatFixture = {
  route: string;
  browser?: string;
  preview?: "unsupported" | "permission-denied";
  geometry?: boolean;
  cameraPermission?: boolean;
};

function withChat(
  options: ChatFixture,
  run: (page: Page, choosers: () => number) => Promise<void>,
) {
  const identity = options.browser ? attachmentBrowser(options.browser) : undefined;
  return suite.withPage(
    {
      viewport: options.cameraPermission
        ? { width: 1280, height: 900 }
        : { width: 390, height: 844 },
      ...(identity ? { userAgent: identity.userAgent, hasTouch: identity.touch > 0 } : {}),
      ...(options.cameraPermission ? { permissions: ["camera"] } : {}),
    },
    async ({ page }) => {
      if (identity) {
        await installAttachmentBrowserIdentity(page, identity);
      }
      if (options.geometry) {
        await capturePickerGeometry(page);
      }
      if (options.cameraPermission) {
        await page.addInitScript(() => {
          const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = (constraints) => {
            document.documentElement.dataset.cameraActivation = String(
              navigator.userActivation.isActive,
            );
            return getUserMedia(constraints);
          };
        });
      }
      if (options.preview) {
        await page.addInitScript((kind) => {
          if (kind === "permission-denied") {
            navigator.mediaDevices.getUserMedia = async () => {
              document.documentElement.dataset.cameraRequested = "true";
              throw new DOMException("Preview permission denied", "NotAllowedError");
            };
          } else {
            Object.defineProperty(navigator, "mediaDevices", {
              configurable: true,
              value: undefined,
            });
          }
        }, options.preview);
      }
      await installMockGateway(page);
      let chooserCount = 0;
      page.on("filechooser", () => {
        chooserCount += 1;
      });
      await page.goto(suite.server.baseUrl + options.route);
      await run(page, () => chooserCount);
    },
  );
}

async function choose(page: Page, kind: string) {
  await page.getByRole("button", { name: "Add attachment", exact: true }).press("Enter");
  const item = attachmentOption(page, kind);
  await item.waitFor({ state: "visible" });
  const pending = page.waitForEvent("filechooser");
  await item.press("Enter");
  const chooser = await pending;
  const input = chooser.element();
  expect(chooser.isMultiple()).toBe(kind !== "camera");
  expect(await input.getAttribute("capture")).toBe(kind === "camera" ? "environment" : null);
  expect(await input.getAttribute("accept")).toBe(
    kind === "file" ? null : kind === "media" ? "image/*,video/*" : "image/*",
  );
  return chooser;
}

function cameraButton(page: Page, name: string) {
  return page.locator("openclaw-chat-camera-capture").getByRole("button", { name, exact: true });
}

async function capturePickerGeometry(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener(
      "click",
      (event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== "file") {
          return;
        }
        const trigger = input
          .closest(".agent-chat__composer-shell")!
          .querySelector(".agent-chat__input-btn--attach")!;
        input.dataset.pickerGeometry = JSON.stringify({
          input: input.getBoundingClientRect().toJSON(),
          trigger: trigger.getBoundingClientRect().toJSON(),
        });
      },
      true,
    );
  });
}

async function expectPickerAtPlusButton(chooser: FileChooser) {
  const geometry = await chooser.element().evaluate((input) => {
    if (!(input instanceof HTMLInputElement)) {
      throw new Error("Expected the file chooser to belong to an HTML input");
    }
    // SAFETY: The capture listener above writes both DOMRect snapshots before click activation.
    return JSON.parse(input.dataset.pickerGeometry!) as {
      input: { left: number; top: number; width: number; height: number };
      trigger: { left: number; top: number; width: number; height: number };
    };
  });
  expect(geometry.trigger.width).toBeGreaterThan(0);
  expect(geometry.trigger.height).toBeGreaterThan(0);
  for (const axis of ["left", "top", "width", "height"] as const) {
    expect(geometry.input[axis]).toBeCloseTo(geometry.trigger[axis], 1);
  }
}

suite.define(() => {
  it.each(["chat", "new"])("keeps the %s mic on dictation by default", async (route) => {
    await suite.withPage({ viewport: { width: 820, height: 860 } }, async ({ page }) => {
      await installMockGateway(page, { ...recordingScenario, audioRecordingsEnabled: false });
      await page.goto(suite.server.baseUrl + route);
      await page
        .getByRole("button", { name: route === "chat" ? "Dictation" : "Dictate", exact: true })
        .waitFor();
      expect(await page.getByRole("button", { name: "Record audio", exact: true }).count()).toBe(0);
    });
  });
  it.each(["chat", "new"])(
    "sends the %s mic as audio directly without a transcript",
    async (route) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 860 }, permissions: ["microphone"] },
        async ({ page }) => {
          const gateway = await installMockGateway(page, recordingScenario);
          await page.goto(suite.server.baseUrl + route);
          await page.getByRole("button", { name: "Record audio", exact: true }).click();
          await expect
            .poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled())
            .toBe(true);
          await page.getByRole("button", { name: "Send", exact: true }).click();
          const method = route === "new" ? "sessions.create" : "chat.send";
          const request = await gateway.waitForRequest(method);
          expect(request.params).toMatchObject({
            message: "",
            attachments: [
              {
                type: "native-audio",
                mimeType: "audio/wav",
                content: expect.stringMatching(/^UklGR/u),
              },
            ],
          });
          expect(await gateway.getRequests("talk.session.create")).toEqual([]);
          expect(await gateway.getRequests(method)).toHaveLength(1);
        },
      );
    },
  );
  it("shows the voice bubble without file controls while a recording is still sending", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, permissions: ["microphone"] },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          ...recordingScenario,
          deferredMethods: ["chat.send"],
        });
        await page.goto(suite.server.baseUrl + "chat");
        await page.getByRole("button", { name: "Record audio", exact: true }).click();
        const send = page.getByRole("button", { name: "Send", exact: true });
        await expect.poll(() => send.isEnabled()).toBe(true);
        await send.click();
        await gateway.waitForRequest("chat.send");
        const pending = page.locator(".chat-group.user");
        await pending.getByRole("button", { name: "Play", exact: true }).waitFor();
        expect(
          await pending
            .locator(".chat-bubble")
            .evaluate((bubble) => getComputedStyle(bubble).opacity),
        ).toBe("1");
        await pending.screenshot({ path: `${suite.artifactDir}/pending-mic.png` });
        expect(await pending.locator(".chat-assistant-attachment-card__header").count()).toBe(0);
        expect(await pending.getByRole("button", { name: /download|expand/i }).count()).toBe(0);
        expect(await pending.textContent()).not.toContain(".wav");
        await pending.locator(".chat-voice-clip .chat-audio-player__waveform").waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        await gateway.resolveDeferred("chat.send");
      },
    );
  });

  it("restores a closed tab's clip without sending, and reuses the recorded draft's submission in both tabs", async () => {
    await suite.withPage(
      { permissions: ["microphone"], viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const context = page.context();
        const open = async (tab: Page) => {
          const gateway = await installMockGateway(tab, {
            ...recordingScenario,
            sessionInfo: { ...recordingScenario.sessions[0]!, activeLeafEntryId: "original" },
            deferredMethods: ["chat.send"],
          });
          await tab.goto(suite.server.baseUrl + "chat");
          return gateway;
        };
        const first = await open(page);
        await page.getByRole("button", { name: "Record audio", exact: true }).click();
        await expect
          .poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled())
          .toBe(true);
        await page.getByRole("button", { name: "Stop recording", exact: true }).click();
        await page.locator(".chat-attachments-preview audio").waitFor({ state: "attached" });
        const peer = await context.newPage();
        const second = await open(peer);
        await peer.locator(".chat-attachments-preview audio").waitFor({ state: "attached" });
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const original = (await first.waitForRequest("chat.send")).params;
        if (!isRecord(original)) {
          throw new Error("Missing recording submission");
        }
        expect(original).toMatchObject({
          idempotencyKey: expect.any(String),
          expectedLeafEntryId: "original",
        });
        await page.close();
        const fresh = await context.newPage();
        const reopened = await open(fresh);
        const saved = fresh.locator(".chat-group.user").filter({ hasText: "Saved on this device" });
        await saved.getByRole("button", { name: "Play", exact: true }).click();
        await expect
          .poll(() =>
            saved
              .locator("audio")
              .first()
              .evaluate((el: HTMLAudioElement) => el.currentTime),
          )
          .toBeGreaterThan(0);
        expect(await reopened.getRequests("chat.send")).toHaveLength(0);
        await saved.getByRole("button", { name: "Send", exact: true }).click();
        await peer.getByRole("button", { name: "Send message", exact: true }).click();
        for (const gateway of [reopened, second]) {
          const sent = (await gateway.waitForRequest("chat.send")).params;
          expect(sent).toMatchObject(original);
          await gateway.resolveDeferred("chat.send");
        }
      },
    );
  });

  it("retains a playable unsent mic clip across a Gateway disconnect", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 860 }, permissions: ["microphone"] },
      async ({ page }) => {
        const gateway = await installMockGateway(page, recordingScenario);
        await page.goto(suite.server.baseUrl + "chat");
        const draft = page.locator(".agent-chat__composer-shell textarea").first();
        await draft.fill("Keep this text");
        const mic = page.getByRole("button", { name: "Record audio", exact: true });
        await mic.click();
        await expect
          .poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled())
          .toBe(true);
        await gateway.closeLatest(1006, "Connection dropped");
        await gateway.waitForRequest("connect", { after: 1 });
        await expect.poll(() => mic.isEnabled()).toBe(true);
        const preview = page.locator(".chat-attachments-preview audio");
        await expect.poll(() => preview.count()).toBe(1);
        await preview.evaluate((audio: HTMLAudioElement) => audio.play());
        await expect
          .poll(() => preview.evaluate((audio: HTMLAudioElement) => audio.currentTime))
          .toBeGreaterThan(0);
        expect(await draft.inputValue()).toBe("Keep this text");
        await captureComposerProof(suite, page, "mic-reconnected.png");
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        expect(await gateway.getRequests("talk.session.create")).toEqual([]);
      },
    );
  });
  it("shows microphone recovery without transcription setup when recording is denied", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 860 } }, async ({ page }) => {
      await page.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = async () => {
          throw new DOMException("Permission denied", "NotAllowedError");
        };
      });
      const gateway = await installMockGateway(page, recordingScenario);
      await page.goto(suite.server.baseUrl + "chat");
      const mic = page.getByRole("button", { name: "Record audio", exact: true });
      await mic.click();
      await page
        .getByText(/permission denied|microphone access is blocked/i)
        .first()
        .waitFor();
      const message = await page.locator(".agent-chat__composer-shell").first().textContent();
      expect(message).toContain(
        "Microphone access is blocked. If this site is blocked in your browser settings, allow microphone access and try again.",
      );
      expect(message).not.toMatch(/transcription settings/i);
      await captureComposerProof(suite, page, "mic-permission.png");
      expect(await mic.isEnabled()).toBe(true);
      expect(await gateway.getRequests("chat.send")).toEqual([]);
      expect(await gateway.getRequests("talk.session.create")).toEqual([]);
    });
  });
  it("records a playable WAV attachment without dictating or sending on stop", async () => {
    await suite.withPage(
      { viewport: { width: 400, height: 860 }, permissions: ["microphone"] },
      async ({ page }) => {
        const gateway = await installMockGateway(page, recordingScenario);
        await page.goto(suite.server.baseUrl + "chat");
        const draft = page.locator(".agent-chat__composer-shell textarea").first();
        const trigger = page.getByRole("button", { name: "Record audio", exact: true });
        const recording = page.getByRole("button", { name: "Stop recording", exact: true });
        const preview = page.locator(".chat-attachments-preview audio");
        const start = async () => {
          await trigger.press("Enter");
          await recording.waitFor();
          await expect
            .poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled())
            .toBe(true);
        };
        await draft.fill("Keep this caption");
        await start();
        await page.keyboard.press("Escape");
        await trigger.waitFor();
        await expect
          .poll(() => trigger.evaluate((button) => button === document.activeElement))
          .toBe(true);
        expect(await preview.count()).toBe(0);
        await start();
        await page.getByRole("button", { name: "Stop recording" }).press("Enter");
        await trigger.waitFor();
        await preview.evaluate((audio: HTMLAudioElement) => audio.play());
        await expect
          .poll(() => preview.evaluate((audio: HTMLAudioElement) => audio.currentTime))
          .toBeGreaterThan(0);
        expect(await draft.inputValue()).toBe("Keep this caption");
        expect(await gateway.getRequests("talk.session.create")).toEqual([]);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await waitForCommittedComposerDraft(
          page,
          "chat:v3:agent:main:main\u0000agent:main",
          "Keep this caption",
          1,
        );
        await page.reload();
        await preview.waitFor();
        const question = "/btw What is making this sound?";
        await draft.fill(question);
        const send = page.getByRole("button", { name: "Send message", exact: true });
        await send.click();
        await page
          .getByText(/Side chat cannot send recordings/)
          .first()
          .waitFor({ timeout: 5000 });
        expect(await draft.inputValue()).toBe(question);
        expect(await preview.count()).toBe(1);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await draft.fill("Keep this caption");
        await send.click();
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          message: "Keep this caption",
          attachments: [
            {
              type: "native-audio",
              origin: "file",
              fileName: expect.stringMatching(/\.wav$/u),
              mimeType: "audio/wav",
              content: expect.stringMatching(/^UklGR/u),
            },
          ],
        });
      },
    );
  });

  it("stages only complete WAV samples within the New Session upload limit", async () => {
    await suite.withPage(
      { viewport: { width: 820, height: 860 }, permissions: ["microphone"] },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          attachmentMaxBytes: 12_289,
          ...recordingScenario,
        });
        await page.goto(suite.server.baseUrl + "new");
        await page.getByRole("button", { name: "Record audio", exact: true }).click();
        const preview = page.locator(".chat-attachments-preview audio");
        await page.getByText("Recording stopped at the attachment size limit.").waitFor();
        const size = await preview.evaluate(async (audio: HTMLAudioElement) => {
          const response = await fetch(audio.src);
          return (await response.blob()).size;
        });
        expect(size).toBe(12_288);
        await page.getByRole("button", { name: /Remove recording-.*\.wav/u }).click();
        await preview.waitFor({ state: "detached" });
        expect(await gateway.getRequests("sessions.create")).toEqual([]);
      },
    );
  });

  it("opens the camera when composer capabilities arrive during the click", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, permissions: ["camera"], serviceWorkers: "block" },
      async ({ page }) => {
        const capabilities = await holdModuleResponse(page, /chat-interaction-runtime-[^/]+\.js$/u);
        await installMockGateway(page);
        await page.addInitScript(() => {
          const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = (constraints) => {
            document.documentElement.dataset.cameraActivation = String(
              navigator.userActivation.isActive,
            );
            return getUserMedia(constraints);
          };
        });
        await page.goto(suite.server.baseUrl + "chat", { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Add attachment", exact: true }).click();
        const camera = page.getByRole("menuitem", { name: "Camera", exact: true });
        await camera.click({ trial: true });
        await capabilities.request;
        const { x, y, width, height } = (await camera.boundingBox())!;
        await page.mouse.move(x + width / 2, y + height / 2);
        await page.mouse.down();

        capabilities.release();
        const skills = page.getByRole("menuitem", { name: "Skills", exact: true });
        await skills.waitFor();
        await skills.evaluate(async (row) => {
          await new Promise(requestAnimationFrame);
          const animations = row.closest("[popover]")?.getAnimations() ?? [];
          await Promise.all(animations.map((animation) => animation.finished));
        });
        await page.mouse.up();

        expect(await page.locator("html").getAttribute("data-camera-activation")).toBe("true");
        const dialog = page.getByRole("dialog", { name: "Take photo", exact: true });
        await expect.poll(() => cameraButton(page, "Capture").isEnabled()).toBe(true);
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
      },
    );
  });

  it.each(
    ["chat", "new"].flatMap((route) =>
      ["iPhone Safari", "iOS Chrome"].map((name) => ({ route, name })),
    ),
  )("anchors $name upload and fallback pickers in $route", async ({ route, name }) => {
    const cameraFallback = name === "iOS Chrome";
    await withChat(
      { route, browser: name, geometry: true, preview: cameraFallback ? "unsupported" : undefined },
      async (page) => {
        const trigger = page.getByRole("button", { name: "Add attachment", exact: true });
        const widths: [number, number][] = [
          [390, 844],
          [320, 568],
        ];
        if (cameraFallback) {
          widths.push([932, 430]);
        }
        for (const [width, height] of widths) {
          await page.setViewportSize({ width, height });
          const mediaChooser = await choose(page, cameraFallback ? "media" : "file");
          await expectPickerAtPlusButton(mediaChooser);
          await mediaChooser.setFiles([]);
          await trigger.click();
          const pending = page.waitForEvent("filechooser");
          if (cameraFallback) {
            await page.getByRole("menuitem", { name: "Camera", exact: true }).click();
            await cameraButton(page, "Use device camera").waitFor();
            if (width < 640) {
              const unfilled = () =>
                page.locator(".camera__actions").evaluate((row) => {
                  const right =
                    row.getBoundingClientRect().right -
                    Number.parseFloat(getComputedStyle(row).paddingRight);
                  const left =
                    row.getBoundingClientRect().left +
                    Number.parseFloat(getComputedStyle(row).paddingLeft);
                  const boxes = [...row.querySelectorAll("button")].map((button) =>
                    button.getBoundingClientRect(),
                  );
                  return Math.max(
                    ...boxes.map(({ top }) => {
                      const line = boxes.filter((box) => Math.abs(box.top - top) < 2);
                      return Math.max(
                        Math.min(...line.map((box) => box.left)) - left,
                        right - Math.max(...line.map((box) => box.right)),
                      );
                    }),
                  );
                });
              await expect.poll(unfilled).toBeLessThanOrEqual(1);
            }
            await cameraButton(page, width === 932 ? "Use device camera" : "Upload photo").click();
          } else {
            await attachmentOption(page, "file").click();
          }
          const chooser = await pending;
          if (!cameraFallback) {
            expect(await chooser.element().getAttribute("tabindex")).toBe("-1");
          }
          await expectPickerAtPlusButton(chooser);
          await chooser.setFiles([]);
        }
      },
    );
  });

  it.each([
    { route: "new", availability: "unsupported" },
    { route: "chat", availability: "permission-denied" },
  ] as const)(
    "offers explicit native capture in $route when preview is $availability",
    ({ route, availability }) =>
      withChat({ route, preview: availability }, async (page, chooserCount) => {
        await page.getByRole("button", { name: "Add attachment", exact: true }).click();
        await page.getByRole("menuitem", { name: "Camera", exact: true }).click();
        const nativeCapture = cameraButton(page, "Use device camera");
        await nativeCapture.waitFor();
        expect(chooserCount()).toBe(0);
        const pending = page.waitForEvent("filechooser");
        await nativeCapture.click();
        const chooser = await pending;
        expect(await chooser.element().getAttribute("capture")).toBe("environment");
        expect(await chooser.element().getAttribute("accept")).toBe("image/*");
        expect(chooser.isMultiple()).toBe(false);
        await chooser.setFiles([]);
        expect(chooserCount()).toBe(1);
        expect(await page.locator(".chat-attachment-thumb").count()).toBe(0);
      }),
  );

  it.each(["chat", "new"])("captures a camera photo without opening a picker in %s", (route) =>
    withChat({ route, cameraPermission: true }, async (page, fileChoosers) => {
      await page.getByRole("button", { name: "Add attachment", exact: true }).click();
      await page.getByRole("menuitem", { name: "Camera", exact: true }).click();
      expect(await page.locator("html").getAttribute("data-camera-activation")).toBe("true");
      const capture = cameraButton(page, "Capture");
      await expect.poll(() => capture.isEnabled()).toBe(true);
      await capture.click();
      await cameraButton(page, "Use photo").waitFor();
      await cameraButton(page, "Use photo").click();
      await expect
        .poll(() => page.locator('.chat-attachment-thumb[aria-busy="false"]').count())
        .toBe(1);
      expect(fileChoosers()).toBe(0);
      expect(await page.getByRole("dialog", { name: "Take photo", exact: true }).count()).toBe(0);
    }),
  );

  it.each(
    (
      [
        ["iPad desktop Safari", "new"],
        ["Android Chrome", "chat"],
        ["Android WebView", "new"],
        ["Android native", "chat"],
        ["Android web chrome", "new"],
      ] as const
    ).map(([name, route]) => Object.assign({}, attachmentBrowser(name), { route })),
  )("preserves $name picker semantics in $route across widths", (fixture) =>
    withChat(
      { route: fixture.route, browser: fixture.name, preview: "permission-denied" },
      async (page) => {
        const trigger = page.getByRole("button", { name: "Add attachment", exact: true });
        const items = page.locator(".agent-chat__attach-menu-option:visible");
        for (const [width, height] of [
          [390, 844],
          [1024, 768],
          [820, 1180],
          [932, 430],
        ] as const) {
          await page.setViewportSize({ width, height });
          await trigger.press("Enter");
          await attachmentOption(page, "file").waitFor({ state: "visible" });
          expect((await items.allTextContents()).map((text) => text.trim())).toEqual(
            fixture.single ? ["Add attachment…"] : ["Camera", "Media", "File"],
          );
          if (fixture.single) {
            await expect
              .poll(() =>
                page
                  .locator(".agent-chat__capability-menu-panel:visible")
                  .getAttribute("data-phase"),
              )
              .toBe("open");
            const standardRow = page.getByRole("menuitem", { name: "Skills", exact: true });
            for (const column of [".oc-menu-item__icon", ".oc-menu-item__label"]) {
              const expected = (await standardRow.locator(column).boundingBox())!;
              const actual = (await items.first().locator(column).boundingBox())!;
              expect(actual.x).toBeCloseTo(expected.x, 1);
            }
            expect((await items.first().boundingBox())!.height).toBe(
              (await standardRow.boundingBox())!.height,
            );
          }
          await page.keyboard.press("Escape");
          await attachmentOption(page, "file").waitFor({ state: "hidden" });
        }
        if (fixture.nativeCapture) {
          const draft = page
            .locator(".agent-chat__composer-shell textarea, .new-session-page__composer textarea")
            .first();
          const draftText = "Keep this draft while taking a photo";
          await draft.fill(draftText);
          const chooser = await choose(page, "camera");
          expect(await page.getByRole("dialog", { name: "Take photo", exact: true }).count()).toBe(
            0,
          );
          expect(await page.locator("html").getAttribute("data-camera-requested")).toBeNull();
          await chooser.setFiles([]);
          expect(await draft.inputValue()).toBe(draftText);
          const photo = attachmentImage("camera.png");
          await (await choose(page, "camera")).setFiles(photo);
          const ready = page.locator('.chat-attachment-thumb[aria-busy="false"]');
          await expect.poll(() => ready.count()).toBe(1);
          expect(await page.locator(".agent-chat__camera-input").inputValue()).toBe("");
        } else if (!fixture.single) {
          await trigger.press("Enter");
          await page.getByRole("menuitem", { name: "Camera", exact: true }).press("Enter");
          const dialog = page.getByRole("dialog", { name: "Take photo", exact: true });
          await dialog.waitFor();
          expect(await page.locator("html").getAttribute("data-camera-requested")).toBe("true");
          await cameraButton(page, "Cancel").click();
        }
      },
    ),
  );

  it("reopens at its measured height instead of growing upward", async () => {
    await withChat({ route: "chat" }, async (page) => {
      const trigger = page.getByRole("button", { name: "Add attachment", exact: true });
      const panel = page.locator(".agent-chat__capability-menu-panel");
      await trigger.click();
      await page.getByRole("menuitem", { name: "Skills", exact: true }).waitFor();
      await expect.poll(() => panel.evaluate((surface) => surface.style.height)).not.toBe("");
      await expect.poll(() => panel.getAttribute("data-phase")).toBe("open");
      await page.keyboard.press("Escape");
      await expect.poll(() => panel.getAttribute("data-phase")).toBe("hidden");
      const heights = page.evaluate(
        () =>
          new Promise<string[]>((resolve) => {
            const seen: string[] = [];
            const tick = () => {
              const surface = document.querySelector<HTMLElement>(
                ".agent-chat__capability-menu-panel",
              );
              if (surface?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
                seen.push(getComputedStyle(surface).height);
              }
              if (surface?.dataset.phase === "open") {
                resolve(seen);
              } else {
                requestAnimationFrame(tick);
              }
            };
            requestAnimationFrame(tick);
          }),
      );
      await trigger.click();
      expect(new Set(await heights).size).toBe(1);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page
        .getByRole("menuitem", { name: /Skills/ })
        .first()
        .click();
      expect(await panel.evaluate((surface) => getComputedStyle(surface).transitionProperty)).toBe(
        "none",
      );
    });
  });
});
