import { expect, it, onTestFinished, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import * as sys from "../../../infra/system-events.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

vi.mock("../../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../auto-reply/dispatch.js")>()),
  dispatchInboundMessageWithRoutedChannelDispatcher: vi.fn(() => new Promise<never>(() => {})),
}));

it("coalesces bursts, reclaims slot, retries on drain, and stops on dispose or deadline", async () => {
  const sk = "agent:main:main";
  const relays: Array<ReturnType<typeof startAcpSpawnParentStreamRelay>> = [];
  onTestFinished(async () => {
    await Promise.all(relays.splice(0).map((r) => r.dispose()));
    sys.resetSystemEventsForTest();
    clearRuntimeConfigSnapshot();
    vi.useRealTimers();
  });
  sys.resetSystemEventsForTest();
  vi.useFakeTimers();
  const start = (runId: string) => {
    const r = startAcpSpawnParentStreamRelay({
      runId,
      requesterAgentId: "main",
      expectedTarget: { sessionId: "p1", generation: "g1" },
      parentSessionKey: sk,
      childSessionKey: `agent:codex:acp:${runId}`,
      eventRouting: {},
      agentId: "codex",
    });
    relays.push(r);
    return r;
  };
  const q = sys.enqueueRequiredSystemEventEntry;
  const fill = (n: number, p: string) => {
    sys.resetSystemEventsForTest();
    for (let i = 0; i < n; i += 1) {
      q(`${p}-${i}`, { sessionKey: sk, contextKey: `${p}:${i}`, wake: true });
    }
  };
  const keys = () => sys.peekSystemEventEntries(sk).map((e) => e.contextKey);
  const pop = () => sys.consumeSelectedSystemEventEntries(sk, [sys.peekSystemEventEntries(sk)[0]!]);
  const ev = (
    runId: string,
    data: Record<string, unknown>,
    stream: "assistant" | "lifecycle" = "lifecycle",
  ) => emitAgentEvent({ runId, stream, data });
  await withOpenClawTestState({ layout: "state-only", prefix: "acp-q-" }, async (st) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: { workspace: st.workspaceDir } } } });
    start("burst");
    Array.from({ length: 25 }, (_, i) => ev("burst", { delta: `s-${i + 1}\n\n` }, "assistant"));
    expect(sys.peekSystemEventEntries(sk).map((e) => e.text)).toEqual(["codex: s-25"]);
    ev("burst", { phase: "end" });
    expect(keys()).toEqual(["acp-spawn:burst:progress", "acp-spawn:burst:done"]);
    fill(19, "ext");
    start("reclaim");
    ev("reclaim", { delta: "last\n\n" }, "assistant");
    ev("reclaim", { phase: "end" });
    const rk = keys();
    expect(rk).toHaveLength(20);
    expect(rk).not.toContain("acp-spawn:reclaim:progress");
    expect(rk.at(-1)).toBe("acp-spawn:reclaim:done");
    fill(20, "busy");
    start("retry");
    ev("retry", { phase: "end" });
    expect(keys()).not.toContain("acp-spawn:retry:done");
    pop();
    vi.advanceTimersByTime(1_000);
    expect(keys().at(-1)).toBe("acp-spawn:retry:done");
    const cancelled = start("cancel");
    ev("cancel", { phase: "error", error: "aborted" });
    await cancelled.dispose();
    start("expired");
    ev("expired", { phase: "end" });
    vi.advanceTimersByTime(330_000);
    pop();
    vi.advanceTimersByTime(60_000);
    expect(keys().some((k) => k?.includes("cancel") || k?.includes("expired"))).toBe(false);
  });
});
