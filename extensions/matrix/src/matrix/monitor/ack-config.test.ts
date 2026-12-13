// Matrix tests cover ack config plugin behavior.
import { describe, expect, it } from "vitest";
import type { MatrixConfig } from "../../types.js";
import { resolveMatrixAckReactionConfig } from "./ack-config.js";

describe("resolveMatrixAckReactionConfig", () => {
  function resolve(accountId: string, matrix: MatrixConfig) {
    return resolveMatrixAckReactionConfig({
      cfg: { messages: { ackReaction: "👀", ackReactionScope: "all" }, channels: { matrix } },
      agentId: "ops-agent",
      accountId,
    });
  }

  it("prefers account-level ack reaction and scope overrides", () => {
    const result = resolve("ops", {
      ackReaction: "✅",
      ackReactionScope: "group-all",
      accounts: { ops: { ackReaction: "🟢", ackReactionScope: "direct" } },
    });
    expect(result).toEqual({ ackReaction: "🟢", ackReactionScope: "direct" });
  });

  it("falls back to channel then global settings", () => {
    expect(resolve("missing", { ackReaction: "✅" })).toEqual({
      ackReaction: "✅",
      ackReactionScope: "all",
    });
  });
});
