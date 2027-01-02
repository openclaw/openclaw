import { describe, expect, it } from "vitest";
import { pickSandboxToolPolicy, type SandboxToolPolicyConfig } from "./sandbox-tool-policy.js";
import { isToolAllowed, resolveSandboxToolPolicyForAgent } from "./sandbox/tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import { buildDeclaredToolAllowlistContext } from "./tool-policy-declared-context.js";
import {
  isRuntimeToolAllowed,
  createRuntimeToolMatcher,
  createToolPolicyMatcher,
  isToolAllowedByPolicyName,
} from "./tool-policy-match.js";
import { intersectToolPolicies, readToolAllowlistIntersection } from "./tool-policy-shared.js";
import {
  attachToolAllowlistIntersection,
  attachToolExecutionAllowlist,
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  collectExplicitAllowlist,
  couldNormalizeToolNamePrefixToAllowedTool,
  DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
  hasRestrictiveAllowPolicy,
  mergeAlsoAllowPolicy,
  resolveToolProfilePolicy,
} from "./tool-policy.js";

describe("tool-policy", () => {
  it("preserves exact operation snapshots through configured policy expansion", () => {
    const names = ["write", "apply_patch", "read", "skills_read", "exec", "show_widget", "other"];
    const exact = attachToolExecutionAllowlist([
      "write",
      "read",
      "group:runtime",
      "canvas",
      "other*",
    ]);
    const policy = expandPolicyWithPluginGroups(
      mergeAlsoAllowPolicy(
        { allow: attachToolAllowlistIntersection([...exact], [["*"], exact]), deny: ["read"] },
        ["apply_patch", "skills_read"],
      ),
      buildPluginToolGroups({ tools: names.map((name) => ({ name })), toolMeta: () => undefined }),
    );
    expect(names.filter(createToolPolicyMatcher(policy))).toEqual(["write"]);
    expect(names.filter(createRuntimeToolMatcher(exact))).toEqual(["write", "read"]);
    const empty = { allow: attachToolExecutionAllowlist([]) };
    expect(hasRestrictiveAllowPolicy(empty)).toBe(true);
    expect(names.filter(createToolPolicyMatcher(mergeAlsoAllowPolicy(empty, ["write"])))).toEqual(
      [],
    );
  });
  it.each(
    [
      { allow: undefined, permitted: ["read", "exec", "tool_search", "dispatch_action"] },
      { allow: [], permitted: ["read", "exec", "tool_search", "dispatch_action"] },
      { allow: ["read"], permitted: ["read"] },
      { allow: ["read", "exec"], permitted: ["read", "exec"] },
    ].flatMap(({ allow, permitted }) =>
      [[], ["tool_search"], ["dispatch_action"], ["tool_search", "dispatch_action"]].flatMap(
        (extras) =>
          [
            { deny: undefined, forbidden: [] },
            { deny: ["exec"], forbidden: ["exec"] },
            { deny: ["tool_search"], forbidden: ["tool_search"] },
            { deny: ["*"], forbidden: ["read", "exec", "tool_search", "dispatch_action"] },
          ].map(({ deny, forbidden }) => ({ allow, permitted, extras, deny, forbidden })),
      ),
    ),
  )(
    "preserves configured grants with allow=$allow, extras=$extras, deny=$deny",
    ({ allow, permitted, extras, deny, forbidden }) => {
      const names = ["read", "exec", "tool_search", "dispatch_action"];
      const denied = new Set<string>(forbidden);
      const expected = names.filter(
        (name) => (permitted.includes(name) || extras.includes(name)) && !denied.has(name),
      );
      const merged = mergeAlsoAllowPolicy({ allow, deny }, extras);
      expect(names.filter((name) => isToolAllowedByPolicyName(name, merged))).toEqual(expected);
    },
  );

  it.each([
    { name: "a group and one tool", limits: [["group:fs"], ["read"]], permitted: ["read"] },
    { name: "overlapping patterns", limits: [["r*", "w*"], ["*d"]], permitted: ["read"] },
    { name: "a wildcard and a group", limits: [["*"], ["group:fs"]], permitted: ["read", "write"] },
    { name: "nothing in common", limits: [["read"], ["write"]], permitted: [] },
    { name: "one limit", limits: [["read"]], permitted: ["read"] },
  ])("adds names to every linked list: $name", ({ limits, permitted }) => {
    const merged = mergeAlsoAllowPolicy(
      { allow: attachToolAllowlistIntersection(limits.flat(), limits) },
      ["tool_search"],
    );
    expect(
      ["read", "write", "exec", "tool_search"].filter((name) =>
        isToolAllowedByPolicyName(name, merged),
      ),
    ).toEqual([...permitted, "tool_search"]);
  });

  it("keeps an empty linked list closed when names are added", () => {
    const merged = mergeAlsoAllowPolicy(
      { allow: attachToolAllowlistIntersection(["read"], [["read"], []]) },
      ["tool_search"],
    );
    expect(["read", "tool_search"].some((name) => isToolAllowedByPolicyName(name, merged))).toBe(
      false,
    );
  });

  it("keeps shipped dispatcher policies effective in runtime and sandbox matching", () => {
    expect(isToolAllowedByPolicyName("dispatch_action", { deny: ["tool_call"] })).toBe(false);
    expect(isToolAllowedByPolicyName("dispatch_action", { allow: ["tool_call"] })).toBe(true);
    expect(isRuntimeToolAllowed("dispatch_action", ["tool_call"])).toBe(true);
    expect(isRuntimeToolAllowed("exec", ["tool_call"])).toBe(false);
    expect(isToolAllowedByPolicyName("dispatch_action", { deny: ["tool_*"] })).toBe(false);
    expect(isToolAllowedByPolicyName("dispatch_action", { allow: ["tool_*"] })).toBe(true);
  });
  it.each([
    { deny: "*", expected: [] },
    { deny: "a*__*", expected: ["beta"] },
  ])("preserves discoverable MCP namespaces for deny=$deny", ({ deny, expected }) => {
    const declared = buildDeclaredToolAllowlistContext({
      config: {
        plugins: { enabled: false },
        mcp: { servers: { alpha: { command: "alpha" }, beta: { command: "beta" } } },
      },
      toolDenylist: [deny],
    });
    expect([...(declared?.mcpServerNames ?? [])]).toEqual(expected);
  });

  it("ignores unknown profiles", () => {
    expect(resolveToolProfilePolicy("nope")).toBeUndefined();
  });

  it("matches literal constructor prefixes only when allowed", () => {
    const name = "constructor";
    expect(couldNormalizeToolNamePrefixToAllowedTool(name.slice(0, 3), new Set([name]))).toBe(true);
    expect(couldNormalizeToolNamePrefixToAllowedTool("other", new Set([name]))).toBe(false);
    expect(couldNormalizeToolNamePrefixToAllowedTool(name, new Set(["other"]))).toBe(false);
  });

  it.each(["ba", "cron"])("retains declared alias prefix %s", (prefix) => {
    const allowed = new Set(["exec", "apply_patch", "automations"]);
    expect(couldNormalizeToolNamePrefixToAllowedTool(prefix, allowed)).toBe(true);
  });

  it.each<[string[] | undefined, string[]]>([
    [undefined, ["lobster", DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY]],
    [[], ["*", "lobster"]],
  ])("preserves additive allowlist provenance with allow=%j", (allow, expected) => {
    const policy = pickSandboxToolPolicy({ allow, alsoAllow: ["lobster"] });
    expect(collectExplicitAllowlist([policy])).toEqual(expected);
    expect(hasRestrictiveAllowPolicy(policy)).toBe(false);
  });

  it.each([
    [{ alsoAllow: ["lobster"] }, { deny: ["exec"] }],
    [{ deny: ["exec"] }, { alsoAllow: ["lobster"] }],
  ])("keeps additional tools when %j and %j are combined", (first, second) => {
    const policy = pickSandboxToolPolicy(intersectToolPolicies(first, second));
    expect(policy).toEqual({ allow: ["*", "lobster"], deny: ["exec"] });
    expect(collectExplicitAllowlist([policy])).toEqual([
      "lobster",
      DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
    ]);
  });

  it.each<[SandboxToolPolicyConfig, SandboxToolPolicy]>([
    [{ alsoAllow: ["lobster"] }, { allow: ["*", "lobster"] }],
    [{ allow: ["read"], alsoAllow: ["lobster"] }, { allow: ["read", "lobster"] }],
  ])("applies a single policy's additional tools: %j", (single, expected) => {
    for (const policy of [
      intersectToolPolicies(single, undefined),
      intersectToolPolicies(undefined, single),
    ]) {
      expect(policy).toEqual(expected);
      expect(readToolAllowlistIntersection(policy?.allow ?? [])).toBeUndefined();
    }
  });

  it("keeps a single policy without additional tools as it is", () => {
    const policy = { allow: ["read"] };
    expect(intersectToolPolicies(policy, undefined)).toBe(policy);
    expect(intersectToolPolicies(undefined, policy)).toBe(policy);
  });

  it("still treats explicit bounded allowlists as restrictive", () => {
    expect(hasRestrictiveAllowPolicy(pickSandboxToolPolicy({ allow: ["read"] }))).toBe(true);
  });
  it("applies allow and deny to literal constructor", () => {
    const name = "constructor";
    const allow = { allow: [` ${name.toUpperCase()} `] };
    const deny = { allow: ["*"], deny: [` ${name.toUpperCase()} `] };
    for (const matches of [
      (policy: SandboxToolPolicy, tool: string) => isToolAllowed(policy, tool),
      (policy: SandboxToolPolicy, tool: string) => isToolAllowedByPolicyName(tool, policy),
    ]) {
      expect(matches(allow, name)).toBe(true);
      expect(matches(allow, "other")).toBe(false);
      expect(matches(deny, name)).toBe(false);
      expect(matches(deny, "other")).toBe(true);
    }
  });
  const resolve = (allow: string[], deny: string[]) =>
    resolveSandboxToolPolicyForAgent({ tools: { sandbox: { tools: { allow, deny } } } }, undefined);
  it.each([
    { allow: [], deny: ["browser"], expected: [] },
    { allow: ["read"], deny: ["browser"], expected: ["read", "view_image"] },
    { allow: ["read"], deny: ["view_image"], expected: ["read"] },
  ])("resolves sandbox allow=$allow deny=$deny", ({ allow, deny, expected }) => {
    const resolved = resolve(allow, deny);
    expect(resolved).toMatchObject({
      allow: expected,
      deny,
      sources: { allow: { source: "global", key: "tools.sandbox.tools.allow" } },
    });
    if (allow.length === 0) {
      expect(resolved.allow).toStrictEqual([]);
      expect(isToolAllowed(resolved, "read")).toBe(true);
      expect(isToolAllowed(resolved, "browser")).toBe(false);
    }
  });
  it("denies the renamed tool through persisted legacy deny lists", () => {
    expect(isToolAllowedByPolicyName("automations", { deny: ["cron"] })).toBe(false);
  });
  it("does not deny apply_patch when write is denied", () => {
    expect(isToolAllowedByPolicyName("apply_patch", { deny: ["write"] })).toBe(true);
  });
  it("does not implicitly allow apply_patch via a denied write entry", () => {
    expect(
      isToolAllowedByPolicyName("apply_patch", { allow: ["read", "write"], deny: ["write"] }),
    ).toBe(false);
    expect(
      isToolAllowedByPolicyName("apply_patch", { allow: ["read", "write"], deny: ["write*"] }),
    ).toBe(false);
    expect(
      isToolAllowedByPolicyName("apply_patch", {
        allow: ["read", "apply_patch", "write"],
        deny: ["write"],
      }),
    ).toBe(true);
    expect(isToolAllowedByPolicyName("apply_patch", { allow: ["read", "write"] })).toBe(true);
  });

  it("keeps runtime write compatibility out of construction planning", () => {
    expect(isRuntimeToolAllowed("apply_patch", ["write"])).toBe(true);
    expect(createRuntimeToolMatcher(["write"], false)("apply_patch")).toBe(false);
    expect(isRuntimeToolAllowed("apply_patch", ["apply-patch"])).toBe(true);
    expect(isRuntimeToolAllowed("apply_patch", ["apply_*"])).toBe(true);
    expect(isRuntimeToolAllowed("apply_patch", ["group:fs"])).toBe(true);
  });
});
