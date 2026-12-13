import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Access confirmation layout" });
const longName = "Mira Example — integration review";
const names = [longName, "Bo", "Mira" + "LongIdentity".repeat(8)];

async function seedAccessOwnerDevice(page: Page) {
  return page.evaluate(async () => {
    const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("openclaw-id", 1);
      open.addEventListener("upgradeneeded", () => open.result.createObjectStore("owner-devices"));
      open.addEventListener("error", () =>
        reject(open.error ?? new Error("Could not open fixture key store")),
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
          reject(tx.error ?? new Error("Could not store fixture key"));
        });
      });
    });
    return "ed25519:" + Array.from(raw, (value) => value.toString(16).padStart(2, "0")).join("");
  });
}

async function expectContained(surface: Locator) {
  const overflow = await surface.evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    return [...root.querySelectorAll<HTMLElement>("*")]
      .filter((element) => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        const clippedTitle =
          element.classList.contains("plugin-page-title") && style.clipPath === "inset(50%)";
        return (
          element.checkVisibility() &&
          box.width > 0 &&
          !clippedTitle &&
          !element.closest(".ocid-access__sr-only") &&
          (box.left < bounds.left - 1 ||
            box.right > bounds.right + 1 ||
            (style.textOverflow !== "ellipsis" && element.scrollWidth > element.clientWidth + 1))
        );
      })
      .map((element) => element.className || element.tagName);
  });
  expect(overflow).toEqual([]);
}

suite.define(() => {
  it("keeps full removal identities, warnings and Cancel inside the registered Access page", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        colorScheme: "dark",
        serviceWorkers: "block",
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          openclawIdEnabled: true,
          operatorScopes: ["operator.admin", "operator.read", "operator.write"],
          methodResponses: {
            "openclawId.status": {
              status: { state: "on" },
              owner: true,
              channel: "local_operator",
              link: { linked: true },
            },
            "openclawId.people": { link: { linked: true } },
          },
        });
        await page.goto(suite.server.baseUrl + "access");
        await page.locator(".ocid-access").waitFor();
        const devicePub = await seedAccessOwnerDevice(page);
        const now = Math.floor(Date.now() / 1000);
        const link = {
          linked: true,
          clawId: "synthetic-claw",
          rootPub: devicePub,
          hostname: "studio.example.test",
          ownerDevices: [{ devicePub, label: "Synthetic browser", peerKeys: [], cert: {} }],
          roles: [
            {
              name: "operator",
              defined: true,
              sessions: "write",
              requiresSandbox: false,
              admin: false,
            },
            {
              name: "viewer",
              defined: true,
              sessions: "view",
              requiresSandbox: false,
              admin: false,
            },
            {
              name: "administrator",
              defined: true,
              sessions: "write",
              requiresSandbox: false,
              admin: true,
            },
            {
              name: "guest",
              defined: true,
              sessions: "none",
              requiresSandbox: true,
              sandbox: {
                ready: false,
                reason: "image_missing",
                backend: "docker",
                image: "openclaw-sandbox:trixie-slim",
                doctorBuilds: true,
              },
              admin: false,
            },
          ],
          members: names.map((displayName, index) => ({
            accountId: "member-" + index,
            displayName,
            role: index === 1 ? "deleted-role" : "operator",
            roleDefined: index !== 1,
            peerKeys: [],
            email: "member-" + index + "@example.test",
          })),
          invites: [
            {
              inviteId: "open",
              label: "Pending teammate invitation",
              role: "viewer",
              status: "open",
              createdAt: now,
              expiresAt: now + 3600,
            },
            {
              inviteId: "pending",
              label: "Reviewer",
              role: "viewer",
              status: "pending",
              createdAt: now,
              expiresAt: now + 3600,
              pending: {
                accountId: "reviewer",
                devicePub: "ed25519:" + "b".repeat(64),
                peerKey: "iroh:reviewer",
                requestedAt: now,
                decideBy: now + 3600,
                reported: {
                  email: "review@example.test",
                  displayName: "Reviewer",
                  locationHint: "Test location",
                },
              },
            },
          ],
          nodes: [
            {
              peerKey: "iroh:" + "a".repeat(64),
              label: "Integration review workstation",
              description: { display_name: "Review workstation", platform: "linux" },
              addedBy: "root",
              lastSeen: now,
            },
          ],
        };
        await gateway.setMethodResponse("openclawId.people", { link });
        await gateway.emitGatewayEvent("openclawId.people.changed");
        const surface = page.locator(".ocid-access");
        const member = page.locator(".ocid-access__row--member").first();
        await expect
          .poll(() => member.getByRole("button", { name: "Remove", exact: true }).isEnabled())
          .toBe(true);
        await page
          .locator("openclaw-modal-dialog .exec-approval-card")
          .getByRole("button", { name: "Later" })
          .click();
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await page.setViewportSize({ width: 1400, height: 1000 });
          const frame = await takeControlUiScreenshotFrame(page, surface, [surface], {
            animations: "disabled",
          });
          writeFileSync(path.join(suite.artifactDir, "access-overview.png"), frame.png);
        }
        await page.setViewportSize({ width: 1400, height: 1000 });
        const invite = page.locator('[aria-labelledby="ocid-access-invite"]');
        await invite
          .getByRole("textbox", { name: "Email address to invite" })
          .fill("review@example.test");
        await invite.locator(".ocid-access__role-picker button").click();
        const options = page.getByRole("listbox").getByRole("option");
        expect(await options.allTextContents()).toEqual([
          expect.stringContaining("Operator"),
          expect.stringContaining("administrator"),
          expect.stringContaining("guest"),
          expect.stringContaining("Viewer"),
        ]);
        expect(await options.nth(2).textContent()).toContain("Required sandbox unavailable");
        expect(await options.nth(2).getAttribute("aria-disabled")).toBe("true");
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(page, invite, [options.last()], {
            animations: "disabled",
          });
          writeFileSync(path.join(suite.artifactDir, "invite-role-list.png"), frame.png);
        }
        await page.keyboard.press("Escape");
        await expect
          .poll(() => invite.textContent())
          .toContain("The image this role needs to start its sandbox is missing.");
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(page, invite, [invite], {
            animations: "disabled",
          });
          writeFileSync(path.join(suite.artifactDir, "guest-sandbox-warning.png"), frame.png);
        }
        await invite.locator(".ocid-access__role-picker button").click();
        await page.getByRole("option", { name: /^administrator · Administrator access/ }).click();
        await invite.getByRole("button", { name: "Create invite link", exact: true }).click();
        const confirmAdmin = invite.getByRole("button", { name: "Confirm administrator invite" });
        await confirmAdmin.waitFor();
        expect(await invite.textContent()).toContain("change Gateway settings");
        expect(await gateway.getRequests("openclawId.authority")).toEqual([]);
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(page, invite, [confirmAdmin], {
            animations: "disabled",
          });
          writeFileSync(path.join(suite.artifactDir, "administrator-confirmation.png"), frame.png);
        }
        await invite.getByRole("button", { name: "Cancel", exact: true }).click();
        const blocked = page.locator(".ocid-access__row--member").filter({ hasText: "Bo" });
        expect(await blocked.textContent()).toContain(
          "The role deleted-role is not defined on this claw",
        );
        expect(await blocked.getByRole("button", { name: "Change role" }).count()).toBe(0);
        const node = page.locator('[aria-labelledby="ocid-nodes"] .ocid-access__row').first();
        for (const width of [390, 820, 1400]) {
          await page.setViewportSize({ width, height: width === 390 ? 480 : 844 });
          await page.evaluate(() => new Promise(requestAnimationFrame));
          await expectContained(surface);
          await node.getByRole("button", { name: "Remove node", exact: true }).click();
          const nodeConfirm = node.getByRole("button", {
            name: "Remove Integration review workstation",
            exact: true,
          });
          await nodeConfirm.waitFor();
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(page, node, [nodeConfirm], {
              animations: "disabled",
              scrollTo: nodeConfirm,
            });
            writeFileSync(
              path.join(suite.artifactDir, "node-confirmation-" + width + ".png"),
              frame.png,
            );
          }
          expect((await node.getByRole("note").boundingBox())!.width).toBeGreaterThanOrEqual(200);
          expect(
            (await node.locator(".ocid-access__title").boundingBox())!.width,
          ).toBeGreaterThanOrEqual(200);
          expect(await node.getByRole("note").textContent()).toContain("deletes its node pairing");
          await expectContained(surface);
          await nodeConfirm.click({ trial: true });
          await node.getByRole("button", { name: "Cancel", exact: true }).click();
          const group = page.locator(".ocid-access__group");
          const before = (await group.boundingBox())!.width;
          for (const name of names) {
            const row = page.locator(".ocid-access__row--member").filter({ hasText: name });
            await row.getByRole("button", { name: "Remove", exact: true }).click();
            const confirm = row.getByRole("button", { name: "Remove " + name, exact: true });
            await confirm.waitFor();
            expect(await row.getByRole("note").textContent()).toContain(
              "Completed work and conversations stay here.",
            );
            expect((await group.boundingBox())!.width).toBe(before);
            await expectContained(surface);
            await confirm.click({ trial: true });
            await row.getByRole("button", { name: "Cancel", exact: true }).click();
            await confirm.waitFor({ state: "hidden" });
          }
        }
        await page.setViewportSize({ width: 390, height: 480 });
        await page
          .getByRole("textbox", { name: "Email address to invite" })
          .fill("review@example.test");
        await page.locator(".ocid-access__role-picker button").click();
        await page.getByRole("option", { name: "Viewer", exact: false }).click();
        const priorInvites = await gateway.deferNext("openclawId.authority");
        await page.getByRole("button", { name: "Create invite link", exact: true }).click();
        await gateway.waitForRequest("openclawId.authority", { after: priorInvites });
        await gateway.rejectDeferred("openclawId.authority", {
          code: "INVALID_REQUEST",
          message: "Invitation publication is pending",
          details: { code: "invite_publication_pending" },
        });
        const operationError = invite.getByRole("alert");
        await operationError.waitFor();
        await operationError.getByText("Technical details", { exact: true }).click();
        for (const width of [390, 1400]) {
          await page.setViewportSize({ width, height: 844 });
          const spacing = await operationError.evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              minimum: Number.parseFloat(style.getPropertyValue("--space-3")),
              padding: [
                style.paddingTop,
                style.paddingRight,
                style.paddingBottom,
                style.paddingLeft,
              ].map(Number.parseFloat),
            };
          });
          expect(spacing.minimum).toBeGreaterThan(0);
          expect(spacing.padding.every((padding) => padding >= spacing.minimum)).toBe(true);
          expect(
            await invite
              .getByRole("button", { name: "Retry invitation for review@example.test" })
              .evaluate((button) => button.scrollWidth <= button.clientWidth),
          ).toBe(true);
          await expectContained(surface);
        }
        await page.setViewportSize({ width: 390, height: 480 });
        await page.getByText("Request details", { exact: true }).click();
        await expectContained(surface);
        const nodeInviteLabel = "W".repeat(128);
        await gateway.setMethodResponse("openclawId.people", {
          link: {
            ...link,
            nodeInvites: [
              {
                inviteId: "synthetic-node-invite",
                label: nodeInviteLabel,
                status: "open",
                createdAt: now,
                expiresAt: now + 600,
              },
            ],
          },
        });
        await gateway.emitGatewayEvent("openclawId.people.changed");
        await surface.getByText(nodeInviteLabel, { exact: true }).waitFor();
        await expectContained(surface);
        await surface.getByRole("button", { name: "Review node", exact: true }).click();
        await page.getByText(/Waiting for this device to join/).waitFor();
        await page.locator(".ocid-node-dialog").getByRole("button", { name: "Close" }).click();
        await gateway.setOperatorScopes(["operator.read", "operator.write"]);
        await gateway.closeLatest();
        await expect
          .poll(() => node.getByRole("button", { name: "Remove node", exact: true }).isDisabled())
          .toBe(true);
        await expectContained(surface);
        await gateway.setMethodResponse("openclawId.people", {
          link: { ...link, ownerDevices: [] },
        });
        await gateway.emitGatewayEvent("openclawId.people.changed");
        await expect
          .poll(() => surface.getByRole("button", { name: "Remove", exact: true }).count())
          .toBe(0);
        await expectContained(surface);
        expect(await gateway.getRequests("openclawId.authority")).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({ action: "register_invite" }),
          }),
        ]);
      },
    );
  });

  it.each([1280, 390])("keeps long roles, identities and Remove usable at %ipx", async (width) => {
    const touch = width === 390;
    const role64 = "w".repeat(64);
    const role128 = "w".repeat(128);
    await suite.withPage(
      {
        viewport: { width, height: touch ? 844 : 900 },
        hasTouch: touch,
        isMobile: touch,
        serviceWorkers: "block",
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const status = {
          state: "on",
          tunnel: { state: "ready", relayUrl: "https://relay.example.test" },
        };
        const link = { linked: true, clawId: "synthetic-claw" };
        const gateway = await installMockGateway(page, {
          openclawIdEnabled: true,
          operatorScopes: ["operator.admin", "operator.read", "operator.write"],
          methodResponses: {
            "openclawId.status": { status, owner: true, channel: "tunnel", link },
            "openclawId.people": { link },
          },
        });
        await page.goto(suite.server.baseUrl + "access");
        await page.locator(".ocid-access").waitFor();
        const devicePub = await seedAccessOwnerDevice(page);
        const now = Math.floor(Date.now() / 1000);
        await gateway.setMethodResponse("openclawId.people", {
          link: {
            ...link,
            ownerDevices: [{ devicePub, label: "Synthetic browser", peerKeys: [], cert: {} }],
            roles: [
              {
                name: "viewer",
                defined: true,
                sessions: "view",
                requiresSandbox: false,
                admin: false,
              },
            ],
            members: [role64, role128].map((role, index) => ({
              accountId: "member-" + index,
              displayName: index === 0 ? "Mira Example" : "Robin Example",
              email: "member-" + index + "@example.test",
              role,
              roleDefined: true,
              peerKeys: [],
            })),
            invites: [
              {
                inviteId: "open",
                label: "Review teammate",
                role: role64,
                status: "open",
                createdAt: now,
                expiresAt: now + 3600,
              },
            ],
          },
        });
        await gateway.emitGatewayEvent("openclawId.people.changed");
        await page.evaluate(async () => {
          await document.fonts.ready;
        });
        for (const [name, role, member] of [
          ["Mira Example", role64, true],
          ["Robin Example", role128, true],
          ["Review teammate", role64, false],
        ] as const) {
          const row = page
            .getByRole("listitem")
            .filter({ has: page.getByText(name, { exact: true }) });
          const badge = row.getByText(role, { exact: true });
          await row.scrollIntoViewIfNeeded();
          if (member) {
            const remove = row.getByRole("button", { name: "Remove", exact: true });
            await expect.poll(() => remove.isEnabled()).toBe(true);
            if (!touch) {
              const picker = page.locator(".ocid-access__role-picker button").first();
              expect(await picker.isEnabled()).toBe(true);
              await picker.focus();
              for (
                let step = 0;
                step < 12 && !(await remove.evaluate((el) => el === document.activeElement));
                step++
              ) {
                await page.keyboard.press("Tab");
              }
              expect(await remove.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
            }
          }
          const layout = await badge.evaluate((pill) => {
            const rowElement = pill.closest("li")!;
            const title = rowElement.querySelector(".ocid-access__title")!;
            const action = rowElement.querySelector(".ocid-access__remove");
            const textRects = (el: Element) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              return [...range.getClientRects()];
            };
            const within = (box: DOMRect, frame: DOMRect) =>
              box.left >= Math.max(frame.left, 0) - 1 &&
              box.right <= Math.min(frame.right, innerWidth) + 1;
            const titleRects = textRects(title);
            const pillBounds = pill.getBoundingClientRect();
            const actionBounds = action?.getBoundingClientRect();
            const hit =
              actionBounds &&
              document.elementFromPoint(
                actionBounds.x + actionBounds.width / 2,
                actionBounds.y + actionBounds.height / 2,
              );
            return {
              roleContained:
                within(pillBounds, rowElement.getBoundingClientRect()) &&
                textRects(pill).every((box) => within(box, pillBounds)),
              identityVisible:
                titleRects.length === 1 && within(titleRects[0]!, title.getBoundingClientRect()),
              removeClear:
                !actionBounds ||
                titleRects.every(
                  (box) =>
                    box.right <= actionBounds.left + 1 ||
                    box.left >= actionBounds.right - 1 ||
                    box.bottom <= actionBounds.top + 1 ||
                    box.top >= actionBounds.bottom - 1,
                ),
              removeHit: action ? action.contains(hit ?? null) : null,
            };
          });
          expect.soft(layout, name).toEqual({
            roleContained: true,
            identityVisible: true,
            removeClear: true,
            removeHit: member ? true : null,
          });
        }
        expect(await gateway.getRequests("openclawId.authority")).toEqual([]);
        expect(await gateway.getRequests("users.setRole")).toEqual([]);
        expect(await page.locator(".ocid-access__confirmation").count()).toBe(0);
      },
    );
  });
});
