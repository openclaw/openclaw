import { writeFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import {
  bytesToBase64url,
  gatewayKeyId,
  nativeMlDsa87,
  prepareClawBinding,
  prepareGrantSnapshot,
  sha256,
  utf8,
  verifyOwnership,
} from "../../../packages/openclaw-id-protocol/src/index.ts";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { requireRecord } from "./chat-flow.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
const suite = createControlUiE2eSuite({ name: "OpenClaw ID upgrade" });
const hostname = "studio.example.test";
const audience = "https://discovery.example.test";
const accountId = "demo-owner";
const clawId = "ab".repeat(16);
const generation = "generation";
const grantId = "grant";
const scopeDigest = "A".repeat(43);
const authority = "openclawId.authority";
const status = {
  channel: "local_operator",
  remoteAccessSetup: "local",
  owner: true,
  accountSignIn: "popup",
  connection: { kind: "local" },
  status: { state: "on" },
  link: { linked: true, hostname, clawId: "previous" },
  protocol: { active: "v1", offered: "v2" },
  upgrade: {
    state: "available",
    hostname,
    members: [
      { accountId: "morgan", label: "Morgan", role: "operator" },
      { accountId: "sam", label: "Sam", role: "reader" },
    ],
    impact: { members: 2, ownerDevices: 2, nodes: 1, pendingInvites: 1, automations: 0 },
  },
  services: {
    issuerUrl: "https://issuer.example.test",
    clientId: "control-ui",
    discoveryUrl: audience,
    loaderDomain: "example.test",
  },
};
suite.define(() => {
  it.each(["preparing", "available"])(
    "opens with the latest status when %s changes during dialog import",
    async (state) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const withState = (value: string) => ({
          ...status,
          upgrade: { ...status.upgrade, state: value },
        });
        const gateway = await installMockGateway(page, {
          openclawIdEnabled: true,
          featureMethods: [...defaultControlUiFeatureMethods, "openclawId.status", authority],
          methodResponses: { "openclawId.status": withState(state) },
        });
        const held = await holdModuleResponse(
          page,
          controlUiE2eBuiltModuleRequest("ui/src/components/openclaw-id/remote-setup-dialog.tsx"),
        );
        await page.goto(new URL("new", suite.server.baseUrl).href);
        if (state === "available") {
          await page.getByTestId("remote-access-banner").click({ timeout: 5000 });
        }
        await held.request;
        await gateway.setMethodResponse("openclawId.status", withState("switching"));
        await gateway.emitGatewayEvent("openclawId.people.changed", {});
        held.release();
        const dialog = page.locator("[data-remote-step]");
        await dialog.waitFor({ timeout: 5000 });
        await expect.poll(() => dialog.textContent()).toContain("Switching remote access…");
        expect(await dialog.getByRole("button", { name: /Sign in/ }).count()).toBe(0);
        expect(await gateway.getRequests(authority)).toHaveLength(0);
      });
    },
    45000,
  );

  it("blocks HTTP Discovery before sign-in or kit creation", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const scenario = {
        featureMethods: [...defaultControlUiFeatureMethods, "openclawId.status", authority],
        methodResponses: {
          "openclawId.status": {
            ...status,
            services: { ...status.services, discoveryUrl: "http://discovery.example.test" },
          },
        },
      };
      const gateway = await installMockGateway(page, scenario);
      await page.route("**" + CONTROL_UI_BOOTSTRAP_CONFIG_PATH, (route) =>
        route.fulfill({
          json: { ...createControlUiMockBootstrapConfig(scenario), openclawIdEnabled: true },
        }),
      );
      await page.goto(new URL("new", suite.server.baseUrl).href);
      await page.getByTestId("remote-access-banner").click();
      const firstStep = page.locator('[data-remote-step="changes"]');
      const alert = firstStep.getByRole("alert");
      await alert.waitFor({ timeout: 5000 });
      expect(await alert.textContent()).toContain("gateway.openclawId.discoveryUrl");
      expect(
        await firstStep.getByRole("button", { name: "Sign in to continue" }).isDisabled(),
      ).toBe(true);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [alert], {
          animations: "disabled",
          elements: [firstStep],
        });
        await writeFile(`${suite.artifactDir}/https-${colorScheme}.png`, frame.elements[0]!.png);
      }
      await firstStep.getByRole("button", { name: "Cancel" }).click();
      expect(await gateway.getRequests(authority)).toHaveLength(0);
    });
  }, 45000);
  it("waits for a click before explaining that Discovery lacks v2", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const reason =
        "Discovery doesn't support OpenClaw ID v2 yet. Ask the Discovery operator to turn on v2, then try again.";
      const scenario = {
        featureMethods: [...defaultControlUiFeatureMethods, "openclawId.status", authority],
        methodResponses: {
          "openclawId.status": {
            ...status,
            upgrade: { ...status.upgrade, state: "unavailable", reason },
          },
        },
      };
      const gateway = await installMockGateway(page, scenario);
      await page.route("**" + CONTROL_UI_BOOTSTRAP_CONFIG_PATH, (route) =>
        route.fulfill({
          json: { ...createControlUiMockBootstrapConfig(scenario), openclawIdEnabled: true },
        }),
      );
      await page.goto(new URL("new", suite.server.baseUrl).href);
      const banner = page.getByTestId("remote-access-banner");
      await banner.waitFor({ timeout: 8000 });
      expect(await page.locator("[data-remote-step]").count()).toBe(0);
      await banner.click();
      const dialog = page.locator("[data-remote-step]");
      await dialog.getByText(reason).waitFor({ timeout: 5000 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [], {
          animations: "disabled",
          elements: [dialog],
        });
        await writeFile(
          `${suite.artifactDir}/discovery-v2-${colorScheme}.png`,
          frame.elements[0]!.png,
        );
      }
      expect(await gateway.getRequests(authority)).toHaveLength(0);
    });
  }, 45000);
  it("explains a discarded preparation after reload without confirming again", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const scenario = {
        featureMethods: [...defaultControlUiFeatureMethods, "openclawId.status", authority],
        methodResponses: {
          "openclawId.status": { ...status, upgrade: { ...status.upgrade, state: "preparing" } },
        },
      };
      const gateway = await installMockGateway(page, scenario);
      await page.route("**" + CONTROL_UI_BOOTSTRAP_CONFIG_PATH, (route) =>
        route.fulfill({
          json: { ...createControlUiMockBootstrapConfig(scenario), openclawIdEnabled: true },
        }),
      );
      await page.goto(new URL("new", suite.server.baseUrl).href);
      await page.getByText("Preparing remote access…", { exact: true }).waitFor({ timeout: 5000 });
      await gateway.setMethodResponse("openclawId.status", status);
      await page.reload();
      await page.getByText(/The upgrade didn't finish/).waitFor({ timeout: 10000 });
      expect(await gateway.getRequests(authority, { action: "setup_commit" })).toHaveLength(0);
    });
  }, 45000);
  it.each(["upgrade", "setup"])(
    "%s: keeps the kit local and signs the reviewed address once",
    async (flow) => {
      const first = flow === "setup";
      const gatewayKey = "B".repeat(3456);
      const target = {
        accountId,
        hostname,
        audience,
        clawId,
        generation,
        grantId,
        scopeDigest,
        gatewayKey,
        gatewayKeyId: await gatewayKeyId(gatewayKey),
      };
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page, context }) => {
        if (first) {
          await page.addInitScript(() => {
            Reflect.deleteProperty(SubtleCrypto.prototype, "getPublicKey");
          });
        }
        const scenario = {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "openclawId.status",
            authority,
            "openclawId.formerPeople",
            "openclawId.membership",
            "openclawId.enrollment.pending",
            "openclawId.enrollment.approve",
          ],
          methodResponses: {
            "openclawId.status": {
              ...status,
              protocol: { active: first ? null : "v1", offered: "v1" },
              upgrade: null,
              link: first ? { linked: false } : status.link,
            },
            "openclawId.enrollment.pending": { pending: null },
            "openclawId.enrollment.approve": { ok: true },
            "openclawId.formerPeople": first
              ? null
              : {
                  ownerDevices: [
                    { label: "Laptop", state: "waiting" },
                    { label: "Phone", state: "waiting" },
                  ],
                  members: [
                    { label: "Morgan", accountId: "morgan", role: "operator", state: "invited" },
                    { label: "Sam", accountId: "sam", role: null, state: "not_invited" },
                  ],
                  nodes: [{ name: "Studio", state: "waiting" }],
                  pendingInvites: 1,
                },
          },
        };
        const gateway = await installMockGateway(page, scenario, {
          requestHandlers: {
            "openclawId.membership": (raw) => {
              if (requireRecord(raw).action === "list") {
                return {
                  clawId,
                  role: "owner",
                  revision: 1,
                  digest: "rev",
                  invites: [],
                  roles: [{ defined: true, name: "reader", admin: false }],
                };
              }
              return { inviteId: "sam", url: "https://studio.example.test/join" };
            },
            [authority]: (raw) => {
              const { action } = requireRecord(raw);
              switch (action) {
                case "account_begin":
                  return {
                    state: "demo",
                    authorizationUrl: "https://issuer.example.test/authorize",
                  };
                case "account_complete":
                  return {
                    account: { sub: accountId, exp: Date.now() / 1000 + 600 },
                    idToken: "synthetic",
                  };
                case "account_link_code":
                  return { code: "demo" };
                case "check_name":
                  return { hostname, available: true };
                case "setup_key":
                  return target;
                case "setup_commit":
                  return { published: true, clawId };
                default:
                  throw new Error("Unexpected action");
              }
            },
          },
        });
        await page.route("**" + CONTROL_UI_BOOTSTRAP_CONFIG_PATH, (route) =>
          route.fulfill({
            json: { ...createControlUiMockBootstrapConfig(scenario), openclawIdEnabled: true },
          }),
        );
        await context.route("https://issuer.example.test/authorize", (route) =>
          route.fulfill({ body: "Demo sign-in" }),
        );
        await page.goto(new URL("new", suite.server.baseUrl).href);
        const dialog = page.locator("[data-remote-step]");
        const click = (name: string) =>
          dialog.getByRole("button", { name, exact: true }).click({ timeout: 5000 });
        const capture = async (
          step: string,
          item = page.locator(`[data-remote-step="${step}"]`),
        ) => {
          await item.waitFor({ timeout: 6000 });
          for (const colorScheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme });
            const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [item], {
              animations: "disabled",
              elements: [item],
            });
            await writeFile(
              `${suite.artifactDir}/${step}-${colorScheme}.png`,
              frame.elements[0]!.png,
            );
          }
        };
        const sidebar = page.locator("openclaw-app-sidebar:visible .sidebar-shell");
        const banner = page.getByTestId("remote-access-banner");
        await gateway.waitForRequest("openclawId.status");
        await sidebar.waitFor();
        await capture("before", sidebar);
        await gateway.setMethodResponse(
          "openclawId.status",
          first
            ? {
                ...status,
                protocol: { active: null, offered: "v2" },
                upgrade: null,
                link: { linked: false, version: 2 },
              }
            : status,
        );
        await gateway.emitGatewayEvent("openclawId.people.changed", {});
        await banner.waitFor({ timeout: 12000 });
        await capture("banner", sidebar);
        await page.locator("openclaw-app-sidebar:visible .sidebar-identity-card").click();
        const menu = page.locator('.sidebar-identity-menu[data-phase="open"]');
        await menu
          .getByText(first ? "Set up remote access" : "Upgrade remote access", { exact: true })
          .waitFor({ timeout: 5000 });
        if (first) {
          await menu.getByText("Set up remote access", { exact: true }).click();
        } else {
          await page.keyboard.press("Escape");
          await banner.click({ timeout: 5000 });
        }
        await capture("changes");
        if (first) {
          await click("Continue");
          await capture("sign");
        } else {
          const all = dialog.getByRole("checkbox", { name: "Select all" });
          expect(await all.isChecked()).toBe(true);
          await dialog.getByRole("checkbox", { name: /Sam/ }).uncheck();
          expect(await all.isChecked()).toBe(false);
        }
        const signIn = async (label: string) => {
          const [popup] = await Promise.all([context.waitForEvent("page"), click(label)]);
          await popup.waitForURL("https://issuer.example.test/authorize");
          await popup.route("**/openclaw-id/callback?*", async (route) => {
            const response = await page.request.get(suite.server.baseUrl);
            const body = (await response.text()).replace(
              /<html\b/i,
              '<html data-openclaw-id-enabled="true" data-openclaw-control-ui-base-path=""',
            );
            await route.fulfill({ response, body });
          });
          await popup
            .goto(new URL("openclaw-id/callback?state=demo&code=demo", suite.server.baseUrl).href)
            .catch((error: unknown) => {
              if (!popup.isClosed()) {
                throw error;
              }
            });
        };
        await signIn(first ? "Sign in with OpenClaw ID" : "Sign in to continue");
        if (first) {
          await dialog.getByRole("textbox").fill("studio");
          await click("Check name");
          await dialog.getByText(hostname, { exact: true }).waitFor();
          await capture("address");
          expect(await dialog.textContent()).toContain(hostname);
          expect(await dialog.locator("input").count()).toBe(1);
          await click("Continue");
        }
        await capture("kit");
        expect(await dialog.getByRole("checkbox").isChecked()).toBe(false);
        expect(await dialog.locator("onepassword-save-button").count()).toBe(1);
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          click("Download as text file"),
        ]);
        const kit = await text(await download.createReadStream());
        expect(kit).toMatch(/^OpenClaw Recovery Kit\n\nRecovery code: OCK2(-[0-9A-Z]{4}){14}\n/);
        expect(kit).toContain(`\nAccount ID: ${accountId}\nClaw ID: ${clawId}\n`);
        expect(kit).not.toContain("{");
        const code = /Recovery code: (\S+)/.exec(kit)![1]!;
        const kitId = /Recovery kit ID: (\S+)/.exec(kit)![1]!;
        expect(download.suggestedFilename()).toBe(
          `${hostname}-recovery-${new Date().toISOString().slice(0, 10)}-${kitId}.txt`,
        );
        expect(await dialog.getByRole("button", { name: "Continue" }).isDisabled()).toBe(true);
        await dialog.getByRole("checkbox").check();
        expect(await gateway.getRequests(authority, { action: "setup_prepare" })).toHaveLength(0);
        await gateway.deferNext(authority, { action: "setup_prepare" });
        await click("Continue");
        const request = await gateway.waitForRequest(authority, {
          match: { action: "setup_prepare" },
        });
        const keys = requireRecord(requireRecord(request.params).keys);
        expect(Object.keys(keys).toSorted()).toEqual(["ownerKey", "recoveryKey", "rootPin"]);
        const ownerKey = String(keys.ownerKey);
        expect(kitId).toBe(bytesToBase64url(await sha256(utf8(ownerKey))).slice(0, 12));
        const recoveryKey = String(keys.recoveryKey);
        const identity = {
          accountId,
          clawId,
          generation,
          role: "owner" as const,
          rootPin: String(keys.rootPin),
        };
        const { grantDigest } = await prepareGrantSnapshot(
          { ...identity, bindingDigest: null },
          {
            subjects: [
              {
                grant: { accountId, role: "owner", grantId, scopeDigest },
                registration: { ...identity, grantId, recoveryKey, bindingDigest: null },
                devices: [],
              },
            ],
            nodes: [],
          },
        );
        const resolveApproval = async (challenge: string, expiresAtMs: number) => {
          const binding = {
            kind: "setup" as const,
            initial: { ...identity, hostname },
            ownerKey,
            gatewayKey,
            audience,
            challenge,
            grantDigest,
          };
          const prepared = await prepareClawBinding(binding);
          await gateway.resolveDeferred(authority, {
            request: binding,
            bindingDigest: prepared.bindingDigest,
            expiresAtMs,
          });
          return prepared;
        };
        let plan = await resolveApproval("A".repeat(43), Date.now() + (first ? 120000 : 1000));
        await capture("confirm");
        if (!first) {
          expect(await dialog.textContent()).toContain("Morgan · operator");
          expect(await dialog.textContent()).not.toContain("Sam · reader");
        }
        expect(await dialog.locator("code").textContent()).toBe(kitId);
        await dialog.getByRole("checkbox").check();
        if (!first) {
          await click("Switch remote access");
          await capture("expired");
          expect(await dialog.textContent()).toContain("Your sign-in expired before you confirmed");
          expect(await dialog.locator("code").textContent()).toBe(kitId);
          expect(await gateway.getRequests(authority, { action: "setup_commit" })).toHaveLength(0);
          expect(await gateway.getRequests(authority, { action: "setup_cancel" })).toHaveLength(0);
          await gateway.deferNext(authority, { action: "setup_prepare" });
          await signIn("Sign in again");
          await gateway.waitForRequest(authority, { match: { action: "setup_prepare" }, after: 1 });
          plan = await resolveApproval(`${"B".repeat(42)}A`, Date.now() + 120000);
          await page.locator('[data-remote-step="confirm"]').waitFor({ timeout: 5000 });
          expect(await dialog.locator("code").textContent()).toBe(kitId);
          await dialog.getByRole("checkbox").check();
        }
        await gateway.deferNext(authority, { action: "setup_commit" });
        await click(first ? "Finish setup" : "Switch remote access");
        await capture("progress");
        const commit = await gateway.waitForRequest(authority, {
          match: { action: "setup_commit" },
        });
        expect(requireRecord(commit.params).reinvite).toEqual(
          first ? undefined : { members: [{ accountId: "morgan", role: "operator" }] },
        );
        expect(
          await verifyOwnership(
            plan.owner,
            ownerKey,
            requireRecord(commit.params).ownerProof,
            nativeMlDsa87,
          ),
        ).toBe(true);
        expect(page.workers().some((worker) => worker.url().includes("ml-dsa"))).toBe(first);
        const sent = JSON.stringify(await gateway.getRequests(authority));
        expect(sent.includes(code) || sent.includes(code.replaceAll("-", "").slice(4))).toBe(false);
        await gateway.setMethodResponse("openclawId.status", {
          ...status,
          link: { version: 2, linked: true, clawId, hostname },
          protocol: { active: "v2", offered: "v2" },
          upgrade: null,
        });
        await gateway.resolveDeferred(authority, { published: true, clawId });
        expect(await gateway.getRequests(authority, { action: "setup_commit" })).toHaveLength(1);
        if (first) {
          await capture("done");
          await click("Close");
          return;
        }
        await capture("people");
        expect(await dialog.textContent()).toContain("Morgan");
        await dialog.getByText("Unassigned", { exact: true }).waitFor();
        await click("Choose role");
        const rolePicker = dialog.getByRole("combobox", { name: "Role for Sam" });
        await rolePicker.waitFor();
        expect(await rolePicker.inputValue()).toBe("");
        expect(await dialog.getByRole("button", { name: "Invite again" }).isDisabled()).toBe(true);
        await capture("choose-role", dialog);
        await rolePicker.selectOption("reader");
        expect(
          await gateway.getRequests("openclawId.membership", { action: "inviteMember" }),
        ).toHaveLength(0);
        await click("Invite again");
        await gateway.waitForRequest("openclawId.membership", {
          match: {
            action: "inviteMember",
            role: "reader",
            audience: { kind: "account_id", value: "sam" },
          },
        });
        await dialog.getByText("Send this private link to the member.").waitFor();
        await click("Finish later");
        expect(
          await gateway.getRequests("openclawId.formerPeople", { dismiss: true }),
        ).toHaveLength(0);
        await page.locator("openclaw-app-sidebar:visible .sidebar-identity-card").click();
        await menu.getByText("Reconnect people", { exact: true }).click({ timeout: 8000 });
        await dialog.getByText("Morgan", { exact: true }).waitFor();
        expect(await dialog.getByRole("button", { name: "Approve device" }).count()).toBe(0);
        await gateway.setMethodResponse("openclawId.enrollment.pending", {
          pending: {
            operationId: "synthetic",
            code: "ABCD-2345",
            role: "member",
            accountId: "morgan",
            expiresAtMs: Date.now() + 120000,
          },
        });
        await gateway.emitGatewayEvent("openclawId.people.changed", {});
        const approve = dialog.getByRole("button", { name: "Approve device" });
        await dialog.getByText("ABCD-2345").waitFor();
        expect(await approve.isDisabled()).toBe(true);
        await capture("approval", dialog);
        await page.setViewportSize({ width: 390, height: 700 });
        const finishLater = dialog.getByRole("button", { name: "Finish later" });
        await expect
          .poll(async () =>
            finishLater.evaluate(
              (button) => button.getBoundingClientRect().bottom <= window.innerHeight,
            ),
          )
          .toBe(true);
        expect(await dialog.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);
        await page.setViewportSize({ width: 1280, height: 900 });
        await dialog.getByRole("checkbox").check();
        await approve.click();
        await gateway.waitForRequest("openclawId.enrollment.approve", {
          match: { operationId: "synthetic", code: "ABCD-2345" },
        });
        await gateway.setMethodResponse("openclawId.enrollment.pending", { pending: null });
        await gateway.setMethodResponse("openclawId.formerPeople", {
          ownerDevices: [
            { label: "Laptop", state: "reconnected" },
            { label: "Phone", state: "reconnected" },
          ],
          members: status.upgrade.members.map(({ accountId: id, label, role }) => ({
            accountId: id,
            label,
            role,
            state: "joined",
          })),
          nodes: [{ name: "Studio", state: "paired" }],
          pendingInvites: 0,
        });
        await gateway.emitGatewayEvent("openclawId.people.changed", {});
        await dialog.getByText("Paired", { exact: true }).waitFor();
        expect(await dialog.getByText("Joined", { exact: true }).count()).toBe(2);
        expect(await dialog.getByText("Reconnected", { exact: true }).count()).toBe(2);
        await capture("reconnected", dialog);
        await click("Dismiss list");
        await gateway.waitForRequest("openclawId.formerPeople", { match: { dismiss: true } });
      });
    },
    90000,
  );
});
