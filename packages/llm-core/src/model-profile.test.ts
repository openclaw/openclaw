import {
  resolveModelProfile,
  type ModelProfile,
  type ModelProfileBinding,
} from "@openclaw/llm-core/model-profile";
import { describe, expect, it } from "vitest";

type Fields = {
  enabled: boolean;
  limit: number;
  instructions: string | null;
  flags: readonly string[];
  compaction: { mode: "embedded"; threshold: number } | { mode: "native" };
};

function profile(id: string, settings: Partial<ModelProfile<Fields>> = {}): ModelProfile<Fields> {
  return { id, packId: id, fields: {}, ...settings };
}

function resolve(
  options: Omit<Parameters<typeof resolveModelProfile<Fields>>[0], "profiles">,
  ...profiles: readonly ModelProfile<Fields>[]
) {
  return resolveModelProfile({
    ...options,
    profiles: new Map(profiles.map((entry) => [entry.id, entry])),
  });
}

const baseline = profile("test/base");
const artifact = profile("test/artifact");
const exact = profile("test/exact");
const family = profile("test/family");
const size = profile("test/size");

const bindings = [
  { profileId: size.id, selector: { modelSizeClass: "tiny" } },
  { profileId: family.id, selector: { providerId: "example", canonicalModelFamilyId: "chat" } },
  { profileId: exact.id, selector: { canonicalModelId: "example/chat" } },
  { profileId: artifact.id, selector: { artifactDigest: "sha256:test" } },
] satisfies readonly ModelProfileBinding[];

describe("resolveModelProfile", () => {
  it("orders all known tiers independently of binding order, then uses baseline", () => {
    const facts = {
      artifactDigest: "sha256:test",
      canonicalModelId: "example/chat",
      providerId: "example",
      canonicalModelFamilyId: "chat",
      modelSizeClass: "tiny",
    };
    const expected = [artifact, exact, family, size, baseline];
    for (const [offset, profile] of expected.entries()) {
      expect(
        resolve(
          { bindings: bindings.slice(0, bindings.length - offset), facts, baseline: baseline.id },
          ...expected,
        ),
      ).toMatchObject({ ok: true, value: { selected: { profileId: profile.id } } });
    }
  });

  it("filters binding and ancestor applicability before detecting ambiguity", () => {
    const bridge = profile("test/bridge", {
      applicability: [{ fact: "wireModelId", anyOf: [{ prefix: "vendor/Chat-" }] }],
    });
    const other = profile("test/other", { parentId: bridge.id });
    const narrowedBindings: readonly ModelProfileBinding[] = [
      { profileId: exact.id, selector: { canonicalModelId: "example/chat" } },
      { profileId: other.id, selector: { canonicalModelId: "example/chat" } },
      {
        profileId: artifact.id,
        selector: { artifactDigest: "sha256:test" },
        applicability: [{ fact: "authMode", anyOf: ["subscription"] }],
      },
    ];
    const facts = { canonicalModelId: "example/chat", artifactDigest: "sha256:test" };
    expect(
      resolve(
        { bindings: narrowedBindings, facts: { ...facts, wireModelId: "vendor/chat-1" } },
        exact,
        bridge,
        other,
        artifact,
      ),
    ).toMatchObject({
      ok: true,
      value: {
        selected: { profileId: exact.id },
        excluded: [
          { profileId: other.id, reason: "mismatch" },
          { profileId: artifact.id, reason: "unknown" },
        ],
      },
    });
    expect(
      resolve(
        { bindings: narrowedBindings, facts: { ...facts, wireModelId: "vendor/Chat-1" } },
        exact,
        bridge,
        other,
        artifact,
      ),
    ).toEqual({
      ok: false,
      error: { kind: "ambiguous", tier: "model", profileIds: [exact.id, other.id] },
    });
  });

  it("treats declared classes and provider families as equal-tier candidates", () => {
    const declared = profile("test/declared", {
      applicability: [{ fact: "classes", anyOf: ["existing-prompt-predicate"] }],
    });
    const facts = { providerId: "example", canonicalModelFamilyId: "chat" };
    const classBindings: readonly ModelProfileBinding[] = [
      { profileId: declared.id, selector: { classId: "existing-prompt-predicate" } },
      { profileId: family.id, selector: { providerId: "example", canonicalModelFamilyId: "chat" } },
    ];
    expect(resolve({ bindings: classBindings, facts }, family, declared)).toMatchObject({
      ok: true,
      value: {
        selected: { profileId: family.id },
        excluded: [{ profileId: declared.id, reason: "unknown" }],
      },
    });
    expect(
      resolve(
        {
          bindings: classBindings,
          facts: { ...facts, classes: new Set(["existing-prompt-predicate"]) },
        },
        family,
        declared,
      ),
    ).toEqual({
      ok: false,
      error: { kind: "ambiguous", tier: "class", profileIds: [declared.id, family.id] },
    });
  });

  it("honors an explicit agent choice, including auto, without silently falling back", () => {
    const restricted = profile("test/restricted", {
      applicability: [{ fact: "wireModelId", anyOf: [{ exact: "Team/Chat@Q4" }] }],
    });
    const input = { bindings: [], baseline: baseline.id, globalSelection: restricted.id };
    for (const [facts, reason] of [
      [{}, "unknown"],
      [{ wireModelId: "team/chat@q4" }, "mismatch"],
    ] as const) {
      expect(resolve({ ...input, facts }, baseline, restricted)).toEqual({
        ok: false,
        error: { kind: "inapplicable", profileId: restricted.id, reason },
      });
    }
    expect(
      resolve({ ...input, agentSelection: "auto", facts: {} }, baseline, restricted),
    ).toMatchObject({
      ok: true,
      value: { selected: { profileId: baseline.id, source: "baseline" } },
    });
    expect(
      resolve({ ...input, agentSelection: baseline.id, facts: {} }, baseline, restricted),
    ).toMatchObject({ ok: true, value: { selected: { profileId: baseline.id, source: "agent" } } });
  });

  it("replaces atomic fields and preserves inherited base origin and owner versions", () => {
    const owner = { namespace: "test.example", schemaVersion: 1 };
    const secondOwner = { namespace: "other.example", schemaVersion: 2 };
    const parent = profile(baseline.id, {
      fields: {
        enabled: true,
        limit: 0,
        instructions: "full text",
        flags: ["one"],
        compaction: { mode: "embedded", threshold: 100 },
      },
      requiredOwners: [owner],
    });
    const child = profile(exact.id, {
      parentId: parent.id,
      fields: { enabled: false, instructions: null, flags: [], compaction: { mode: "native" } },
      requiredOwners: [owner, secondOwner],
    });
    const result = resolve(
      {
        bindings: [],
        facts: {},
        agentSelection: child.id,
        baseProfileId: parent.id,
        supportsOwner: (required) =>
          required.namespace === owner.namespace || required.namespace === secondOwner.namespace,
      },
      parent,
      child,
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        selected: {
          ancestry: [parent.id, child.id],
          fields: {
            enabled: false,
            limit: 0,
            instructions: null,
            flags: [],
            compaction: { mode: "native" },
          },
          requiredOwners: [owner, secondOwner],
        },
      },
    });
    if (!result.ok || !result.value.selected) {
      throw new Error("expected a selected profile");
    }
    expect(result.value.selected.fields.compaction).toEqual({ mode: "native" });
    expect(result.value.selected.origins.get("limit")).toEqual({
      kind: "base",
      profileId: parent.id,
      packId: parent.id,
    });
    expect(result.value.selected.origins.get("enabled")).toEqual({
      kind: "authored",
      profileId: child.id,
      packId: child.id,
    });
  });

  it("fails the winning candidate on a required-owner mismatch without using baseline", () => {
    const owner = { namespace: "test.example", schemaVersion: 1 };
    const parent = profile("test/parent", { requiredOwners: [owner] });
    const input = { bindings, facts: { canonicalModelId: "example/chat" }, baseline: baseline.id };
    const child = profile(exact.id, { parentId: parent.id });
    expect(resolve(input, baseline, parent, child)).toEqual({
      ok: false,
      error: { kind: "unsupported-owner", profileId: child.id, requirement: owner },
    });
    const conflict = { ...child, requiredOwners: [{ ...owner, schemaVersion: 2 }] };
    expect(resolve(input, baseline, parent, conflict)).toEqual({
      ok: false,
      error: {
        kind: "owner-version-conflict",
        profileId: child.id,
        namespace: owner.namespace,
        inheritedVersion: 1,
        declaredVersion: 2,
      },
    });
  });

  it("reports a missing or cyclic parent instead of selecting a partial ancestry", () => {
    const child = profile(exact.id, { parentId: "test/parent" });
    const input = { bindings: [], facts: {}, agentSelection: child.id };
    expect(resolve(input, child)).toEqual({
      ok: false,
      error: { kind: "missing-profile", profileId: "test/parent" },
    });
    expect(resolve(input, child, profile("test/parent", { parentId: child.id }))).toEqual({
      ok: false,
      error: { kind: "cyclic-ancestry", profileId: child.id },
    });
  });
});
