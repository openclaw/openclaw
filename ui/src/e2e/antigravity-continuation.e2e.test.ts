import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { WizardPrivateSetupViewerParams } from "../../../packages/gateway-protocol/src/schema/wizard.js";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Antigravity inline account continuation fixture",
  startServerBeforeBrowser: true,
});
const provider = "antigravity-native";
const modelRef = provider + "/fixture-test-model";
const viewerMethod = "openclaw.setup.viewer";
const width = 640;
const height = 300;

async function capture(name: string, dialog: Locator) {
  if (process.env.OPENCLAW_UI_E2E_RECORD !== "1") {
    return;
  }
  const page = dialog.page();
  await writeFile(
    path.join(suite.artifactDir, name),
    await takeControlUiViewportScreenshot(page, page.locator(".shell"), [dialog]),
  );
}

async function syntheticVerificationPage(page: Page, phase: "continue" | "verify") {
  // This is fixture pixel data, not a copy of a Google page, and has no network destination.
  const encoded = await page.evaluate(
    ({ fixturePhase, frameWidth, frameHeight }) => {
      const canvas = Object.assign(document.createElement("canvas"), {
        width: frameWidth,
        height: frameHeight,
      });
      const draw = canvas.getContext("2d")!;
      draw.fillStyle = fixturePhase === "continue" ? "#edf2fa" : "#eaf6ef";
      draw.fillRect(0, 0, frameWidth, frameHeight);
      draw.fillStyle = "#fff";
      draw.roundRect(38, 32, frameWidth - 76, frameHeight - 64, 16);
      draw.fill();
      draw.fillStyle = "#40536d";
      draw.font = "600 14px sans-serif";
      draw.fillText("SYNTHETIC PROVIDER · NO ACCOUNT OR CREDENTIALS", 68, 76);
      draw.fillStyle = "#19263a";
      draw.font = "600 25px sans-serif";
      draw.fillText(
        fixturePhase === "continue" ? "Sign-in complete" : "Account verification required",
        68,
        116,
      );
      draw.font = "16px sans-serif";
      draw.fillText(
        fixturePhase === "continue"
          ? "Finish the provider’s account check before testing a model."
          : "This sample page does not submit consent or personal data.",
        68,
        152,
      );
      draw.fillStyle = "#2859ac";
      draw.beginPath();
      draw.roundRect(68, 180, 260, 50, 8);
      draw.fill();
      draw.fillStyle = "#fff";
      draw.font = "600 17px sans-serif";
      draw.fillText(
        fixturePhase === "continue" ? "Continue with Google" : "Complete fixture check",
        86,
        211,
      );
      const { data } = draw.getImageData(0, 0, frameWidth, frameHeight);
      let bytes = "";
      for (let offset = 0; offset < data.length; offset += 4) {
        bytes += String.fromCharCode(data[offset]!, data[offset + 1]!, data[offset + 2]!, 0);
      }
      return btoa(bytes);
    },
    { fixturePhase: phase, frameWidth: width, frameHeight: height },
  );
  const header = Buffer.alloc(16);
  header.writeUInt16BE(1, 2); // One raw framebuffer rectangle.
  header.writeUInt16BE(width, 8);
  header.writeUInt16BE(height, 10);
  const bytes = Buffer.concat([header, Buffer.from(encoded, "base64")]);
  const packets: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += 48 * 1024) {
    packets.push(bytes.subarray(offset, offset + 48 * 1024));
  }
  return packets;
}

function rfbHandshake() {
  const init = Buffer.alloc(24);
  init.writeUInt16BE(width, 0);
  init.writeUInt16BE(height, 2);
  init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0], 4);
  return [Buffer.from("RFB 003.008\n"), Buffer.of(1, 1), Buffer.alloc(4), init];
}

suite.define(() => {
  it("completes the provider action inline, checks again, and starts a Guarded chat without reauth", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "light", reducedMotion: "reduce" },
      async ({ page, context }) => {
        const unexpectedVendorRequests: string[] = [];
        await context.route(
          /^https?:\/\/(?:accounts\.google\.com|(?:[a-z0-9-]+\.)*antigravity\.google)(?::\d+)?\//i,
          (route) => {
            unexpectedVendorRequests.push(new URL(route.request().url()).hostname);
            return route.abort();
          },
        );
        const [continuationFrame, verificationFrame] = await Promise.all([
          syntheticVerificationPage(page, "continue"),
          syntheticVerificationPage(page, "verify"),
        ]);
        const signInDone = Promise.withResolvers<void>();
        let wakeRead = Promise.withResolvers<void>();
        const packets = [...rfbHandshake(), ...continuationFrame];
        let phase: "continue" | "verify" | "done" = "continue";
        const attachedViewers = new Set<string>();
        let firstPoll = true;
        let wizardId: string | undefined;
        let approvedTests = 0;
        const actionRequests: string[] = [];
        const keys = [Buffer.from([4, 1, 0, 0, 0, 0, 255, 13])];
        const choice = (id: string, message: string, label: string) => ({
          done: false,
          status: "running",
          step: { id, type: "select", message, options: [{ value: id, label }] },
        });
        const gateway = await installMockGateway(
          page,
          {
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "models.authLogin",
              "wizard.next",
              viewerMethod,
              "sessions.create",
            ],
            methodResponses: {
              "models.list": { models: [] },
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: [
                  {
                    provider,
                    apiKeySupported: false,
                    quickApiKeySetup: false,
                    loginOptions: [
                      {
                        id: provider + "/antigravity-personal",
                        brandId: provider,
                        groupLabel: "Google Antigravity",
                        label: "Google Antigravity (personal)",
                        kind: "oauth",
                        featured: true,
                        requiresSetup: true,
                      },
                    ],
                  },
                ],
              },
              "sessions.create": {
                key: "agent:main:inline-fixture",
                entry: { sessionId: "inline-fixture" },
              },
            },
          },
          {
            requestHandlers: {
              "models.authLogin": (params) => {
                expect(wizardId).toBeUndefined();
                wizardId = (params as { sessionId: string }).sessionId;
                return { done: false, status: "running" };
              },
              "wizard.next": async (params) => {
                const request = params as {
                  sessionId: string;
                  answer?: { value?: string | boolean };
                };
                expect(request.sessionId).toBe(wizardId);
                if (firstPoll) {
                  firstPoll = false;
                  return {
                    done: false,
                    status: "running",
                    step: {
                      id: "private-provider-browser",
                      type: "progress",
                      executor: "gateway",
                      message: "Continue in the private Antigravity setup viewer.",
                      privateSetupViewer: "fixture-sign-in-viewer",
                    },
                  };
                }
                if (request.answer?.value === "test") {
                  approvedTests++;
                  expect(actionRequests).toEqual(["sign-in", "open-verification", "verify"]);
                  return {
                    done: true,
                    status: "done",
                    modelActivation: {
                      modelRef,
                      modelName: "Example Antigravity model",
                      starterPermissionMode: "guarded",
                    },
                  };
                }
                if (request.answer?.value === true) {
                  expect(phase).toBe("done");
                  return choice(
                    "test",
                    "OpenClaw sends one short test prompt to Google, without tools or chat history.",
                    "Test model and finish",
                  );
                }
                if (request.answer?.value === "continue") {
                  expect(phase).toBe("verify");
                  actionRequests.push("open-verification");
                  packets.push(...rfbHandshake(), ...verificationFrame);
                  const verifyStep = choice(
                    "recheck",
                    "Complete Google verification in the private viewer, then check the same sign-in.",
                    "Check again",
                  );
                  return {
                    ...verifyStep,
                    step: {
                      ...verifyStep.step,
                      executor: "client",
                      privateSetupViewer: "fixture-verification-viewer",
                      options: [{ value: true, label: "Check again" }],
                    },
                  };
                }
                await signInDone.promise;
                return choice(
                  "continue",
                  "You’re signed in. Google Antigravity requires account verification.",
                  "Continue with Google",
                );
              },
              [viewerMethod]: async (params) => {
                const request = params as WizardPrivateSetupViewerParams;
                const isSignIn = request.sessionId === "fixture-sign-in-viewer";
                expect(isSignIn || request.sessionId === "fixture-verification-viewer").toBe(true);
                if (request.operation === "open") {
                  expect(attachedViewers.has(request.sessionId)).toBe(false);
                  attachedViewers.add(request.sessionId);
                  return {};
                }
                if (request.operation === "read") {
                  if (!packets.length && (isSignIn ? phase === "continue" : phase === "verify")) {
                    await wakeRead.promise;
                  }
                  if (isSignIn && phase !== "continue") {
                    return { closed: true };
                  }
                  const packet = packets.shift();
                  return packet ? { data: packet.toString("base64") } : { closed: true };
                }
                if (
                  request.operation === "write" &&
                  keys.some((key) => Buffer.from(request.data, "base64").includes(key))
                ) {
                  if (!packets.length && phase === "continue") {
                    expect(isSignIn).toBe(true);
                    actionRequests.push("sign-in");
                    phase = "verify";
                    wakeRead.resolve();
                    wakeRead = Promise.withResolvers<void>();
                    signInDone.resolve();
                  } else if (!packets.length && phase === "verify") {
                    expect(isSignIn).toBe(false);
                    actionRequests.push("verify");
                    phase = "done";
                    wakeRead.resolve();
                  }
                }
                return {};
              },
            },
          },
        );
        try {
          await page.goto(suite.server.baseUrl + "settings/model-providers");
          await page.locator("[data-models-catalog-search]").fill("Antigravity");
          await page.locator('[data-models-catalog-provider="antigravity-native"] button').click();
          const dialog = page.locator(".model-setup-wizard");
          const canvas = dialog.locator(".wizard-step__private-viewer canvas");
          const color = () =>
            canvas.evaluate((node: HTMLCanvasElement) =>
              Array.from(node.getContext("2d")!.getImageData(8, 8, 1, 1).data),
            );
          await expect.poll(color).toEqual([237, 242, 250, 255]);
          expect(await dialog.getByRole("button", { name: "Test model and finish" }).count()).toBe(
            0,
          );
          await canvas.click({ position: { x: 12, y: 12 } });
          await canvas.press("Enter");
          const openVerification = dialog.getByRole("button", {
            name: "Continue with Google",
            exact: true,
          });
          await openVerification.waitFor();
          await capture("antigravity-inline-before.png", dialog);
          await openVerification.click();
          await expect.poll(color).toEqual([234, 246, 239, 255]);
          expect(context.pages()).toHaveLength(1);
          expect(await gateway.getRequests(viewerMethod, { operation: "open" })).toHaveLength(2);
          await capture("antigravity-inline-verification.png", dialog);
          await canvas.click({ position: { x: 12, y: 12 } });
          await canvas.press("Enter");
          const recheck = dialog.getByRole("button", { name: "Check again", exact: true });
          await recheck.click();
          expect(approvedTests).toBe(0);
          await dialog.getByRole("button", { name: "Test model and finish", exact: true }).click();
          const starter = dialog.getByRole("button", {
            name: "Start a new chat with Example Antigravity model",
          });
          await starter.waitFor();
          await capture("antigravity-inline-ready.png", dialog);
          await starter.click();
          expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
            model: modelRef,
            permissionMode: "guarded",
          });
          expect(await gateway.getRequests("models.authLogin")).toHaveLength(1);
          expect(context.pages()).toHaveLength(1);
          expect(approvedTests).toBe(1);
          expect(unexpectedVendorRequests).toEqual([]);
        } finally {
          phase = "done";
          wakeRead.resolve();
          signInDone.resolve();
        }
      },
    );
  });
});
