import { it, type TestContext } from "vitest";
import {
  objectFieldEquals,
  startTuiFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-fixture-test-support.js";

async function emojiFixture(context: TestContext) {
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

it("converts closing shortcodes, suggests on prefix, and respects /settings toggle", async (context) => {
  const fixture = await emojiFixture(context);

  for (const ch of "hi :heart:") {
    await fixture.write(ch);
  }
  await fixture.row((row) => row.includes("hi ❤️"));
  await fixture.write("\r");
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "hi ❤️"),
    context.signal,
  );

  for (const ch of "ship :roc") {
    await fixture.write(ch);
  }
  await fixture.row((row) => row.includes(":rocket:"));
  await fixture.write("\x1b[B\t");
  await fixture.row((row) => row.includes("ship 🚀"));
  await fixture.write("\r");
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "ship 🚀"),
    context.signal,
  );

  await fixture.write("/settings\r");
  await fixture.row((row) => row.includes("Emoji shortcodes") && row.includes("on"));
  await fixture.write("\x1b[B\x1b[B\r");
  await fixture.row((row) => row.includes("Emoji shortcodes") && row.includes("off"));
  await fixture.write("\x1b");
  await fixture.frame((rows) => !rows.some((row) => row.includes("Emoji shortcodes")));

  for (const ch of "raw :heart:") {
    await fixture.write(ch);
  }
  await fixture.row((row) => row.includes("raw :heart:"));
  await fixture.write("\r");
  await fixture.waitForLogEntry(
    (entry) => entry.method === "sendChat" && objectFieldEquals(entry, "message", "raw :heart:"),
    context.signal,
  );
}, 45_000);
