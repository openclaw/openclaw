import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { openChatDetailsPeople } from "./chat-details.test-support.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();
const sessionKey = "agent:main:dashboard:9b0c3a52-6f61-4f0e-8d1b-3c2e8f1a7d40";
const title = "Participant session grants";
const owner = { type: "human", id: "owner", label: "Ada Owner" };
const carol = { type: "human", id: "carol", label: "Carol Participant" };

async function openSession(page: Page) {
  const gateway = await installMockGateway(page, {
    sessionKey,
    featureMethods: [
      "chat.metadata",
      "chat.startup",
      "session.visibility.set",
      "session.members.listEvidence",
      "session.members.setAccess",
      "session.members.revokeToolGrant",
      "session.publicShare.set",
    ],
    operatorScopes: ["operator.read", "operator.write"],
    methodResponses: {
      "sessions.list": sessionsListResponse([
        sessionRow(sessionKey, title, Date.parse("2026-12-11T12:00:00.000Z"), {
          sharingRole: "owner",
          visibility: "shared",
          createdActor: { ...owner, identity: { type: "profile", id: owner.id } },
          participants: [{ identity: { type: "profile", id: carol.id }, label: carol.label }],
          participantCount: 1,
        }),
      ]),
      "session.members.listEvidence": {
        sessionKey,
        owner,
        members: [{ identityId: carol.id, addedAt: 1, access: "send" }],
        identities: [owner, carol],
        permissions: [
          {
            identityId: carol.id,
            invitation: "member",
            level: "send",
            options: ["read", "suggest", "send"],
          },
        ],
        toolGrants: [
          {
            identityId: carol.id,
            tool: "write",
            grantedBy: owner.id,
            grantedAt: 2,
            actions: ["revoke"],
          },
          {
            identityId: carol.id,
            tool: "browser",
            grantedBy: owner.id,
            grantedAt: 3,
            actions: ["revoke"],
          },
        ],
        role: "owner",
        allowedVisibilities: ["shared", "read-only", "suggest", "draft"],
      },
      "session.members.revokeToolGrant": {
        ok: true,
        sessionKey,
        identityId: carol.id,
        tool: "write",
        revoked: true,
        workStop: "stopped",
      },
    },
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  return gateway;
}

async function capture(page: Page, surface: Locator, target: Locator, name: string) {
  const frame = await takeControlUiScreenshotFrame(page, surface, [target], {
    elements: [surface, target],
    scrollTo: target,
    animations: "disabled",
  });
  const rect = frame.elements[1]!.bounds;
  const viewport = page.viewportSize()!;
  const annotated = await rasterizeProofAnnotations(suite.browser, {
    viewport,
    scale: await page.evaluate(() => window.devicePixelRatio),
    image: frame.png,
    annotations: [
      {
        kind: "outline",
        rect,
        text: "Carol Participant's row",
        color: "#c2410c",
        labelAt:
          rect.x > 320 ? { x: rect.x - 300, y: rect.y } : { x: 16, y: Math.max(16, rect.y - 90) },
      },
    ],
  });
  await writeFile(path.join(suite.artifactDir, `${name}.png`), frame.elements[0]!.png);
  await writeFile(path.join(suite.artifactDir, `${name}-annotated.png`), annotated);
}

suite.define(() => {
  it("lists session grants in People and revokes one", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openSession(page);
        const people = await openChatDetailsPeople(page);
        await people.getByText(carol.label).first().waitFor();
        await capture(
          page,
          people,
          people.locator(".chat-details-people__person").filter({ hasText: carol.label }),
          "people-desktop",
        );
        const grants = people.locator(".chat-session-tool-grants");
        await grants.waitFor();
        expect(await grants.locator(".chat-session-tool-grants__grant").allTextContents()).toEqual([
          "browserallowed by Ada OwnerRevoke",
          "writeallowed by Ada OwnerRevoke",
        ]);
        await people.getByRole("button", { name: "Revoke write for Carol Participant" }).click();
        await expect
          .poll(
            async () =>
              (
                await gateway.getRequests("session.members.revokeToolGrant", {
                  sessionKey,
                  identityId: carol.id,
                  tool: "write",
                })
              ).length,
          )
          .toBe(1);
      },
    );
  });

  it("lists session grants on the mobile sharing page", async () => {
    await suite.withPage(
      {
        hasTouch: true,
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 390, height: 844 },
      },
      async ({ page }) => {
        await openSession(page);
        await page.getByRole("button", { name: `Actions for ${title}` }).click();
        await page
          .getByRole("menu", { name: `Actions for ${title}` })
          .getByRole("menuitem", { name: "Sharing options", exact: true })
          .click();
        const sharing = page
          .locator(".chat-mobile-host")
          .filter({ visible: true })
          .locator('[data-mobile-page="sharing"]');
        const person = sharing
          .locator(".chat-sharing-mobile__person")
          .filter({ hasText: carol.label });
        await person.waitFor();
        await capture(page, sharing, person, "sharing-mobile");
        await person
          .getByRole("button", { name: "Revoke browser for Carol Participant" })
          .waitFor();
      },
    );
  });
});
