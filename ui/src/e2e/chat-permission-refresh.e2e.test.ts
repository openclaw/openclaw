import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import type { ControlUiMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  chatSessionListResponse,
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
  requireRecord,
  waitForRequests,
} from "./chat-flow.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";

const suite = createChatFlowE2eSuite();
const rosterMatch = { includeGlobal: true };

suite.define(() => {
  it.each([1280, 400, 360])(
    "keeps permission timing visible with the menu closed at %dpx",
    async (width) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 900 } },
        async ({ page }) => {
          const session = {
            key: "agent:main:permission-timing",
            kind: "direct",
            label: "Permission timing",
            sessionId: "permission-timing-generation",
            permissionMode: "guarded",
            hasActiveRun: true,
            agentRuntime: { id: "codex", source: "model" },
            updatedAt: 1,
          };
          const reply = "I’ll keep working while you change permissions.";
          const gateway = await installMockGateway(page, {
            sessions: [session],
            sessionKey: session.key,
            historyMessages: [{ role: "assistant", content: reply, timestamp: 1000 }],
            methodResponses: {
              "sessions.list": {
                cases: [
                  { match: { spawnedBy: session.key }, response: chatSessionListResponse([]) },
                ],
              },
            },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
          const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
          const composer = pane.locator(".agent-chat__composer-shell");
          const editor = composer.locator("textarea");
          const trigger = composer.locator("[data-chat-permission-select]");
          const message = pane.getByText(reply, { exact: true });
          await message.click();
          if (width <= 400) {
            await expect.poll(() => composer.getAttribute("data-composer-resting")).toBe("true");
          }
          await editor.click();
          await expect.poll(() => composer.getAttribute("data-composer-resting")).toBeNull();
          await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("guarded");
          await trigger.click();
          await pane.locator('[data-chat-permission-option="full"]').click();
          await gateway.waitForRequest("sessions.patch", {
            match: { key: session.key, permissionMode: "full" },
          });
          await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("full");
          await expect.poll(() => trigger.getAttribute("aria-expanded")).toBe("false");
          const timing = trigger.locator("[data-chat-permission-next-turn]");
          const checkTiming = async () => {
            await expect.poll(() => timing.isVisible()).toBe(true);
            expect(await timing.textContent()).toBe("Changes may apply next turn.");
            const [button, note] = await Promise.all([trigger.boundingBox(), timing.boundingBox()]);
            expect(note!.x).toBeGreaterThanOrEqual(button!.x);
            expect(note!.x + note!.width).toBeLessThanOrEqual(button!.x + button!.width);
            expect(button!.x).toBeGreaterThanOrEqual(0);
            expect(button!.x + button!.width).toBeLessThanOrEqual(width);
          };
          const capture = async (state: string) => {
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              const frame = await takeControlUiScreenshotFrame(page, pane, [editor, message], {
                animations: "disabled",
              });
              await writeFile(
                path.join(suite.artifactDir, `permission-timing-${width}-${state}.png`),
                frame.png,
              );
            }
          };
          await capture("closed");
          await checkTiming();
          if (width <= 400) {
            const [model, mic, stop, shell] = await Promise.all([
              composer.locator(".chat-controls__model-trigger").boundingBox(),
              composer.getByRole("button", { name: "Dictation" }).boundingBox(),
              composer.getByRole("button", { name: "Stop", exact: true }).boundingBox(),
              composer.boundingBox(),
            ]);
            expect(model!.x + model!.width).toBeLessThanOrEqual(mic!.x);
            expect(mic!.x + mic!.width).toBeLessThanOrEqual(stop!.x);
            expect(stop!.x + stop!.width).toBeLessThanOrEqual(shell!.x + shell!.width);
          }
          await message.click();
          if (width <= 400) {
            await expect.poll(() => composer.getAttribute("data-composer-resting")).toBe("true");
          }
          await capture("unfocused");
          await checkTiming();
          await gateway.setSessionsListResponse(
            chatSessionListResponse([
              { ...session, permissionMode: "full", hasActiveRun: false, updatedAt: 2 },
            ]),
          );
          await gateway.emitGatewayEvent("sessions.changed", {
            ...session,
            sessionKey: session.key,
            reason: "patch",
            permissionMode: "full",
            hasActiveRun: false,
            updatedAt: 2,
          });
          await expect.poll(() => timing.count()).toBe(0);
          if (width <= 400) {
            await expect.poll(() => trigger.isVisible()).toBe(false);
            expect(await editor.isVisible()).toBe(true);
          }
        },
      );
    },
  );

  it("keeps a saved permission mode when its list refresh fails", async () => {
    const artifacts = createControlUiE2eArtifactDir("chat-permission-refresh");
    await suite.withPage(
      createControlUiE2eContextOptions(),
      async ({ page }) => {
        const session = {
          key: "agent:main:permission-refresh",
          kind: "direct",
          label: "Permission refresh",
          permissionMode: "guarded",
          sessionId: "permission-refresh-generation",
          updatedAt: 1,
        };
        const gateway = await installMockGateway(page, {
          sessions: [session],
          methodResponses: {
            "sessions.list": {
              cases: [{ match: { spawnedBy: session.key }, response: chatSessionListResponse([]) }],
            },
          },
          sessionKey: session.key,
        });

        await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
        const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
        const trigger = pane.locator('[data-chat-permission-select="true"]');
        await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("guarded");
        await expect.poll(async () => (await trigger.textContent())?.trim()).toBe("Ask me");
        const patchMatch = { key: session.key, permissionMode: "workspace" };
        await gateway.deferNext("sessions.patch", patchMatch);

        await trigger.click();
        await pane.locator('[data-chat-permission-option="workspace"]').click();
        await gateway.waitForRequest("sessions.patch", { match: patchMatch });
        await evaluateControlUiContext(page, async (context) => {
          await context.sessions.list({ agentId: "main" });
        });
        const listRequests = (await gateway.getRequests("sessions.list", rosterMatch)).length;
        await gateway.deferNext("sessions.list", rosterMatch);
        await gateway.resolveDeferred("sessions.patch");
        await gateway.waitForRequest("sessions.list", { after: listRequests, match: rosterMatch });
        await evaluateControlUiContext(
          page,
          async (application, key) => {
            await application.sessions.list({
              spawnedBy: key,
              includeGlobal: false,
              includeUnknown: false,
              configuredAgentsOnly: true,
              limit: 10_000,
            });
          },
          session.key,
        );
        await gateway.rejectDeferred("sessions.list", {
          code: "UNAVAILABLE",
          message: "Roster refresh unavailable",
        });

        await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("workspace");
        await expect.poll(async () => (await trigger.textContent())?.trim()).toBe("Auto-review");
        await expect.poll(() => trigger.isEnabled()).toBe(true);
        const notice = pane.locator(".chat-error");
        await notice.waitFor();
        await expect
          .poll(() => notice.locator(".app-toast__message").textContent())
          .toBe("OpenClaw saved your permissions change but couldn’t refresh this session.");
        await expect
          .poll(() => notice.locator(".app-toast__description").textContent())
          .toBe("Reload to see the saved permissions.");
      },
      async ({ page }) => {
        await page.screenshot({ path: `${artifacts}/final-state.png` });
      },
    );
  });

  it("keeps a newer permission event after an older patch response arrives", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    const session = {
      key: "agent:main:permission-ordering",
      kind: "direct",
      label: "Permission ordering",
      permissionMode: "guarded",
      sessionId: "permission-ordering-generation",
      updatedAt: 1,
    };
    const gateway = await installMockGateway(page, {
      sessions: [session],
      methodResponses: {
        "sessions.list": {
          cases: [{ match: { spawnedBy: session.key }, response: chatSessionListResponse([]) }],
        },
      },
      sessionKey: session.key,
    });

    try {
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
      const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      const trigger = pane.locator('[data-chat-permission-select="true"]');
      await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("guarded");
      const listRequests = (await gateway.getRequests("sessions.list", rosterMatch)).length;
      const patchMatch = { key: session.key, permissionMode: "workspace" };
      await gateway.deferNext("sessions.patch", patchMatch);

      await trigger.click();
      await pane.locator('[data-chat-permission-option="workspace"]').click();
      await gateway.waitForRequest("sessions.patch", { match: patchMatch });
      await gateway.deferNext("sessions.list", rosterMatch);
      await gateway.emitGatewayEvent("sessions.changed", {
        ...session,
        sessionKey: session.key,
        reason: "patch",
        permissionMode: "full",
        updatedAt: 3,
      });
      await expect
        .poll(() =>
          evaluateControlUiContext(
            page,
            (application, key) => {
              return application.sessions.state.result?.sessions.find((row) => row.key === key)
                ?.permissionMode;
            },
            session.key,
          ),
        )
        .toBe("full");
      await gateway.waitForRequest("sessions.list", { after: listRequests, match: rosterMatch });
      await gateway.resolveDeferred("sessions.patch", {
        key: session.key,
        entry: {
          permissionMode: "workspace",
          sessionId: session.sessionId,
          updatedAt: 2,
        },
      });

      await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("full");
      await expect.poll(() => trigger.isEnabled()).toBe(true);
      expect(await gateway.getRequests("sessions.list", rosterMatch)).toHaveLength(
        listRequests + 1,
      );
    } finally {
      await suite.closeBrowserContext(context);
    }
  });

  it("settles permission patches before reflecting changes and observes remote updates", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    const session = {
      key: "agent:main:session-a",
      kind: "direct",
      label: "Session A",
      permissionMode: "guarded",
      sessionId: "session-a-original",
      sessionRoot: "/workspace/projects/openclaw",
      updatedAt: 2,
    };
    const gateway = await installMockGateway(page, {
      methodResponses: {
        "sessions.list": chatSessionListResponse([session]),
      },
      sessionKey: session.key,
    });

    try {
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
      const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      const trigger = pane.locator('[data-chat-permission-select="true"]');
      await trigger.waitFor({ state: "visible", timeout: 10_000 });
      expect(await trigger.getAttribute("data-chat-select-value")).toBe("guarded");
      expect(
        await trigger.evaluate((element) => element.closest(".agent-chat__composer-meta") != null),
      ).toBe(true);
      expect(
        await trigger.evaluate(
          (element) => element.closest(".chat-composer-model-control") != null,
        ),
      ).toBe(false);

      const firstListCount = (await gateway.getRequests("sessions.list", rosterMatch)).length;
      await gateway.deferNext("sessions.list", rosterMatch);
      await trigger.click();
      const firstOption = pane.locator('[data-chat-permission-option="default"]');
      await firstOption.waitFor({ state: "visible" });
      const [triggerBox, firstOptionBox] = await Promise.all([
        trigger.boundingBox(),
        firstOption.boundingBox(),
      ]);
      expect(triggerBox).not.toBeNull();
      expect(firstOptionBox).not.toBeNull();
      if (!triggerBox || !firstOptionBox) {
        throw new Error("expected permission picker geometry");
      }
      expect(firstOptionBox.y + firstOptionBox.height).toBeLessThanOrEqual(triggerBox.y - 1);
      expect(firstOptionBox.x).toBeGreaterThanOrEqual(triggerBox.x);
      expect(firstOptionBox.x - triggerBox.x).toBeLessThanOrEqual(32);
      await pane.locator('[data-chat-permission-option="workspace"]').click();
      const patchRequest = await gateway.waitForRequest("sessions.patch");
      expect(requireRecord(patchRequest.params)).toMatchObject({
        expectedSessionId: session.sessionId,
        key: session.key,
        permissionMode: "workspace",
      });
      await waitForRequests(gateway, "sessions.list", firstListCount + 1, rosterMatch);

      const workspaceList = chatSessionListResponse([
        { ...session, permissionMode: "workspace", updatedAt: 3 },
      ]);
      await gateway.setSessionsListResponse(workspaceList);
      const workspaceEventListCount = await page.evaluate(
        ({ session: eventSession, match }) => {
          const mockGateway = (
            window as Window & { openclawControlUiE2eGateway?: ControlUiMockGateway }
          ).openclawControlUiE2eGateway;
          if (!mockGateway) {
            throw new Error("Mock Gateway is not installed");
          }
          const count = mockGateway.findRequests("sessions.list", match).length;
          mockGateway.emit("sessions.changed", {
            ...eventSession,
            permissionMode: "workspace",
            reason: "patch",
            sessionKey: eventSession.key,
            updatedAt: 3,
          });
          return count;
        },
        { session, match: rosterMatch },
      );
      await gateway.resolveDeferred("sessions.list", workspaceList);
      await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("workspace");
      await expect.poll(() => trigger.isEnabled()).toBe(true);
      expect(await trigger.getAttribute("aria-label")).toContain("Auto-review");

      await waitForRequests(gateway, "sessions.list", workspaceEventListCount + 1, rosterMatch);
      const secondListCount = (await gateway.getRequests("sessions.list", rosterMatch)).length;
      await gateway.deferNext("sessions.list", rosterMatch);
      await trigger.click();
      await pane.locator('[data-chat-permission-option="default"]').click();
      const patchRequests = await waitForRequests(gateway, "sessions.patch", 2);
      expect(requireRecord(patchRequests[1]?.params)).toMatchObject({
        key: session.key,
        permissionMode: null,
      });
      await waitForRequests(gateway, "sessions.list", secondListCount + 1, rosterMatch);

      const defaultList = chatSessionListResponse([
        { ...session, permissionMode: undefined, updatedAt: 4 },
      ]);
      await gateway.setSessionsListResponse(defaultList);
      await gateway.emitGatewayEvent("sessions.changed", {
        ...session,
        permissionMode: null,
        reason: "patch",
        sessionKey: session.key,
        updatedAt: 4,
      });
      await gateway.resolveDeferred("sessions.list", defaultList);
      await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("");
      expect(await trigger.getAttribute("aria-label")).toContain("Default");

      await gateway.deferNext("sessions.patch");
      await trigger.click();
      await pane.locator('[data-chat-permission-option="full"]').click();
      const currentPatch = (await waitForRequests(gateway, "sessions.patch", 3))[2];
      expect(requireRecord(currentPatch?.params)).toMatchObject({
        expectedSessionId: session.sessionId,
        key: session.key,
        permissionMode: "full",
      });
      await gateway.rejectDeferred("sessions.patch", {
        code: "UNAVAILABLE",
        message: "Permission update could not be applied",
      });
      await pane
        .locator(".chat-error")
        .getByText(
          "Couldn’t confirm the permissions change. Check the selection before trying again.",
          { exact: false },
        )
        .waitFor();
      await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("");
      await expect.poll(() => trigger.isEnabled()).toBe(true);

      await gateway.deferNext("sessions.patch");
      await trigger.click();
      await pane.locator('[data-chat-permission-option="full"]').click();
      const stalePatch = (await waitForRequests(gateway, "sessions.patch", 4))[3];
      expect(requireRecord(stalePatch?.params)).toMatchObject({
        expectedSessionId: session.sessionId,
        key: session.key,
        permissionMode: "full",
      });
      const replacement = {
        ...session,
        permissionMode: "read-only",
        sessionId: "session-after-replacement",
        updatedAt: 5,
      };
      const replacementList = chatSessionListResponse([replacement]);
      await gateway.setSessionsListResponse(replacementList);
      const recoveryListCount = (await gateway.getRequests("sessions.list", rosterMatch)).length;
      await gateway.deferNext("sessions.list", rosterMatch);
      await gateway.rejectDeferred("sessions.patch", {
        code: "INVALID_REQUEST",
        message: "session identity changed; refresh and retry",
      });
      await waitForRequests(gateway, "sessions.list", recoveryListCount + 1, rosterMatch);
      await gateway.resolveDeferred("sessions.list", replacementList);

      await expect.poll(() => trigger.getAttribute("data-chat-select-value")).toBe("read-only");
      await expect.poll(() => trigger.isEnabled()).toBe(true);
      expect(await pane.locator(".chat-error").count()).toBe(0);
    } finally {
      await suite.closeBrowserContext(context);
    }
  });
});
