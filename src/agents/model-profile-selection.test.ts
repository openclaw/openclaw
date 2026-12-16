import { describe, expect, it } from "vitest";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import type { ProviderModelProfilePolicy } from "./model-profile.types.js";

const selected = {
  provider: "openai",
  modelId: "gpt-5.4",
  wireModelId: "gpt-5.4",
  runtime: "openclaw",
};

describe("candidate model profile preparation", () => {
  it("reuses one immutable profile for unchanged selected facts and policy", () => {
    const policy: ProviderModelProfilePolicy = {
      resolveModelProfileClasses: ({ classes }) => classes,
    };
    const first = prepareCandidateModelProfile({ ...selected, policy });
    const next = prepareCandidateModelProfile({
      ...selected,
      runtime: "embedded",
      policy: { ...policy },
      previous: first,
    });
    expect(next).toBe(first);
    expect(next.modelProfile).toBe(first.modelProfile);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.modelProfile)).toBe(true);
    expect(Object.isFrozen(first.modelProfile.resolved.context)).toBe(true);
    expect(Object.isFrozen(first.policy)).toBe(true);
    expect(first.modelProfile.resolved.context).toEqual({
      providerId: "openai",
      canonicalModelId: "gpt-5.4",
      wireModelId: "gpt-5.4",
      runtime: "embedded",
      task: "chat",
      classes: ["openclaw:gpt-5-prompt"],
    });
  });

  it.each([
    { provider: "openrouter" },
    { modelId: "gpt-5.5" },
    { wireModelId: "gpt-5.4-revision" },
    { runtime: "codex" },
  ])("replaces the profile when selected facts change: %o", (replacement) => {
    const first = prepareCandidateModelProfile(selected);
    const next = prepareCandidateModelProfile({ ...selected, ...replacement, previous: first });
    expect(next).not.toBe(first);
    expect(next.modelProfile).not.toBe(first.modelProfile);
    expect(first.modelProfile.resolved.context.canonicalModelId).toBe("gpt-5.4");
    expect(first.modelProfile.resolved.context.runtime).toBe("embedded");
  });

  it("preserves the declared backing bytes and invalidates reuse when they change", () => {
    const seen: Array<string | undefined> = [];
    const policy: ProviderModelProfilePolicy = {
      resolveModelProfileClasses: ({ catalogCanonicalModelId, classes }) => {
        seen.push(catalogCanonicalModelId);
        return classes;
      },
    };
    const modelParams = { canonicalModelId: "" };
    const first = prepareCandidateModelProfile({ ...selected, policy, modelParams });
    modelParams.canonicalModelId = " backing-model ";
    const next = prepareCandidateModelProfile({
      ...selected,
      policy,
      modelParams,
      previous: first,
    });
    expect(first.catalogCanonicalModelId).toBe("");
    expect(next.catalogCanonicalModelId).toBe(" backing-model ");
    expect(next).not.toBe(first);
    expect(prepareCandidateModelProfile({ ...selected, policy, modelParams, previous: next })).toBe(
      next,
    );
    const undeclared = prepareCandidateModelProfile({
      ...selected,
      policy,
      modelParams: { canonicalModelId: 5 },
      previous: next,
    });
    expect(undeclared.catalogCanonicalModelId).toBeUndefined();
    expect(seen).toEqual(["", " backing-model ", undefined]);
  });

  it("replaces a profile when the selected owner policy changes", () => {
    const first = prepareCandidateModelProfile(selected);
    const next = prepareCandidateModelProfile({
      ...selected,
      previous: first,
      policy: { resolveModelProfileClasses: () => [] },
    });
    expect(next).not.toBe(first);
    expect(next.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(first.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
  });

  it("keeps the prepared policy identity when its input object is later changed", () => {
    const policy: ProviderModelProfilePolicy = {
      resolveModelProfileClasses: ({ classes }) => classes,
    };
    const first = prepareCandidateModelProfile({ ...selected, policy });
    policy.resolveModelProfileClasses = () => [];
    const next = prepareCandidateModelProfile({ ...selected, policy, previous: first });
    expect(next).not.toBe(first);
    expect(first.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
    expect(next.modelProfile.resolved.profileId).toBe("openclaw/base");
  });

  it("replaces a managed artifact binding and reuses the captured runtime binding", () => {
    const instance = createOwnedTestInstance("profile-policy", "bundled");
    let selections = 0;
    const resolveModelProfileClasses: NonNullable<
      ProviderModelProfilePolicy["resolveModelProfileClasses"]
    > = ({ classes }) => {
      expect(instance.hasActiveCall).toBe(true);
      selections += 1;
      return classes;
    };
    const artifact = instance.wrap({ resolveModelProfileClasses });
    const runtime = instance.wrap({ id: "profile-policy", resolveModelProfileClasses });
    expect(runtime.resolveModelProfileClasses).not.toBe(artifact.resolveModelProfileClasses);
    const early = prepareCandidateModelProfile({ ...selected, policy: artifact });
    const capturedPolicy = { resolveModelProfileClasses: runtime.resolveModelProfileClasses };
    const materialized = prepareCandidateModelProfile({
      ...selected,
      policy: capturedPolicy,
      previous: early,
    });
    expect(materialized).not.toBe(early);
    expect(selections).toBe(2);
    expect(
      prepareCandidateModelProfile({
        ...selected,
        policy: capturedPolicy,
        previous: materialized,
      }),
    ).toBe(materialized);
    expect(selections).toBe(2);
  });
});
