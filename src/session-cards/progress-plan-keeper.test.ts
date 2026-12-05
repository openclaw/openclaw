import { describe, expect, it, vi } from "vitest";
import { keepProgressPlanDraft, showProgressCardOnKeptDraft } from "./progress-plan-keeper.js";

const draft = () => ({ showPlan: vi.fn(), retire: vi.fn() });
const card = (revision: number, statuses: Array<"pending" | "in_progress" | "completed">) => ({
  revision,
  markdown: "",
  steps: statuses.map((status, index) => ({ step: `Step ${index + 1}`, status })),
});
const stored = (value: ReturnType<typeof card> | null) => () => Promise.resolve(value);

describe("progress plan keeper", () => {
  it("shows open steps on the session's latest kept draft and retires the one it replaced", async () => {
    const owner = { sessionKey: "agent:main:telegram:direct:1", agentId: "main" };
    const older = draft();
    const newer = draft();
    keepProgressPlanDraft(owner, older, stored(card(1, ["in_progress"])));
    keepProgressPlanDraft(owner, newer, stored(card(1, ["in_progress"])));
    expect(older.retire).toHaveBeenCalledOnce();

    showProgressCardOnKeptDraft(owner, card(2, ["completed", "in_progress", "pending"]));
    await vi.waitFor(() => expect(newer.showPlan).toHaveBeenCalledOnce());
    expect(older.showPlan).not.toHaveBeenCalled();
    expect(newer.showPlan).toHaveBeenCalledWith(
      expect.objectContaining({ explanation: "1/3 complete", steps: expect.any(Array) }),
    );
    // Another agent's card and an older revision leave this draft alone.
    showProgressCardOnKeptDraft({ ...owner, agentId: "other" }, card(3, ["completed"]));
    showProgressCardOnKeptDraft(owner, card(1, ["completed"]));
    expect(newer.retire).not.toHaveBeenCalled();
    showProgressCardOnKeptDraft(owner, null);
    expect(newer.retire).toHaveBeenCalledOnce();
  });

  it.each([
    ["the stored card has no open step", card(4, ["completed"])],
    ["the session has no card", null],
  ])("retires a kept draft at once when %s", async (_case, value) => {
    const owner = { sessionKey: "agent:main:telegram:direct:3", agentId: "main" };
    const kept = draft();
    keepProgressPlanDraft(owner, kept, stored(value));
    await vi.waitFor(() => expect(kept.retire).toHaveBeenCalledOnce());
    expect(kept.showPlan).not.toHaveBeenCalled();
  });

  it("ignores a stored-card read that a newer card write overtook", async () => {
    const owner = { sessionKey: "agent:main:telegram:direct:4", agentId: "main" };
    const kept = draft();
    const read = Promise.withResolvers<null>();
    keepProgressPlanDraft(owner, kept, () => read.promise);
    showProgressCardOnKeptDraft(owner, card(5, ["pending"]));
    read.resolve(null);
    await read.promise;
    expect(kept.showPlan).toHaveBeenCalledOnce();
    expect(kept.retire).not.toHaveBeenCalled();
    showProgressCardOnKeptDraft(owner, null);
  });

  it("applies a stored-card read that is newer than a write applied meanwhile", async () => {
    const owner = { sessionKey: "agent:main:telegram:direct:5", agentId: "main" };
    const kept = draft();
    const read = Promise.withResolvers<ReturnType<typeof card>>();
    keepProgressPlanDraft(owner, kept, () => read.promise);
    showProgressCardOnKeptDraft(owner, card(5, ["pending"]));
    read.resolve(card(6, ["completed"]));
    await read.promise;
    expect(kept.retire).toHaveBeenCalledOnce();
  });

  it.each([
    ["every step completes", card(2, ["completed", "completed"])],
    ["the card is cleared", null],
  ])("retires the kept draft once %s", async (_case, next) => {
    const owner = { sessionKey: "agent:main:discord:channel:2", agentId: "main" };
    const kept = draft();
    keepProgressPlanDraft(owner, kept, stored(card(1, ["pending"])));
    await vi.waitFor(() => expect(kept.showPlan).toHaveBeenCalledOnce());
    showProgressCardOnKeptDraft(owner, next);
    expect(kept.retire).toHaveBeenCalledOnce();
    // Retired drafts leave the keeper; later writes find nothing to edit.
    showProgressCardOnKeptDraft(owner, card(3, ["pending"]));
    expect(kept.showPlan).toHaveBeenCalledOnce();
  });
});
