import { describe, expect, it, vi } from "vitest";
import { keepProgressPlanDraft, showProgressCardOnKeptDraft } from "./progress-plan-keeper.js";

const draft = () => ({ showPlan: vi.fn(), retire: vi.fn() });
const card = (statuses: Array<"pending" | "in_progress" | "completed">) => ({
  markdown: "",
  steps: statuses.map((status, index) => ({ step: `Step ${index + 1}`, status })),
});

describe("progress plan keeper", () => {
  it("shows open steps on the session's latest kept draft and retires the one it replaced", () => {
    const owner = { sessionKey: "agent:main:telegram:direct:1", agentId: "main" };
    const older = draft();
    const newer = draft();
    keepProgressPlanDraft(owner, older);
    keepProgressPlanDraft(owner, newer);
    expect(older.retire).toHaveBeenCalledOnce();

    showProgressCardOnKeptDraft(owner, card(["completed", "in_progress", "pending"]));
    expect(older.showPlan).not.toHaveBeenCalled();
    expect(newer.showPlan).toHaveBeenCalledWith(
      expect.objectContaining({ explanation: "1/3 complete", steps: expect.any(Array) }),
    );
    showProgressCardOnKeptDraft({ ...owner, agentId: "other" }, card(["completed"]));
    expect(newer.retire).not.toHaveBeenCalled();
    showProgressCardOnKeptDraft(owner, null);
  });

  it.each([
    ["every step completes", card(["completed", "completed"])],
    ["the card is cleared", null],
  ])("retires the kept draft once %s", (_case, next) => {
    const owner = { sessionKey: "agent:main:discord:channel:2", agentId: "main" };
    const kept = draft();
    keepProgressPlanDraft(owner, kept);
    showProgressCardOnKeptDraft(owner, next);
    expect(kept.retire).toHaveBeenCalledOnce();
    expect(kept.showPlan).not.toHaveBeenCalled();
    // Retired drafts leave the keeper; later writes find nothing to edit.
    showProgressCardOnKeptDraft(owner, card(["pending"]));
    expect(kept.showPlan).not.toHaveBeenCalled();
  });
});
