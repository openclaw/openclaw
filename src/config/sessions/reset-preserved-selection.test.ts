import { describe, expect, it } from "vitest";
import { resolveResetPreservedSelection } from "./reset-preserved-selection.js";

describe("resolveResetPreservedSelection", () => {
  it("preserves communication overrides while dropping a temporary model fallback", () => {
    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "policy",
          updatedAt: 1,
          modelOverride: "fallback",
          modelOverrideSource: "auto",
          communication: { send: "never", receive: "ask" },
        },
      }),
    ).toEqual({ communication: { send: "never", receive: "ask" } });
  });
  it("does not stamp legacy raw aliases as resolved during reset", () => {
    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "legacy",
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "sonnet",
          agentRuntimeOverride: "native-runtime",
        },
      }),
    ).toEqual({
      providerOverride: "anthropic",
      modelOverride: "sonnet",
      agentRuntimeOverride: "native-runtime",
      modelOverrideSource: "user",
    });
  });

  it("preserves canonical route provenance", () => {
    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "canonical",
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-4-6",
          modelOverrideSource: "user",
          modelOverrideRouteResolution: "resolved",
          agentRuntimeOverride: "native-runtime",
        },
      }),
    ).toMatchObject({
      modelOverride: "claude-sonnet-4-6",
      modelOverrideRouteResolution: "resolved",
      agentRuntimeOverride: "native-runtime",
    });
  });

  it("preserves an explicit configured-default selection", () => {
    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "explicit-default",
          updatedAt: 1,
          modelOverrideSource: "default",
        },
      }),
    ).toEqual({ modelOverrideSource: "default" });
  });

  it("preserves only a recorded explicit runtime pin on the configured default model", () => {
    const entry = {
      sessionId: "default-with-runtime",
      updatedAt: 1,
      modelOverrideSource: "default" as const,
      agentRuntimeOverride: "claude-cli",
      nativeRuntimeConsent: "claude-cli",
    };
    expect(resolveResetPreservedSelection({ entry })).toEqual({ modelOverrideSource: "default" });
    expect(
      resolveResetPreservedSelection({ entry: { ...entry, agentRuntimeOverrideSource: "user" } }),
    ).toEqual({
      modelOverrideSource: "default",
      agentRuntimeOverride: "claude-cli",
      agentRuntimeOverrideSource: "user",
    });
  });

  it("preserves a person-linked account pin with its link provenance", () => {
    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "linked",
          updatedAt: 1,
          authProfileOverride: "openai:alice",
          authProfileOverrideSource: "user-link",
        },
      }),
    ).toEqual({
      authProfileOverride: "openai:alice",
      authProfileOverrideSource: "user-link",
    });
  });

  it("preserves legacy user auth pins while dropping legacy automatic pins", () => {
    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "legacy-user",
          updatedAt: 1,
          authProfileOverride: "openai:work",
          authProfileOverrideRequired: true,
        },
      }),
    ).toEqual({
      authProfileOverride: "openai:work",
      authProfileOverrideSource: "user",
      authProfileOverrideRequired: true,
    });

    expect(
      resolveResetPreservedSelection({
        entry: {
          sessionId: "legacy-auto",
          providerOverride: "provider-a",
          modelOverride: "model",
          modelOverrideSource: "auto",
          agentRuntimeOverride: "native-runtime",
          updatedAt: 1,
          authProfileOverride: "openai:fallback",
          authProfileOverrideCompactionCount: 0,
        },
      }),
    ).toEqual({});
  });
});
