import { readFileSync } from "node:fs";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { describe, expect, it } from "vitest";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "./model-profiles/base.generated.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";
import { resolveToolSearchConfig } from "./tool-search-config.js";

const baseProfileId = "openclaw/base";
const selectedContext = {
  runtime: "embedded",
  task: "chat",
  providerId: "synthetic",
  canonicalModelId: "model",
  wireModelId: "scoped/Model-01",
} as const;

function fixtureProfile(
  name: string,
  spec: Record<string, unknown>,
  extra?: Record<string, unknown>,
) {
  return {
    apiVersion: "agentprofiles.io/v2",
    kind: "AgentProfile",
    metadata: { namespace: "openclaw", name },
    extends: baseProfileId,
    spec,
    ...extra,
  };
}

function toolSearchOwner(toolSearch: Record<string, unknown>) {
  return {
    "openclaw.ai": {
      schemaVersion: 1,
      embedded: { chat: { defaults: { tools: { toolSearch } } } },
    },
  };
}

function prepareFixture(
  profiles: Record<string, unknown>[],
  bindings: Record<string, unknown>[] = [],
) {
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML), ...profiles],
      bindings,
    },
    {
      fallbackProfileId: baseProfileId,
      packIdentities: { [baseProfileId]: "fixture-base" },
    },
  );
}

describe("OpenClaw model profiles", () => {
  it("uses the authored base pack as the Tool Search defaults", () => {
    expect(BASE_MODEL_PROFILE_YAML).toBe(
      readFileSync(new URL("./model-profiles/base.yml", import.meta.url), "utf8"),
    );
    const { resolved, toolSearch } = resolveBuiltInModelProfile(selectedContext);
    expect(resolved).toMatchObject({
      profileId: baseProfileId,
      context: selectedContext,
      selection: { source: "baseline" },
    });
    expect(toolSearch.defaults).toEqual({
      enabled: true,
      mode: "tools",
      searchDefaultLimit: 8,
      maxSearchLimit: 20,
    });
    expect(toolSearch.origins.searchDefaultLimit).toMatchObject({
      kind: "base",
      profileId: baseProfileId,
      inherited: false,
    });
    expect(resolveToolSearchConfig({ tools: { toolSearch: {} } }).enabled).toBe(false);
  });

  it("keeps explicit agent precedence and inherits untouched owner defaults with base origin", () => {
    const leaf = fixtureProfile("leaf", toolSearchOwner({ searchDefaultLimit: 3 }), {
      appliesTo: { modelIds: [{ prefix: "scoped/Model-" }] },
    });
    const other = fixtureProfile("other", toolSearchOwner({ maxSearchLimit: 6 }));
    const resolve = prepareFixture(
      [leaf, other],
      [{ profileId: "openclaw/leaf", selector: { canonicalModelId: "model" } }],
    );
    const { resolved, toolSearch } = resolve(selectedContext, {
      agent: "openclaw/leaf",
      defaults: "openclaw/other",
    });
    expect(resolved.selection.source).toBe("agent-explicit");
    expect(toolSearch.defaults).toMatchObject({ searchDefaultLimit: 3, maxSearchLimit: 20 });
    expect(toolSearch.origins.searchDefaultLimit).toMatchObject({
      profileId: "openclaw/leaf",
      kind: "profile",
      inherited: false,
    });
    expect(toolSearch.origins.maxSearchLimit).toMatchObject({
      profileId: baseProfileId,
      kind: "base",
      inherited: true,
      packIdentity: "fixture-base",
    });
    expect(
      resolve(selectedContext, { agent: "auto", defaults: "openclaw/other" }).resolved,
    ).toMatchObject({ profileId: "openclaw/leaf", selection: { source: "model" } });
    expect(resolve({ ...selectedContext, wireModelId: "scoped/model-01" }).resolved.profileId).toBe(
      baseProfileId,
    );
  });

  it("rejects an invalid OpenClaw owner section at preparation", () => {
    expect(() =>
      prepareFixture([fixtureProfile("typo", toolSearchOwner({ maxSearch: 2 }))]),
    ).toThrow("Invalid openclaw.ai settings in model profile openclaw/typo.");
  });

  it("reports an unmet selected owner requirement without selecting the base", () => {
    const leaf = fixtureProfile(
      "unavailable",
      { "external.example": { schemaVersion: 1 } },
      { requiredOwners: [{ namespace: "external.example", schemaVersion: 1 }] },
    );
    const resolve = prepareFixture(
      [leaf],
      [{ profileId: "openclaw/unavailable", selector: { canonicalModelId: "model" } }],
    );
    expect(() => resolve(selectedContext)).toThrow(
      "Model profile openclaw/unavailable requires unsupported owner external.example schema version 1.",
    );
  });

  it("checks portable task requirements against the selected route's adapter", () => {
    const leaf = fixtureProfile("needs-capability", {
      common: { behavior: { chat: { requirements: { capabilities: ["tool-calls"] } } } },
    });
    const resolve = prepareFixture(
      [leaf],
      [{ profileId: "openclaw/needs-capability", selector: { canonicalModelId: "model" } }],
    );
    expect(() => resolve(selectedContext)).toThrow(
      "The selected route does not satisfy model profile openclaw/needs-capability requirements.",
    );
    const supportedCapabilities = new Set(["tool-calls"]);
    expect(
      resolve(selectedContext, {
        supportsRequirements: ({ capabilities }) =>
          capabilities?.every((capability) => supportedCapabilities.has(capability)) === true,
      }).resolved.profileId,
    ).toBe("openclaw/needs-capability");
  });
});
