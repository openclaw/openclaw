import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, type TestContext } from "vitest";
import {
  startTuiFixture,
  waitForSynchronizedFrameRows,
} from "./tui-pty-harness-fixture-test-support.js";
import { waitFor } from "./tui-pty-test-support.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const b64 = (value: string | Buffer) =>
  (typeof value === "string" ? Buffer.from(value, "utf8") : value).toString("base64");

async function imageFixture(context: TestContext) {
  const fixture = await startTuiFixture({
    env: {
      TERM_PROGRAM: "vscode",
      OPENCLAW_TUI_PTY_COLS: "120",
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

it("attaches bracketed-pasted image files, supports Backspace removal, and sends image-only messages", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-pty-img-"));
  context.onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const pngPath = path.join(dir, "capture.png");
  await writeFile(pngPath, TINY_PNG);

  const fixture = await imageFixture(context);

  await fixture.write(`\u001b[200~${pngPath}\u001b[201~`);
  await fixture.row((row) => row.includes("[Image #1: capture.png"));

  await fixture.write("\u007f");
  await fixture.frame((rows) => !rows.some((row) => row.includes("[Image #1: capture.png")));

  await fixture.write(`\u001b[200~'${pngPath}'\u001b[201~`);
  await fixture.row((row) => row.includes("[Image #1: capture.png"));
  await fixture.write("\r");

  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as {
    message?: unknown;
    attachments?: Array<{
      type?: unknown;
      mimeType?: unknown;
      fileName?: unknown;
      origin?: unknown;
      content?: unknown;
    }>;
  };
  expect(payload.message).toBe("");
  expect(payload.attachments).toHaveLength(1);
  expect(payload.attachments?.[0]).toMatchObject({
    type: "image",
    mimeType: "image/png",
    fileName: "capture.png",
    origin: "file",
    content: TINY_PNG.toString("base64"),
  });
}, 30_000);

it("ingests images from OSC 5522 paste events and sends them with prompt text", async (context) => {
  const fixture = await imageFixture(context);
  const pw = b64("pty-paste-pw");

  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("image/png text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    subscribe: fixture.run.onOutput,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 image read request"),
  });

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  await fixture.row((row) => row.includes("[Image #1: pasted-image-1.png"));
  await fixture.write("describe this\r");

  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as {
    message?: unknown;
    attachments?: Array<{
      type?: unknown;
      mimeType?: unknown;
      fileName?: unknown;
      origin?: unknown;
      content?: unknown;
    }>;
  };
  expect(payload.message).toBe("describe this");
  expect(payload.attachments).toHaveLength(1);
  expect(payload.attachments?.[0]).toMatchObject({
    type: "image",
    mimeType: "image/png",
    fileName: "pasted-image-1.png",
    origin: "paste",
    content: TINY_PNG.toString("base64"),
  });
}, 30_000);
