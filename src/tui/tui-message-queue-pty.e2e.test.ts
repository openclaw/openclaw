import { expect, it, type TestContext } from "vitest";
import {
  objectFieldEquals,
  readFixtureLog,
  startTuiFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-fixture-test-support.js";

const SEND_NOW = "\u0018\u0013";
const UP = "\u001b[A";
const DOWN = "\u001b[B";

async function queueFixture(context: TestContext, queueMode?: string) {
  const fixture = await startTuiFixture({
    env: {
      TERM_PROGRAM: "vscode",
      OPENCLAW_TUI_PTY_COLS: "100",
      OPENCLAW_TUI_PTY_ROWS: "30",
      ...(queueMode ? { OPENCLAW_TUI_PTY_QUEUE_MODE: queueMode } : {}),
    },
  });
  context.onTestFinished(fixture.cleanup);
  await fixture.run.waitForOutput("local ready", 20_000);
  const frame = (predicate: Parameters<typeof waitForSynchronizedFrameRows>[1]) =>
    waitForSynchronizedFrameRows(fixture.run, predicate, 20_000);
  const entries = async (method: string) =>
    (await readFixtureLog(fixture.logPath)).filter((entry) => entry.method === method);
  return {
    ...fixture,
    frame,
    row: (text: string) => frame((rows) => rows.some((row) => row.includes(text))),
    gone: (text: string) => frame((rows) => !rows.some((row) => row.includes(text))),
    write: (input: string) => fixture.run.write(input, { delay: false }),
    sent: async (message: string) =>
      await fixture.waitForLogEntry(
        (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", message),
        context.signal,
      ),
    entries,
    messages: async () =>
      (await entries("sendChat")).map((entry) => (entry.payload as { message?: string }).message),
  };
}

it("leaves input during a run to the backend unless the session mode is followup", async (context) => {
  const fixture = await queueFixture(context, "collect");
  await fixture.write("held prompt\r");
  await fixture.sent("held prompt");
  await fixture.row("PTY_STREAMING: held prompt");
  await fixture.write("collected\r");
  await fixture.sent("collected");
  const [, collected] = await fixture.entries("sendChat");
  expect(collected).not.toMatchObject({ payload: { queueMode: expect.anything() } });
}, 60_000);

it("holds followups in order, edits them with Up, and sends one per turn", async (context) => {
  const fixture = await queueFixture(context, "followup");
  await fixture.write("held prompt\r");
  await fixture.sent("held prompt");
  await fixture.row("PTY_STREAMING: held prompt");
  await fixture.write("first\r");
  await fixture.row("Queued (1)");
  await fixture.write("second\r");
  await fixture.row("Queued (2)");
  await fixture.write(UP);
  await fixture.gone("Queued (");
  await fixture.write(" edited\r");
  await fixture.row("Queued (1)");
  await fixture.write("/fixture-skill\r");
  await fixture.row("Queued (2)");
  await fixture.write("last\r");
  await fixture.row("Queued (3)");
  expect(await fixture.messages()).toEqual(["held prompt"]);

  await fixture.write(SEND_NOW);
  await fixture.row("PTY_RESPONSE: last");
  expect(await fixture.messages()).toEqual([
    "held prompt",
    "first\nsecond edited",
    "/fixture-skill",
    "last",
  ]);
  expect(await fixture.entries("abortChat")).toHaveLength(1);
}, 60_000);

it("queues by the Busy Enter setting and overrides the session mode", async (context) => {
  const fixture = await queueFixture(context, "steer");
  await fixture.write("/settings\r");
  await fixture.row("Busy Enter");
  await fixture.write(`${DOWN}${DOWN}${DOWN}\r\r`);
  await fixture.frame((rows) =>
    rows.some((row) => row.includes("Busy Enter") && row.includes("queue")),
  );
  await fixture.write("\u001b");
  await fixture.gone("Busy Enter");
  await fixture.write("held prompt\r");
  await fixture.sent("held prompt");
  await fixture.row("PTY_STREAMING: held prompt");
  await fixture.write("waits\r");
  await fixture.row("Queued (1)");
  await fixture.write(`draft${SEND_NOW}`);
  await fixture.row("PTY_RESPONSE: draft");
  expect(await fixture.messages()).toEqual(["held prompt", "waits", "draft"]);
  expect((await fixture.entries("sendChat"))[1]).toMatchObject({
    payload: { queueMode: "followup" },
  });
}, 60_000);

it("drops the queue on /stop", async (context) => {
  const fixture = await queueFixture(context, "followup");
  await fixture.write("held prompt\r");
  await fixture.sent("held prompt");
  await fixture.row("PTY_STREAMING: held prompt");
  await fixture.write("dropped\r");
  await fixture.row("Queued (1)");
  await fixture.write("/stop\r");
  await fixture.gone("Queued (");
  await fixture.write("after stop\r");
  await fixture.sent("after stop");
  expect(await fixture.messages()).not.toContain("dropped");
}, 60_000);

it("prints unsent items on exit", async (context) => {
  const fixture = await queueFixture(context, "followup");
  await fixture.write("held prompt\r");
  await fixture.sent("held prompt");
  await fixture.row("PTY_STREAMING: held prompt");
  await fixture.write("keep this text\r");
  await fixture.row("Queued (1)");
  await fixture.write("\u0004");
  await fixture.run.waitForOutput("Queued but not sent (1):", 20_000);
  expect(fixture.run.output().split("Queued but not sent (1):").at(-1)).toContain("keep this text");
}, 60_000);
