import { afterEach, expect, it, vi } from "vitest";
import { createDraftFixture, resetSubmissionMocks } from "./draft-submission-flow.test-support.ts";

vi.mock("./draft-session-placement-completion.ts", () => {
  throw new Error("Placement chunk unavailable");
});

afterEach(resetSubmissionMocks);

it("keeps a placed draft retryable when its completion chunk fails to load", async () => {
  const { context, flow, place } = createDraftFixture({
    methods: ["sessions.create", "sessions.dispatch"],
    scopes: ["operator.admin", "operator.read", "operator.write"],
  });
  place.applyPendingPlacement({ agentId: "main", profileId: "", autoDevice: true });
  vi.spyOn(flow, "canSubmit").mockReturnValue(true);
  flow.setMessage("Review the local draft");
  vi.mocked(context.sessions.createResult).mockResolvedValue({
    key: "agent:main:created",
    initialRun: { status: "idle" },
  });

  await flow.submit();

  expect(flow.error).toBeTruthy();
  expect(flow.message).toBe("Review the local draft");
  expect(context.sessions.createResult).not.toHaveBeenCalled();
  expect(context.navigateAndWait).not.toHaveBeenCalled();
  flow.disconnect();
});
