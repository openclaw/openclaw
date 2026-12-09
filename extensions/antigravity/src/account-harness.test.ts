import { resolveAllowedModelRef } from "openclaw/plugin-sdk/agent-runtime";
import { expect, it } from "vitest";
import { createAntigravityAccountHarness } from "./account-harness.js";
import type { AgySessionBinding } from "./bound-turn.js";
import { createAgyEnrollmentOwner } from "./managed-enrollment.js";

const binding: AgySessionBinding = {
  version: 2,
  route: {
    backend: "account",
    agentId: "main",
    profile: "profile-a",
    model: "gemini-3.8-flash-low",
  },
  workspace: "/workspace",
  conversationId: "8c3857ae-d629-42c3-896c-b1254237101e",
};

it.for(["withSessionContextReset", "withSessionDeletion"] as const)(
  "forgets the native cursor only after the host commits (%s)",
  async (hook) => {
    const bindings = new Map([
      ["host-session", binding],
      ["other-session", binding],
    ]);
    const enrollment = createAgyEnrollmentOwner(() => {
      throw new Error("History mutation must not touch account state.");
    });
    const harness = createAntigravityAccountHarness(
      () => ({
        lookup: async (key) => bindings.get(key),
        observe: async (key) => ({ value: bindings.get(key), comparison: "fixture" }),
        compareAndApply: async () => {
          throw new Error("Unexpected turn binding write");
        },
        delete: async (key) => bindings.delete(key),
      }),
      enrollment,
      resolveAllowedModelRef,
    );
    const mutate = harness[hook]!;
    const params = {
      agentId: "main",
      sessionKey: "agent:main:antigravity",
      sessionId: "host-session",
      assertCurrent() {},
    };
    await expect(
      mutate(params, async () => {
        throw new Error("History cut refused");
      }),
    ).rejects.toThrow("History cut refused");
    expect(bindings.has("host-session")).toBe(true);
    await expect(
      mutate(params, async (mutation) => {
        mutation.commit();
        return "committed";
      }),
    ).resolves.toBe("committed");
    expect([...bindings.keys()]).toEqual(["other-session"]);
  },
);
