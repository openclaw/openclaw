import { writeFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { assert, expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Access guest Code Mode notice" });
const config = { agents: { entries: { main: { tools: { codeMode: true } } } } };
const guest = (codeMode: unknown) => ({
  name: "guest",
  defined: true,
  sessions: "invited",
  maxInvitedAccess: "send",
  invitedPermission: "workspace",
  requiresSandbox: false,
  admin: false,
  codeMode,
});
const unavailable = 'Code Mode executor "quickjs" is unavailable or disabled.';

async function seedOwnerDevice(page: Page) {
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

async function openAccess(
  page: Page,
  scopes: string[],
  extraResponses: Record<string, unknown> = {},
) {
  const gateway = await installMockGateway(page, {
    openclawIdEnabled: true,
    featureMethods: ["config.patch"],
    operatorScopes: scopes,
    methodResponses: {
      "config.get": { ...configSnapshot(config, "config-hash-1"), sourceConfig: config },
      "config.patch": { ok: true, hash: "config-hash-2", config },
      "openclawId.status": {
        status: { state: "on" },
        owner: true,
        channel: "local_operator",
        link: { linked: true },
      },
      "openclawId.people": { link: { linked: true } },
      ...extraResponses,
    },
  });
  await page.goto(suite.server.baseUrl + "access");
  await page.locator(".ocid-access").waitFor();
  const devicePub = await seedOwnerDevice(page);
  const link = (codeMode: unknown) => ({
    linked: true,
    clawId: "synthetic-claw",
    ownerDevices: [{ devicePub, label: "Synthetic browser", peerKeys: [], cert: {} }],
    roles: [guest(codeMode)],
    members: [],
    invites: [],
  });
  const publish = async (codeMode: unknown) => {
    await gateway.setMethodResponse("openclawId.people", { link: link(codeMode) });
    await gateway.emitGatewayEvent("openclawId.people.changed");
  };
  return { gateway, link, publish };
}

async function capture(page: Page, target: Locator, name: string) {
  const frame = await takeControlUiScreenshotFrame(page, target, [target], {
    animations: "disabled",
  });
  writeFileSync(path.join(suite.artifactDir, `${name}.png`), frame.png);
}

suite.define(() => {
  it("switches guest agents to QuickJS with one config.patch and rereads readiness", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", reducedMotion: "reduce" },
      async ({ page }) => {
        const { gateway, publish } = await openAccess(page, [
          "operator.admin",
          "operator.read",
          "operator.write",
        ]);
        const form = page.locator(".ocid-access__form").first();
        await publish({ ready: true });
        await form.waitFor();
        await capture(page, form, "before-ready");
        await publish({ ready: false, agents: [{ agentId: "main", reason: "node_executor" }] });
        const notice = page.locator(".ocid-access__code-mode-notice");
        await expect
          .poll(() => notice.textContent())
          .toContain("Guests can't use Code Mode with OpenClaw yet");
        await capture(page, form, "after-notice");

        await notice.getByRole("button", { name: "Turn on for guests…", exact: true }).click();
        const dialog = page.locator("openclaw-modal-dialog .ocid-code-mode-dialog");
        await dialog.waitFor();
        expect(await dialog.textContent()).toContain(
          "OpenClaw will run code in a sandbox (QuickJS) instead of directly on this computer.",
        );
        const change = dialog.locator("details");
        expect(await change.getAttribute("open")).toBeNull();
        await change.locator("summary").click();
        expect(await change.textContent()).toContain(
          "agents.entries.main.tools.codeMode.executor → quickjs",
        );
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        await capture(page, dialog, "after-modal");

        const reads = (await gateway.getRequests("openclawId.people")).length;
        await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
        await expect.poll(() => gateway.getRequests("config.patch")).toHaveLength(1);
        const request = (await gateway.getRequests("config.patch"))[0];
        assert(isRecord(request?.params) && typeof request.params.raw === "string");
        expect(JSON.parse(request.params.raw)).toEqual({
          agents: {
            entries: { main: { tools: { codeMode: { enabled: true, executor: "quickjs" } } } },
          },
        });
        expect(request.params.baseHash).toBe("config-hash-1");
        await expect.poll(() => dialog.count()).toBe(0);
        expect((await gateway.getRequests("openclawId.people")).length).toBeGreaterThanOrEqual(
          reads + 2,
        );
        await publish({
          ready: false,
          agents: [{ agentId: "main", reason: "quickjs_unavailable", detail: unavailable }],
        });
        await expect
          .poll(() => notice.textContent())
          .toContain(
            "The sandboxed runner isn't available on this Gateway, so guests can't use Code Mode here.",
          );
        expect(await notice.locator("details").textContent()).toContain(unavailable);
        expect(await notice.getByRole("button").count()).toBe(0);
        await capture(page, form, "after-quickjs-unavailable");
      },
    );
  });

  it("rechecks QuickJS before saving and keeps Node when it can't load", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", reducedMotion: "reduce" },
      async ({ page }) => {
        const { gateway, link, publish } = await openAccess(page, [
          "operator.admin",
          "operator.read",
          "operator.write",
        ]);
        const form = page.locator(".ocid-access__form").first();
        await publish({ ready: false, agents: [{ agentId: "main", reason: "node_executor" }] });
        const notice = page.locator(".ocid-access__code-mode-notice");
        await notice.getByRole("button", { name: "Turn on for guests…", exact: true }).click();
        const dialog = page.locator("openclaw-modal-dialog .ocid-code-mode-dialog");
        await dialog.waitFor();
        await gateway.setMethodResponse("openclawId.people", {
          link: link({
            ready: false,
            agents: [{ agentId: "main", reason: "node_executor", quickjsUnavailable: unavailable }],
          }),
        });
        await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
        await expect
          .poll(() => dialog.locator("[role=alert]").textContent())
          .toBe("The sandboxed runner isn't available on this Gateway, so nothing changed.");
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        expect(
          await dialog.getByRole("button", { name: "Turn on", exact: true }).isDisabled(),
        ).toBe(true);
        await capture(page, dialog, "after-refused-switch");
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect.poll(() => dialog.count()).toBe(0);
        await expect
          .poll(() => notice.textContent())
          .toContain(
            "The sandboxed runner isn't available on this Gateway, so guests can't use Code Mode here.",
          );
        expect(await notice.locator("details").textContent()).toContain(unavailable);
        expect(await notice.getByRole("button").count()).toBe(0);
        await capture(page, form, "after-quickjs-cannot-load");
      },
    );
  });

  it("saves nothing when the readiness check before saving fails", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", reducedMotion: "reduce" },
      async ({ page }) => {
        const { gateway, publish } = await openAccess(page, [
          "operator.admin",
          "operator.read",
          "operator.write",
        ]);
        await publish({ ready: false, agents: [{ agentId: "main", reason: "node_executor" }] });
        const notice = page.locator(".ocid-access__code-mode-notice");
        await notice.getByRole("button", { name: "Turn on for guests…", exact: true }).click();
        const dialog = page.locator("openclaw-modal-dialog .ocid-code-mode-dialog");
        await dialog.waitFor();
        const after = await gateway.deferNext("openclawId.people");
        await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
        await gateway.waitForRequest("openclawId.people", { after });
        await gateway.rejectDeferred("openclawId.people", {
          code: "UNAVAILABLE",
          message: "People are unavailable.",
        });
        await expect
          .poll(() => dialog.locator("[role=alert]").textContent())
          .toContain("couldn't check QuickJS before saving, so nothing was saved");
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
      },
    );
  });

  it("names agents by their display names, including configured names", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", reducedMotion: "reduce" },
      async ({ page }) => {
        const { publish } = await openAccess(page, ["operator.admin", "operator.read"], {
          "agents.list": {
            defaultId: "main",
            mainKey: "main",
            scope: "per-sender",
            agents: [{ id: "main" }, { id: "ops", name: "Ops Desk" }],
          },
        });
        await publish({
          ready: false,
          agents: [
            { agentId: "main", reason: "node_executor" },
            { agentId: "ops", reason: "node_executor" },
          ],
        });
        const notice = page.locator(".ocid-access__code-mode-notice");
        await expect
          .poll(() => notice.locator("strong").textContent())
          .toBe("Guests can't use Code Mode with OpenClaw and Ops Desk yet");
      },
    );
  });

  it("shows the notice without the switch to viewers who cannot write config", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", reducedMotion: "reduce" },
      async ({ page }) => {
        const { gateway, publish } = await openAccess(page, ["operator.read", "operator.write"]);
        await publish({ ready: false, agents: [{ agentId: "main", reason: "node_executor" }] });
        const notice = page.locator(".ocid-access__code-mode-notice");
        await expect
          .poll(() => notice.textContent())
          .toContain("Guests can't use Code Mode with OpenClaw yet");
        expect(await notice.getByRole("button").count()).toBe(0);
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
      },
    );
  });
});
