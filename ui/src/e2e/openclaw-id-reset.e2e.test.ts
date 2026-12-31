import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.ts";
import type { ResetStatus } from "../../../src/shared/openclaw-id-reset.ts";
import {
  createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { requireRecord } from "./chat-flow.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "OpenClaw ID reset" });
const hostname = "studio-test.claws.example.test";
const approval = {
  code: "2345ABCD",
  approveUrl: "https://id.example.test/reset",
  expiresAtMs: Date.UTC(2030, 0, 1, 9, 30),
};

suite.define(() => {
  it.each([1280, 400])("shows the impact and follows owner approval at %i px", async (width) => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width, height: width === 400 ? 720 : 840 },
      },
      async ({ page }) => {
        const link = { linked: false };
        const scenario = {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "openclawId.status",
            "openclawId.authority",
            "openclawId.reset",
          ],
          methodResponses: {
            "openclawId.status": {
              status: { state: "on" },
              channel: "local_operator",
              remoteAccessSetup: "local",
              accountSignIn: "popup",
              owner: true,
              connection: { kind: "local" },
              link,
              services: {
                issuerUrl: "https://issuer.example.test",
                clientId: "control-ui",
                loaderDomain: "claws.example.test",
              },
            },
            "openclawId.people": { link },
          },
        };
        let status: ResetStatus = { state: "idle" };
        const unknownCommands = { count: 3, endedAccess: "g1" };
        let firstPreview = true;
        const preview = Promise.withResolvers<void>();
        const gateway = await installMockGateway(page, scenario, {
          requestHandlers: {
            "openclawId.status": () => ({
              ...scenario.methodResponses["openclawId.status"],
              ...(status.state === "published" ? { unknownCommands } : {}),
            }),
            "openclawId.reset": async (input) => {
              switch (requireRecord(input).action) {
                case "status":
                  return status;
                case "preview":
                  if (firstPreview) {
                    firstPreview = false;
                    await preview.promise;
                    return {
                      __mockError: { code: "UNAVAILABLE", message: "The Gateway is unavailable." },
                    };
                  }
                  return {
                    impact: {
                      hostname,
                      members: 2,
                      ownerDevices: 3,
                      memberDevices: 4,
                      nodes: 0,
                      openInvites: null,
                      pendingApprovals: 1,
                      scheduledWork: { suspended: 3, retained: 7 },
                    },
                  };
                case "start":
                  status = { state: "waiting_keys", ...approval };
                  return { requestId: "synthetic", ...approval };
                case "cancel":
                  status = { state: "cancelled" };
                  return { cancelled: true };
                default:
                  throw new Error("Unexpected reset action");
              }
            },
          },
        });
        await page.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, (route) =>
          route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              ...createControlUiMockBootstrapConfig(scenario),
              openclawIdEnabled: true,
            }),
          }),
        );
        await page.goto(new URL("new", suite.server.baseUrl).href);
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().ready);
        if (width === 400) {
          await navigationDrawerToggle(page).click();
        }
        await page.locator("openclaw-app-sidebar:visible .sidebar-identity-card").click();
        const entry = page.locator('[data-value="openclaw-id:reset"]');
        await entry.waitFor();
        const capture = async (name: string) => {
          if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
            await page.screenshot({
              path: `${suite.artifactDir}/${width}-${name}.png`,
              animations: "disabled",
            });
          }
        };
        await capture("menu");
        await entry.click();
        const dialog = page.getByRole("dialog", { name: "Reset remote access" });
        const check = async (name: string, text: string) => {
          await dialog.getByText(text, { exact: false }).first().waitFor();
          const close = dialog.getByRole("button", { name: "Close", exact: true });
          expect(
            await close.evaluate(
              (node) => node.getBoundingClientRect().bottom <= window.innerHeight,
            ),
          ).toBe(true);
          expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
          await capture(name);
        };
        await check("loading", "Checking remote access");
        preview.resolve();
        await check("error", "Couldn’t confirm the reset status");
        await dialog.getByRole("button", { name: "Check status" }).click();
        await check("impact", "Schedules stopped");
        const start = dialog.getByRole("button", { name: "Start reset" });
        expect(await start.isDisabled()).toBe(true);
        const begin = async () => {
          await dialog.getByRole("checkbox").check();
          await start.click();
          await dialog.getByText(approval.code).waitFor();
        };
        await begin();
        await check("waiting_keys", approval.approveUrl);
        await dialog.getByRole("button", { name: "Cancel reset" }).click();
        await check("cancelled", "reset was cancelled");
        for (const [state, text] of [
          ["expired", "reset request expired"],
          ["failed", "reset failed"],
          ["keys", "Preparing the reset"],
          ["planned", "Approve the reset on"],
          ["approved", "Reset approved"],
          ["committing", "Applying the reset"],
          ["publication_pending", "Remote access stays closed"],
          ["published", "3 background commands are still running"],
        ] as const) {
          if (["cancelled", "expired", "failed"].includes(status.state)) {
            await dialog.getByRole("button", { name: "Retry" }).click();
            await begin();
          }
          status = state === "published" ? { state, unknownCommands } : { state };
          await gateway.emitGatewayEvent("openclawId.people.changed", {});
          await check(state, text);
        }
        await dialog.getByRole("button", { name: "Close" }).click();
        await dialog.waitFor({ state: "hidden" });
        if (width === 400 && !(await page.locator(".sidebar-issues-button:visible").count())) {
          await navigationDrawerToggle(page).click();
        }
        await page.locator(".sidebar-issues-button:visible").click();
        const notice = page.locator(
          '#sidebar-issues-panel [data-attention-kind="openClawIdUnknownCommands"]',
        );
        await notice.locator("summary").click();
        const guide = notice.getByRole("link", { name: "How to check and stop them" });
        await guide.waitFor();
        expect(await guide.getAttribute("href")).toBe(
          "https://docs.openclaw.ai/cli/id#check-commands-that-are-still-running",
        );
        await capture("inbox");
      },
    );
  });
});
