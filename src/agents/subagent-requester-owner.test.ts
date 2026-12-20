import { describe, expect, it } from "vitest";
import { sessionStoreRoster } from "../../test/helpers/explicit-agent-roster.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSubagentRequesterAgentId } from "./subagent-requester-owner.js";

describe("resolveSubagentRequesterAgentId", () => {
  it("attributes a legacy bare requester row only to the persisted fixed-store owner", () => {
    const cfg = {
      session: { store: "/stores/shared.sqlite" },
      agents: sessionStoreRoster("ops", { ops: {}, research: {} }),
    } satisfies OpenClawConfig;

    expect(resolveSubagentRequesterAgentId(cfg, { requesterSessionKey: "global" })).toBe("ops");
    expect(
      resolveSubagentRequesterAgentId(cfg, {
        requesterSessionKey: "global",
        requesterAgentId: "research",
      }),
    ).toBe("research");
  });
});
