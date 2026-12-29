import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Access device request" });

suite.define(() => {
  it.each([false, true])(
    "approves a waiting device from Remote access, member=$0",
    async (member) => {
      await suite.withPage(
        {
          viewport: { width: 1280, height: 900 },
          reducedMotion: "reduce",
          serviceWorkers: "block",
          locale: "en-US",
          timezoneId: "UTC",
        },
        async ({ page }) => {
          const now = Date.now();
          const device = {
            operationId: "synthetic-operation",
            role: member ? "member" : "owner",
            accountId: member ? "account-river" : "account-owner",
            code: "ABCD-2345",
            expiresAtMs: now + 240_000,
          };
          let pending: typeof device | null = null;
          let reads = 0;
          const row = { peerKey: "current", label: "Device · 93743e9f", enrolledAtMs: now - 9000 };
          const inventory = {
            clawId: "synthetic-v2",
            hostname: "fixture.example.test",
            generation: "synthetic-generation",
            rootPin: "synthetic-pin",
            bindingDigest: "synthetic-binding",
            revision: 7,
            digest: "reviewed-head",
            role: member ? "member" : "owner",
            accountId: device.accountId,
            currentPeerKey: "current",
            roles: member
              ? undefined
              : [
                  {
                    name: "viewer",
                    defined: true,
                    sessions: "view",
                    admin: false,
                    requiresSandbox: false,
                  },
                ],
            ownerDevices: member ? undefined : [{ ...row, approval: "kit", removable: false }],
            members: member
              ? [
                  {
                    accountId: "account-river",
                    displayName: "River Vale",
                    role: "viewer",
                    grantId: "grant-river",
                    hasKit: true,
                    devices: [row],
                  },
                ]
              : [],
            nodes: [],
            invites: [],
            recoveryUses: [],
          };
          const gateway = await installMockGateway(
            page,
            {
              openclawIdEnabled: true,
              operatorScopes: member
                ? ["operator.read"]
                : ["operator.admin", "operator.read", "operator.write"],
              featureMethods: [
                ...defaultControlUiFeatureMethods,
                "openclawId.status",
                "openclawId.membership",
                "openclawId.enrollment.pending",
                "openclawId.enrollment.approve",
              ],
              methodResponses: {
                "openclawId.status": {
                  status: { state: "on" },
                  owner: !member,
                  channel: "tunnel",
                  connection: member
                    ? { kind: "member", accountId: "account-river", role: "viewer" }
                    : { kind: "owner", ownerAccountId: "account-owner" },
                  link: { linked: true, clawId: "synthetic-v2", hostname: "fixture.example.test" },
                  services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
                },
                "openclawId.membership": inventory,
              },
            },
            {
              requestHandlers: {
                "openclawId.enrollment.pending": async () => {
                  reads++;
                  return { pending };
                },
              },
            },
          );
          await page.goto(new URL("access", suite.server.baseUrl).href);
          const surface = page.locator(".ocid-access");
          const ownDevice = surface.getByRole("link", { name: /^Device · 93743e9f/ });
          await ownDevice.waitFor();
          const section = surface.getByRole("heading", { name: "Waiting for you" });
          expect(await section.count()).toBe(0);
          // Someone reading further down keeps their place and their keyboard focus.
          await page.setViewportSize({ width: 400, height: 260 });
          const kept = surface.getByRole("link", { name: /^Something wrong/ });
          await kept.focus();
          await kept.scrollIntoViewIfNeeded();
          const top = async () => (await kept.boundingBox())!.y;
          const place = await top();
          const focused = () => kept.evaluate((el) => el === document.activeElement);
          expect(await focused()).toBe(true);
          pending = device;
          if (!member) {
            await gateway.emitGatewayEvent("openclawId.people.changed", {});
          }
          // A member's page looks every 10 seconds.
          await section.waitFor({ timeout: 20_000 });
          expect(await focused()).toBe(true);
          await expect.poll(async () => Math.abs((await top()) - place)).toBeLessThan(2);
          for (const width of [400, 820, 1280]) {
            await page.setViewportSize({ width, height: 900 });
            expect(await surface.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
            writeFileSync(
              path.join(suite.artifactDir, `${member ? "member" : "owner"}-${width}.png`),
              await surface.screenshot({ animations: "disabled" }),
            );
          }
          await surface
            .getByRole("button", { name: "Review: A new device of yours" })
            .press("Enter");
          const dialog = page.getByRole("dialog", { name: "Approve another device" });
          await dialog.getByText(device.code).waitFor();
          const readsBeforeClosing = reads;
          await dialog.getByRole("button", { name: "Close", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
          await expect
            .poll(() =>
              surface
                .getByRole("button", { name: "Review: A new device of yours" })
                .evaluate((el) => el === document.activeElement),
            )
            .toBe(true);
          await section.waitFor();
          // Another request took its place: the button must not open that one's code instead.
          // The refresh after closing has to finish first, or the row already names the new request.
          await expect.poll(() => reads).toBeGreaterThan(readsBeforeClosing);
          pending = { ...device, operationId: "another-operation", code: "WXYZ-6789" };
          await surface.getByRole("button", { name: "Review: A new device of yours" }).click();
          await dialog.getByText("That request has changed", { exact: false }).waitFor();
          expect(await dialog.getByText("WXYZ-6789").count()).toBe(0);
          await dialog.getByRole("button", { name: "Close", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
          // The native apps hide the page heading, so focus needs a place that every layout shows.
          await page.evaluate(() =>
            document.documentElement.classList.add("openclaw-native-ios", "openclaw-native-embed"),
          );
          await surface.getByRole("button", { name: "Review: A new device of yours" }).focus();
          pending = null;
          if (!member) {
            await gateway.emitGatewayEvent("openclawId.people.changed", {});
          }
          await section.waitFor({ state: "detached", timeout: 20_000 });
          expect(
            await page.evaluate(() => {
              const active = document.activeElement;
              return active !== document.body && active?.checkVisibility();
            }),
          ).toBe(true);
          expect(await ownDevice.isVisible()).toBe(true);
        },
      );
    },
  );
});
