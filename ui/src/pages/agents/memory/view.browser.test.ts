import { expectDefined } from "@openclaw/normalization-core";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { page as browserPage } from "vitest/browser";
import "../../../styles.css";
import "../../../styles/settings-native-controls.css";
import "../../../styles/settings.css";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import { createDreamingViewState } from "./dreaming.ts";
import {
  createDreamingViewProps,
  fullDreamingViewAccess,
  renderDreamingView,
} from "./view.test-helpers.ts";
import { renderDreaming } from "./view.tsx";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");
let host: HTMLDivElement | undefined;

afterEach(() => {
  cleanupSolid();
  host?.remove();
  host = undefined;
});

describe.skipIf(!hasBrowserLayout)("dream diary browser layout", () => {
  it.each([390, 1280])("keeps Refresh in place when the switch appears at %ipx", async (width) => {
    await browserPage.viewport(width, 844);
    host = document.body.appendChild(document.createElement("div"));
    host.className = "shell--settings";
    const [supported, setSupported] = createSignal(false);
    renderDreamingView(
      {
        ...createDreamingViewProps(createDreamingViewState()),
        get showDreamingSwitch() {
          return supported();
        },
      },
      host,
    );
    expect(host.querySelector('[role="switch"]')).toBeNull();
    const refresh = expectDefined(host.querySelector(".refresh-button"), "Refresh");
    const { x, y, width: w, height: h } = refresh.getBoundingClientRect();
    setSupported(true);
    flush();
    expect(host.querySelector('[role="switch"]')).not.toBeNull();
    expect(document.elementFromPoint(x + w / 2, y + h / 2)?.closest("button")).toBe(refresh);
  });

  it("keeps both Knowledge action labels inside their buttons on a phone", async () => {
    await browserPage.viewport(390, 844);
    host = document.body.appendChild(document.createElement("div"));
    host.className = "shell--settings";
    const state = createDreamingViewState();
    state.openReviewPanel = "wiki";
    renderDreamingView(createDreamingViewProps(state, { onOpenKnowledge: () => {} }), host);

    const buttons = host.querySelectorAll('form[role="search"] button');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
    }
  });

  it("keeps the page's width at phone size with many diary dates and a long entry", async () => {
    host = document.createElement("div");
    host.style.width = "358px";
    document.body.append(host);

    const viewState = createDreamingViewState();
    const props: Parameters<typeof renderDreaming>[0] = createDreamingViewProps(viewState, {
      access: { ...fullDreamingViewAccess },
      dreamDiaryContent: [
        "# Dream Diary",
        ...Array.from(
          { length: 30 },
          (_, index) =>
            `---\n\n*October ${index + 1}, 2026, 3:00 AM*\n\n${"A long dream that keeps going ".repeat(20)}`,
        ),
      ].join("\n\n"),
      memoryWikiEnabled: false,
      onViewStateChange: (update) => {
        update(viewState);
        renderDreamingView(props, host!);
      },
    });
    renderDreamingView(props, host);

    const page = expectDefined(host.querySelector<HTMLElement>(".dreams-page"), "dreams page");
    expect(page.scrollWidth).toBeLessThanOrEqual(page.clientWidth);
    const dates = expectDefined(
      host.querySelector<HTMLElement>(".dreams-diary__dates"),
      "diary dates",
    );
    expect(dates.getBoundingClientRect().right).toBeLessThanOrEqual(
      host.getBoundingClientRect().right,
    );
  });
});
