import { writeFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import {
  createControlUiMockBootstrapConfig,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI roles settings mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => "Playwright Chromium is unavailable at " + executablePath,
});

const pageOptions = {
  colorScheme: "dark",
  locale: "en-US",
  reducedMotion: "reduce",
  serviceWorkers: "block",
  viewport: { height: 1_000, width: 1_280 },
} as const;

const HASH = "roles-hash-1";

function rolesConfig() {
  return {
    gateway: {
      roles: {
        default: "operator",
        assignments: { byGithubLogin: { octocat: "collaborator" } },
        definitions: {
          administrator: {
            sessions: { others: "write" },
            agents: "*",
            scopes: ["operator.admin", "operator.read", "operator.write"],
          },
          operator: {
            sessions: { others: "write" },
            agents: "*",
            scopes: ["operator.read", "operator.write", "operator.approvals"],
          },
          collaborator: {
            sessions: { others: "invited", maxInvitedAccess: "send" },
            sandbox: "required",
            agents: ["main"],
            scopes: ["operator.sessions.read", "operator.sessions.write"],
          },
          reviewer: {
            sessions: { others: "view" },
            agents: ["main"],
            scopes: ["operator.sessions.read"],
          },
        },
      },
    },
  };
}

function profile(id: string, displayName: string, effectiveRole: string, roleSource: string) {
  return {
    id,
    displayName,
    avatarMime: null,
    mergedInto: null,
    createdAt: 1,
    updatedAt: 1,
    emails: [id + "@example.test"],
    githubIdentity: null,
    hasAvatar: false,
    ...(roleSource === "assigned" ? { role: effectiveRole } : {}),
    effectiveRole,
    roleSource,
  };
}

const PROFILES = [
  profile("p-ada", "Ada Admin", "administrator", "assigned"),
  profile("p-dev", "Dev Patel", "operator", "default"),
  profile("p-lena", "Lena Fischer", "operator", "default"),
  profile("p-maya", "Maya Chen", "collaborator", "assigned"),
  profile("gateway-owner", "gateway-owner", "operator", "default"),
];

async function openRoles(
  page: Page,
  scopes?: string[],
  search = "",
  options: {
    config?: ReturnType<typeof rolesConfig>;
    displayConfig?: boolean;
    selfProfileId?: string;
    usersList?: unknown;
  } = {},
) {
  const config = options.config ?? rolesConfig();
  const gateway = await installMockGateway(page, {
    featureMethods: ["config.patch", "users.setRole", "users.list"],
    ...(options.displayConfig ? { deferredMethods: ["connect"] } : {}),
    ...(scopes ? { operatorScopes: scopes } : {}),
    ...(options.selfProfileId
      ? { presenceUsers: [{ id: options.selfProfileId, self: true }] }
      : {}),
    methodResponses: {
      "config.get": {
        ...configSnapshot(config, HASH),
        appliedConfigHash: HASH,
        sourceConfig: config,
      },
      "users.list": options.usersList ?? { profiles: PROFILES },
      "config.patch": { ok: true, config, hash: "roles-hash-2" },
    },
  });
  if (options.displayConfig) {
    await page.route("**/control-ui-config.json", (route) =>
      route.fulfill({
        json: {
          ...createControlUiMockBootstrapConfig({}),
          preferences: { profileId: options.selfProfileId, config: {} },
        },
      }),
    );
    const document = page.waitForResponse("**/control-ui-config.json");
    await page.goto(suite.server.baseUrl + "settings/roles" + search);
    await gateway.waitForRequest("connect");
    await document;
    return gateway;
  }
  await page.goto(suite.server.baseUrl + "settings/roles" + search);
  return gateway;
}

async function proof(page: Page, name: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
    writeFileSync(
      path.join(suite.artifactDir, name + ".png"),
      await page.screenshot({ animations: "disabled" }),
    );
  }
}

suite.define(() => {
  it("lists roles under Settings → Team with the people who have each role", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await openRoles(page);
      const sidebar = page.locator(".settings-sidebar");
      await expect
        .poll(() => sidebar.getByText("Team", { exact: true }).count())
        .toBeGreaterThan(0);
      const collaborator = page.locator(".settings-row--nav").filter({ hasText: "collaborator" });
      await expect.poll(() => collaborator.textContent()).toContain("1 person");
      const operator = page.locator(".settings-row--nav").filter({ hasText: /^operator/ });
      await expect.poll(() => operator.first().textContent()).toContain("2 people");
      await expect.poll(() => page.getByText("1 logins").count()).toBe(1);
      await proof(page, "roles-list");
    });
  });

  it("lists roles on a direct load when the document already carries a display config", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "", {
        displayConfig: true,
        selfProfileId: "p-ada",
      });
      await gateway.resolveDeferred("connect");
      await page.locator(".settings-row--nav").filter({ hasText: "collaborator" }).waitFor();
      expect(await gateway.getRequests("config.get")).toHaveLength(1);
    });
  });

  it("saves an edited role with the loaded hash and confirmed array replacements", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "?role=collaborator");
      await page.getByText("What this role allows").waitFor();
      await expect.poll(() => page.getByText("Maya Chen").count()).toBeGreaterThan(0);
      await proof(page, "roles-editor");
      await page
        .locator("label.roles-scope")
        .filter({ hasText: "Approve agent actions" })
        .locator("input")
        .check();
      await page.getByRole("region", { name: "Unsaved changes" }).waitFor();
      await proof(page, "roles-editor-unsaved");
      const before = (await gateway.getRequests("config.patch")).length;
      await gateway.setMethodDelay("config.patch", 1500);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const saving = page.locator(".roles-savebar button[aria-busy='true']");
      await expect.poll(() => saving.textContent()).toContain("Saving…");
      expect(await saving.locator(".btn__spinner").count()).toBe(1);
      await expect
        .poll(async () => (await gateway.getRequests("config.patch")).length)
        .toBe(before + 1);
      const request = (await gateway.getRequests("config.patch"))[before];
      assert(request && isRecord(request.params) && typeof request.params.raw === "string");
      expect(request.params.baseHash).toBe(HASH);
      expect(request.params.replacePaths).toEqual(
        expect.arrayContaining([
          "gateway.roles.definitions.collaborator.agents",
          "gateway.roles.definitions.collaborator.scopes",
        ]),
      );
      const raw = JSON.parse(request.params.raw) as {
        gateway: { roles: { definitions: { collaborator: { scopes: string[] } } } };
      };
      expect(raw.gateway.roles.definitions.collaborator.scopes).toEqual([
        "operator.sessions.read",
        "operator.sessions.write",
        "operator.approvals",
      ]);
    });
  });

  it("lets a read-all role raise access in sessions it is invited to", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "?role=operator");
      const invitedHeading = page.getByText("When invited to a session", { exact: true });
      await invitedHeading.evaluate((heading) => heading.scrollIntoView({ block: "start" }));
      await expect
        .poll(() => page.getByText("These settings apply when", { exact: false }).count())
        .toBe(1);
      await proof(page, "roles-editor-invitations-unused");
      await page.evaluate(() => {
        history.pushState(null, "", "/settings/roles?role=reviewer");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect
        .poll(() => page.locator(".content-header .page-title").textContent())
        .toBe("reviewer");
      await page.getByText("What this role allows").scrollIntoViewIfNeeded();
      const summary = page.locator(".roles-summary");
      await expect.poll(() => summary.textContent()).toContain("Read every session, never send");
      await proof(page, "roles-editor-view-invitations-off");
      await page.locator('[id="role.sessions.invitations"] input').check();
      await page
        .getByRole("radiogroup", { name: "Most an invitation can give them" })
        .getByRole("radio", { name: "Send" })
        .click();
      await expect
        .poll(() => summary.textContent())
        .toContain("Each invitation can give them up to Send");
      expect(await summary.textContent()).not.toContain("never send");
      await invitedHeading.evaluate((heading) => heading.scrollIntoView({ block: "start" }));
      await proof(page, "roles-editor-view-invitations-on");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await gateway.getRequests("config.patch")).length).toBe(1);
      const [request] = await gateway.getRequests("config.patch");
      assert(request && isRecord(request.params) && typeof request.params.raw === "string");
      const raw = JSON.parse(request.params.raw) as {
        gateway: { roles: { definitions: { reviewer: { sessions: unknown } } } };
      };
      expect(raw.gateway.roles.definitions.reviewer.sessions).toEqual({
        others: "view",
        maxInvitedAccess: "send",
      });
    });
  });

  it("keeps unsaved edits with their role through browser Back", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await openRoles(page);
      const collaborator = page.locator(".settings-row--nav").filter({ hasText: "collaborator" });
      await collaborator.click();
      const access = page.locator('[id="role.sessions.others"] select');
      await access.selectOption("view");
      await page.getByRole("region", { name: "Unsaved changes" }).waitFor();
      await page.goBack();
      await collaborator.getByText("Unsaved changes", { exact: true }).waitFor();
      await page
        .locator(".settings-row--nav")
        .filter({ hasText: /^operator/ })
        .click();
      await expect
        .poll(() => page.locator(".content-header .page-title").textContent())
        .toBe("operator");
      await expect
        .poll(() => page.getByRole("region", { name: "Unsaved changes" }).count())
        .toBe(0);
      await page.goBack();
      await collaborator.click();
      await page.getByRole("region", { name: "Unsaved changes" }).waitFor();
      expect(await access.inputValue()).toBe("view");
      await page.getByRole("button", { name: "Discard", exact: true }).click();
      await page.goBack();
      await collaborator.waitFor();
      expect(await collaborator.getByText("Unsaved changes").count()).toBe(0);
    });
  });

  it("explains administrator access instead of claiming other sessions are hidden", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = rolesConfig();
      config.gateway.roles.definitions.administrator.sessions.others = "none";
      await openRoles(page, undefined, "?role=administrator", { config });
      const summary = page.locator(".roles-summary");
      await summary.getByText("Change Gateway settings, roles and secrets").waitFor();
      expect(await summary.textContent()).toContain("session limits don’t apply to administrators");
      expect(await summary.textContent()).not.toContain(
        "Drafts and incognito sessions stay private",
      );
      const description = page
        .locator(".settings-row")
        .filter({ has: page.getByLabel("Other people’s sessions", { exact: true }) })
        .locator(".settings-row__desc");
      expect(await description.textContent()).toContain(
        "Role session limits don’t apply to administrators.",
      );
      expect(
        await page.getByText("Only their own sessions. Invitations don’t open anything.").count(),
      ).toBe(0);
      await page.locator(".roles-back").click();
      const row = page.locator(".settings-row--nav").filter({ hasText: "administrator" });
      await row.waitFor();
      expect(await row.textContent()).toContain(
        "Role session limits don’t apply to administrators.",
      );
    });
  });

  it("blocks saving a role that could not connect", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await openRoles(page, undefined, "?role=collaborator");
      await page.getByText("What this role allows").waitFor();
      for (const label of ["Read sessions they can access", "Work in sessions they can access"]) {
        await page
          .locator("label.roles-scope")
          .filter({ hasText: label })
          .locator("input")
          .uncheck();
      }
      await expect
        .poll(() =>
          page.getByText("Select at least one Gateway permission.", { exact: false }).count(),
        )
        .toBe(1);
      await expect
        .poll(() => page.getByRole("button", { name: "Save", exact: true }).isDisabled())
        .toBe(true);
      await proof(page, "roles-editor-invalid");
    });
  });

  it.each([390, 1280])(
    "keeps names and role details readable in the people picker at %ipx",
    async (width) => {
      await suite.withPage(
        { ...pageOptions, viewport: { width, height: width === 390 ? 844 : 900 } },
        async ({ page }) => {
          const role = "regional-release-engineering-reviewers";
          const name = "Morgan Example — Regional Integration Reviews";
          const config = rolesConfig();
          const definitions = {
            ...config.gateway.roles.definitions,
            [role]: config.gateway.roles.definitions.collaborator,
          };
          await openRoles(page, undefined, "?role=" + role, {
            config: {
              gateway: {
                roles: {
                  ...config.gateway.roles,
                  definitions,
                },
              },
            },
            usersList: { profiles: [...PROFILES, profile("p-morgan", name, role, "assigned")] },
          });
          for (const action of ["Assign people", "Duplicate"]) {
            await page.getByRole("button", { name: action, exact: true }).first().click();
            const dialog = page.getByRole("dialog");
            const row = dialog.locator(".roles-picker__row").filter({ hasText: name });
            await row.scrollIntoViewIfNeeded();
            const overlap = await row.evaluate(async (label) => {
              await document.fonts.ready;
              const lines = (selector: string) => {
                const range = document.createRange();
                range.selectNodeContents(label.querySelector(selector)!);
                return [...range.getClientRects()];
              };
              return lines(".roles-picker__name").some((a) =>
                lines(".roles-hint").some(
                  (b) =>
                    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
                ),
              );
            });
            expect.soft(overlap, action + ": name and role text overlap").toBe(false);
            await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          }
        },
      );
    },
  );

  it("assigns people to a role through users.setRole", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const profiles = [
        ...PROFILES,
        {
          ...profile("p-jose-nfc", "Jos\u00e9 Rivera", "operator", "default"),
          githubIdentity: {
            login: "andre\u0301-gh",
            profileUrl: "https://github.example.test/andre",
            avatarUrl: "https://github.example.test/andre.png",
          },
        },
        {
          ...profile("p-jose-nfd", "Jose\u0301 Morales", "operator", "default"),
          githubIdentity: {
            login: "ren\u00e9-gh",
            profileUrl: "https://github.example.test/rene",
            avatarUrl: "https://github.example.test/rene.png",
          },
        },
      ];
      const gateway = await openRoles(page, undefined, "?role=collaborator", {
        usersList: { profiles },
      });
      await page.getByText("What this role allows").waitFor();
      await page.getByRole("button", { name: "Assign people" }).first().click();
      const dialog = page.locator(".roles-dialog");
      await dialog.getByText("Dev Patel").waitFor();
      const search = dialog.getByRole("searchbox", { name: "Search people" });
      const rowNames = () => dialog.locator(".roles-picker__name").allTextContents();
      for (const [query, expected] of [
        ["Jose\u0301 Rivera", ["Jos\u00e9 Rivera"]],
        ["Jos\u00e9 Morales", ["Jose\u0301 Morales"]],
        ["Jos\u00e9", ["Jos\u00e9 Rivera", "Jose\u0301 Morales"]],
        ["Jose\u0301", ["Jos\u00e9 Rivera", "Jose\u0301 Morales"]],
        ["jose", ["Jose\u0301 Morales"]],
        ["andr\u00e9-gh", ["Jos\u00e9 Rivera"]],
        ["rene\u0301-gh", ["Jose\u0301 Morales"]],
        ["andre", ["Jos\u00e9 Rivera"]],
        ["no-such-person", []],
      ] as const) {
        await search.fill(query);
        await expect.poll(rowNames).toEqual(expected);
      }
      await search.fill("Jose\u0301 Rivera");
      await expect.poll(rowNames).toEqual(["Jos\u00e9 Rivera"]);
      await dialog
        .locator(".roles-picker__row")
        .filter({ hasText: "Jos\u00e9 Rivera" })
        .locator("input")
        .check();
      await proof(page, "roles-assign");
      await dialog.getByRole("button", { name: "Assign 1" }).click();
      await expect.poll(async () => (await gateway.getRequests("users.setRole")).length).toBe(1);
      const [request] = await gateway.getRequests("users.setRole");
      expect(request?.params).toEqual({ profileId: "p-jose-nfc", role: "collaborator" });
    });
  });

  it("creates a role from a preset", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page);
      await page.getByRole("button", { name: "New role" }).click();
      const dialog = page.locator(".roles-dialog");
      await dialog.getByLabel("Role name").fill("Design Reviewers");
      await expect
        .poll(() =>
          dialog.getByText("Start with a lowercase letter (a–z).", { exact: false }).count(),
        )
        .toBe(1);
      await dialog.getByLabel("Role name").fill("design-reviewers");
      await proof(page, "roles-create");
      await dialog.getByRole("button", { name: "Create role" }).click();
      await expect.poll(async () => (await gateway.getRequests("config.patch")).length).toBe(1);
      const [request] = await gateway.getRequests("config.patch");
      assert(request && isRecord(request.params) && typeof request.params.raw === "string");
      const raw = JSON.parse(request.params.raw) as {
        gateway: { roles: { definitions: Record<string, unknown> } };
      };
      expect(Object.keys(raw.gateway.roles.definitions)).toEqual(["design-reviewers"]);
    });
  });

  it("keeps the person turning roles on as an administrator", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = rolesConfig();
      const { default: _default, ...roles } = config.gateway.roles;
      const gateway = await openRoles(page, undefined, "", {
        config: { gateway: { roles: roles as typeof config.gateway.roles } },
        selfProfileId: "p-dev",
      });
      await page.getByLabel("Role for people without one").selectOption("operator");
      const dialog = page.locator(".roles-dialog");
      const self = dialog.locator(".roles-picker__row").filter({ hasText: "Dev Patel" });
      await expect.poll(() => self.textContent()).toContain("You → administrator");
      expect(await self.locator("input").isChecked()).toBe(true);
      expect(await dialog.getByText("gateway-owner").count()).toBe(0);
      await proof(page, "roles-enable-default");
      const listed = (await gateway.getRequests("users.list")).length;
      await gateway.setMethodDelay("users.setRole", 1500);
      await dialog.getByRole("button", { name: "Turn on roles" }).click();
      const busy = dialog.locator("button[aria-busy='true']");
      await expect.poll(() => busy.textContent()).toContain("Turning on roles…");
      expect(await busy.locator(".btn__spinner").count()).toBe(1);
      await expect.poll(() => dialog.count()).toBe(0);
      expect((await gateway.getRequests("config.patch")).length).toBe(1);
      await expect
        .poll(async () => (await gateway.getRequests("users.list")).length)
        .toBe(listed + 2);
      const [assigned] = await gateway.getRequests("users.setRole");
      expect(assigned?.params).toEqual({ profileId: "p-dev", role: "administrator" });
      const [request] = await gateway.getRequests("config.patch");
      assert(request && isRecord(request.params) && typeof request.params.raw === "string");
      expect(JSON.parse(request.params.raw)).toEqual({
        gateway: { roles: { default: "operator" } },
      });
    });
  });

  it("finishes turning roles on after assigning yourself closes your connection", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = rolesConfig();
      const { default: _default, ...roles } = config.gateway.roles;
      const gateway = await openRoles(page, undefined, "", {
        config: { gateway: { roles: roles as typeof config.gateway.roles } },
        selfProfileId: "p-dev",
      });
      await page.getByLabel("Role for people without one").selectOption("operator");
      const dialog = page.locator(".roles-dialog");
      await dialog.locator(".roles-picker__row").filter({ hasText: "Lena Fischer" }).click();
      await gateway.setMethodDelay("users.setRole", 1500);
      await dialog.getByRole("button", { name: "Turn on roles" }).click();
      await expect.poll(async () => (await gateway.getRequests("users.setRole")).length).toBe(2);
      const requests = await gateway.getRequests("users.setRole");
      expect(requests.map((request) => request.params)).toEqual([
        { profileId: "p-lena", role: "administrator" },
        { profileId: "p-dev", role: "administrator" },
      ]);
      await gateway.closeLatest(1008, "role changed");
      await expect.poll(async () => (await gateway.getRequests("config.patch")).length).toBe(1);
      const [request] = await gateway.getRequests("config.patch");
      assert(request && isRecord(request.params) && typeof request.params.raw === "string");
      expect(JSON.parse(request.params.raw)).toEqual({
        gateway: { roles: { default: "operator" } },
      });
    });
  });

  it("reads the config again when a save is refused", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "?role=collaborator");
      await page.getByText("What this role allows").waitFor();
      await gateway.setMethodResponse("config.patch", {
        __mockError: { code: "INVALID_REQUEST", message: "config changed since last load" },
      });
      await page
        .locator("label.roles-scope")
        .filter({ hasText: "Approve agent actions" })
        .locator("input")
        .check();
      const reads = (await gateway.getRequests("config.get")).length;
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await gateway.getRequests("config.patch")).length).toBe(1);
      await expect
        .poll(async () => (await gateway.getRequests("config.get")).length)
        .toBeGreaterThan(reads);
    });
  });

  it("moves saved assignments off a deleted role before roles are turned on", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = rolesConfig();
      const { default: _default, ...roles } = config.gateway.roles;
      const gateway = await openRoles(page, undefined, "?role=collaborator", {
        config: { gateway: { roles: roles as typeof config.gateway.roles } },
        usersList: {
          profiles: [
            {
              ...profile("p-sam", "Sam Ortiz", "collaborator", "assigned"),
              effectiveRole: undefined,
              roleSource: undefined,
            },
          ],
        },
      });
      await page.getByText("What this role allows").waitFor();
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      const dialog = page.locator(".roles-dialog");
      await dialog.getByRole("button", { name: "Move people and delete" }).click();
      await expect.poll(async () => (await gateway.getRequests("users.setRole")).length).toBe(1);
      const [moved] = await gateway.getRequests("users.setRole");
      expect(moved?.params).toEqual({ profileId: "p-sam", role: expect.any(String) });
    });
  });

  it("shows a refused default-role change", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page);
      await gateway.setMethodResponse("config.patch", {
        __mockError: { code: "INVALID_REQUEST", message: "default role refused" },
      });
      await page.getByLabel("Role for people without one").selectOption("collaborator");
      await page.getByRole("alert").filter({ hasText: "default role refused" }).waitFor();
    });
  });

  it("shows a failed people read with a retry instead of an empty roster", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "", {
        usersList: { __mockError: { code: "UNAVAILABLE", message: "directory down" } },
      });
      await page.getByText("Couldn’t load who has each role.", { exact: false }).waitFor();
      const before = (await gateway.getRequests("users.list")).length;
      await gateway.setMethodResponse("users.list", { profiles: PROFILES });
      await page.getByRole("button", { name: "Retry" }).click();
      await expect
        .poll(async () => (await gateway.getRequests("users.list")).length)
        .toBeGreaterThan(before);
      const collaborator = page.locator(".settings-row--nav").filter({ hasText: "collaborator" });
      await expect.poll(() => collaborator.textContent()).toContain("1 person");
    });
  });

  it("deletes your own role only toward a role that keeps administrator access", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "?role=administrator", {
        selfProfileId: "p-ada",
      });
      await page.getByText("What this role allows").waitFor();
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      const dialog = page.locator(".roles-dialog");
      await dialog.getByText("You have this role.", { exact: false }).waitFor();
      expect(
        await dialog.getByRole("button", { name: "Move people and delete" }).isDisabled(),
      ).toBe(true);
      expect(await gateway.getRequests("users.setRole")).toEqual([]);
    });
  });

  it("reports a duplicated role whose move failed and retries only the move", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await openRoles(page, undefined, "?role=collaborator");
      await page.getByText("What this role allows").waitFor();
      await page.getByRole("button", { name: "Duplicate", exact: true }).click();
      const dialog = page.locator(".roles-dialog");
      await dialog.locator("label.roles-picker__row").filter({ hasText: "Maya Chen" }).click();
      await gateway.setMethodResponse("users.setRole", {
        __mockError: { code: "UNAVAILABLE", message: "directory busy" },
      });
      await dialog.getByRole("button", { name: "Duplicate", exact: true }).click();
      await dialog
        .getByText("collaborator-copy was created, but not everyone you chose has it yet.", {
          exact: false,
        })
        .waitFor();
      expect(await dialog.getByLabel("Role name").isDisabled()).toBe(true);
      await gateway.setMethodResponse("users.setRole", {});
      await dialog.getByRole("button", { name: "Retry assignment" }).click();
      await expect.poll(async () => (await gateway.getRequests("users.setRole")).length).toBe(2);
      expect((await gateway.getRequests("config.patch")).length).toBe(1);
      await expect.poll(() => new URL(page.url()).search).toBe("?role=collaborator-copy");
    });
  });

  it("lists a default-tools role's added tools and removes one", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = rolesConfig();
      const collaborator: { sessions: Record<string, unknown> } =
        config.gateway.roles.definitions.collaborator;
      collaborator.sessions.invitedAlsoAllow = ["session_status"];
      const gateway = await openRoles(page, undefined, "?role=collaborator", { config });
      await page.getByText("What this role allows").waitFor();
      const tools = page.locator("label.roles-tool");
      await tools.first().evaluate((row) => row.scrollIntoView({ block: "center" }));
      await proof(page, "roles-editor-added-tools");
      const counted = await page
        .getByText(/^\d+ tools\. /)
        .first()
        .textContent();
      expect(await tools.count()).toBe(Number(counted?.split(" ")[0]));
      const added = tools.filter({ hasText: "session_status" });
      await added.getByText("Added", { exact: true }).waitFor();
      expect(await added.locator("input").isChecked()).toBe(true);
      expect(await added.locator("input").isDisabled()).toBe(false);
      await added.locator("input").uncheck();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await gateway.getRequests("config.patch")).length).toBe(1);
      const [request] = await gateway.getRequests("config.patch");
      assert(request && isRecord(request.params) && typeof request.params.raw === "string");
      expect(JSON.parse(request.params.raw)).toEqual({
        gateway: {
          roles: {
            definitions: {
              collaborator: {
                ...rolesConfig().gateway.roles.definitions.collaborator,
                sessions: { others: "invited", maxInvitedAccess: "send", invitedAlsoAllow: null },
              },
            },
          },
        },
      });
    });
  });

  it("tells non-administrators that only administrators manage roles", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await openRoles(page, ["operator.read", "operator.write"]);
      await page.getByText("Only administrators can manage roles.").waitFor();
      await expect
        .poll(() => page.locator(".settings-sidebar").getByText("Team", { exact: true }).count())
        .toBe(0);
    });
  });
});
