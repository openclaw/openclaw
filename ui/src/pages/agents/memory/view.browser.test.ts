import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { page as browserPage } from "vitest/browser";
import "../../../styles.css";
import "../../../styles/settings.css";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import { createWikiViewProps, renderWikiView } from "./view.test-helpers.ts";
import { createWikiViewState } from "./wiki.ts";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");
let host: HTMLDivElement | undefined;

afterEach(() => {
  cleanupSolid();
  host?.remove();
  host = undefined;
});

describe.skipIf(!hasBrowserLayout)("memory wiki browser layout", () => {
  it("keeps both Knowledge action labels inside their buttons on a phone", async () => {
    await browserPage.viewport(390, 844);
    host = document.body.appendChild(document.createElement("div"));
    host.className = "shell--settings";
    const state = createWikiViewState();
    state.openReviewPanel = "wiki";
    renderWikiView(createWikiViewProps(state, { onOpenKnowledge: () => {} }), host);

    const buttons = host.querySelectorAll('form[role="search"] button');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
    }
  });
});
