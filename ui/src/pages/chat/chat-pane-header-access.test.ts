import { expect, it } from "vitest";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { readChatPaneHeaderAccess } from "./chat-pane-header-access.ts";

registerChatSessionEnglish();

it.each([
  ["operator.admin", false, false, null],
  ["operator.admin", true, false, "Wait for the agent to finish before switching versions."],
  ["operator.write", true, false, "You don’t have permission to do this."],
  [
    "operator.write",
    true,
    true,
    "This session is archived. Unarchive it to continue the conversation.",
  ],
] as const)(
  "explains version switching for %s (working: %s, archived: %s)",
  (scope, working, archived, reason) => {
    const snapshot = createApplicationGatewaySnapshot({
      phase: "connected",
      client: createTestGatewayClient(async () => ({})),
      hello: gatewayHelloForMethods(["sessions.branches.switch"], [scope]),
    });
    expect(
      readChatPaneHeaderAccess({ snapshot, row: undefined, hasLocalRun: false, working, archived })
        .branchSwitchDisabledReason,
    ).toBe(reason);
  },
);
