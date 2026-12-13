import { validateToolArguments } from "@openclaw/llm-core/validation";
import { expect, it } from "vitest";
import { createComputerToolSchema } from "./computer-tool-schema.js";
import { createGatewayTool } from "./gateway-tool.js";
import { createMobileUiTool } from "./mobile-ui-tool.js";
import { createNodesTool } from "./nodes-tool.js";

// Saved prompts and cron jobs may still pass the retired per-call connection fields.
const retired = { gatewayUrl: "ws://127.0.0.1:18789", gatewayToken: "saved-prompt-token" };

it.each([
  { name: "nodes", parameters: createNodesTool().parameters, args: { action: "status" } },
  { name: "gateway", parameters: createGatewayTool().parameters, args: { action: "config.get" } },
  { name: "mobile_ui", parameters: createMobileUiTool().parameters, args: { action: "observe" } },
  {
    name: "computer",
    parameters: createComputerToolSchema(["screenshot"]),
    args: { action: "screenshot" },
  },
])(
  "$name accepts a call that still passes gatewayUrl and gatewayToken",
  ({ name, parameters, args }) => {
    expect(JSON.stringify(parameters)).not.toMatch(/gatewayUrl|gatewayToken/);
    const validated = validateToolArguments(
      { name, description: name, parameters },
      { type: "toolCall", id: name, name, arguments: { ...args, ...retired } },
    );
    expect(validated).toMatchObject(args);
  },
);
