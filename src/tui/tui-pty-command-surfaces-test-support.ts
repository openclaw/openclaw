import { expect } from "vitest";
import {
  type StartTuiPtyFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-assertion-test-support.js";
import { objectFieldEquals, readFixtureLog } from "./tui-pty-harness-fixture-test-support.js";

const slashHelpMarkers =
  "Slash commands:,/help,/think <max|default>,/verbose <on|off|full>,/reasoning <on|off|stream>,/goal,/goal start <objective>,/btw <side question>,/queue,/stop,/exit".split(
    ",",
  );
const countHistoryLoads = async (logPath: string) =>
  (await readFixtureLog(logPath)).filter((entry) => entry.method === "loadHistory").length;
const rowsInclude = (rows: string[], ...texts: string[]) =>
  rows.some((row) => texts.every((text) => row.includes(text)));

export async function exerciseTuiCommandSurface(
  startFixture: StartTuiPtyFixture,
  surface: "slash-commands" | "pickers" | "settings",
  startupTimeoutMs: number,
  signal: AbortSignal,
) {
  const fixture = await startFixture({
    env: {
      OPENCLAW_TUI_PTY_COLS: "100",
      OPENCLAW_TUI_PTY_ROWS: "24",
      ...(surface === "slash-commands" ? { OPENCLAW_TUI_PTY_SAFE_THINKING_LABEL: "max" } : {}),
      ...(surface === "pickers"
        ? {
            OPENCLAW_TUI_PTY_PICKER_FIXTURE: "1",
            OPENCLAW_TUI_PTY_SESSION: "agent:main:main",
            OPENCLAW_TUI_PTY_MAIN_SESSION_KEY: "agent:main:main",
            OPENCLAW_TUI_PTY_DRAFT_AGENT_FIXTURE: "1",
          }
        : {}),
    },
  });
  try {
    const waitForRows = (
      predicate: Parameters<typeof waitForSynchronizedFrameRows>[1],
      timeoutMs = startupTimeoutMs,
    ) => waitForSynchronizedFrameRows(fixture.run, predicate, timeoutMs);
    await fixture.run.waitForOutput("local ready", startupTimeoutMs);
    if (surface === "slash-commands") {
      await fixture.run.write("/help\r", { delay: false });
      for (const text of slashHelpMarkers) {
        await fixture.run.waitForOutput(text, startupTimeoutMs);
      }
      await waitForRows((rows) =>
        ["/settings", "/exit"].every((text) => rows.some((row) => row.trim() === text)),
      );
      await fixture.run.write("/browser-setup install --token fixture-secret\r", { delay: false });
      await fixture.run.waitForOutput("Usage: /browser-setup", startupTimeoutMs);
      const calls = await readFixtureLog(fixture.logPath);
      expect(calls.some((entry) => entry.method === "sendChat")).toBe(false);
      await fixture.run.write("/gateway-status\r", { delay: false });
      await fixture.waitForLogEntry((entry) => entry.method === "getGatewayStatus", signal);
      await waitForRows((rows) => rows.some((row) => row.trim() === "fixture gateway ok"));
      return;
    }
    if (surface === "pickers") {
      await waitForRows((rows) => rows.some((row) => row.trim() === "session agent:main:main"));
      await fixture.run.write("/models\r", { delay: false });
      await fixture.waitForLogEntry((entry) => entry.method === "listModels", signal);
      const pickerRows = await waitForRows((rows) => rows.some((row) => row.includes("Fixture 2")));
      expect(pickerRows.some((row) => row.includes("loading models..."))).toBe(false);
      await fixture.run.write("fixture m", { delay: false });
      await waitForRows(
        (rows) =>
          rowsInclude(rows, "search:", "fixture m") &&
          rows.some((row) => row.includes("fixture-provider/fixture-model-2")),
      );
      await fixture.run.write("\x1b[B\r", { delay: false });
      await fixture.waitForLogEntry(
        (entry) =>
          entry.method === "patchSession" &&
          objectFieldEquals(entry, "model", "fixture-provider/fixture-model-2"),
        signal,
      );
      const draft = "only for the original chat";
      await fixture.run.write(draft, { delay: false });
      await waitForRows((rows) => rowsInclude(rows, draft));
      await fixture.run.write("\x10", { delay: false });
      await fixture.waitForLogEntry(
        (entry) => entry.method === "listSessions" && objectFieldEquals(entry, "purpose", "picker"),
        signal,
      );
      await waitForRows((rows) => rows.some((row) => row.includes("Picker target")));
      await fixture.run.write("\x1b[B\r", { delay: false });
      await fixture.waitForLogEntry(
        (entry) =>
          entry.method === "loadHistory" &&
          objectFieldEquals(entry, "sessionKey", "agent:main:picker-target"),
        signal,
      );
      const targetRows = await waitForRows((rows) =>
        rows.some((row) => row.trim() === "session agent:main:picker-target"),
      );
      expect(targetRows.join("\n")).not.toContain(draft);
      await fixture.run.write("picker selection proof\r", { delay: false });
      const sent = await fixture.waitForLogEntry(
        (entry) =>
          entry.method === "sendChat" &&
          objectFieldEquals(entry, "message", "picker selection proof"),
        signal,
      );
      expect(sent.payload).toMatchObject({ sessionKey: "agent:main:picker-target" });
      await waitForRows((rows) => rowsInclude(rows, "PTY_RESPONSE: picker selection proof"));
      await fixture.run.write("/session main\r", { delay: false });
      await waitForRows(
        (rows) =>
          rows.some((row) => row.trim() === "session agent:main:main") && rowsInclude(rows, draft),
        4_000,
      );
      await fixture.run.write("\x07", { delay: false });
      await waitForRows((rows) => rowsInclude(rows, "other (Other agent)"), 4_000);
      await fixture.run.write("\x1b[B\r", { delay: false });
      const otherRows = await waitForRows(
        (rows) => rows.some((row) => row.trim() === "session agent:other:main"),
        4_000,
      );
      expect(otherRows.join("\n")).not.toContain(draft);
      await fixture.run.write("\x07", { delay: false });
      await waitForRows((rows) => rowsInclude(rows, "main (Picker target)"), 4_000);
      await fixture.run.write("\r", { delay: false });
      await waitForRows(
        (rows) =>
          rows.some((row) => row.trim() === "session agent:main:main") && rowsInclude(rows, draft),
        4_000,
      );
      await fixture.run.write("\r", { delay: false });
      const restored = await fixture.waitForLogEntry(
        (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", draft),
        signal,
      );
      expect(restored.payload).toMatchObject({ sessionKey: "agent:main:main" });
      return;
    }
    const initialHistoryLoads = await countHistoryLoads(fixture.logPath);
    await fixture.run.write("/settings\r", { delay: false });
    await waitForRows(
      (rows) =>
        rowsInclude(rows, "Tool output", "collapsed") && rowsInclude(rows, "Show thinking", "off"),
    );
    await fixture.run.write("\r", { delay: false });
    await waitForRows((rows) => rowsInclude(rows, "Tool output", "expanded"));
    expect(await countHistoryLoads(fixture.logPath)).toBe(initialHistoryLoads);
    const logOffset = (await readFixtureLog(fixture.logPath)).length;
    await fixture.run.write("\x1b[B\r", { delay: false });
    await waitForRows((rows) => rowsInclude(rows, "Show thinking", "on"));
    await fixture.waitForLogEntry(
      (entry, index) => index >= logOffset && entry.method === "loadHistory",
      signal,
    );
    expect(await countHistoryLoads(fixture.logPath)).toBe(initialHistoryLoads + 1);
  } finally {
    await fixture.cleanup();
  }
}
