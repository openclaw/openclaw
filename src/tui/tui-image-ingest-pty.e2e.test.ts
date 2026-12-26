import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, type TestContext } from "vitest";
import {
  readFixtureLog,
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

async function imageFixture(
  context: TestContext,
  options: {
    env?: NodeJS.ProcessEnv;
    holdStartupHistory?: boolean;
    waitForReady?: boolean;
  } = {},
) {
  const fixture = await startTuiFixture({
    holdStartupHistory: options.holdStartupHistory,
    env: {
      TERM_PROGRAM: "vscode",
      OPENCLAW_TUI_PTY_COLS: "120",
      OPENCLAW_TUI_PTY_ROWS: "30",
      ...options.env,
    },
  });
  context.onTestFinished(fixture.cleanup);
  if (options.waitForReady !== false) {
    await fixture.run.waitForOutput("local ready", 20_000);
  }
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

it("finishes intercepted image-path ingestion before submitting when Enter arrives immediately", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-pty-race-"));
  context.onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const pngPath = path.join(dir, "capture.png");
  await writeFile(pngPath, TINY_PNG);

  const fixture = await imageFixture(context);
  await fixture.write(`describe this\u001b[200~${pngPath}\u001b[201~\r`);

  const first = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const firstPayload = first.payload as {
    message?: unknown;
    attachments?: Array<{ fileName?: unknown; content?: unknown }>;
  };
  expect(firstPayload.message).toBe("describe this");
  expect(firstPayload.attachments).toHaveLength(1);
  expect(firstPayload.attachments?.[0]).toMatchObject({
    fileName: "capture.png",
    content: TINY_PNG.toString("base64"),
  });

  const imageOnlyFixture = await imageFixture(context);
  await imageOnlyFixture.write(`\u001b[200~${pngPath}\u001b[201~\r`);

  const second = await imageOnlyFixture.waitForLogEntry(
    (item) => item.method === "sendChat",
    context.signal,
  );
  const secondPayload = second.payload as {
    message?: unknown;
    attachments?: Array<{ fileName?: unknown; content?: unknown }>;
  };
  expect(secondPayload.message).toBe("");
  expect(secondPayload.attachments).toHaveLength(1);
  expect(secondPayload.attachments?.[0]).toMatchObject({
    fileName: "capture.png",
    content: TINY_PNG.toString("base64"),
  });
}, 30_000);

it("keeps a startup-queued text prompt isolated from images attached to a newer draft", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-pty-startup-"));
  context.onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const pngPath = path.join(dir, "capture.png");
  await writeFile(pngPath, TINY_PNG);

  const fixture = await imageFixture(context, { holdStartupHistory: true, waitForReady: false });
  await fixture.waitForLogEntry((item) => item.method === "startupHistoryPending", context.signal);
  await fixture.row((row) => row.includes("starting up"));

  await fixture.write("queued text only\r");
  await fixture.row((row) => row.includes("queued — will send once connected"));

  await fixture.write(`\u001b[200~${pngPath}\u001b[201~`);
  await fixture.row((row) => row.includes("[Image #1: capture.png"));

  await fixture.releaseStartup();

  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as {
    message?: unknown;
    attachments?: unknown;
  };
  expect(payload.message).toBe("queued text only");
  expect(payload.attachments).toBeUndefined();
  await fixture.row((row) => row.includes("[Image #1: capture.png"));
}, 30_000);

it("delivers OSC 5522 text pastes to the focused overlay instead of discarding them", async (context) => {
  const fixture = await imageFixture(context, {
    env: {
      OPENCLAW_TUI_PTY_PICKER_FIXTURE: "1",
      OPENCLAW_TUI_PTY_PICKER_MODEL_VALUE: "fixture-provider/fixture-model-2",
      OPENCLAW_TUI_PTY_PICKER_MODEL_NAME: "Fixture Model Two",
    },
  });

  await fixture.write("/models\r");
  await fixture.row((row) => row.includes("fixture-model-2"));

  const pw = b64("overlay-text-pw");
  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 overlay text read request"),
  });

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("text/plain")};${b64("fixture-model-2")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  await fixture.frame(
    (rows) =>
      rows.some((row) => row.includes("search:") && row.includes("fixture-model-2")) &&
      rows.some((row) => row.includes("→ fixture-provider/fixture-model-2")),
  );
  await fixture.write("\r");

  const patch = await fixture.waitForLogEntry(
    (item) => item.method === "patchSession",
    context.signal,
  );
  expect(patch.payload).toMatchObject({
    model: "fixture-provider/fixture-model-2",
  });
}, 30_000);

it("keeps unsolicited OSC 5522 image transfers bound to their originating session editor", async (context) => {
  const fixture = await imageFixture(context, {
    env: {
      OPENCLAW_TUI_PTY_PICKER_FIXTURE: "1",
    },
  });

  const pw = b64("session-a-pw");
  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("image/png")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 image read request"),
  });

  await fixture.write("/session picker-target\r");
  await fixture.row((row) => row.includes("picker-target"));

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  await fixture.write("in session b\r");
  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as {
    sessionKey?: unknown;
    message?: unknown;
    attachments?: unknown;
  };
  expect(payload.sessionKey).toContain("picker-target");
  expect(payload.message).toBe("in session b");
  expect(payload.attachments).toBeUndefined();

  await fixture.write("/session main\r");
  await fixture.row((row) => row.includes("[Image #1: pasted-image-1.png"));
}, 30_000);

it("strips bracketed-paste delimiters from OSC 5522 text pastes so payloads cannot inject Enter", async (context) => {
  const fixture = await imageFixture(context);
  const pw = b64("inject-pw");

  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 injection text read request"),
  });

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("text/plain")};${b64("hello\u001b[201~\rworld")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  await fixture.row((row) => row.includes("hello"));
  await fixture.write("!\r");

  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as { message?: unknown };
  expect(payload.message).toBe("hello\nworld!");
}, 30_000);

it("cancels in-flight OSC 5522 image paste on Ctrl+C and isolates cross-session clipboard errors", async (context) => {
  const fixture = await imageFixture(context, {
    env: {
      OPENCLAW_TUI_PTY_PICKER_FIXTURE: "1",
    },
  });

  const pw = b64("cancel-pw");
  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("image/png")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 cancelable read request"),
  });

  await fixture.write("draft\u0003");
  await fixture.row((row) => row.includes("cleared input"));

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  await fixture.write("after cancel\r");
  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as { message?: unknown; attachments?: unknown };
  expect(payload.message).toBe("after cancel");
  expect(payload.attachments).toBeUndefined();

  await fixture.write("\u0016");
  await waitFor({
    timeoutMs: 10_000,
    read: () => (fixture.run.output().includes("\u001b]5522;type=read:id=oc-2:") ? true : null),
    onTimeout: () => new Error("timed out waiting for active OSC 5522 clipboard read request"),
  });

  await fixture.write("/session picker-target\r");
  await fixture.row((row) => row.includes("picker-target"));
  await fixture.write("\u001b]5522;type=read:status=EPERM:id=oc-2\u001b\\");
  await fixture.write("still clean");
  const rows = await fixture.row((row) => row.includes("still clean"));
  expect(rows.join("\n")).not.toContain("clipboard read denied by terminal");
}, 30_000);

it("waits for an in-flight Ctrl+V clipboard image read before submitting Enter", async (context) => {
  const fixture = await imageFixture(context);

  await fixture.write("\u001b[?5522;2$y");
  await fixture.write("describe clipboard\u0016");

  await waitFor({
    timeoutMs: 10_000,
    read: () => (fixture.run.output().includes("\u001b]5522;type=read:id=oc-1:") ? true : null),
    onTimeout: () => new Error("timed out waiting for Ctrl+V OSC 5522 MIME list request"),
  });

  await fixture.write("\r");

  await fixture.write("\u001b]5522;type=read:status=OK:id=oc-1\u001b\\");
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64(".")};${b64("image/png")}\u001b\\`,
  );
  await fixture.write("\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\");

  await waitFor({
    timeoutMs: 10_000,
    read: () => (fixture.run.output().includes("\u001b]5522;type=read:id=oc-2:") ? true : null),
    onTimeout: () => new Error("timed out waiting for Ctrl+V OSC 5522 image data request"),
  });

  await fixture.write("\u001b]5522;type=read:status=OK:id=oc-2\u001b\\");
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-2:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
  );
  await fixture.write("\u001b]5522;type=read:status=DONE:id=oc-2\u001b\\");

  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as {
    message?: unknown;
    attachments?: Array<{ fileName?: unknown; content?: unknown }>;
  };
  expect(payload.message).toBe("describe clipboard");
  expect(payload.attachments).toHaveLength(1);
  expect(payload.attachments?.[0]).toMatchObject({
    fileName: "pasted-image-1.png",
    content: TINY_PNG.toString("base64"),
  });
}, 30_000);

it("restores unsent text and ignores the late image path when Esc cancels a paste", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-pty-osc-cancel-"));
  context.onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const pngPath = path.join(dir, "capture.png");
  await writeFile(pngPath, TINY_PNG);

  const fixture = await imageFixture(context);
  const pw = b64("cancel-text-pw");

  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 cancelable text read request"),
  });

  await fixture.write("Describe this\rMore detail\rfresh draft");
  await fixture.row((row) => row.includes("fresh draft"));
  await fixture.write("\u001b");
  await fixture.row((row) => row.includes("canceled pending image attachment"));

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("text/plain")};${b64(pngPath)}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  await fixture.write("\r");
  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as { message?: unknown; attachments?: unknown };
  expect(payload.message).toBe("Describe this\nMore detail\nfresh draft");
  expect(payload.attachments).toBeUndefined();
}, 30_000);

it("waits for file ingestion derived from an OSC 5522 text paste before submitting Enter", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-pty-osc-path-"));
  context.onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const pngPath = path.join(dir, "capture.png");
  await writeFile(pngPath, TINY_PNG);

  const fixture = await imageFixture(context);
  const pw = b64("path-text-pw");

  await fixture.write("Describe this");
  await fixture.row((row) => row.includes("Describe this"));

  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for OSC 5522 path text read request"),
  });

  await fixture.write("\r");

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("text/plain")};${b64(pngPath)}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  const entry = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const payload = entry.payload as {
    message?: unknown;
    attachments?: Array<{ fileName?: unknown; origin?: unknown; content?: unknown }>;
  };
  expect(payload.message).toBe("Describe this");
  expect(payload.attachments).toHaveLength(1);
  expect(payload.attachments?.[0]).toMatchObject({
    fileName: "capture.png",
    origin: "file",
    content: TINY_PNG.toString("base64"),
  });
}, 30_000);

it("includes pending OSC 5522 text in the submitted draft for both non-empty and empty editors", async (context) => {
  const fixture = await imageFixture(context);
  const pw1 = b64("pending-text-1");

  await fixture.write("Explain: ");
  await fixture.row((row) => row.includes("Explain:"));

  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw1}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw1};${b64("text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw1}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-1:pw=${pw1}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for first OSC 5522 text read request"),
  });

  await fixture.write("\r\r");

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-1\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64("text/plain")};${b64("connection refused")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\`);

  const first = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  expect((first.payload as { message?: unknown }).message).toBe("Explain: connection refused");

  const pw2 = b64("pending-text-2");
  await fixture.write(`\u001b]5522;type=read:status=OK:pw=${pw2}\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw2};${b64("text/plain")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:pw=${pw2}\u001b\\`);

  await waitFor({
    timeoutMs: 10_000,
    read: () =>
      fixture.run.output().includes(`\u001b]5522;type=read:id=oc-2:pw=${pw2}`) ? true : null,
    onTimeout: () => new Error("timed out waiting for second OSC 5522 text read request"),
  });

  await fixture.write("\r");

  await fixture.write(`\u001b]5522;type=read:status=OK:id=oc-2\u001b\\`);
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-2:mime=${b64("text/plain")};${b64("fresh paste only")}\u001b\\`,
  );
  await fixture.write(`\u001b]5522;type=read:status=DONE:id=oc-2\u001b\\`);

  const second = await fixture.waitForLogEntry(
    (item) =>
      item.method === "sendChat" &&
      (item.payload as { message?: unknown }).message === "fresh paste only",
    context.signal,
  );
  expect((second.payload as { message?: unknown }).message).toBe("fresh paste only");
}, 30_000);

it("keeps the next draft separate when a deferred image send fails", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-pty-draft-"));
  context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const pngPath = path.join(dir, "second.png");
  await writeFile(pngPath, TINY_PNG);
  const fixture = await imageFixture(context);

  await fixture.write("\u001b[?5522;2$y");
  await fixture.write("tui error redaction proof\u0016");

  await waitFor({
    timeoutMs: 10_000,
    read: () => (fixture.run.output().includes("\u001b]5522;type=read:id=oc-1:") ? true : null),
    onTimeout: () => new Error("timed out waiting for Ctrl+V OSC 5522 MIME list request"),
  });

  await fixture.write("\r");
  await fixture.frame((rows) => !rows.some((row) => row.includes("tui error redaction proof")));
  await fixture.write(`SECOND DRAFT\u001b[200~${pngPath}\u001b[201~`);
  await fixture.row((row) => row.includes("SECOND DRAFT"));

  await fixture.write("\u001b]5522;type=read:status=OK:id=oc-1\u001b\\");
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-1:mime=${b64(".")};${b64("image/png")}\u001b\\`,
  );
  await fixture.write("\u001b]5522;type=read:status=DONE:id=oc-1\u001b\\");

  await waitFor({
    timeoutMs: 10_000,
    read: () => (fixture.run.output().includes("\u001b]5522;type=read:id=oc-2:") ? true : null),
    onTimeout: () => new Error("timed out waiting for Ctrl+V OSC 5522 image data request"),
  });

  await fixture.write("\u001b]5522;type=read:status=OK:id=oc-2\u001b\\");
  await fixture.write(
    `\u001b]5522;type=read:status=DATA:id=oc-2:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
  );
  await fixture.write("\u001b]5522;type=read:status=DONE:id=oc-2\u001b\\");

  const first = await fixture.waitForLogEntry((item) => item.method === "sendChat", context.signal);
  const firstPayload = first.payload as {
    message?: unknown;
    attachments?: Array<{ fileName?: unknown; content?: unknown }>;
  };
  expect(firstPayload.message).toBe("tui error redaction proof");
  expect(firstPayload.attachments).toHaveLength(1);
  expect(firstPayload.attachments?.[0]).toMatchObject({
    fileName: "pasted-image-1.png",
    content: TINY_PNG.toString("base64"),
  });

  await fixture.frame(
    (rows) =>
      rows.some((row) => row.includes("send failed: gateway down")) &&
      rows.some((row) => row.includes("second.png")) &&
      rows.some((row) => row.includes("SECOND DRAFT")),
  );
  await fixture.write("\r");

  const second = await fixture.waitForLogEntry(
    (item) =>
      item.method === "sendChat" &&
      (item.payload as { message?: unknown }).message === "SECOND DRAFT",
    context.signal,
  );
  const secondPayload = second.payload as { message?: unknown; attachments?: unknown };
  expect(secondPayload.message).toBe("SECOND DRAFT");
  expect(secondPayload.attachments).toEqual([expect.objectContaining({ fileName: "second.png" })]);

  await fixture.frame(
    (rows) =>
      rows.some((row) => row.includes("PTY_RESPONSE: SECOND DRAFT")) &&
      rows.some((row) => row.includes("Press ↑")),
  );
  const offset = (await readFixtureLog(fixture.logPath)).length;
  await fixture.write("\u001b[A\r");
  const retry = await fixture.waitForLogEntry(
    (item, index) => index >= offset && item.method === "sendChat",
    context.signal,
  );
  expect(retry.payload).toMatchObject({
    message: firstPayload.message,
    attachments: firstPayload.attachments,
  });
}, 30_000);
