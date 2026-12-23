import { describe, expect, it } from "vitest";
import { buildBlockedToolResult } from "./agent-tools.before-tool-call.wrapper.js";
import { runBridgeRequest } from "./code-mode-bridge.js";

const bindings = [{ source: "openclaw", name: "skills_read", id: "skill-read-binding" }];

async function runSkillsRead(result: unknown) {
  let settled: { ok: boolean; value: unknown } | undefined;
  await runBridgeRequest({
    runtime: {
      callExactId: async () => ({ result }),
      observeNetworkContent: () => {},
    } as never,
    catalogProjection: { bindings, byCallableName: new Map() } as never,
    namespaceRuntime: {} as never,
    parentToolCallId: "call-1",
    codeModeRunId: "run-1",
    reply: {
      settle: (ok: boolean, value: unknown) => {
        settled = { ok, value };
      },
    } as never,
    results: {} as never,
    remainingMs: 60_000,
    ctx: { sessionId: "s1", sessionKey: "k1", runId: "r1" } as never,
    request: { id: "req-1", method: "skillsRead", args: ["efr-demo", "notes.md"] } as never,
  });
  return settled;
}

describe("code mode skillsRead blocked envelope", () => {
  it("preserves the plugin blockReason in the guest error", async () => {
    const reason = "OC1134_BLOCK_REASON skills.read takes only the skill name in this sandbox.";
    const settled = await runSkillsRead(
      buildBlockedToolResult({ reason, deniedReason: "plugin-before-tool-call" }),
    );
    expect(settled?.ok).toBe(false);
    expect((settled?.value as { message?: string })?.message).toContain(reason);
  });

  it("keeps the generic error for non-blocked malformed results", async () => {
    const settled = await runSkillsRead({
      content: [{ type: "text", text: "garbled" }],
      details: { status: "unexpected", reason: "SHOULD_NOT_LEAK" },
    });
    expect(settled?.ok).toBe(false);
    expect((settled?.value as { message?: string })?.message).toBe(
      "Installed skill instructions are unavailable.",
    );
    expect(JSON.stringify(settled)).not.toContain("SHOULD_NOT_LEAK");
  });
});
