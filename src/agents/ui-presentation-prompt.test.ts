import { expect, it } from "vitest";
import { buildUiPresentationPrompt } from "./ui-presentation-prompt.js";

it("uses the resolved screen tool name while keeping portal guidance available without it", () => {
  const portalToolName = "open_portal";
  const screenToolName = "open_panel";
  const withScreen = buildUiPresentationPrompt({ portalToolName, screenToolName });
  const withoutScreen = buildUiPresentationPrompt({ portalToolName });
  expect(withScreen).toContain("`open_panel`");
  expect(withScreen).toContain("`open_portal`");
  expect(withoutScreen).toContain("`open_portal`");
  expect(withoutScreen).toContain("If `screen` cannot run this turn, use Control UI → Portals.");
  expect(withoutScreen).not.toMatch(/portal_show|browser_show|open_panel/);
});
