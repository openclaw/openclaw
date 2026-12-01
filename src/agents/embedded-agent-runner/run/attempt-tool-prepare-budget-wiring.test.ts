// Source contract for the embedded tool-surface assembly: the run-owned
// completed-effect budget map must reach BOTH consumers of one attempt —
// the Tool Search catalog controls (via the harness bridge) and the Agent
// session. A constructor call that drops it reopens dispatcher evasion
// (#204076 review P1); pin it so a refactor cannot silently remove the pass.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

describe("embedded budget-map assembly contract", () => {
  it("passes params.sideEffectBudgetState into the harness tool-surface runtime core", () => {
    const source = read("./attempt-tool-prepare.ts");
    const callSite = source.match(
      /const toolSurfaceRuntime = createAgentHarnessToolSurfaceRuntimeCore\(\s*\{([\s\S]*?)\},\s*pluginExecutionAuthority,?\s*\)/,
    );
    expect(callSite, "createAgentHarnessToolSurfaceRuntimeCore call site").toBeTruthy();
    expect(callSite![1]).toMatch(/sideEffectBudgetState:\s*params\.sideEffectBudgetState/);
  });

  it("keeps the bridge forwarding sideEffectBudgetState into Tool Search controls", () => {
    const source = read("../../harness/tool-surface-bridge.ts");
    expect(source).toMatch(
      /createControls\(\s*\{[\s\S]*?sideEffectBudgetState:\s*params\.sideEffectBudgetState/,
    );
  });

  it("still hands the same map to the Agent session preparation", () => {
    const source = read("./attempt-session-runtime-prepare.ts");
    expect(source).toMatch(
      /prepareEmbeddedAttemptAgentSession\(\s*\{[\s\S]*?sideEffectBudgetState:\s*toolBase\.sideEffectBudgetState/,
    );
  });
});
