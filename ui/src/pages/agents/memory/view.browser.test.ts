import { afterEach, describe, expect, it } from "vitest";
import { page as browserPage } from "vitest/browser";
import "../../../styles.css";
import "../../../styles/settings.css";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import { createMemoryWikiPanelViewProps, renderMemoryWikiPanelView } from "./view.test-helpers.ts";
import { createMemoryWikiPanelViewState } from "./wiki-resources.ts";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");
let host: HTMLDivElement | undefined;

afterEach(() => {
  cleanupSolid();
  host?.remove();
  host = undefined;
});

describe.skipIf(!hasBrowserLayout)("wiki browser layout", () => {
  it("keeps both Knowledge action labels inside their buttons on a phone", async () => {
    await browserPage.viewport(390, 844);
    host = document.body.appendChild(document.createElement("div"));
    host.className = "shell--settings";
    const state = createMemoryWikiPanelViewState();
    state.openReviewPanel = "wiki";
    renderMemoryWikiPanelView(
      createMemoryWikiPanelViewProps(state, { onOpenKnowledge: () => {} }),
      host,
    );

    const buttons = host.querySelectorAll('form[role="search"] button');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
    }
  });
});
