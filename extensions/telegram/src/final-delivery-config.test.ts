import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { pinTelegramFinalDeliveryOwner } from "./final-delivery-config.js";

describe("pinTelegramFinalDeliveryOwner", () => {
  const roster = (...ids: string[]): OpenClawConfig => ({
    agents: { ownership: "explicit", entries: Object.fromEntries(ids.map((id) => [id, {}])) },
  });

  it("adds the running owner only for the ambiguous account", () => {
    const peer = {
      agentId: "other",
      match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: "42" } },
    } as const;
    const cfg: OpenClawConfig = { ...roster("main", "other"), bindings: [peer] };

    expect(pinTelegramFinalDeliveryOwner(cfg, "default", "main").bindings).toEqual([
      peer,
      { agentId: "main", match: { channel: "telegram", accountId: "default" } },
    ]);
    expect(cfg.bindings).toEqual([peer]);
  });

  it.each<[string, OpenClawConfig, string | undefined]>([
    ["a sole agent", roster("other"), "main"],
    [
      "an explicit account binding",
      {
        ...roster("main", "other"),
        bindings: [{ agentId: "other", match: { channel: "telegram", accountId: "default" } }],
      },
      "main",
    ],
    ["a removed owner", roster("other", "third"), "main"],
    ["no running owner", roster("main", "other"), undefined],
  ])("returns config unchanged for %s", (_label, cfg, owner) => {
    expect(pinTelegramFinalDeliveryOwner(cfg, "default", owner)).toBe(cfg);
  });
});
