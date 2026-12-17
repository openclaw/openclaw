import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { chatSendPreparationConfig } from "./chat-send-preparation-config.js";

it("invalidates child preparation when the ordered named-account backups change", () => {
  const cfg: OpenClawConfig = {
    plugins: { enabled: false },
    agents: {
      defaults: {
        model: { primary: "fixture/default", fallbacks: ["fixture/default-backup"] },
        subagents: {
          model: { fallbacks: ["fixture/backup@fixture:one", "fixture/backup@fixture:two"] },
        },
      },
    },
  };
  const entry: SessionEntry = {
    sessionId: "child",
    updatedAt: 1,
    spawnDepth: 1,
    providerOverride: "fixture",
    modelOverride: "child",
    modelOverrideSource: "user",
    modelOverrideFallbackOriginProvider: "fixture",
    modelOverrideFallbackOriginModel: "child",
  };
  const prepare = () =>
    chatSendPreparationConfig(cfg, "main", entry, undefined, "agent:main:subagent:child");
  const first = prepare();
  expect(first.fallbacks).toEqual(["fixture/backup@fixture:one", "fixture/backup@fixture:two"]);
  cfg.agents!.defaults!.subagents!.model = {
    fallbacks: ["fixture/backup@fixture:two", "fixture/backup@fixture:one"],
  };
  expect(prepare()).not.toEqual(first);
  cfg.agents!.defaults!.subagents!.model = { fallbacks: [] };
  expect(prepare().fallbacks).toEqual([]);
  delete entry.modelOverrideFallbackOriginModel;
  cfg.agents!.defaults!.subagents!.model = { fallbacks: ["fixture/backup"] };
  expect(prepare().fallbacks).toEqual([]);
});
