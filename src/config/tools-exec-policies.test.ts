import { describe, expect, it } from "vitest";
import { validateConfigObject } from "./validation.js";

describe("tools.exec.policies config schema", () => {
  it("accepts valid observe, restrict, and single authorize policies", () => {
    const result = validateConfigObject({
      tools: {
        exec: {
          mode: "auto",
          policies: [
            {
              plugin: "deploy-policy",
              policy: "prod-freeze",
              role: "restrict",
              requireExactBinding: false,
              timeoutMs: 15_000,
            },
            {
              plugin: "acme-approvals",
              policy: "prod-signoff",
              role: "authorize",
              timeoutMs: 60_000,
            },
            {
              plugin: "audit-logger",
              policy: "exec-audit",
              role: "observe",
            },
          ],
        },
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.tools?.exec?.policies).toHaveLength(3);
    }
  });

  it("rejects more than one authorize policy in tools.exec.policies", () => {
    const result = validateConfigObject({
      tools: {
        exec: {
          policies: [
            { plugin: "verifier-a", policy: "sign-a", role: "authorize" },
            { plugin: "verifier-b", policy: "sign-b", role: "authorize" },
          ],
        },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => /authorize/i.test(issue.message))).toBe(true);
    }
  });

  it("rejects duplicate plugin/policy entries and out-of-range timeoutMs", () => {
    const dup = validateConfigObject({
      tools: {
        exec: {
          policies: [
            { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
            { plugin: "deploy-policy", policy: "prod-freeze", role: "observe" },
          ],
        },
      },
    });
    expect(dup.ok).toBe(false);

    const tooSlow = validateConfigObject({
      tools: {
        exec: {
          policies: [
            {
              plugin: "deploy-policy",
              policy: "prod-freeze",
              role: "restrict",
              timeoutMs: 120_001,
            },
          ],
        },
      },
    });
    expect(tooSlow.ok).toBe(false);
  });
});
