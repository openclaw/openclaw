import { openOpenClawAgentDatabase } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, describe, expect, it } from "vitest";
import { resetLifecycleTestState } from "./monitor-mocks-test-support.js";

describe("resetLifecycleTestState", () => {
  afterEach(async () => {
    await resetLifecycleTestState();
  });

  it("closes per-agent state databases so teardown can remove the state dir", async () => {
    const handle = openOpenClawAgentDatabase({ agentId: "main" });
    expect(handle.db.isOpen).toBe(true);

    await resetLifecycleTestState();

    expect(handle.db.isOpen).toBe(false);
  });
});
