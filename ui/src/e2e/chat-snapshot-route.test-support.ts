import type { Page } from "playwright";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";

const id = "b1c2cd3c-1234-4321-9876-123456789abc";
const sessionKey = `agent:main:chat:${id}`;
const transcript = "The cached conversation is ready before route resolution.";
const row = createControlUiSessionRow(sessionKey, "Snapshot conversation", 1);

export const cachedRoute = { id, sessionKey, transcript, row };

export async function openCachedRoute(page: Page, baseUrl: string) {
  const gateway = await installMockGateway(page, {
    subscriptionInitialHistory: false,
    sessionKey,
    authMethod: "trusted-proxy",
    authMode: "trusted-proxy",
    sessions: [],
    heldMethods: ["sessions.resolve", "chat.startup", "chat.send"],
    sessionTranscripts: {
      [sessionKey]: { messages: [{ role: "assistant", content: transcript }] },
    },
    methodResponses: {
      "sessions.describe": { session: row },
      "sessions.resolve": { ok: true, ...row },
    },
  });
  await page.goto(controlUiSessionUrl(baseUrl, sessionKey));
  await gateway.waitForRequest("chat.startup");
  await gateway.resolveDeferred("chat.startup");
  await page.getByText(transcript, { exact: true }).waitFor();
  await page.waitForFunction(() =>
    Object.keys(localStorage).some((key) => key.startsWith("openclaw.control.bootRecord.v1:")),
  );
  await page.evaluate(async () => {
    const pane = document.querySelector(".chat-pane-cache__pane--active");
    await Reflect.get(pane!, "sessionSnapshotStore").flush();
  });
  return gateway;
}
