import path from "node:path";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI approval read-back" });
const sessionKey = "agent:main:main";

suite.define(() => {
  it.each([
    { name: "approved", status: "allowed", decision: "allow-once", text: "Allowed: git push" },
    { name: "still-open", status: "pending", text: "Your decision wasn’t saved. Choose again." },
    {
      name: "refused",
      status: "pending",
      text: "Couldn’t complete this request. Ask an admin to grant the required access.",
      failure: { code: "FORBIDDEN", message: "missing scope: operator.approvals" },
    },
    { name: "decided-by-other", status: "denied", decision: "deny", text: "Denied: git push" },
    {
      name: "reconnected",
      status: "allowed",
      decision: "allow-once",
      text: "Allowed: git push",
      disconnect: true,
    },
    { name: "same-decision", status: "allowed", decision: "allow-once" },
  ])("settles the card on the recorded result: $name", async (scenario) => {
    await suite.withPage({ viewport: { height: 800, width: 1200 } }, async ({ page }) => {
      const request = { command: "git push", agentId: "main", sessionKey };
      const pending = {
        id: "approval-lost",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 600_000,
        request,
      };
      const replay = (...ids: string[]) => ({
        key: sessionKey,
        approvalReplay: {
          sessionKey,
          updatedAtMs: pending.createdAtMs,
          truncated: false,
          approvals: ids.map((id, index) => ({
            id,
            urlPath: `/approve/${id}`,
            createdAtMs: pending.createdAtMs + index,
            expiresAtMs: pending.expiresAtMs,
            status: "pending",
            presentation: {
              kind: "exec",
              commandText: id === pending.id ? request.command : "git status",
              agentId: "main",
              allowedDecisions: ["allow-once", "deny"],
            },
          })),
        },
      });
      const recorded = {
        approval: {
          id: pending.id,
          urlPath: `/approve/${pending.id}`,
          createdAtMs: pending.createdAtMs,
          expiresAtMs: pending.expiresAtMs,
          presentation: {
            kind: "exec",
            commandText: request.command,
            allowedDecisions: ["allow-once", "deny"],
          },
          status: scenario.status,
          ...(scenario.decision
            ? { decision: scenario.decision, reason: "user", resolvedAtMs: Date.now() }
            : {}),
        },
      };
      const gateway = await installMockGateway(page, {
        sessionKey,
        deferredMethods: ["approval.resolve"],
        methodResponses: {
          "sessions.messages.subscribe": replay(pending.id, "approval-next"),
          "approval.get": recorded,
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("exec.approval.list");
      await gateway.waitForRequest("sessions.list");
      await gateway.emitGatewayEvent("exec.approval.requested", pending);
      const card = page.locator(`.chat-inline-approval [data-approval-id="${pending.id}"]`);
      const allow = card.getByRole("button", { name: "Allow once" });
      await allow.click();
      await gateway.waitForRequest("approval.resolve");

      if (!scenario.text) {
        await gateway.resolveDeferred("approval.resolve", { applied: false, ...recorded });
      } else if (scenario.disconnect) {
        await gateway.setMethodResponse("sessions.messages.subscribe", replay("approval-next"));
        await gateway.closeLatest(1006, "");
      } else {
        await gateway.rejectDeferred(
          "approval.resolve",
          scenario.failure ?? { code: "UNAVAILABLE", message: "request timed out" },
        );
      }
      const capture = () =>
        page.screenshot({ path: path.join(suite.artifactDir, `readback-${scenario.name}.png`) });
      try {
        if (scenario.text) {
          await (scenario.status === "pending" ? card.getByRole("alert") : page)
            .getByText(scenario.text, { exact: true })
            .waitFor();
        }
      } catch (error) {
        await capture();
        throw error;
      }
      if (scenario.status === "pending") {
        await expect.poll(() => allow.isEnabled()).toBe(true);
      } else {
        await card.waitFor({ state: "detached", timeout: 5_000 });
        const next = page.locator('.chat-inline-approval [data-approval-id="approval-next"]');
        await expect
          .poll(() => next.getByRole("button", { name: "Allow once" }).isEnabled())
          .toBe(true);
      }
      await capture();
      expect(await page.getByText("Couldn’t check whether your decision was saved.").count()).toBe(
        0,
      );
      expect(await gateway.getRequests("approval.resolve")).toHaveLength(1);
    });
  });
});
