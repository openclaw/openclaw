import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "People v2 membership" });
const now = 1_800_000_000_000;
const identity = {
  clawId: "synthetic-v2",
  hostname: "fixture.example.test",
  generation: "synthetic-generation",
  rootPin: "synthetic-pin",
  bindingDigest: "synthetic-binding",
  revision: 7,
  digest: "reviewed-head",
};
function inventory(member: boolean) {
  return {
    ...identity,
    role: member ? "member" : "owner",
    accountId: member ? "account-river" : "account-owner",
    currentPeerKey: member ? "current" : "owner",
    roles: member
      ? undefined
      : [{ name: "viewer", defined: true, sessions: "view", admin: false, requiresSandbox: false }],
    members: [
      {
        accountId: "account-river",
        displayName: "River Vale",
        email: "river@example.test",
        role: "viewer",
        grantId: "grant-river",
        hasKit: false,
        devices: [
          { peerKey: "first", label: "First browser", enrolledAtMs: now - 3000 },
          {
            peerKey: "current",
            label: "Current browser",
            approvedByPeerKey: "first",
            enrolledAtMs: now - 2000,
          },
          { peerKey: "independent", label: "Independent browser", enrolledAtMs: now - 1000 },
        ],
      },
      ...(member
        ? []
        : [
            {
              accountId: "account-ash",
              displayName: "Ash Reed",
              email: "ash@example.test",
              role: "viewer",
              grantId: "grant-ash",
              hasKit: true,
              devices: [{ peerKey: "studio", label: "Web browser", enrolledAtMs: now - 1000 }],
            },
          ]),
    ],
    nodes: member
      ? []
      : [
          {
            nodeId: "node-existing",
            peerKey: "existing-node",
            description: {
              display_name: "Studio tools",
              platform: "macOS",
              commands: ["system.run"],
              caps: [],
            },
            parentPeerKey: "owner",
          },
        ],
    invites: member
      ? []
      : [
          {
            inviteId: "invite-friend",
            kind: "member",
            role: "viewer",
            label: "friend@example.test",
            expiresAtMs: now + 600_000,
            pending: {
              code: "ABCD-2345",
              requestedAtMs: now - 20000,
              request: {
                peerKey: "friend",
                target: { role: "member", accountId: "account-friend", label: "Web browser" },
              },
            },
          },
          {
            inviteId: "invite-node",
            kind: "node",
            label: "Builder",
            expiresAtMs: now + 600_000,
            pending: {
              code: "PQRS-2345",
              requestedAtMs: now - 10000,
              request: {
                peerKey: "new-node",
                target: {
                  role: "node",
                  description: {
                    display_name: "Builder",
                    platform: "linux",
                    commands: ["system.run", "fs.read"],
                    caps: ["browser"],
                  },
                },
              },
            },
          },
        ],
    recoveryUses: [],
  };
}

suite.define(() => {
  it.each([false, true])(
    "shows the scoped v2 member=$0 inventory without legacy keys or owner RPCs",
    async (member) => {
      await suite.withPage(
        {
          viewport: { width: 1280, height: 1000 },
          reducedMotion: "reduce",
          serviceWorkers: "block",
          locale: "en-US",
          timezoneId: "UTC",
        },
        async ({ page }) => {
          await page.clock.setFixedTime(now);
          let current = inventory(member);
          const scenario = {
            openclawIdEnabled: true,
            operatorScopes: member
              ? ["operator.read"]
              : ["operator.admin", "operator.read", "operator.write"],
            presenceUsers: [
              {
                self: true,
                id: member ? "profile-river" : "profile-owner",
                name: member ? "River Vale" : "Fixture Owner",
              },
            ],
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "openclawId.status",
              "openclawId.membership",
              "openclawId.enrollment.pending",
            ],
            methodResponses: {
              "openclawId.status": {
                status: { state: "on" },
                owner: !member,
                channel: "tunnel",
                connection: member
                  ? {
                      kind: "member",
                      accountId: "account-river",
                      role: "viewer",
                      displayName: "River Vale",
                    }
                  : {
                      kind: "owner",
                      ownerAccountId: "account-owner",
                      deviceLabel: "Owner browser",
                    },
                link: { linked: true, clawId: identity.clawId, hostname: identity.hostname },
                services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
              },
              "openclawId.membership": current,
              "openclawId.enrollment.pending": { pending: null },
            },
          };
          const gateway = await installMockGateway(page, scenario, {
            requestHandlers: {
              "openclawId.membership": (params: unknown) => {
                if (
                  typeof params === "object" &&
                  params !== null &&
                  "action" in params &&
                  params.action === "list"
                ) {
                  return current;
                }
                current = {
                  ...current,
                  revision: current.revision + 1,
                  digest: "committed-head",
                  invites: current.invites.filter((invite) => invite.inviteId !== "invite-friend"),
                };
                return { ok: true };
              },
            },
          });
          await page.goto(new URL("access", suite.server.baseUrl).href);
          const surface = page.locator(".ocid-access");
          const list = surface.locator(".access-page__list");
          const detail = surface.locator(".access-page__detail");
          const back = page.getByRole("button", { name: "Back", exact: true });
          if (member) {
            await surface.getByText("Your role: Viewer", { exact: true }).waitFor();
            await list.getByRole("link", { name: /^Current browser/ }).waitFor();
            for (const [name, removable] of [
              [/^Current browser/, 0],
              [/^First browser/, 0],
              [/^Independent browser/, 1],
            ] as const) {
              await list.getByRole("link", { name }).click();
              await detail.getByRole("heading", { name }).waitFor();
              expect(await detail.getByRole("button", { name: "Remove this device" }).count()).toBe(
                removable,
              );
            }
            expect(await surface.getByRole("link", { name: "Invite" }).count()).toBe(0);
            expect(await surface.getByRole("heading", { name: "People" }).count()).toBe(0);
            expect(await surface.getByText("Ash Reed", { exact: true }).count()).toBe(0);
            await list.getByRole("link", { name: /^Recovery kit/ }).click();
            await detail.getByRole("button", { name: "Get a recovery kit" }).waitFor();
          } else {
            await list.getByRole("link", { name: /River Vale/ }).waitFor();
            await list.getByRole("link", { name: /Ash Reed/ }).waitFor();
            await list.getByRole("button", { name: "Review: Builder" }).waitFor();
            await list.getByRole("button", { name: "Review: friend@example.test" }).click();
            await detail.getByText("ABCD-2345", { exact: true }).waitFor();
            await detail.getByText("account-friend", { exact: true }).waitFor();
            expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
          }
          for (const width of [400, 820, 1280]) {
            await page.setViewportSize({ width, height: 1000 });
            const frame = await takeControlUiScreenshotFrame(
              page,
              surface,
              [detail.getByRole("heading").first()],
              { animations: "disabled" },
            );
            writeFileSync(
              path.join(suite.artifactDir, `${member ? "member" : "owner"}-${width}.png`),
              frame.png,
            );
            expect(await surface.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
            expect(await list.isVisible()).toBe(width === 1280);
          }
          await page.setViewportSize({ width: 400, height: 1000 });
          const selected = page.url();
          await page.reload();
          await detail.getByRole("heading").first().waitFor();
          expect(page.url()).toBe(selected);
          if (!member) {
            const prompt = page.getByRole("dialog", { name: "Builder asked to join as a node" });
            await prompt.getByRole("button", { name: "Later", exact: true }).click();
            await prompt.waitFor({ state: "detached" });
          }
          await back.click();
          await list.getByRole("heading", { name: "Your devices" }).waitFor();
          expect(new URL(page.url()).search).toBe("");
          await page.setViewportSize({ width: 1280, height: 1000 });
          if (!member) {
            await list.getByRole("link", { name: /Ash Reed/ }).click();
            const clearKit = detail.getByRole("button", { name: "Turn off recovery kit" });
            await clearKit.click();
            await detail.getByRole("button", { name: "Turn off", exact: true }).waitFor();
            await page.keyboard.press("Escape");
            await clearKit.waitFor();
            expect(await clearKit.evaluate((el) => el === document.activeElement)).toBe(true);
            await list.getByRole("button", { name: "Review: Builder" }).click();
            const dialog = page.locator(".ocid-node-dialog");
            await dialog.getByText("PQRS-2345", { exact: true }).waitFor();
            await dialog.getByText("fs.read", { exact: true }).waitFor();
            await dialog.getByRole("button", { name: "Close", exact: true }).click();
            await list.getByRole("button", { name: "Review: friend@example.test" }).click();
            await detail.getByRole("button", { name: "Codes match, approve", exact: true }).click();
            await surface.getByText("friend@example.test can use this claw now.").waitFor();
            expect(
              (await gateway.getRequests("openclawId.membership", { action: "approve" })).map(
                (request) => request.params,
              ),
            ).toEqual([
              {
                action: "approve",
                inviteId: "invite-friend",
                code: "ABCD-2345",
                revision: identity.revision,
                digest: identity.digest,
              },
            ]);
            expect(await surface.getByText("ABCD-2345", { exact: true }).count()).toBe(0);
          }
          expect(await gateway.getRequests("openclawId.people")).toEqual([]);
          expect(await gateway.getRequests("openclawId.authority")).toEqual([]);
        },
      );
    },
  );
});
