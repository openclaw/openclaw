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
  const bound = (agentId: string): OpenClawConfig => ({
    ...roster("main", "other"),
    bindings: [{ agentId, match: { channel: "telegram", accountId: "default" } }],
  });
  const resolve = (cfg: OpenClawConfig, accountId = "default") =>
    resolveTelegramAccountOwnerAgentId({ cfg, accountId });
  const selectionRequired = expect.objectContaining({ code: "AGENT_SELECTION_REQUIRED" });

  it("keeps the running owner only for its own account while config is ambiguous", () => {
    onTestFinished(registerRunningTelegramAccountOwner(roster("main"), "default"));

    expect(resolve(roster("main", "other"))).toBe("main");
    expect(() => resolve(roster("main", "other"), "work")).toThrow(selectionRequired);
  });

  it("prefers an owner that config still selects", () => {
    onTestFinished(registerRunningTelegramAccountOwner(roster("main"), "default"));

    expect(resolve(roster("other"))).toBe("other");
    expect(resolve(bound("other"))).toBe("other");
  });

  it.each([
    ["the account was started with it", () => bound("main"), undefined],
    ["it was added while the account ran", () => roster("main"), () => bound("other")],
  ])("requires a selection once an explicit binding is removed: %s", (_name, started, edited) => {
    onTestFinished(registerRunningTelegramAccountOwner(started(), "default"));
    if (edited) {
      expect(resolve(edited())).toBe("other");
    }

    expect(() => resolve(roster("main", "other"))).toThrow(selectionRequired);
  });

  it("does not restore a removed owner", () => {
    onTestFinished(registerRunningTelegramAccountOwner(roster("main"), "default"));

    expect(() => resolve(roster("other", "third"))).toThrow(selectionRequired);
  });

  it("keeps a replacement registration when the previous account run releases late", () => {
    const releasePrevious = registerRunningTelegramAccountOwner(roster("main"), "default");
    const releaseCurrent = registerRunningTelegramAccountOwner(roster("other"), "default");

    releasePrevious();
    expect(resolve(roster("main", "other"))).toBe("other");
    releaseCurrent();
    expect(() => resolve(roster("main", "other"))).toThrow(selectionRequired);
  });
});
