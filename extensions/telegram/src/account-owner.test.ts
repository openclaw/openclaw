import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  registerRunningTelegramAccountOwner,
  resolveTelegramAccountOwnerAgentId,
} from "./account-owner.js";

describe("resolveTelegramAccountOwnerAgentId", () => {
  const roster = (...ids: string[]): OpenClawConfig => ({
    agents: { ownership: "explicit", entries: Object.fromEntries(ids.map((id) => [id, {}])) },
  });
  const resolve = (cfg: OpenClawConfig, accountId = "default") =>
    resolveTelegramAccountOwnerAgentId({ cfg, accountId });
  const selectionRequired = expect.objectContaining({ code: "AGENT_SELECTION_REQUIRED" });

  it("keeps the running owner only for its own account while config is ambiguous", () => {
    onTestFinished(registerRunningTelegramAccountOwner("default", "main"));

    expect(resolve(roster("main", "other"))).toBe("main");
    expect(() => resolve(roster("main", "other"), "work")).toThrow(selectionRequired);
  });

  it("prefers an owner that config still selects", () => {
    onTestFinished(registerRunningTelegramAccountOwner("default", "main"));

    expect(resolve(roster("other"))).toBe("other");
    expect(
      resolve({
        ...roster("main", "other"),
        bindings: [{ agentId: "other", match: { channel: "telegram", accountId: "default" } }],
      }),
    ).toBe("other");
  });

  it("does not restore a removed owner", () => {
    onTestFinished(registerRunningTelegramAccountOwner("default", "main"));

    expect(() => resolve(roster("other", "third"))).toThrow(selectionRequired);
  });

  it("keeps a replacement registration when the previous account run releases late", () => {
    const releasePrevious = registerRunningTelegramAccountOwner("default", "main");
    const releaseCurrent = registerRunningTelegramAccountOwner("default", "other");

    releasePrevious();
    expect(resolve(roster("main", "other"))).toBe("other");
    releaseCurrent();
    expect(() => resolve(roster("main", "other"))).toThrow(selectionRequired);
  });
});
