import { expect, it } from "vitest";
import {
  objectFieldEquals,
  startTuiFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-fixture-test-support.js";

function countBells(output: string) {
  // oxlint-disable-next-line eslint/no-control-regex -- Escape sequences are the thing being matched.
  const OSC_OR_APC = new RegExp("\\u001b[\\]_][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)", "gu");
  return output.replace(OSC_OR_APC, "").split("\x07").length - 1;
}

it(
  "rings once and keeps chat output plain when a screen reader run finishes",
  {
    timeout: 40_000,
  },
  async ({ signal }) => {
    const message = "screen reader probe";
    const fixture = await startTuiFixture({ screenReader: true });
    try {
      await fixture.run.waitForOutput("local ready", 20_000);
      expect(fixture.run.output()).toContain("Screen reader mode on");
      expect(countBells(fixture.run.output())).toBe(0);
      await fixture.run.write(`${message}\r`, { delay: false });
      await fixture.waitForLogEntry(
        (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", message),
        signal,
      );
      await fixture.run.waitForOutput("PTY_RESPONSE:", 20_000);
      const rows = await waitForSynchronizedFrameRows(
        fixture.run,
        (frame) => frame.some((row) => row.includes("Done in")),
        20_000,
      );
      const text = rows.join("\n");
      const prompt = `You: ${message}`;
      expect(text).toContain(prompt);
      expect(fixture.run.visibleOutput().split(prompt).length - 1).toBe(1);
      expect(text).toContain("Assistant: ");
      expect(rows.some((row) => row.startsWith("$"))).toBe(true);
      expect(countBells(fixture.run.output())).toBe(1);
      await fixture.run.write("/exit\r", { delay: false });
      expect((await fixture.run.waitForExit()).exitCode).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  },
);

it(
  "opens unread answers in order after a history refresh and sends the original draft",
  { timeout: 40_000 },
  async ({ signal }) => {
    const fixture = await startTuiFixture({ screenReader: true });
    const write = (keys: string) => fixture.run.write(keys, { delay: false });
    try {
      await fixture.run.waitForOutput("local ready", 20_000);
      await write("/btw picker focus proof\r");
      await waitForSynchronizedFrameRows(
        fixture.run,
        (rows) => rows.some((row) => row.includes("Side answer ready")),
        20_000,
      );
      await write("/btw refresh proof\r");
      await waitForSynchronizedFrameRows(
        fixture.run,
        (rows) =>
          rows.some((row) => row.includes("PTY_REFRESHED_HISTORY")) &&
          rows.some((row) => row.includes("2 unread side answers · Ctrl+X then Ctrl+O")),
        20_000,
      );
      await write("d");
      await waitForSynchronizedFrameRows(
        fixture.run,
        (rows) => rows.some((row) => row.trimEnd() === "$ d"),
        20_000,
      );
      for (const answer of ["PTY_SIDE_OK", "PTY_SECOND_SIDE_OK"]) {
        await write("\x18");
        await write("\x0f");
        await fixture.run.waitForOutput(`Your btw answer: ${answer}`, 20_000);
        await write("\r");
        await waitForSynchronizedFrameRows(
          fixture.run,
          (rows) =>
            rows.some((row) => row.trimEnd() === "$ d") &&
            (answer === "PTY_SIDE_OK"
              ? rows.some((row) => row.includes("1 unread side answer · Ctrl+X then Ctrl+O"))
              : !rows.some((row) => row.includes("unread side answer"))),
          20_000,
        );
      }
      await write("raft survives\r");
      await fixture.waitForLogEntry(
        (entry) =>
          entry.method === "sendChat" && objectFieldEquals(entry, "message", "draft survives"),
        signal,
      );
      await write("/exit\r");
      expect((await fixture.run.waitForExit()).exitCode).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  },
);

it(
  "clips long model IDs before descriptions in a 28-column picker",
  { timeout: 40_000 },
  async ({ signal }) => {
    const fixture = await startTuiFixture({
      screenReader: true,
      env: {
        OPENCLAW_TUI_PTY_COLS: "28",
        OPENCLAW_TUI_PTY_PICKER_MODEL_VALUE: "fixture-provider/x",
        OPENCLAW_TUI_PTY_PICKER_MODEL_NAME: "A long description",
      },
    });
    try {
      await fixture.run.waitForOutput("local ready", 20_000);
      await fixture.run.write("/models\r", { delay: false });
      const rows = await waitForSynchronizedFrameRows(
        fixture.run,
        (frame) => frame.some((row) => row.includes("fixture-provider/x, A long")),
        20_000,
      );
      expect(rows.map((row) => row.trim())).toContain("1. fixture-pro…xture-model");
      await fixture.run.write("\x1b[B\r", { delay: false });
      await fixture.waitForLogEntry(
        (entry) =>
          entry.method === "patchSession" &&
          objectFieldEquals(entry, "model", "fixture-provider/x"),
        signal,
      );
    } finally {
      await fixture.cleanup();
    }
  },
);

it(
  "draws picker rows over whole chat rows so earlier messages are not read with the options",
  {
    timeout: 90_000,
  },
  async () => {
    const fixture = await startTuiFixture({
      screenReader: true,
      env: {
        OPENCLAW_TUI_PTY_PICKER_FIXTURE: "1",
        OPENCLAW_TUI_PTY_COLS: "100",
        OPENCLAW_TUI_PTY_ROWS: "30",
      },
    });
    try {
      await fixture.run.waitForOutput("local ready", 20_000);
      for (let i = 1; i <= 4; i += 1) {
        await fixture.run.write(`kitties number ${i}.\r`, { delay: false });
        await waitForSynchronizedFrameRows(
          fixture.run,
          (frame) => frame.filter((row) => row.includes("Done in")).length === i,
          20_000,
        );
      }
      await fixture.run.write("/models\r", { delay: false });
      const rows = await waitForSynchronizedFrameRows(
        fixture.run,
        (frame) => frame.some((row) => row.includes("Fixture 2")),
        20_000,
      );
      const optionRows = rows.filter((row) => row.includes("fixture-provider/"));
      expect(optionRows.length).toBeGreaterThan(1);
      expect(optionRows.filter((row) => /You:|Assistant:|System:|kitties/.test(row))).toEqual([]);
      await fixture.run.write("\x1b", { delay: false });
      await fixture.run.write("/exit\r", { delay: false });
    } finally {
      await fixture.cleanup();
    }
  },
);
