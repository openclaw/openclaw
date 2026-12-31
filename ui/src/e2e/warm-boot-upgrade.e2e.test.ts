import { expect, it } from "vitest";
import { waitForControlUiGatewayReconnecting } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI browser upgrade",
  trackBrowserContexts: true,
});
const key = "agent:main:thread:upgrade";
const title = "Saved conversation";
const savedText = "Saved before upgrade";
const liveText = "Received after upgrade";
const draft = "Unsent before upgrade";
const session = {
  key,
  label: title,
  kind: "direct" as const,
  sessionId: "upgrade-session",
  updatedAt: 1,
};
const scenario = {
  authMethod: "device-token" as const,
  authMode: "token" as const,
  assistantName: "Fixture",
  agentModel: "fixture/model",
  deviceToken: "direct-grant",
  operatorScopes: ["operator.read", "operator.write"],
  presenceUsers: [{ id: "profile-a", self: true }],
  sessionKey: key,
  subscriptionInitialHistory: false,
  sessions: [session],
  heldMethods: ["connect"],
  methodResponses: {
    "chat.startup": {
      sessionId: session.sessionId,
      sessionInfo: session,
      messages: [
        { role: "assistant", content: savedText, __openclaw: { id: "upgrade-message", seq: 1 } },
      ],
      deltaCursor: "saved-cursor",
      hasMore: false,
      metadata: { models: [] },
    },
  },
};

function restorePairingFrom75eaf12e() {
  const scope = `ws://${location.host}`;
  const { deviceId } = JSON.parse(localStorage.getItem("openclaw-device-identity-v1") ?? "{}");
  if (typeof deviceId !== "string") {
    throw new Error("Expected a paired browser identity");
  }
  const now = Date.now();
  const records = [
    [
      `openclaw.control.bootRecord.v1:${scope}`,
      `{"version":2,"recoveryScope":"e2e-recovery-scope","authMethod":"device-token","credential":"fb647c","scope":"${scope}","profileId":"profile-a","agents":{"sessionPlacement":{},"agents":[{"id":"main","identity":{"name":"Fixture"},"model":{"primary":"fixture/model"},"name":"Fixture","workspaceGit":false}],"defaultId":"main","mainKey":"main","scope":"per-sender"},"groups":[],"sectionOrder":[],"savedAt":${now}}`,
    ],
    [
      `openclaw.device.auth.v1:${scope}`,
      `{"version":1,"deviceId":"${deviceId}","tokens":{"operator":{"token":"upgrade-grant","role":"operator","scopes":["operator.read","operator.write"],"updatedAtMs":${now}}}}`,
    ],
  ] as const;
  for (const [name, value] of records) {
    localStorage.setItem(name, value);
  }
  return records;
}

suite.define(() => {
  it("gates upgraded device grants on every cold boot but keeps confirmed chats usable offline", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ context, page }) => {
      const gateway = await installMockGateway(page, scenario);
      const url = controlUiSessionUrl(suite.server.baseUrl, key);
      const thread = page.locator(".chat-thread-inner");
      const reply = thread.getByText(savedText, { exact: true });
      const live = thread.getByText(liveText, { exact: true });
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const sidebar = page.locator("openclaw-app-sidebar");
      const row = sidebar.getByText(title, { exact: true });
      const boot = page.locator("#openclaw-boot-composer");
      const waitForSavedDraft = async (text: string, cursor: string) => {
        await waitForCommittedComposerDraft(page, `chat:v3:${key}\u0000agent:main`, text, 0);
        await expect
          .poll(async () => {
            const { origins } = await context.storageState({ indexedDB: true });
            return origins.some(
              (origin) =>
                "indexedDB" in origin && JSON.stringify(origin.indexedDB).includes(cursor),
            );
          })
          .toBe(true);
      };
      const connectFromCursor = async (cursor: string) => {
        await gateway.resolveDeferred("connect");
        const startup = await gateway.waitForRequest("chat.startup");
        expect(startup.params).toMatchObject({ sessionKey: key, cursor });
      };
      const expectGate = async () => {
        await sidebar.locator(".sidebar-footer-bar__home").waitFor();
        await boot.or(reply).first().waitFor();
        expect(await reply.count()).toBe(0);
        expect(await live.count()).toBe(0);
        expect(await row.count()).toBe(0);
        expect(await page.title()).not.toContain(title);
        expect(await boot.isEditable()).toBe(true);
        expect(await boot.inputValue()).toBe("");
        expect(await gateway.getRequests("chat.startup")).toEqual([]);
      };

      await page.goto(url);
      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      await reply.waitFor();
      await composer.fill(draft);
      await page.waitForFunction(() =>
        Object.keys(localStorage).some((name) =>
          name.startsWith("openclaw.control.bootRecord.v1:"),
        ),
      );
      await waitForSavedDraft(draft, "saved-cursor");
      await gateway.setOnline(false);
      await page.reload();
      await reply.waitFor();
      await row.waitFor();
      await expect.poll(() => composer.inputValue()).toBe(draft);
      expect(await gateway.getRequests("connect")).toEqual([]);

      const records = await page.evaluate(restorePairingFrom75eaf12e);
      await gateway.setOnline(true);
      await page.reload();
      const connect = await gateway.waitForRequest("connect");
      expect(connect.params).toMatchObject({
        auth: { deviceToken: "upgrade-grant" },
        scopes: ["operator.read", "operator.write"],
      });
      await expectGate();
      expect(
        await page.evaluate(
          (saved) => saved.every(([name, value]) => localStorage.getItem(name) === value),
          records,
        ),
      ).toBe(true);
      await gateway.setMethodResponse("chat.startup", {
        kind: "delta",
        messages: [
          {
            messageId: "live-message",
            messageSeq: 2,
            message: {
              role: "assistant",
              content: liveText,
              __openclaw: { id: "live-message", seq: 2 },
            },
          },
        ],
        deltaCursor: "live-cursor",
        sessionInfo: session,
        metadata: { models: [] },
      });
      await connectFromCursor("saved-cursor");
      await live.waitFor();
      await reply.waitFor();
      await expect.poll(() => composer.inputValue()).toBe(draft);

      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);
      expect(await reply.isVisible()).toBe(true);
      expect(await live.isVisible()).toBe(true);
      const edited = "Edited while offline";
      await composer.fill(edited);
      await waitForSavedDraft(edited, "live-cursor");
      await page.reload();
      await expectGate();
      expect(await gateway.getRequests("connect")).toEqual([]);
      await gateway.setOnline(true);
      expect((await gateway.waitForRequest("connect")).params).toMatchObject({
        auth: { deviceToken: "upgrade-grant" },
      });
      await connectFromCursor("live-cursor");
      await expect.poll(() => composer.inputValue()).toBe(edited);
      await reply.waitFor();
      await live.waitFor();
      expect(await gateway.getRequests("chat.send")).toEqual([]);
    }));
});
