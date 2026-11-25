import { expect, it } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
  isNativeAppUiClient,
} from "../../packages/gateway-protocol/src/client-info.js";
import { isOperatorUiClient } from "../utils/message-channel.js";
import { supportsGatewayTaskSuggestions } from "./task-suggestion-eligibility.js";

it.each([
  [GATEWAY_CLIENT_IDS.CONTROL_UI, GATEWAY_CLIENT_MODES.UI],
  [GATEWAY_CLIENT_IDS.BROWSER_COPILOT, GATEWAY_CLIENT_MODES.UI],
  [GATEWAY_CLIENT_IDS.TUI, GATEWAY_CLIENT_MODES.CLI],
  [GATEWAY_CLIENT_IDS.MACOS_APP, GATEWAY_CLIENT_MODES.UI],
  [GATEWAY_CLIENT_IDS.LINUX_APP, GATEWAY_CLIENT_MODES.UI],
  [GATEWAY_CLIENT_IDS.IOS_APP, GATEWAY_CLIENT_MODES.UI],
  [GATEWAY_CLIENT_IDS.ANDROID_APP, GATEWAY_CLIENT_MODES.UI],
  [GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.UI],
])("keeps opted-in admin task delivery for %s/%s", (id, mode) => {
  expect(
    supportsGatewayTaskSuggestions(
      { connect: { client: { id, mode }, role: "operator", scopes: ["operator.admin"] } },
      ["task-suggestions"],
    ),
  ).toBe(true);
});

it.each([
  { id: "gateway-client", mode: "ui", role: "operator", scopes: ["operator.write"] },
  { id: "gateway-client", mode: "ui", role: "node", scopes: ["operator.admin"] },
  { id: "gateway-client", mode: "ui", role: undefined, scopes: ["operator.admin"] },
  ...["cli", "backend", "probe", "node"].map((mode) => ({
    id: "gateway-client",
    mode,
    role: "operator",
    scopes: ["operator.admin"],
  })),
  ...["cli", "node-host", "openclaw-probe"].map((id) => ({
    id,
    mode: "ui",
    role: "operator",
    scopes: ["operator.admin"],
  })),
])("does not grant task delivery to %j", ({ id, mode, role, scopes }) => {
  expect(
    supportsGatewayTaskSuggestions({ connect: { client: { id, mode }, role, scopes } }, [
      "task-suggestions",
    ]),
  ).toBe(false);
});

it.each([undefined, null, [], ["tool-events"]])("requires task capability %j", (caps) => {
  expect(
    supportsGatewayTaskSuggestions(
      {
        connect: {
          client: { id: "gateway-client", mode: "ui" },
          role: "operator",
          scopes: ["operator.admin"],
        },
      },
      caps,
    ),
  ).toBe(false);
});

it("keeps the Windows task surface outside global UI classifications", () => {
  const client = { id: "gateway-client", mode: "ui" };
  expect(isOperatorUiClient(client)).toBe(false);
  expect(isNativeAppUiClient(client)).toBe(false);
});
