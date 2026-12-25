import { expect, it } from "vitest";
import { sleep } from "../utils/sleep.js";
import {
  objectFieldEquals,
  readFixtureLog,
  startTuiFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-fixture-test-support.js";

const RECONNECT_CASES = [
  { outcome: "interrupted", marker: "run aborted", activity: "idle" },
  { outcome: "failed", marker: "run error: fixture provider failed", activity: "error" },
  { outcome: "completed", marker: "PTY_RECONNECT_COMPLETED", activity: "idle" },
  { outcome: "active", marker: "PTY_RECONNECT_PARTIAL", activity: "working" },
] as const;

export function registerTuiReconnectTests(timeouts: {
  startupTimeoutMs: number;
  testTimeoutMs: number;
  startupTestTimeoutMs: number;
}): void {
  it(
    "reconciles active, replacement, and terminal runs after reconnect history",
    ({ signal }) => exerciseTuiReconnectOutcomes(35_000, signal),
    45_000,
  );
  it.each(
    ["reconnect", "gap"].flatMap((recovery) => [
      { recovery, membership: "replacement", activity: "idle" },
      { recovery, membership: "concurrent", activity: "running" },
      { recovery, membership: "unknown", activity: "running" },
    ]),
  )(
    "reconciles $membership run membership before a replacement finishes after $recovery",
    async ({ recovery, membership, activity }) => {
      const fixture = await startTuiFixture({
        env: {
          OPENCLAW_TUI_PTY_DISCONNECT_REASON: "fixture transport loss",
          OPENCLAW_TUI_PTY_RECONNECT_OUTCOME: recovery === "gap" ? "gap" : "replacement",
          OPENCLAW_TUI_PTY_RECONNECT_MEMBERSHIP: membership,
        },
      });
      try {
        await fixture.run.waitForOutput("local ready", timeouts.startupTimeoutMs);
        await fixture.run.write("reconnect terminal proof\r", { delay: false });
        await fixture.run.waitForOutput("PTY_RECONNECT_PARTIAL", timeouts.testTimeoutMs);
        await fixture.run.write("/gateway-status\r", { delay: false });
        await fixture.run.waitForOutput("PTY_RECONNECT_REPLACEMENT", timeouts.testTimeoutMs);
        await fixture.run.write("/gateway-status\r", { delay: false });
        await waitForSynchronizedFrameRows(
          fixture.run,
          (rows) =>
            rows.some((row) => row.includes("PTY_REPLACEMENT_FINAL")) &&
            rows.some((row) => row.includes(`| ${activity}`) || row.includes(`${activity} •`)),
          timeouts.testTimeoutMs,
        );
      } finally {
        await fixture.cleanup();
      }
    },
    timeouts.startupTestTimeoutMs,
  );
}

async function exerciseTuiReconnectOutcomes(timeoutMs: number, signal: AbortSignal): Promise<void> {
  await Promise.all([
    ...RECONNECT_CASES.map(async ({ outcome, marker, activity }) => {
      const fixture = await startTuiFixture({
        env: {
          OPENCLAW_TUI_PTY_DISCONNECT_REASON: "fixture transport loss",
          OPENCLAW_TUI_PTY_RECONNECT_OUTCOME: outcome,
        },
      });
      try {
        await fixture.run.waitForOutput("local ready", timeoutMs);
        await fixture.run.write("reconnect terminal proof\r", { delay: false });
        await fixture.run.waitForOutput("PTY_RECONNECT_PARTIAL", timeoutMs);
        await fixture.run.write("/gateway-status\r", { delay: false });
        await fixture.run.waitForOutput("gateway reconnected after transport loss", timeoutMs);
        await waitForSynchronizedFrameRows(
          fixture.run,
          (rows) =>
            rows.some((row) => row.includes(marker)) &&
            rows.some((row) => row.includes(`| ${activity}`) || row.includes(`${activity} •`)),
          timeoutMs,
        );
        if (outcome === "interrupted" || outcome === "failed") {
          await fixture.waitForLogEntry((entry) => entry.method === "lateFinal", signal);
        }
        await sleep(500);
        const frame = await waitForSynchronizedFrameRows(
          fixture.run,
          (rows) => rows.some((row) => row.includes(marker)),
          timeoutMs,
        );
        expect(frame.join("\n")).not.toContain("PTY_LATE_RECONNECT_FINAL");
        expect(frame.join("\n").includes("run aborted")).toBe(outcome === "interrupted");
      } finally {
        await fixture.cleanup();
      }
    }),
    exerciseTuiReplacementReconnectRecovery(timeoutMs),
  ]);
}

async function exerciseTuiReplacementReconnectRecovery(timeoutMs: number): Promise<void> {
  await Promise.all(
    ["replacement", "appeared"].map(async (outcome) => {
      const fixture = await startTuiFixture({
        env: {
          OPENCLAW_TUI_PTY_DISCONNECT_REASON: "fixture transport loss",
          OPENCLAW_TUI_PTY_RECONNECT_OUTCOME: outcome,
        },
      });
      try {
        await fixture.run.waitForOutput("local ready", timeoutMs);
        if (outcome === "replacement") {
          await fixture.run.write("reconnect terminal proof\r", { delay: false });
          await fixture.run.waitForOutput("PTY_RECONNECT_PARTIAL", timeoutMs);
        }
        await fixture.run.write("/gateway-status\r", { delay: false });
        await fixture.run.waitForOutput("gateway reconnected after transport loss", timeoutMs);
        await fixture.run.waitForOutput("PTY_RECONNECT_REPLACEMENT", timeoutMs);
        await fixture.run.waitForOutput("PTY_RECONNECT_RECOVERED", timeoutMs);

        const frame = await waitForSynchronizedFrameRows(
          fixture.run,
          (rows) => rows.some((row) => row.includes("PTY_RECONNECT_RECOVERED")),
          timeoutMs,
        );
        expect(frame.join("\n")).not.toContain("PTY_RECONNECT_REPLACEMENT");
      } finally {
        await fixture.cleanup();
      }
    }),
  );
}

export function registerTuiDisconnectedDraftTests(
  startupTimeoutMs: number,
  startupTestTimeoutMs: number,
): void {
  it.for(["ordinary disconnected draft", "/tmp/window97-note.txt"])(
    "retains disconnected draft %s for Return after reconnect",
    { timeout: startupTestTimeoutMs },
    async (marker, { signal }) => {
      const fixture = await startTuiFixture({
        holdReconnect: true,
        env: { OPENCLAW_TUI_PTY_DISCONNECT_REASON: "fixture transport loss" },
      });
      try {
        await fixture.run.waitForOutput("local ready", startupTimeoutMs);
        await fixture.run.write("/gateway-status\r", { delay: false });
        await fixture.waitForLogEntry((entry) => entry.method === "disconnect", signal);
        await fixture.run.write("/help\r", { delay: false });
        await fixture.run.waitForOutput("Slash commands:", startupTimeoutMs);
        expect(
          (await readFixtureLog(fixture.logPath)).filter((entry) => entry.method === "sendChat")
            .length,
        ).toBe(0);

        await fixture.run.write(`${marker}\r`, { delay: false });
        const rows = await waitForSynchronizedFrameRows(
          fixture.run,
          (frame) =>
            frame.some((row) => row.includes("local runtime not ready — message not sent")),
          startupTimeoutMs,
        );
        expect(
          (await readFixtureLog(fixture.logPath)).filter((entry) => entry.method === "sendChat")
            .length,
        ).toBe(0);
        expect(
          rows.map((row) => row.trim()),
          rows.join("\n"),
        ).toContain(marker);

        await fixture.releaseReconnect();
        await waitForSynchronizedFrameRows(
          fixture.run,
          (frame) => frame.some((row) => row.includes("local ready")),
          startupTimeoutMs,
        );
        await fixture.run.write("\r", { delay: false });
        await fixture.waitForLogEntry(
          (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", marker),
          signal,
        );
        await fixture.run.waitForOutput(`PTY_RESPONSE: ${marker}`, startupTimeoutMs);
        const sends = (await readFixtureLog(fixture.logPath)).filter(
          (entry) => entry.method === "sendChat",
        );
        expect(sends).toHaveLength(1);
        expect(sends[0]?.payload).toMatchObject({ message: marker });
      } finally {
        await fixture.cleanup();
      }
    },
  );
}
