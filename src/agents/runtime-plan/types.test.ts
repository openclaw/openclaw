// Runtime plan type tests keep the leaf type contract free from concrete
// runtime policy modules so the plan can stay a low-dependency boundary.
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { buildAgentRuntimePlan } from "../../plugin-sdk/agent-harness-runtime.js";
import type { PreparedCandidateModelProfile } from "../model-profile-selection.js";

const TYPES_PATH = fileURLToPath(new URL("./types.ts", import.meta.url));

const concreteRuntimePolicyImportPatterns = [
  /from\s+["'][^"']*auto-reply(?:\/|\.js|["'])/,
  /from\s+["'](?:[^"']*\/)?config(?:\/|\.js|["'])/,
  /from\s+["'](?:[^"']*\/)?plugins(?:\/|\.js|["'])/,
  /from\s+["'][^"']*embedded-agent-/,
  /from\s+["'][^"']*transcript-policy(?!\.types\.js)(?:\.[^/"']+)?(?:\/|\.js|["'])/,
  /from\s+["'][^"']*system-prompt(?:\.[^/"']+)?(?:\/|\.js|["'])/,
];

describe("AgentRuntimePlan leaf contracts", () => {
  it("exposes the optional prepared profile through the existing SDK builder", () => {
    type Input = Parameters<typeof buildAgentRuntimePlan>[0];
    expectTypeOf<Input["preparedModelProfile"]>().toEqualTypeOf<
      PreparedCandidateModelProfile | undefined
    >();
  });

  it("keeps runtime plan type contracts independent from concrete runtime policy modules", async () => {
    const source = await fs.readFile(TYPES_PATH, "utf8");

    for (const pattern of concreteRuntimePolicyImportPatterns) {
      expect(source).not.toMatch(pattern);
    }

    const policyTypes = await fs.readFile(
      new URL("../transcript-policy.types.ts", import.meta.url),
      "utf8",
    );
    expect(policyTypes).not.toMatch(/^\s*(?:import|export)\s+(?!type\b)/m);
  });
});
