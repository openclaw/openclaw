import { expect, it, type TestContext } from "vitest";
import {
  objectFieldEquals,
  readFixtureLog,
  startTuiFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-fixture-test-support.js";

async function queueFixture(context: TestContext) {
  const fixture = await startTuiFixture({
    env: {
      TERM_PROGRAM: "vscode",
      OPENCLAW_TUI_PTY_COLS: "100",
      OPENCLAW_TUI_PTY_ROWS: "30",
    },
  });
  context.onTestFinished(fixture.cleanup);
  await fixture.run.waitForOutput("local ready", 20_000);
  const frame = (predicate: Parameters<typeof waitForSynchronizedFrameRows>[1]) =>
    waitForSynchronizedFrameRows(fixture.run, predicate, 20_000);
  return {
    ...fixture,
    frame,
    row: (predicate: (row: string) => boolean) => frame((rows) => rows.some(predicate)),
    write: (input: string) => fixture.run.write(input, { delay: false }),
  };
}

it("queues messages while busy, recalls with Up to edit, sends now with Ctrl+X Ctrl+S, and clears on /stop", async (context) => {
  const fixture = await queueFixture(context);

  await fixture.write("slow prompt\r");
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "slow prompt"),
    context.signal,
  );
  await fixture.write("queued first\r");
  await fixture.row((row) => row.includes("Queued (1)"));
  await fixture.write("queued second\r");
  await fixture.row((row) => row.includes("Queued (2)"));

  await fixture.row((row) => row.includes("PTY_RESPONSE: slow prompt"));
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "queued first"),
    context.signal,
  );
  await fixture.row((row) => row.includes("PTY_RESPONSE: queued first"));
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "queued second"),
    context.signal,
  );
  await fixture.row((row) => row.includes("PTY_RESPONSE: queued second"));

  await fixture.write("slow prompt\r");
  await fixture.waitForLogEntry(
    (entry, index) =>
      index > 0 &&
      entry.method === "sendChat" &&
      objectFieldEquals(entry, "message", "slow prompt"),
    context.signal,
  );
  await fixture.write("draft to edit\r");
  await fixture.row((row) => row.includes("Queued (1)"));
  await fixture.write("\u001b[A");
  await fixture.frame((rows) => !rows.some((row) => row.includes("Queued (")));
  await fixture.write(" updated\r");
  await fixture.row((row) => row.includes("Queued (1)"));
  await fixture.waitForLogEntry(
    (entry) =>
      entry.method === "sendChat" && objectFieldEquals(entry, "message", "draft to edit updated"),
    context.signal,
  );
  await fixture.row((row) => row.includes("PTY_RESPONSE: draft to edit updated"));

  await fixture.write("slow prompt\r");
  const sendNowLogStart = (await readFixtureLog(fixture.logPath)).length;
  await fixture.waitForLogEntry(
    (entry, index) =>
      index >= sendNowLogStart &&
      entry.method === "sendChat" &&
      objectFieldEquals(entry, "message", "slow prompt"),
    context.signal,
  );
  await fixture.write("queued for send now\r");
  await fixture.row((row) => row.includes("Queued (1)"));
  await fixture.write("plus draft\u0018\u0013");
  await fixture.waitForLogEntry(
    (entry, index) => index >= sendNowLogStart && entry.method === "abortChat",
    context.signal,
  );
  await fixture.waitForLogEntry(
    (entry) =>
      entry.method === "sendChat" && objectFieldEquals(entry, "message", "queued for send now"),
    context.signal,
  );
  await fixture.row((row) => row.includes("PTY_RESPONSE: queued for send now"));
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "plus draft"),
    context.signal,
  );
  await fixture.row((row) => row.includes("PTY_RESPONSE: plus draft"));

  await fixture.write("slow prompt\r");
  const stopLogStart = (await readFixtureLog(fixture.logPath)).length;
  await fixture.waitForLogEntry(
    (entry, index) =>
      index >= stopLogStart &&
      entry.method === "sendChat" &&
      objectFieldEquals(entry, "message", "slow prompt"),
    context.signal,
  );
  await fixture.write("should be dropped\r");
  await fixture.row((row) => row.includes("Queued (1)"));
  await fixture.write("/stop\r");
  await fixture.frame((rows) => !rows.some((row) => row.includes("Queued (")));
  await fixture.write("after stop\r");
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "after stop"),
    context.signal,
  );
  const allEntries = await readFixtureLog(fixture.logPath);
  expect(
    allEntries.some(
      (entry) =>
        entry.method === "sendChat" && objectFieldEquals(entry, "message", "should be dropped"),
    ),
  ).toBe(false);
}, 60_000);
