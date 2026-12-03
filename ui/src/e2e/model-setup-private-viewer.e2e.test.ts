import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import type { WizardPrivateSetupViewerParams } from "../../../packages/gateway-protocol/src/schema/wizard.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  makeDetection,
  providerLogin,
  runningWizard,
  setupContext,
  setupRpc,
} from "./model-setup-fixtures.test-support.ts";
import { openModelSetup } from "./model-setup.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI private RFB setup viewer",
  startServerBeforeBrowser: true,
});
const viewerMethod = "openclaw.setup.viewer";
const featureMethods = [
  "config.get",
  "config.patch",
  "models.authStatus",
  "models.list",
  setupRpc.detect,
  setupRpc.activate,
  setupRpc.auth,
  setupRpc.next,
  setupRpc.cancel,
  viewerMethod,
];
const discoveryResponses = {
  "models.authStatus": { ts: 1, providers: [], providerCapabilities: [] },
};

async function capture(name: string, modal: Locator) {
  if (process.env.OPENCLAW_UI_E2E_RECORD !== "1") {
    return;
  }
  const page = modal.page();
  const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [modal], {
    elements: [modal],
    animations: "disabled",
  });
  await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
}

function syntheticRfb() {
  const width = 320;
  const height = 160;
  const serverInit = Buffer.from([
    0x01,
    0x40,
    0,
    height,
    32,
    24,
    0,
    1,
    0,
    255,
    0,
    255,
    0,
    255,
    16,
    8,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
  const rect = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0x01, 0x40, 0, height, 0, 0, 0, 0]);
  const pixels = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const offset = (row * width + col) * 4;
      const card = row > 38 && row < 124 && col > 68 && col < width - 68;
      pixels[offset] = card ? 202 : 102;
      pixels[offset + 1] = card ? 170 : 68;
      pixels[offset + 2] = card ? 60 : 36;
    }
  }
  const framebuffer = Buffer.concat([rect, pixels]);
  const frames = [
    Buffer.from("RFB 003.008\n"),
    Buffer.of(1, 1),
    Buffer.alloc(4),
    serverInit,
    ...Array.from({ length: Math.ceil(framebuffer.length / 49152) }, (_, index) =>
      framebuffer.subarray(index * 49152, (index + 1) * 49152),
    ),
  ];
  return { frames, width, height };
}

suite.define(() => {
  it("pairs in external tabs and rechecks from the same Models dialog", async () => {
    await suite.withPage(
      setupContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" }),
      async ({ page }) => {
        // Chromium still opens a real tab, but all provider navigation is synthetic.
        const signIn = "https://accounts.google.com/o/oauth2/auth?state=synthetic";
        const verify = "https://accounts.google.com/v3/signin/continue?state=synthetic";
        await page
          .context()
          .route("https://accounts.google.com/**", (route) =>
            route.fulfill({ contentType: "text/plain", body: "Synthetic Google account step" }),
          );
        let testRequested = false;
        const steps = [
          {
            id: "code",
            type: "text",
            sensitive: true,
            externalUrl: signIn,
            message: "Enter the one-time code shown after signing in to Google.",
          },
          {
            id: "eligibility",
            type: "select",
            message: "Google Antigravity hasn’t cleared verification yet.",
            options: [{ value: "verify", label: "Verify with Google" }],
          },
          {
            id: "recheck",
            type: "select",
            externalUrl: verify,
            message: "Finish verification in your browser, then return to Models.",
            options: [{ value: "retry", label: "Check again" }],
          },
          {
            id: "test",
            type: "select",
            message: "Test the selected model?",
            options: [{ value: "test", label: "Test model and finish" }],
          },
        ];
        const gateway = await installMockGateway(
          page,
          {
            featureMethods,
            methodResponses: {
              ...discoveryResponses,
              [setupRpc.detect]: makeDetection({
                authOptions: [
                  { ...providerLogin, kind: "oauth", label: "Google Antigravity (personal)" },
                ],
              }),
              [setupRpc.auth]: runningWizard(),
              [setupRpc.cancel]: { status: "cancelled" },
            },
          },
          {
            requestHandlers: {
              [setupRpc.next]: (params) => {
                const answer = (params as { answer?: { stepId: string; value: string } }).answer;
                if (answer?.stepId === "test") {
                  testRequested = true;
                }
                const index = answer ? steps.findIndex((step) => step.id === answer.stepId) + 1 : 0;
                return {
                  done: false,
                  status: "running",
                  step: { executor: "client", ...steps[index] },
                };
              },
            },
          },
        );
        await openModelSetup(page, suite.server.baseUrl);
        await page.locator('[data-auth-choice="provider-login"] button').click();
        const dialog = page.locator("openclaw-modal-dialog .model-setup-wizard");
        const code = dialog.locator('input[type="password"]');
        await code.waitFor();
        expect(await dialog.getByText(/then choose Continue/i).count()).toBe(0);
        await expect
          .poll(() =>
            page
              .context()
              .pages()
              .some((tab) => tab.url() === signIn),
          )
          .toBe(true);
        await capture("after-browser-code", dialog);
        await code.fill("synthetic-code");
        await code.press("Enter");
        await dialog.getByRole("button", { name: "Verify with Google" }).click();
        const recheck = dialog.getByRole("button", { name: "Check again" });
        await recheck.waitFor();
        // Auto-open may be blocked after the asynchronous RPC. The link always
        // remains a user-initiated fallback on the same step.
        const link = dialog.locator('a[target="_blank"]').filter({ hasText: "Open" });
        expect(await link.getAttribute("href")).toBe(verify);
        await capture("after-external-verification", dialog);
        await recheck.click();
        await dialog.getByRole("button", { name: "Test model and finish" }).waitFor();
        const requests = (await gateway.getRequests(setupRpc.next)).map(
          ({ params }) =>
            params as { sessionId: string; answer?: { stepId: string; value: string } },
        );
        expect(new Set(requests.map(({ sessionId }) => sessionId)).size).toBe(1);
        expect(requests.flatMap(({ answer }) => (answer ? [answer] : []))).toEqual([
          { stepId: "code", value: "synthetic-code" },
          { stepId: "eligibility", value: "verify" },
          { stepId: "recheck", value: "retry" },
        ]);
        expect(testRequested).toBe(false);
        expect(await gateway.getRequests(viewerMethod)).toHaveLength(0);
      },
    );
  });

  it.each(["before", "viewer"] as const)("shows the provider setup %s state", async (variant) => {
    await suite.withPage(
      setupContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" }),
      async ({ page }) => {
        const { frames, width, height } = syntheticRfb();
        const opener = Promise.withResolvers<void>();
        const pendingRead = Promise.withResolvers<Record<string, unknown>>();
        const pendingWizard = Promise.withResolvers<Record<string, unknown>>();
        const input: Buffer[] = [];
        let rendered = false;
        const gateway = await installMockGateway(
          page,
          {
            featureMethods,
            methodResponses: {
              ...discoveryResponses,
              [setupRpc.detect]: makeDetection({
                authOptions: [
                  { ...providerLogin, kind: variant === "viewer" ? "oauth" : "custom" },
                ],
              }),
              [setupRpc.auth]: runningWizard(),
              [setupRpc.cancel]: { status: "cancelled" },
            },
          },
          {
            requestHandlers: {
              [setupRpc.next]: (params) => {
                if (rendered) {
                  return pendingWizard.promise;
                }
                rendered = true;
                return {
                  done: false,
                  status: "running",
                  step: {
                    id: "synthetic-viewer",
                    executor: "gateway",
                    type: "progress",
                    message:
                      variant === "before"
                        ? "Complete sign-in in your browser."
                        : "Complete sign-in in the private setup viewer.",
                    ...(variant === "viewer"
                      ? { privateSetupViewer: (params as { sessionId: string }).sessionId }
                      : {}),
                  },
                };
              },
              [viewerMethod]: async (params) => {
                const request = params as WizardPrivateSetupViewerParams;
                if (request.operation === "open") {
                  await opener.promise;
                } else if (request.operation === "read") {
                  const frame = frames.shift();
                  return frame ? { data: frame.toString("base64") } : pendingRead.promise;
                } else if (request.operation === "write") {
                  input.push(Buffer.from(request.data, "base64"));
                }
                return {};
              },
            },
          },
        );
        try {
          await openModelSetup(page, suite.server.baseUrl);
          await page.locator('[data-auth-choice="provider-login"] button').click();
          const dialog = page.locator("openclaw-modal-dialog .model-setup-wizard");
          if (variant === "before") {
            await dialog.getByText("Complete sign-in in your browser.", { exact: true }).waitFor();
            expect(await gateway.getRequests(viewerMethod)).toHaveLength(0);
            await capture("before-generic-wait", dialog);
            return;
          }
          await dialog.getByText("Opening the private sign-in viewer…", { exact: true }).waitFor();
          await expect.poll(() => page.context().pages().length).toBe(1);
          const start = await gateway.waitForRequest(setupRpc.auth);
          const sessionId = (start.params as { sessionId: string }).sessionId;
          await gateway.waitForRequest(viewerMethod, {
            match: { operation: "open", sessionId },
            exactParams: true,
          });
          await capture("after-opening", dialog);
          opener.resolve();
          const canvas = dialog.locator(".wizard-step__private-viewer canvas");
          await expect
            .poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width))
            .toBe(width);
          expect(await canvas.evaluate((element: HTMLCanvasElement) => element.height)).toBe(
            height,
          );
          await expect
            .poll(() =>
              canvas.evaluate((element: HTMLCanvasElement) => [
                ...(element.getContext("2d")?.getImageData(160, 80, 1, 1).data ?? []),
              ]),
            )
            .toEqual([202, 170, 60, 255]);
          expect(await canvas.getAttribute("tabindex")).toBe("0");
          await capture("after-connected", dialog);
          await canvas.click();
          await canvas.press("a");
          await expect
            .poll(() =>
              input.some((chunk) => chunk.includes(Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]))),
            )
            .toBe(true);
          pendingRead.resolve({ closed: true });
          await dialog.getByText("The private sign-in viewer closed.", { exact: true }).waitFor();
          await capture("after-closed", dialog);
          expect(await gateway.getRequests(viewerMethod, { operation: "close" })).toHaveLength(0);
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          await gateway.waitForRequest(setupRpc.cancel, {
            match: { sessionId },
            exactParams: true,
          });
        } finally {
          opener.resolve();
          pendingRead.resolve({});
          pendingWizard.resolve({ done: true, status: "cancelled" });
        }
      },
    );
  });
});
