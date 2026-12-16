import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { assert, expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { openChatDetailsPeople } from "./chat-details.test-support.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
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

const roles = {
  gateway: {
    roles: {
      default: "guest",
      definitions: {
        admin: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
        guest: {
          sessions: { others: "invited", maxInvitedAccess: "send", invitedTools: ["read"] },
          sandbox: "required",
          agents: "*",
          scopes: ["operator.sessions.read", "operator.sessions.write"],
        },
        "guest-carol": {
          sessions: { others: "invited", maxInvitedAccess: "send", invitedTools: ["read"] },
          sandbox: "required",
          agents: "*",
          scopes: ["operator.sessions.read", "operator.sessions.write"],
        },
      },
    },
  },
};

const revoked = {
  ok: true,
  sessionKey,
  identityId: carol.id,
  tool: "write",
  revoked: true,
};

function evidence(actions: string[] | null) {
  return {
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
    toolGrants: actions
      ? [
          { identityId: carol.id, tool: "write", grantedBy: owner.id, grantedAt: 2, actions },
          { identityId: carol.id, tool: "browser", grantedBy: owner.id, grantedAt: 3, actions },
        ]
      : [],
    role: "owner",
    allowedVisibilities: ["shared", "read-only", "suggest", "draft"],
  };
}

async function openSession(
  page: Page,
  options: { roleAdmin?: boolean; personalRole?: boolean } = {},
) {
  const actions = options.roleAdmin ? ["revoke", "makePermanent"] : ["revoke"];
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
      ...(options.roleAdmin ? ["config.patch", "users.setRole", "users.list"] : []),
    ],
    operatorScopes: options.roleAdmin
      ? ["operator.admin", "operator.read", "operator.write"]
      : ["operator.read", "operator.write"],
    methodResponses: {
      "config.get": {
        ...configSnapshot(roles, "roles-hash"),
        appliedConfigHash: "roles-hash",
        sourceConfig: roles,
      },
      "config.patch": { ok: true, config: roles, hash: "roles-hash-2" },
      "users.list": {
        profiles: [
          {
            id: carol.id,
            displayName: carol.label,
            avatarMime: null,
            mergedInto: null,
            createdAt: 1,
            updatedAt: 1,
            emails: ["carol@example.test"],
            githubIdentity: null,
            hasAvatar: false,
            ...(options.personalRole
              ? { role: "guest-carol", effectiveRole: "guest-carol", roleSource: "assigned" }
              : { effectiveRole: "guest", roleSource: "default" }),
          },
        ],
      },
      "sessions.list": sessionsListResponse([
        sessionRow(sessionKey, title, Date.parse("2026-12-11T12:00:00.000Z"), {
          sharingRole: "owner",
          visibility: "shared",
          createdActor: { ...owner, identity: { type: "profile", id: owner.id } },
          participants: [{ identity: { type: "profile", id: carol.id }, label: carol.label }],
          participantCount: 1,
        }),
      ]),
      "session.members.listEvidence": evidence(actions),
      "session.members.revokeToolGrant": revoked,
    },
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  return gateway;
}

const desktop = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { width: 1280, height: 900 },
} as const;

async function openMakePermanent(page: Page) {
  const people = await openChatDetailsPeople(page);
  const person = people.locator(".chat-details-people__person").filter({ hasText: carol.label });
  const url = page.url();
  await person
    .getByRole("button", { name: "Make Carol Participant’s session tools permanent with a role" })
    .click();
  const dialog = page.locator(".roles-dialog");
  await dialog.waitFor();
  return { people, person, dialog, url };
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
        expect(await people.getByRole("button", { name: /permanent/ }).count()).toBe(0);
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
        const [ordinary] = await gateway.getRequests("session.members.revokeToolGrant");
        expect(ordinary?.params).not.toHaveProperty("coveredByRole");
      },
    );
  });

  it("adds a participant's session tools to their own role from People without leaving the chat", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await openSession(page, { roleAdmin: true, personalRole: true });
      const { people, person, dialog, url } = await openMakePermanent(page);
      const add = dialog.getByRole("button", {
        name: "Add browser, write to Carol Participant’s role",
      });
      await add.waitFor();
      expect(await dialog.getByLabel("Role name").count()).toBe(0);
      await writeFile(
        path.join(suite.artifactDir, "chat-make-permanent-in-place.png"),
        await page.screenshot({ animations: "disabled" }),
      );
      await gateway.setMethodResponse("session.members.listEvidence", evidence(null));
      await add.click();
      await expect
        .poll(async () => (await gateway.getRequests("session.members.revokeToolGrant")).length)
        .toBe(2);
      expect(
        (await gateway.getRequests("session.members.revokeToolGrant")).map(
          (request) => request.params,
        ),
      ).toEqual([
        expect.objectContaining({
          sessionKey,
          identityId: carol.id,
          tool: "browser",
          coveredByRole: true,
        }),
        expect.objectContaining({
          sessionKey,
          identityId: carol.id,
          tool: "write",
          coveredByRole: true,
        }),
      ]);
      const [patch] = await gateway.getRequests("config.patch");
      assert(isRecord(patch?.params) && typeof patch.params.raw === "string");
      expect(JSON.parse(patch.params.raw)).toEqual({
        gateway: {
          roles: {
            definitions: {
              "guest-carol": {
                ...roles.gateway.roles.definitions["guest-carol"],
                sessions: {
                  ...roles.gateway.roles.definitions["guest-carol"].sessions,
                  invitedTools: ["read", "browser", "write"],
                },
              },
            },
          },
        },
      });
      expect(await gateway.getRequests("users.setRole")).toEqual([]);
      await expect.poll(() => dialog.count()).toBe(0);
      await expect.poll(() => person.locator(".chat-session-tool-grants").count()).toBe(0);
      expect(page.url()).toBe(url);
      await capture(page, people, person, "people-desktop-after-make-permanent");
    });
  });

  it("creates and assigns a copy of a shared role in the chat modal", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await openSession(page, { roleAdmin: true });
      const { dialog, url } = await openMakePermanent(page);
      await expect
        .poll(() => dialog.getByLabel("Role name").inputValue())
        .toBe("guest-carol-participant");
      expect(await dialog.locator(".roles-permanent-tools li").allTextContents()).toEqual([
        "browser",
        "write",
      ]);
      await writeFile(
        path.join(suite.artifactDir, "chat-make-permanent-copy.png"),
        await page.screenshot({ animations: "disabled" }),
      );
      await dialog.getByRole("button", { name: "Create a role for Carol Participant" }).click();
      await expect
        .poll(async () => (await gateway.getRequests("session.members.revokeToolGrant")).length)
        .toBe(2);
      const [patch] = await gateway.getRequests("config.patch");
      assert(isRecord(patch?.params) && typeof patch.params.raw === "string");
      expect(JSON.parse(patch.params.raw)).toEqual({
        gateway: {
          roles: {
            definitions: {
              "guest-carol-participant": {
                ...roles.gateway.roles.definitions.guest,
                sessions: {
                  ...roles.gateway.roles.definitions.guest.sessions,
                  invitedTools: ["read", "browser", "write"],
                },
              },
            },
          },
        },
      });
      const [assigned] = await gateway.getRequests("users.setRole");
      expect(assigned?.params).toEqual({ profileId: carol.id, role: "guest-carol-participant" });
      await expect.poll(() => dialog.count()).toBe(0);
      expect(page.url()).toBe(url);
    });
  });

  it("reports a saved role whose session allowances could not be removed and retries the removal", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await openSession(page, { roleAdmin: true, personalRole: true });
      const { person, dialog } = await openMakePermanent(page);
      await gateway.setMethodResponse("session.members.revokeToolGrant", {
        __mockError: { code: "UNAVAILABLE", message: "session busy" },
      });
      await dialog
        .getByRole("button", { name: "Add browser, write to Carol Participant’s role" })
        .click();
      await dialog
        .getByText("Role updated; session allowances couldn’t be removed.", { exact: false })
        .waitFor();
      await writeFile(
        path.join(suite.artifactDir, "chat-make-permanent-clear-failed.png"),
        await page.screenshot({ animations: "disabled" }),
      );
      expect(await person.locator(".chat-session-tool-grants__grant").count()).toBe(2);
      await gateway.setMethodResponse("session.members.revokeToolGrant", revoked);
      await gateway.setMethodResponse("session.members.listEvidence", evidence(null));
      const before = (await gateway.getRequests("session.members.revokeToolGrant")).length;
      await dialog.getByRole("button", { name: "Retry removing allowances" }).click();
      await expect
        .poll(async () => (await gateway.getRequests("session.members.revokeToolGrant")).length)
        .toBe(before + 2);
      expect(
        (await gateway.getRequests("session.members.revokeToolGrant"))
          .slice(before)
          .map((request) => request.params),
      ).toEqual([
        expect.objectContaining({ tool: "browser", coveredByRole: true }),
        expect.objectContaining({ tool: "write", coveredByRole: true }),
      ]);
      expect((await gateway.getRequests("config.patch")).length).toBe(1);
      await expect.poll(() => dialog.count()).toBe(0);
    });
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
        await openSession(page, { roleAdmin: true });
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
        const url = page.url();
        await person
          .getByRole("button", { name: /^Make Carol Participant’s session tools/ })
          .click();
        await page
          .locator(".roles-dialog")
          .getByRole("button", { name: "Create a role for Carol Participant" })
          .waitFor();
        expect(page.url()).toBe(url);
      },
    );
  });
});
