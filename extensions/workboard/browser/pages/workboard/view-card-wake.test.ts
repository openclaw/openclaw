import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import {
  createGatewaySession,
  createWorkboardCard,
  createWorkboardTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createWorkboardView, openTestPopover } from "./view.test-support.ts";

const LEAD = "agent:main:lead";
const OPS = "agent:ops:watch";
const sessions = [
  createGatewaySession({ key: LEAD, displayName: "Lead chat" }),
  createGatewaySession({ key: OPS, displayName: "Ops watch" }),
];

function wakeTrigger(container: Element) {
  return expectDefined(
    container.querySelector<HTMLButtonElement>("[popovertarget^='workboard-detail-wake-']"),
    "wake trigger",
  );
}

function chooseWake(container: Element, label: string) {
  const panel = openTestPopover(wakeTrigger(container));
  const option = expectDefined(
    [...panel.querySelectorAll<HTMLLabelElement>(".workboard-detail__property-option")].find(
      (entry) => entry.textContent?.trim() === label,
    ),
    label,
  );
  const radio = expectDefined(option.querySelector("input"), `${label} radio`);
  radio.checked = true;
  radio.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("card wake target", () => {
  it("shows the wake session and lets the operator change or turn it off", async () => {
    const card = createWorkboardCard({ metadata: { automation: { wakeSessionKey: LEAD } } });
    const client = createWorkboardTestClient((_method, params) => ({
      card: {
        ...card,
        updatedAt: 2,
        metadata: {
          automation: {
            wakeSessionKey: (params as { patch: { wakeSessionKey: string | null } }).patch
              .wakeSessionKey,
          },
        },
      },
    }));
    const { state, container, renderView } = createWorkboardView({ client, sessions });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView();
    expect(wakeTrigger(container).getAttribute("aria-label")).toBe("Wake on move: Lead chat");

    chooseWake(container, "Ops watch");
    await waitForFast(() =>
      expect(wakeTrigger(container).getAttribute("aria-label")).toBe("Wake on move: Ops watch"),
    );
    expect(client.request).toHaveBeenCalledWith("workboard.cards.update", {
      id: card.id,
      expectedUpdatedAt: 1,
      patch: { wakeSessionKey: OPS },
    });

    chooseWake(container, "Off");
    await waitForFast(() =>
      expect(wakeTrigger(container).getAttribute("aria-label")).toBe("Wake on move: Off"),
    );
    expect(client.request).toHaveBeenLastCalledWith("workboard.cards.update", {
      id: card.id,
      expectedUpdatedAt: 2,
      patch: { wakeSessionKey: null },
    });
  });

  it("shows an unknown target by key, Off without one, and plain text when read-only", () => {
    const { state, container, renderView } = createWorkboardView({
      client: createWorkboardTestClient({}),
      sessions,
    });
    state.cards = [
      createWorkboardCard({ metadata: { automation: { wakeSessionKey: "agent:main:gone" } } }),
    ];
    state.detailCardId = "card-1";
    renderView();
    expect(wakeTrigger(container).getAttribute("aria-label")).toBe("Wake on move: agent:main:gone");

    state.cards = [createWorkboardCard()];
    renderView();
    expect(wakeTrigger(container).getAttribute("aria-label")).toBe("Wake on move: Off");

    const readOnly = createWorkboardView({ canWrite: false, sessions }, {});
    readOnly.state.cards = [
      createWorkboardCard({ metadata: { automation: { wakeSessionKey: LEAD } } }),
    ];
    readOnly.state.detailCardId = "card-1";
    readOnly.renderView();
    expect(
      readOnly.container.querySelector("[popovertarget^='workboard-detail-wake-']"),
    ).toBeNull();
    expect(readOnly.container.querySelector(".workboard-detail__wake")?.textContent).toBe(
      "Lead chat",
    );
  });
});
