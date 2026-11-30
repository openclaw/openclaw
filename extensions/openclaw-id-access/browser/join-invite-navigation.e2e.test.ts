import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eSuite } from "../../../ui/src/e2e/control-ui-e2e-suite.test-support.ts";
import { takeControlUiScreenshotFrame } from "../../../ui/src/test-helpers/control-ui-e2e-screenshot.ts";
import {
  createControlUiMockSameOriginGatewayScript,
  defaultControlUiFeatureMethods,
  startControlUiE2eServer,
} from "../../../ui/src/test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../../../ui/src/test-helpers/control-ui-plugin-e2e.ts";

const suite = createControlUiE2eSuite({
  name: "Join invite navigation",
  startServer: () => startControlUiE2eServer(),
});
const now = 1_800_000_000;
function member(name: string, index: number) {
  const email = name.toLowerCase().replaceAll(" ", ".") + "@example.test";
  return {
    inviteId: "member-" + index,
    label: email,
    role: "viewer",
    status: "pending",
    createdAt: now - 400,
    expiresAt: now + 3600,
    audience: { kind: "email", value: email },
    pending: {
      accountId: "person-" + index,
      devicePub: "ed25519:" + "1".repeat(64),
      peerKey: "iroh:" + "2".repeat(64),
      requestedAt: now - 20 + index,
      decideBy: now + 3600,
      reported: { email, displayName: name, locationHint: "Test region" },
    },
  };
}
suite.define(() => {
  it("keeps the named member or node when opening its request", async () => {
    await suite.withPage(
      {
        viewport: { width: 1200, height: 860 },
        reducedMotion: "reduce",
        serviceWorkers: "block",
        locale: "en-US",
        timezoneId: "UTC",
      },
      async ({ page, context }) => {
        await page.clock.setFixedTime(now * 1000);
        await page.addInitScript(createControlUiMockSameOriginGatewayScript());
        const scenario = {
          openclawIdEnabled: true,
          presenceUsers: [{ self: true, id: "fixture-owner", name: "Fixture Owner" }],
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "openclawId.status",
            "openclawId.people",
          ],
          nativePlugins: [
            {
              pluginId: "openclaw-id-access",
              rootDir: path.resolve("extensions/openclaw-id-access"),
              source: "./browser/index.tsx",
            },
          ],
          operatorScopes: ["operator.admin", "operator.read", "operator.write"],
          methodResponses: {
            "openclawId.status": {
              status: { state: "on" },
              owner: true,
              channel: "local_operator",
              link: { linked: true, clawId: "synthetic-claw" },
              services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
            },
            "openclawId.people": { link: { linked: true, clawId: "synthetic-claw" } },
          },
        };
        const gateway = await installNativePluginMockGateway(page, scenario);
        await page.goto(suite.server.baseUrl + "new");
        await page.locator("openclaw-sidebar-attention:visible").waitFor();
        const devicePub = await page.evaluate(async () => {
          const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
          const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
          await new Promise<void>((resolve, reject) => {
            const open = indexedDB.open("openclaw-id", 1);
            open.addEventListener("upgradeneeded", () =>
              open.result.createObjectStore("owner-devices"),
            );
            open.addEventListener("error", () =>
              reject(new Error("Could not open device test store", { cause: open.error })),
            );
            open.addEventListener("success", () => {
              const db = open.result;
              const tx = db.transaction("owner-devices", "readwrite");
              tx.objectStore("owner-devices").put(pair, "synthetic-claw");
              tx.addEventListener("complete", () => {
                db.close();
                resolve();
              });
              tx.addEventListener("error", () => {
                db.close();
                reject(new Error("Could not save test owner device", { cause: tx.error }));
              });
            });
          });
          return (
            "ed25519:" + Array.from(raw, (value) => value.toString(16).padStart(2, "0")).join("")
          );
        });
        const target = member("Lumen Vale", 9);
        const invites = [
          "Ash Reed",
          "Cyan Stone",
          "Fern Bay",
          "Iris Oak",
          "Mica Lake",
          "Rue Vale",
          "Sage Moss",
        ].map(member);
        const link = {
          linked: true,
          clawId: "synthetic-claw",
          seq: 1,
          ownerDevices: [{ devicePub, label: "Fixture browser", peerKeys: [], cert: {} }],
          members: [],
          invites,
          nodeInvites: [
            {
              inviteId: "node-violet",
              label: "Violet Studio",
              status: "pending",
              createdAt: now - 100,
              expiresAt: now + 3600,
              pending: {
                peerKey: "iroh:" + "3".repeat(64),
                requestedAt: now - 200,
                decideBy: now + 3600,
                description: {
                  display_name: "Violet Studio",
                  platform: "Linux",
                  commands: [],
                  caps: [],
                },
                verificationCode: "000000",
              },
            },
          ],
        };
        async function refresh(next: typeof link) {
          await gateway.setMethodResponse("openclawId.people", { link: next });
          await gateway.emitGatewayEvent("openclawId.people.changed", {});
        }
        await refresh(link);
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await refresh({ ...link, invites: [...invites, target] });
        const dialog = page
          .locator("openclaw-modal-dialog")
          .filter({ hasText: "Lumen Vale asked to join" });
        await dialog.getByRole("button", { name: "Review", exact: true }).click();
        const surface = page.locator(".ocid-access");
        const targetRow = surface
          .locator(".ocid-access__row--request")
          .filter({ hasText: target.label });
        await targetRow.waitFor({ state: "attached" });
        const capture = async (name: string) => {
          const frame = await takeControlUiScreenshotFrame(
            page,
            surface,
            [surface.getByRole("heading", { name: "Remote access", exact: true })],
            { animations: "disabled" },
          );
          writeFileSync(path.join(suite.artifactDir, name + ".png"), frame.png);
        };
        expect(new URL(page.url()).searchParams.get("p.request")).toBe("member:" + target.inviteId);
        expect(await surface.locator(".ocid-access__row--request").count()).toBe(1);
        expect(await targetRow.locator("details").getAttribute("open")).not.toBeNull();
        expect(await targetRow.getByText("Lumen Vale", { exact: true }).isVisible()).toBe(true);
        expect((await targetRow.boundingBox())!.y).toBeLessThan(860);
        await capture("member-review");
        await page.locator("openclaw-sidebar-attention:visible .sidebar-issues-button").click();
        const entry = page
          .locator('[data-attention-kind="openClawIdRequest"]')
          .filter({ hasText: "Violet Studio" })
          .locator("a");
        const href = new URL((await entry.getAttribute("href"))!, page.url());
        expect([...href.searchParams.entries()]).toEqual([
          ["plugin", "openclaw-id-access"],
          ["id", "access"],
          ["p.request", "node:node-violet"],
        ]);
        await entry.click();
        const reviewNode = surface.getByRole("button", { name: "Review node", exact: true });
        await reviewNode.click();
        const nodeDialog = page.locator(".ocid-node-dialog");
        await nodeDialog.getByText("Violet Studio · Linux").waitFor();
        await nodeDialog.getByRole("button", { name: "Close", exact: true }).click();
        expect(await targetRow.count()).toBe(0);
        expect(await surface.getByRole("button", { name: "Add node" }).count()).toBe(0);

        // Use the native link address in a second tab with its own synthetic transport.
        const tab = await context.newPage();
        await tab.clock.setFixedTime(now * 1000);
        await tab.addInitScript(createControlUiMockSameOriginGatewayScript());
        const tabGateway = await installNativePluginMockGateway(tab, {
          ...scenario,
          methodResponses: {
            ...scenario.methodResponses,
            "openclawId.people": { link: { ...link, invites: [...invites, target] } },
          },
        });
        await tab.goto(href.href);
        await tab.getByRole("button", { name: "Review node", exact: true }).click();
        await tab.locator(".ocid-node-dialog").getByText("Violet Studio · Linux").waitFor();
        const unavailable = (p: Page) =>
          p
            .getByRole("status")
            .filter({ hasText: "This join request is no longer available here." });
        // Withdraw this row while an unrelated pending request is still listed.
        await tabGateway.setMethodResponse("openclawId.people", {
          link: { ...link, nodeInvites: [] },
        });
        await tabGateway.emitGatewayEvent("openclawId.people.changed", {});
        await unavailable(tab).waitFor();
        expect(await tab.locator(".ocid-node-dialog").count()).toBe(0);
        expect(await tab.locator(".ocid-access__row--request").count()).toBe(0);
        expect(await tabGateway.getRequests("openclawId.authority")).toEqual([]);
        await tab.close();
        await refresh({ ...link, invites: [], nodeInvites: [] });
        await unavailable(page).waitFor();
        await capture("unavailable-request");
        await surface.getByRole("link", { name: "All remote access" }).click();
        await surface.getByRole("button", { name: "Add node" }).waitFor();
        expect(new URL(page.url()).searchParams.has("p.request")).toBe(false);
        expect(await gateway.getRequests("openclawId.authority")).toEqual([]);
      },
    );
  });
});
