import "../../test/dom.setup.ts";
import { expect, it, vi } from "vitest";
import {
  createWorkboardCard,
  createWorkboardTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { workboardTestHost } from "../../test/host.setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { dispatchSummaryMessage } from "./view-helpers.tsx";
import { createWorkboardView, requireButton } from "./view.test-support.ts";

it("reports mixed dispatch counts and redacts the first card problem", async () => {
  const card = createWorkboardCard({ status: "triage", title: "Plan release rollout" });
  const first = createWorkboardCard({
    id: "first",
    title: "Review release",
    status: "ready",
    metadata: { automation: { scheduledAt: 1 } },
  });
  const second = createWorkboardCard({ id: "second", title: "Second failure", status: "ready" });
  let recovered = false;
  const client = createWorkboardTestClient((method) => {
    if (method === "workboard.cards.dispatch") {
      return {
        started: recovered
          ? []
          : [
              {
                cardId: "started",
                title: "Prepare checklist",
                runId: "fixture-run",
                sessionKey: "agent:demo:subagent:fixture",
              },
            ],
        promoted: recovered ? [] : [first],
        blocked: [],
        reclaimed: [],
        orchestrated: recovered ? [] : [card],
        startFailures: recovered
          ? []
          : [
              { cardId: "first", title: "Review release", error: "Refused fixture-secret" },
              { cardId: "second", title: "Second failure", error: "Another refusal" },
            ],
      };
    }
    if (method === "workboard.cards.list") {
      return {
        cards: [card, first, second],
        boards: [],
        statuses: ["triage", "ready", "scheduled"],
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  vi.mocked(workboardTestHost().host.redact).mockImplementation((text) =>
    text.replaceAll("fixture-secret", "[redacted]"),
  );
  const { state, container, renderView } = createWorkboardView({
    client,
    connected: true,
    canWrite: true,
  });
  state.cards = [card, { ...first, status: "scheduled" }, second];
  renderView();
  requireButton(container, "Start agents").click();
  await waitForFast(() => expect(dispatchSummaryMessage(state)).toContain("Failed to start: 2."));
  const text = dispatchSummaryMessage(state);
  expect.soft(text).toContain("Started 1.");
  expect.soft(text).toContain("Readiness updated: 1");
  expect.soft(text).toContain("marked for planning: 1");
  expect.soft(text).toContain("First problem starting a card: Review release: Refused [redacted]");
  expect(text).not.toContain("fixture-secret");
  expect(text).not.toContain("Second failure");
  recovered = true;
  requireButton(container, "Start agents").click();
  await waitForFast(() => expect(dispatchSummaryMessage(state)).toBe("No cards were started."));
});
