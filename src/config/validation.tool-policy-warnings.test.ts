import { expect, it } from "vitest";
import { configValidationWarningsToHealthFindings } from "../flows/doctor-config-validation-findings.js";
import type { OpenClawConfig } from "./types.js";
import { validateConfigObjectRawWithPlugins } from "./validation.js";

function warnings(tools: OpenClawConfig["tools"]) {
  const result = validateConfigObjectRawWithPlugins({ tools }, { pluginValidation: "core-only" });
  expect(result.ok).toBe(true);
  return result.warnings;
}

it.each(["write", "write*"])("explains a denied implicit patch grant: %s", (denied) => {
  expect(warnings({ allow: ["read", "write"], deny: [denied] })).toEqual([
    {
      path: "tools",
      errorCode: "tool-policy-denied-write-patch",
      message: expect.stringContaining("does not grant apply_patch through write"),
    },
  ]);
});

it.each(["apply_patch", "apply_*", "group:fs", "*"])(
  "keeps an independent patch grant quiet: %s",
  (grant) => {
    expect(warnings({ allow: ["write", grant], deny: ["write"] })).toEqual([]);
  },
);

it("keeps deny-only and permitted-write policies quiet", () => {
  expect(warnings({ deny: ["write"] })).toEqual([]);
  expect(warnings({ allow: ["read", "write"] })).toEqual([]);
});

it("includes the warning in read-only Doctor findings", () => {
  const issues = warnings({ allow: ["read", "write"], deny: ["write"] });
  expect(configValidationWarningsToHealthFindings(issues)).toEqual([
    {
      checkId: "core/doctor/final-config-validation",
      severity: "warning",
      errorCode: "tool-policy-denied-write-patch",
      path: "tools",
      message: issues[0]?.message,
    },
  ]);
});

it("leaves the separate HTTP tool override policy alone", () => {
  const result = validateConfigObjectRawWithPlugins(
    { gateway: { tools: { allow: ["write"], deny: ["write"] } } },
    { pluginValidation: "core-only" },
  );
  expect(result.ok).toBe(true);
  expect(result.warnings).toEqual([]);
});

it("identifies the configured policy scope", () => {
  const issues = warnings({
    byProvider: { "openai/gpt-5.4": { allow: ["write"], deny: ["write"] } },
  });
  expect(issues.map(({ path, pathSegments }) => ({ path, pathSegments }))).toEqual([
    {
      path: "tools.byProvider.openai/gpt-5.4",
      pathSegments: ["tools", "byProvider", "openai/gpt-5.4"],
    },
  ]);
});
