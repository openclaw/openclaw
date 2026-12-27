import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../types.openclaw.js";
import {
  resolvePersistedSessionStoreOwner as owner,
  resolvePersistedSessionStoreOwnerForTarget,
} from "./session-store-owner.js";

const config = (agentId: string, store = "/tmp/openclaw-freeze/sessions.json"): OpenClawConfig => ({
  session: { store },
  agents: { defaults: { sessionStore: { agentId } }, entries: { main: {} } },
});

describe("freeze: recorded owner of a fixed session store", () => {
  it("reports a configured owner (holds steady)", () => {
    expect(owner(config("Main"))).toEqual({ kind: "configured", agentId: "main" });
  });

  it("reports a removed owner as retired (holds steady)", () => {
    expect(owner(config("old"))).toEqual({ kind: "retired", agentId: "old" });
  });

  it("ignores the record for per-agent stores (holds steady)", () => {
    expect(owner(config("old", "/tmp/{agentId}/sessions.json"))).toEqual({ kind: "none" });
  });

  it("does not apply the record to a different store file (holds steady)", () => {
    expect(
      resolvePersistedSessionStoreOwnerForTarget({
        config: config("old"),
        sessionKey: "main",
        storePath: "/tmp/openclaw-freeze-other/sessions.json",
      }),
    ).toEqual({ kind: "none" });
  });
});
