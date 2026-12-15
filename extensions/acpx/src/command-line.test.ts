import { expect, it } from "vitest";
import { isOpenClawBridgeCommand } from "./command-line.js";

it.each([
  ["openclaw acp", true],
  ["env OPENCLAW_HIDE_BANNER=1 openclaw acp", true],
  [["node", "/opt/openclaw/openclaw.mjs", "acp"], true],
  ["openclaw --profile work acp", true],
  ["openclaw --profile=work acp", true],
  ["openclaw --dev acp --session main", true],
  ["openclaw --profile acp", false],
  ["openclaw status", false],
  ["codex acp", false],
] as const)("recognizes the OpenClaw ACP bridge in %j", (command, expected) => {
  expect(isOpenClawBridgeCommand(typeof command === "string" ? command : [...command])).toBe(
    expected,
  );
});
