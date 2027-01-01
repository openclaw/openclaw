import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { getControlUiContextHandle } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { closeReturnedProviderCatalog } from "./model-providers.test-support.ts";
import {
  activationFailure,
  button,
  candidate,
  expectCount,
  expectFocused,
  expectRequestCounts,
  makeDetection,
  runningStep,
  runningWizard,
  setupContext,
  setupRpc as rpc,
} from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway, openModelSetup } from "./model-setup.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Model Setup activation feedback mocked Gateway E2E",
  startServerBeforeBrowser: true,
});

async function viewportIntersection(target: Locator): Promise<number> {
  return target.evaluate(
    (element) =>
      new Promise<number>((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(entry!.intersectionRatio);
        });
        observer.observe(element);
      }),
  );
}

suite.define(() => {
  it.each(["manual", "detected"])(
    "returns a confirmed %s activation refusal to discovery",
    async (entry) => {
      await suite.withPage(
        setupContext({ viewport: { width: 390, height: 844 } }),
        async ({ page }) => {
          const message = "OpenClaw setup is already in progress; try again when it finishes.";
          const gateway = await installSetupGateway(page, {
            featureMethods: [rpc.detect, rpc.activate, rpc.next, rpc.cancel],
            methodResponses: {
              [rpc.detect]: makeDetection(
                entry === "manual"
                  ? { manualProviders: [{ id: "openai", label: "OpenAI" }] }
                  : {
                      candidates: [
                        candidate("provider-auto:local", "Local model", "local/example"),
                      ],
                    },
              ),
              [rpc.activate]: {
                __mockError: {
                  code: "UNAVAILABLE",
                  message,
                  retryable: true,
                  details: { code: "SETUP_ADMISSION_BUSY" },
                },
              },
            },
          });
          await page.goto(suite.server.baseUrl + "settings/model-setup?firstRun=1");
          await openModelSetup(page);
          const discovery = page.getByRole("dialog");
          const key = discovery.locator('input[type="password"]');
          let activate: Locator;
          if (entry === "manual") {
            await page.locator('[data-models-catalog-provider="manual:openai"] button').click();
            await discovery.locator(".model-setup-provider-select__trigger").click();
            await discovery.locator('[data-manual-provider="openai"]').click();
            await key.fill("synthetic-refused-draft");
            activate = button(discovery, "Connect & verify");
          } else {
            activate = discovery.locator('button[data-candidate-kind="provider-auto:local"]');
          }
          await activate.click();
          expect((await gateway.waitForRequest(rpc.activate)).params).toMatchObject(
            entry === "manual"
              ? { kind: "api-key", authChoice: "openai", apiKey: "synthetic-refused-draft" }
              : { kind: "provider-auto:local", modelRef: "local/example" },
          );
          const toast = page.getByRole("dialog").locator("openclaw-toast-host").getByRole("alert");
          await toast.filter({ hasText: message }).waitFor();
          expect(await page.locator(".model-setup__dialogs openclaw-modal-dialog").count()).toBe(0);
          expect(await page.getByRole("alert").filter({ hasText: message }).count()).toBe(1);
          if (entry === "manual") {
            expect(await key.inputValue()).toBe("synthetic-refused-draft");
          }
          expect(await activate.isEnabled()).toBe(true);
          await expectFocused(entry === "manual" ? key : activate);
          await expectRequestCounts(gateway, { [rpc.activate]: 1, [rpc.next]: 0, [rpc.cancel]: 0 });
        },
      );
    },
  );

  it("bootstraps chat after leaving Models discovery despite unavailable auth status", async () => {
    await suite.withPage(
      setupContext({ viewport: { width: 1280, height: 800 } }),
      async ({ page }) => {
        const ready = "The existing chat is ready.";
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        const gateway = await installSetupGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, rpc.detect],
          heldMethods: [rpc.detect],
          historyMessages: [{ role: "assistant", content: [{ type: "text", text: ready }] }],
          methodResponses: {
            [rpc.detect]: makeDetection(),
            "models.authStatus": {
              __mockError: {
                code: "UNAVAILABLE",
                message: "Model authentication status is unavailable.",
                retryable: false,
              },
            },
          },
        });
        await openModelSetup(page, suite.server.baseUrl);
        await gateway.waitForRequest(rpc.detect);
        await page.getByRole("dialog").getByRole("status").waitFor();
        const initialContext = await getControlUiContextHandle(page);
        await page.waitForFunction(
          (context) => context.gateway.snapshot.client?.recoveryScopeReady,
          initialContext,
        );
        const connectionOwner = await initialContext.evaluateHandle((context) => {
          const client = context.gateway.snapshot.client!;
          return { client, recoveryScope: client.recoveryScope };
        });
        await initialContext.dispose();
        expect(await gateway.getRequests("chat.startup")).toHaveLength(0);
        expect(await gateway.getRequests("sessions.messages.subscribe")).toHaveLength(0);
        await button(page.locator("[data-models-catalog]"), "Close provider setup").click();
        await page.getByRole("button", { name: "Back to app" }).click();
        await gateway.waitForRequest("sessions.messages.subscribe");
        await gateway.waitForRequest("models.authStatus");
        await page.getByText(ready, { exact: true }).waitFor();

        await page.goBack();
        await openModelSetup(page);
        await page.locator('.oc-dialog__header h2:text-is("Add a provider")').waitFor();
        await gateway.waitForRequest(rpc.detect, { after: 1 });
        await gateway.resolveDeferred(rpc.detect);
        await page.locator(".model-provider-catalog__refresh").waitFor();
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(2);
        await button(page.locator("[data-models-catalog]"), "Close provider setup").click();
        await page.getByRole("button", { name: "Back to app" }).click();
        await page.getByText(ready, { exact: true }).waitFor();
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await expect.poll(() => composer.isEnabled()).toBe(true);
        await composer.fill("Continue after setup.");
        await button(page, "Send message").click();
        const sent = await gateway.waitForRequest("chat.send");
        const params = asOptionalRecord(sent.params);
        expect(params).toMatchObject({
          message: "Continue after setup.",
          idempotencyKey: expect.any(String),
        });
        await gateway.emitChatFinal({
          runId: String(params?.idempotencyKey),
          text: "Chat remains usable.",
        });
        await page.getByRole("paragraph").filter({ hasText: "Chat remains usable." }).waitFor();
        expect(await gateway.getRequests("connect")).toHaveLength(1);
        const currentContext = await getControlUiContextHandle(page);
        expect(
          await currentContext.evaluate((context, { client, recoveryScope }) => {
            return {
              sameClient: context.gateway.snapshot.client === client,
              recoveryReady: client.recoveryScopeReady,
              sameRecoveryScope: client.recoveryScope === recoveryScope,
            };
          }, connectionOwner),
        ).toEqual({ sameClient: true, recoveryReady: true, sameRecoveryScope: true });
        await currentContext.dispose();
        await connectionOwner.dispose();
        expect(pageErrors).toEqual([]);
      },
    );
  });

  it.each([
    ["manual", 1080],
    ["candidate", 1280],
  ] as const)(
    "shows %s activation feedback in a modal and restores focus after closing",
    async (entry, width) => {
      await suite.withPage(setupContext({ viewport: { width, height: 720 } }), async ({ page }) => {
        const gateway = await installSetupGateway(page, {
          featureMethods: [rpc.detect, rpc.activate, rpc.next],
          methodResponses: {
            [rpc.next]: activationFailure("HTTP 401", "auth"),
            [rpc.detect]: makeDetection({
              candidates:
                entry === "candidate"
                  ? Array.from({ length: 25 }, (_, i) =>
                      candidate("provider-auto:local", `Local ${i + 1}`, `local/model-${i + 1}`),
                    )
                  : [],
              manualProviders: [{ id: "openai", label: "OpenAI", brandId: "openai" }],
              authOptions: ["OpenAI", "OpenRouter", "xAI"].map((label) => ({
                id: label,
                label,
                kind: "oauth",
                featured: true,
              })),
            }),
          },
        });
        if (entry === "manual") {
          await page.goto(`${suite.server.baseUrl}settings/model-setup?firstRun=1`);
          await page.locator("[data-models-add-provider]").click();
        } else {
          await openModelSetup(page, suite.server.baseUrl);
        }
        const setup = page.getByRole("dialog");
        const input = setup.locator('input[type="password"]');
        const scrollContainer = page.locator("[data-models-catalog] > .model-setup-wizard__body");
        let activate: Locator;
        if (entry === "manual") {
          await page.locator('[data-models-catalog-provider="manual:openai"] button').click();
          await input.fill("invalid-test-key");
          activate = setup.locator(".model-setup__manual .btn.primary");
        } else {
          activate = setup.locator(
            '[data-models-catalog-provider="candidate:provider-auto:local:local/model-25"] button',
          );
          await activate.scrollIntoViewIfNeeded();
          expect(await scrollContainer.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        }
        await gateway.deferNext(rpc.activate);
        await activate.click();
        const request = await gateway.waitForRequest(rpc.activate);
        expect(request.params).toMatchObject(
          entry === "manual"
            ? { kind: "api-key", authChoice: "openai", apiKey: "invalid-test-key" }
            : { kind: "provider-auto:local", modelRef: "local/model-25" },
        );
        const dialog = page.locator("openclaw-modal-dialog");
        const progress = dialog.getByRole("status");
        await progress.waitFor();
        expect(await progress.count()).toBe(1);
        expect.soft(await viewportIntersection(progress)).toBeGreaterThan(0.99);

        await gateway.resolveDeferred(rpc.activate, runningWizard("activation-session"));
        const failure = dialog.getByRole("alert");
        await failure.waitFor();
        expect(await failure.count()).toBe(1);
        expect(await failure.textContent()).toContain("HTTP 401");
        expect.soft(await viewportIntersection(failure)).toBeGreaterThan(0.99);
        expect(await dialog.textContent()).not.toContain("invalid-test-key");
        const terminalFrame = await takeControlUiScreenshotFrame(page, setup, [failure], {
          animations: "disabled",
        });
        await writeFile(
          path.join(suite.artifactDir, `recovery-feedback-${entry}.png`),
          terminalFrame.png,
        );
        const dismiss = dialog
          .locator("openclaw-modal-actions")
          .getByRole("button", { name: "Close", exact: true });
        await expectFocused(dismiss);
        await page.keyboard.press("Enter");
        await expectCount(page.locator("[data-models-catalog]"), 1);
        await expectCount(dialog.getByRole("alert"), 0);
        if (entry === "manual") {
          expect(await input.inputValue()).toBe("invalid-test-key");
          await expectFocused(input);
          await input.fill("another-invalid-test-key");
        } else {
          await expectFocused(activate);
          await page.locator("[data-models-catalog-search]").fill("Local 25");
        }
        const returned = await takeControlUiScreenshotFrame(
          page,
          setup,
          [entry === "manual" ? input : activate],
          { animations: "disabled" },
        );
        await writeFile(path.join(suite.artifactDir, `recovery-return-${entry}.png`), returned.png);
        await dialog.getByRole("button", { name: "Close provider setup", exact: true }).click();
        if (entry === "manual") {
          await closeReturnedProviderCatalog(page);
        }
        await expectCount(page.getByRole("dialog"), 0);
        await expectFocused(page.locator("[data-models-add-provider]"));
        expect(await gateway.getRequests(rpc.activate)).toHaveLength(1);
      });
    },
  );

  it.each(["provider timeout", "request rejection"])(
    "shows pending and %s for a prepared idle model absent from detection",
    async (outcome) => {
      await suite.withPage(
        setupContext({ viewport: { width: 1080, height: 480 } }),
        async ({ page }) => {
          const timeoutMessage = "The model did not finish the setup test in time.";
          const gateway = await installSetupGateway(page, {
            featureMethods: [rpc.detect, rpc.prepare, rpc.activate, rpc.next],
            methodResponses: {
              [rpc.detect]: makeDetection({
                prepareOptions: [
                  { id: "ollama", label: "Ollama", actionLabel: "Choose connection" },
                ],
              }),
              [rpc.prepare]: runningWizard("idle-model-prepare"),
              [rpc.next]: {
                sequence: [
                  runningStep("ollama-mode", "select", "Ollama mode", {
                    options: [{ value: "local-only", label: "Local only" }],
                  }),
                  runningStep("ollama-base-url", "text", "Ollama base URL", {
                    initialValue: "http://127.0.0.1:11434",
                  }),
                  { done: true, status: "done", preparedModelRef: "ollama/qwen3:4b" },
                ],
              },
            },
          });
          await page.goto(`${suite.server.baseUrl}settings/model-setup?firstRun=1`);
          await page.locator("[data-models-add-provider]").click();
          const setup = page.getByRole("dialog");
          const choose = setup.locator('button[data-prepare-choice="ollama"]');
          await choose.click();
          expect((await gateway.waitForRequest(rpc.prepare)).params).toMatchObject({
            authChoice: "ollama",
          });
          await button(page, "Local only").click();
          await expect
            .poll(() => page.getByLabel("Ollama base URL").inputValue())
            .toBe("http://127.0.0.1:11434");
          await gateway.deferNext(rpc.activate);
          await button(page, "Submit").click();
          expect((await gateway.waitForRequest(rpc.activate)).params).toEqual({
            kind: "provider-auto:ollama",
            modelRef: "ollama/qwen3:4b",
            agentId: "main",
            sessionId: expect.any(String),
          });
          await expectCount(page.locator("openclaw-modal-dialog"), 1);
          const dialog = page.locator("openclaw-modal-dialog");
          const progress = dialog.getByRole("status");
          await progress.waitFor();
          expect.soft(await viewportIntersection(progress)).toBeGreaterThan(0.99);
          expect.soft(await progress.count()).toBe(1);
          if (await progress.count()) {
            expect(await progress.isVisible()).toBe(true);
            expect(await progress.textContent()).toContain("Checking your model setup");
          }

          if (outcome === "provider timeout") {
            await gateway.setMethodResponse(rpc.next, activationFailure(timeoutMessage, "timeout"));
            await gateway.resolveDeferred(rpc.activate, runningWizard("activation-session"));
          } else {
            await gateway.rejectDeferred(rpc.activate, {
              code: "UNAVAILABLE",
              message: timeoutMessage,
            });
          }
          await expectCount(dialog.getByRole("status"), 0);
          const failure = dialog.getByRole("alert").filter({ hasText: timeoutMessage });
          expect.soft(await viewportIntersection(failure)).toBeGreaterThan(0.99);
          expect(await failure.count()).toBe(1);
          expect(await failure.isVisible()).toBe(true);
          expect((await failure.textContent())?.trim()).toBe(timeoutMessage);
          await button(dialog, "Close").click();
          await openModelSetup(page);
          await expectCount(page.locator("[data-models-catalog]"), 1);
          if (outcome === "request rejection") {
            await setup.getByText(/The previous activation is unresolved/u).waitFor();
          }
          expect(await choose.isEnabled()).toBe(outcome === "provider timeout");
          expect(await setup.locator("[data-candidate-kind]").count()).toBe(0);
          expect(await page.locator(".model-setup-success").count()).toBe(0);
          expect(new URL(page.url()).pathname).toBe("/settings/model-providers");
          await expectRequestCounts(gateway, { [rpc.activate]: 1, "config.set": 0 });
          const next = await gateway.getRequests(rpc.next);
          expect(next).toHaveLength(outcome === "provider timeout" ? 4 : 3);
          expect(next[1]?.params).toMatchObject({
            answer: { stepId: "ollama-mode", value: "local-only" },
          });
          expect(next[2]?.params).toMatchObject({
            answer: { stepId: "ollama-base-url", value: "http://127.0.0.1:11434" },
          });
        },
      );
    },
  );
});
