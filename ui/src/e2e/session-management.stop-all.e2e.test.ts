import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installSessionRows, withSessionPage } from "./session-management.compact.test-support.ts";
import {
  captureUiProof,
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();
const row = {
  key: "agent:main:dashboard:review",
  agentId: "main",
  label: "Research",
  sessionId: "research-session",
  status: "running",
  hasActiveRun: true,
  updatedAt: Date.now(),
};
const method = "sessions.forceKill";
const featureMethods = [...defaultControlUiFeatureMethods, method];
const admin = ["operator.admin", "operator.write", "operator.read"];

suite.define(() => {
  it.each([
    {
      reason: "a writer without admin access",
      operatorScopes: ["operator.read", "operator.write"],
    },
    { reason: "an idle chat", session: { ...row, status: "done", hasActiveRun: false } },
  ])("hides Stop all work for $reason", async ({ operatorScopes, session }) => {
    await withSessionPage(suite, async (page) => {
      const gateway = await installSessionRows(page, [session ?? row], {
        featureMethods,
        operatorScopes: operatorScopes ?? admin,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      await page.locator(".chat-header-session-menu__trigger").click();
      await page.getByRole("menuitem", { name: "Rename", exact: false }).first().waitFor();
      expect(await page.getByRole("menuitem", { name: "Stop all work…" }).count()).toBe(0);
      expect(await gateway.getRequests(method)).toHaveLength(0);
    });
  });

  it("shows an admin request failure when force-kill is not advertised", async () => {
    await withSessionPage(suite, async (page) => {
      const gateway = await installSessionRows(page, [row], {
        featureMethods: [...defaultControlUiFeatureMethods],
        operatorScopes: admin,
        methodResponses: {
          [method]: {
            __mockError: { code: "INVALID_REQUEST", message: "Unknown method: sessions.forceKill" },
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      await page.locator(".chat-header-session-menu__trigger").click();
      await page.getByRole("menuitem", { name: "Stop all work…", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Stop all work" }).click();
      await page.getByText("Unknown method: sessions.forceKill", { exact: false }).waitFor();
      expect(await gateway.getRequests(method)).toHaveLength(1);
    });
  });

  it.each([
    {
      label: "a queued chat",
      session: { ...row, status: "queued", hasActiveRun: false },
      width: 1280,
    },
    { label: "a mobile chat", session: row, width: 400 },
    {
      label: "a queued mobile chat",
      session: { ...row, status: "queued", hasActiveRun: false },
      width: 400,
    },
  ])("warns if some work in $label could not be stopped", async ({ session, width }) => {
    await withSessionPage(
      suite,
      async (page) => {
        await installSessionRows(page, [session], {
          featureMethods,
          operatorScopes: admin,
          methodResponses: {
            [method]: { ok: true, found: true, sessionKey: row.key, failures: ["commands"] },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
        await page.locator(".chat-header-session-menu__trigger").click();
        const stop =
          width === 400
            ? page.getByRole("menuitem", { name: "Stop all work", exact: true })
            : page.getByRole("menuitem", { name: "Stop all work…", exact: true });
        await stop.waitFor({ timeout: 4000 });
        if (width === 400 && !session.hasActiveRun) {
          await captureUiProof(suite, page, "mobile-menu.png");
        }
        await stop.click();
        await page.getByRole("dialog").getByRole("button", { name: "Stop all work" }).click();
        await page
          .getByText("Some work may still be running. Check this chat before trying again.")
          .waitFor();
        expect(await page.getByText("Stop requested.", { exact: false }).count()).toBe(0);
      },
      { viewport: { width, height: 820 } },
    );
  });

  it("requires confirmation before stopping all work in just the selected chat", async () => {
    await withSessionPage(suite, async (page) => {
      const gateway = await installSessionRows(page, [row], {
        featureMethods,
        operatorScopes: admin,
        methodResponses: {
          [method]: {
            ok: true,
            found: true,
            sessionKey: row.key,
            queuedCancelled: 1,
            failures: [],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      const menu = page.locator(".chat-header-session-menu__trigger");
      const stop = page.getByRole("menuitem", { name: "Stop all work…" });
      const dialog = page.getByRole("dialog", { name: "Stop all work in Research?" });
      await menu.click();
      await page.getByRole("menuitem", { name: "Rename", exact: false }).first().waitFor();
      await captureUiProof(suite, page, "session-actions.png");
      await stop.click({ timeout: 4000 });
      await dialog.waitFor();
      await dialog
        .getByText(
          "Unsent browser messages, Talk requests not yet submitted and replies waiting for playback are unaffected.",
          { exact: false },
        )
        .waitFor();
      await captureUiProof(suite, page, "confirm-stop.png");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(await gateway.getRequests(method)).toHaveLength(0);
      await menu.click();
      await stop.click();
      await dialog.getByRole("button", { name: "Stop all work" }).click();
      expect((await gateway.waitForRequest(method)).params).toEqual({
        key: row.key,
        agentId: row.agentId,
      });
      await page.getByText("Stop requested. Some work may still be finishing.").waitFor();
      await captureUiProof(suite, page, "stop-requested.png");
      expect(await gateway.getRequests(method)).toHaveLength(1);
      expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
    });
  });
});
