import { expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

it("does not focus or navigate a tab to a session its operator cannot open", async ({ signal }) => {
  await withInvitedGuestGateway(signal, async (fixture) => {
    const events: Array<{ event?: string; payload?: unknown }> = [];
    const tab = await fixture.connectMember("dave", "screen-tab", {
      caps: [GATEWAY_CLIENT_CAPS.UI_COMMANDS],
      onEvent: (event) => events.push(event),
    });
    const { key } = await fixture.sender.request<{ key: string }>(
      "sessions.create",
      { agentId: "main", label: "Private to the sender" },
      { signal },
    );
    const actions = ["focus", "navigate"] as const;
    const commands = () => events.filter((event) => event.event === "ui.command");
    const sendAll = async () => {
      for (const kind of actions) {
        await tab.request("ui.command", { command: { kind, sessionKey: key } }, { signal });
      }
    };

    await sendAll();
    expect(commands()).toEqual([]);

    await fixture.sender.request(
      "session.members.add",
      { sessionKey: key, agentId: "main", identityId: fixture.dave.id },
      { signal },
    );
    await sendAll();
    expect(commands()).toMatchObject(
      actions.map((kind) => ({ payload: { command: { kind, sessionKey: key } } })),
    );
  });
});
