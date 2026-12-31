import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI approval flow",
  trackBrowserContexts: true,
});

const activeSessionKey = "agent:main:main";

function approval(id: string, command: string, createdAtMs: number, sessionKey = activeSessionKey) {
  return {
    id,
    createdAtMs,
    expiresAtMs: Date.now() + 60_000,
    request: { command, agentId: "main", sessionKey },
  };
}

function approvalInboxButton(page: Page) {
  return page.locator("openclaw-sidebar-attention .sidebar-issues-button");
}

function approvalInboxPanel(page: Page) {
  return page.locator("openclaw-sidebar-attention #sidebar-issues-panel");
}
const inlineApproval = (page: Page, id: string) =>
  page.locator(`.chat-inline-approval [data-approval-id="${id}"]`);
async function openChat(
  options: Parameters<typeof installMockGateway>[1] = {},
  mobile = false,
  viewport = { height: 800, width: mobile ? 390 : 1200 },
) {
  const context = await suite.newBrowserContext({
    viewport,
    hasTouch: mobile,
  });
  const page = await context.newPage();
  const gateway = await installMockGateway(page, options);
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, activeSessionKey));
  await gateway.waitForRequest("sessions.list");
  const request = (...args: Parameters<typeof approval>) =>
    gateway.emitGatewayEvent("exec.approval.requested", approval(...args));
  return { page, gateway, request };
}

suite.define(() => {
  it.each([false, true])(
    "opens the source chat without deciding the request (touch: %s)",
    async (mobile) => {
      const sourceSession = {
        key: "agent:main:review-navigation",
        label: "Review release notes",
        kind: "direct",
        updatedAt: 2_000,
      };
      const { page, gateway } = await openChat(
        {
          sessionKey: activeSessionKey,
          sessions: [
            { key: activeSessionKey, label: "Main", kind: "direct", updatedAt: 1_000 },
            sourceSession,
          ],
        },
        mobile,
      );
      const id = "plugin:release-notes";
      await gateway.emitGatewayEvent("plugin.approval.requested", {
        id,
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 5 * 60_000,
        request: {
          title: "Post GitHub comment?",
          pluginId: "github",
          agentId: "main",
          sessionKey: sourceSession.key,
          allowedDecisions: ["allow-once", "deny"],
        },
      });
      if (mobile) {
        await page.getByRole("button", { name: "Expand sidebar" }).tap();
        await page.locator(".nav-drawer").waitFor();
        await approvalInboxButton(page).tap();
      } else {
        await approvalInboxButton(page).click();
      }
      const inbox = approvalInboxPanel(page);
      const sourceLink = inbox
        .locator('[data-approval-id="plugin:release-notes"]')
        .getByRole("link", { name: sourceSession.label, exact: true });
      await sourceLink.waitFor();
      expect(await sourceLink.evaluate((link) => getComputedStyle(link).textDecorationLine)).toBe(
        "none",
      );
      if (mobile) {
        await sourceLink.tap();
      } else {
        await sourceLink.press("Enter");
      }
      await inbox.waitFor({ state: "hidden" });
      if (mobile) {
        await page.locator('.nav-drawer[aria-hidden="true"]').waitFor({ state: "attached" });
      }
      const chatApproval = mobile
        ? page.locator('.agent-chat__mobile-approval [data-approval-id="plugin:release-notes"]')
        : inlineApproval(page, id);
      await chatApproval.getByText("Post GitHub comment?", { exact: true }).waitFor();
      expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
    },
  );

  it("does not approve a request in a chat the previous one still covers", async () => {
    const key = "agent:main:covered";
    const { page, gateway, request } = await openChat(
      {
        sessionKey: activeSessionKey,
        sessions: [
          { key: activeSessionKey, label: "Main", kind: "direct", updatedAt: 1_000 },
          { key, label: "Covered chat", kind: "direct", updatedAt: 2_000 },
        ],
      },
      true,
    );
    await request("covered", "echo covered", Date.now(), key);
    await gateway.deferNext("chat.startup", { sessionKey: key });
    await gateway.deferNext("chat.history", { sessionKey: key });
    await page.getByRole("button", { name: "Expand sidebar" }).tap();
    await page.evaluate(() => {
      const now = performance.now();
      performance.now = () => now;
    });
    await page.locator(`.nav-drawer [data-session-key="${key}"] a`).first().tap();
    await page.locator('.nav-drawer[aria-hidden="true"]').waitFor({ state: "attached" });
    const covering = page.locator("[data-outgoing]");
    const allow = page
      .locator('.agent-chat__mobile-approval [data-approval-id="covered"]')
      .getByRole("button", { name: "Allow once", exact: true });
    await allow.waitFor();
    const opacity = () =>
      page
        .locator(".chat-pane-cache__pane--visible")
        .evaluate((pane) => getComputedStyle(pane).opacity);
    expect(await covering.count()).toBe(1);
    expect(await opacity()).toBe("0");
    await allow.tap({ force: true });
    await covering.waitFor({ state: "detached" });
    expect(await opacity()).toBe("1");
    expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
  });

  it("returns keyboard focus to the Chat composer when the approval opener expires", async () => {
    const context = await suite.newBrowserContext({
      viewport: { height: 800, width: 1200 },
      hasTouch: false,
    });
    const page = await context.newPage();
    await page.clock.install();
    const gateway = await installMockGateway(page);
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, activeSessionKey));
    await gateway.waitForRequest("sessions.list");
    await pauseVirtualClock(page);
    const now = await page.evaluate(() => Date.now());
    const first = approval("first", "Preview first report", 1_000);
    await gateway.emitGatewayEvent("exec.approval.requested", {
      ...first,
      expiresAtMs: now + 30_000,
    });
    await gateway.emitGatewayEvent("exec.approval.requested", {
      ...approval("second", "Preview second report", 2_000),
      expiresAtMs: now + 60_000,
    });
    const opener = inlineApproval(page, first.id).getByRole("button", {
      name: "1 more pending",
      exact: true,
    });
    await opener.press("Enter");
    const dialog = page.locator("openclaw-exec-approval").getByRole("dialog");
    await dialog.getByRole("button", { name: /: Preview second report$/ }).press("Enter");
    await dialog.locator('[data-approval-id="second"]').waitFor();
    await page.clock.fastForward(31_000);
    await opener.waitFor({ state: "detached" });
    await dialog
      .getByRole("button", { name: /: Preview first report$/ })
      .waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
    await expect.poll(() => composer.evaluate((el) => el === document.activeElement)).toBe(true);
    expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
  });

  it("keeps approvals passive through detail review and queued decisions", async () => {
    const currentSession = {
      key: activeSessionKey,
      label: "Main",
      kind: "direct",
      updatedAt: 1_000,
    };
    const sourceSession = {
      key: "agent:main:other",
      label: "Review navigation",
      kind: "direct",
      updatedAt: 2_000,
      worktree: { id: "review", branch: "review/navigation", repoRoot: "/projects/atlas" },
      spawnedCwd: "/projects/atlas-review",
    };
    const sessions = [currentSession, sourceSession];
    const { page, gateway, request } = await openChat({ sessionKey: activeSessionKey, sessions });
    const initial = approval("approval-inline", "echo inline", 1_000);
    await gateway.emitGatewayEvent("exec.approval.requested", {
      ...initial,
      request: { ...initial.request, host: "sandbox", resolvedPath: "/usr/bin/echo" },
    });

    await inlineApproval(page, "approval-inline").waitFor();
    expect(
      await inlineApproval(page, "approval-inline")
        .locator(".exec-approval-prompt .exec-approval-host")
        .count(),
    ).toBe(0);
    expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
    await inlineApproval(page, initial.id)
      .getByRole("button", { name: "Request details", exact: true })
      .click();
    const details = page.getByRole("dialog", { name: "Request details", exact: true });
    await details.getByText("/usr/bin/echo", { exact: true }).waitFor();
    expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });

    await request("approval-other", "echo other", 2_000, "agent:main:other");

    await approvalInboxButton(page).waitFor();
    expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
    const command = page.getByText("echo other", { exact: true });
    const preview = page.locator(
      'openclaw-app-sidebar [data-session-key="agent:main:other"] .sidebar-session-attention-tooltip__preview',
    );
    await expect.poll(() => command.and(preview).count()).toBe(1);
    expect(await command.count()).toBe(1);
    expect(await command.isVisible()).toBe(false);

    await approvalInboxButton(page).click();
    const inboxPanel = approvalInboxPanel(page);
    await inboxPanel.locator('[data-approval-id="approval-inline"]').waitFor();
    await inboxPanel.locator('[data-approval-id="approval-other"]').waitFor();
    await expect.poll(() => inboxPanel.locator("[data-approval-id]").count()).toBe(2);
    await inboxPanel.getByRole("tab", { name: "Approvals 2" }).waitFor();
    await page.keyboard.press("Escape");
    await inlineApproval(page, "approval-inline")
      .getByRole("button", { name: "1 more pending" })
      .click();
    const modal = page.locator("openclaw-exec-approval .exec-approval-card");
    await modal.locator(".exec-approval-list__item", { hasText: "echo other" }).click();
    await expect.poll(() => modal.getAttribute("data-approval-id")).toBe("approval-other");
    expect(await modal.locator(".exec-approval-title").textContent()).toContain(
      "Review navigation",
    );
    const renamed = { ...sourceSession, label: "Review navigation updated", updatedAt: Date.now() };
    await gateway.setSessionsListResponse(chatSessionListResponse([currentSession, renamed]));
    await gateway.emitGatewayEvent("sessions.changed", { agentId: "main", reason: "update" });
    await expect
      .poll(() => modal.locator(".exec-approval-title").textContent(), { timeout: 15_000 })
      .toContain("Review navigation updated");
    await page.keyboard.press("Escape");
    await page.locator("openclaw-modal-dialog").waitFor({ state: "hidden" });
    await inlineApproval(page, "approval-inline")
      .getByRole("button", { name: "1 more pending" })
      .click();
    await expect
      .poll(() => modal.locator(".exec-approval-title").textContent())
      .toContain("Review navigation updated");
    expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
    await gateway.deferNext("approval.resolve", { id: "approval-other" });
    const allow = modal.getByRole("button", { name: "Allow once", exact: true });
    await allow.click();
    const decision = await gateway.waitForRequest("approval.resolve");
    expect(decision.params).toEqual({ id: "approval-other", kind: "exec", decision: "allow-once" });
    await expect.poll(() => allow.isDisabled()).toBe(true);
    await gateway.resolveDeferred("approval.resolve");
    await expect.poll(() => modal.getAttribute("data-approval-id")).toBe("approval-inline");
    await expect.poll(() => modal.getByRole("button", { name: /echo other/ }).count()).toBe(0);
  });

  it.each([false, true])(
    "keeps focus on the selected pending request (touch: %s)",
    async (mobile) => {
      const other = {
        key: "agent:main:violet-review",
        label: "Violet Survey Review",
        kind: "direct",
        updatedAt: 2_000,
      };
      const { page, gateway, request } = await openChat(
        {
          sessionKey: activeSessionKey,
          sessions: [{ key: activeSessionKey, kind: "direct", updatedAt: 1_000 }, other],
        },
        mobile,
      );
      await request("amber", "Preview amber star chart", 1_000);
      await request("violet", "Preview violet survey notes", 2_000, other.key);
      const inline = mobile
        ? page.locator('.agent-chat__mobile-approval [data-approval-id="amber"]')
        : inlineApproval(page, "amber");
      const opener = inline.getByRole("button", { name: "1 more pending", exact: true });
      if (mobile) {
        await opener.tap();
      } else {
        await opener.press("Enter");
      }
      const dialog = page.locator("openclaw-exec-approval").getByRole("dialog");
      const pending = dialog.getByRole("button", { name: /: Preview violet survey notes$/ });
      if (mobile) {
        await pending.tap();
      } else {
        await pending.press("Enter");
      }
      const selectedHeading = dialog.locator(".exec-approval-heading");
      const isFocused = (element: Element) => element === element.ownerDocument.activeElement;
      await expect.poll(() => selectedHeading.textContent()).toContain(other.label);
      await expect
        .poll(() => dialog.locator(".exec-approval-command").textContent())
        .toBe("Preview violet survey notes");
      await expect.poll(() => selectedHeading.evaluate(isFocused)).toBe(true);
      await page.keyboard.press("Tab");
      const details = dialog.getByRole("button", { name: "Request details", exact: true });
      await expect.poll(() => details.evaluate(isFocused)).toBe(true);
      await page.keyboard.press("Shift+Tab");
      const remaining = dialog.getByRole("button", { name: /: Preview amber star chart$/ });
      await expect.poll(() => remaining.evaluate(isFocused)).toBe(true);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect.poll(() => opener.evaluate(isFocused)).toBe(true);
      expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
    },
  );

  it("keeps the selected command and decisions available while scrolling a dense phone queue", async () => {
    const { page, gateway, request } = await openChat({}, true, { width: 390, height: 844 });
    const command = "preview selected report";
    await request("dense-active", command, 1_000);
    for (let index = 1; index <= 22; index++) {
      await request("dense-" + index, "preview queued report " + index, 1_000 + index);
    }
    await page
      .locator('.agent-chat__mobile-approval [data-approval-id="dense-active"]')
      .getByRole("button", { name: "22 more pending", exact: true })
      .tap();
    const card = page.locator("openclaw-exec-approval .exec-approval-card");
    const selected = card.locator(".exec-approval-command");
    const insideScrollViewport = await selected.evaluate((element) => {
      const scrollRegion = element.closest(".exec-approval-modal-content")!;
      const commandBounds = element.getBoundingClientRect();
      const scrollBounds = scrollRegion.getBoundingClientRect();
      return commandBounds.top >= scrollBounds.top && commandBounds.bottom <= scrollBounds.bottom;
    });
    expect(insideScrollViewport, "the selected command must not be vertically clipped").toBe(true);

    const list = card.locator(".exec-approval-list");
    const first = list.getByRole("button", { name: /preview queued report 1$/ });
    const last = list.getByRole("button", { name: /preview queued report 22$/ });
    await first.hover();
    await page.mouse.wheel(0, 2_000);
    const receivesPointer = (target: typeof first) =>
      target.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return hit !== null && element.contains(hit);
      });
    await expect.poll(() => receivesPointer(last)).toBe(true);
    expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    for (const label of ["Deny", "Always allow", "Allow once"]) {
      expect(await receivesPointer(card.getByRole("button", { name: label, exact: true }))).toBe(
        true,
      );
    }
    await last.tap();
    await expect.poll(() => selected.textContent()).toBe("preview queued report 22");
    expect(await gateway.getRequests("approval.resolve")).toHaveLength(0);
  });

  it("distinguishes identically named requesters without deciding a sibling request", async () => {
    const agents = [
      { id: "main", name: "Harbor" },
      { id: "qa-east", name: "Triage" },
      { id: "qa-west", name: "Triage" },
    ];
    const { page, gateway, request } = await openChat({
      sessionKey: activeSessionKey,
      methodResponses: {
        "agents.list": { agents, defaultId: "main", mainKey: "main", scope: "agent" },
      },
    });
    await request("command", "printf ready", 1_000);
    const title = "Review test summary";
    const requesters = [
      ["first", "qa-east"],
      ["second", "qa-west"],
    ] as const;
    for (const [id, agentId] of requesters) {
      await gateway.emitGatewayEvent("plugin.approval.requested", {
        id,
        createdAtMs: 2_000,
        expiresAtMs: Date.now() + 60_000,
        canDecide: id === "second",
        request: { title, agentId, sessionKey: activeSessionKey },
      });
    }
    await inlineApproval(page, "command").getByRole("button", { name: "2 more pending" }).click();
    const modal = page.locator("openclaw-exec-approval .exec-approval-card");
    for (const [id, agentId] of requesters) {
      const name = `Triage (${agentId})`;
      const row = modal.getByRole("button", {
        name: `Review approval from ${name}: ${title}`,
        exact: true,
      });
      await row.getByText(name, { exact: true }).waitFor();
      await row.click();
      expect(await modal.getAttribute("data-approval-id")).toBe(id);
      expect(await modal.locator('[data-approval-chip="agent"]').textContent()).toBe(name);
      const allow = modal.getByRole("button", { name: "Allow once", exact: true });
      if (id === "first") {
        expect(await allow.isDisabled()).toBe(true);
      } else {
        await allow.click();
      }
    }
    await gateway.waitForRequest("approval.resolve");
    expect((await gateway.getRequests("approval.resolve")).map(({ params }) => params)).toEqual([
      { id: "second", kind: "plugin", decision: "allow-once" },
    ]);
    expect(await gateway.getRequests("exec.approval.resolve")).toHaveLength(0);
  });

  it("keeps no-auth Inbox approvals readable while blocking decisions", async () => {
    const { page, request } = await openChat({
      omitConnectHelloAuth: true,
      sessionKey: activeSessionKey,
    });

    await request("approval-review-only", "echo review only", 1_000);
    const card = inlineApproval(page, "approval-review-only");
    await card.getByText("View only", { exact: true }).waitFor();
    expect(await card.locator(".exec-approval-actions button").count()).toBe(0);

    await approvalInboxButton(page).click();
    const inboxPanel = approvalInboxPanel(page);
    const inboxRow = inboxPanel.locator('[data-approval-id="approval-review-only"]');
    await expect
      .poll(() => inboxRow.locator(".sidebar-approval-row__command").textContent())
      .toContain("echo review only");
    await inboxRow
      .getByText(
        "You can review this request, but you don’t have permission to approve or deny it.",
        { exact: true },
      )
      .waitFor();
    expect(
      await inboxRow
        .locator(".sidebar-approval-row__actions button")
        .evaluateAll((items) => items.map((button) => (button as HTMLButtonElement).disabled)),
    ).toEqual([true, true, true]);
  });
});
