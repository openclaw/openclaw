import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { TelegramUserbotDriver, type TelegramUserbotUpdate } from "./userbot-driver.runtime.js";
import { loadTelegramUserbotSkillRuntime } from "./userbot-skill.runtime.js";

const tempRoots: string[] = [];
const drivers: TelegramUserbotDriver[] = [];

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-userbot-runtime-test-"));
  tempRoots.push(root);
  return root;
}

function writeDriver(setup: string[], commands: string[], root = tempRoot()) {
  const scriptPath = path.join(root, "user-driver.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      'import { createInterface } from "node:readline";',
      'import assert from "node:assert/strict";',
      "const emit = (event) => console.log(JSON.stringify(event));",
      ...setup,
      "emit({ type: 'ready', chatId: -1001, user: { id: 100 } });",
      "for await (const line of createInterface({ input: process.stdin })) {",
      "  const request = JSON.parse(line);",
      ...commands,
      "}",
    ].join("\n"),
  );
  return scriptPath;
}

async function startDriver(
  userDriverPath: string,
  options: Partial<Parameters<typeof TelegramUserbotDriver.start>[0]> = {},
) {
  const driver = await TelegramUserbotDriver.start({
    role: "primary",
    chatId: "-1001",
    driverEnv: {},
    leaseHealth: { assertHealthy() {}, whenUnhealthy: new Promise<Error>(() => {}) },
    onUpdate() {},
    ...options,
    userDriverPath,
  });
  drivers.push(driver);
  return driver;
}

function entity(offset: number, length: number, type = "textEntityTypeCode") {
  return { offset, length, type: { "@type": type } };
}

function message(overrides: Partial<TelegramUserbotUpdate> = {}): TelegramUserbotUpdate {
  return {
    kind: "message",
    chatId: -1001,
    messageId: 11,
    senderId: 100,
    timestamp: 1000,
    text: "😀 a   b x",
    entities: [],
    ...overrides,
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(drivers.splice(0).map((driver) => driver.close())).finally(() => {
    tempRoots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
  });
});

it("keeps one process for commands and streamed formatting edits", async () => {
  const text = "😀 a   b x";
  const url = "https://example.com/qa";
  const entities = [
    entity(3, 5),
    { offset: 9, length: 1, type: { "@type": "textEntityTypeTextUrl", url } },
  ];
  const editedEntities = [entity(3, 5, "textEntityTypeBold")];
  const expression = { "@type": "richTextMathematicalExpression", expression: "x" };
  const link = { "@type": "richTextUrl", url, text: expression };
  const richMessage = {
    "@type": "richMessage",
    is_full: true,
    is_rtl: false,
    blocks: [{ "@type": "pageBlockParagraph", text: link }],
  };
  const initial = message({ messageId: 12, senderId: 200, contentType: "messagePhoto", entities });
  const edit = { ...initial, kind: "edit" as const, contentType: "messageVideo" };
  const richEdit = { ...edit, contentType: "messageRichMessage", text: "x", entities: [] };
  const expected = [
    initial,
    { ...edit, entities: editedEntities },
    { ...edit, entities: [] },
    { ...richEdit, richMessage },
    { ...richEdit, richMessage: { ...richMessage, is_full: false } },
    { ...richEdit, contentType: "messageText" },
  ];
  const result = message({ entities, contentType: "messageText", forumTopicId: 42 });
  const scriptPath = writeDriver(
    [
      `const updates = ${JSON.stringify(expected)};`,
      `const result = ${JSON.stringify(result)};`,
      "delete result.kind;",
      "assert.deepEqual(process.argv.slice(2), ['serve', '--chat', '-1001', '--observe-chat', '-2002']);",
      "assert.equal(process.env.QA_BROKER_TEST_SECRET, undefined);",
      "assert.equal(process.env.TELEGRAM_USER_DRIVER_SUT_ID, '200');",
    ],
    [
      "  assert.equal(request.chatId, '-2002');",
      "  assert.equal(request.forumTopicId, 42);",
      "  assert.equal(request.text, result.text);",
      "  for (const update of updates) {",
      "    if (update.contentType === 'messageText') update.richMessage = null;",
      "    emit({ type: 'update', update });",
      "  }",
      "  emit({ type: 'response', id: request.id, result });",
    ],
  );
  vi.stubEnv("QA_BROKER_TEST_SECRET", "not-for-the-driver");
  const updates: TelegramUserbotUpdate[] = [];
  const driver = await startDriver(scriptPath, {
    expectedUserId: "100",
    observeChatIds: ["-2002"],
    driverEnv: { TELEGRAM_USER_DRIVER_SUT_ID: "200" },
    onUpdate(update) {
      updates.push(update);
    },
  });
  await expect(driver.send({ text, chatId: "-2002", forumTopicId: 42 })).resolves.toEqual(result);
  await vi.waitFor(() => expect(updates).toHaveLength(6));
  expect(updates).toEqual(expected);
  expect(updates[5]).not.toHaveProperty("richMessage");
  expect(() => driver.assertHealthy()).not.toThrow();
});

it.each<[string, unknown, boolean?]>([
  ["missing entities", undefined],
  ["non-array entities", {}],
  ["non-object entity", [null]],
  ["negative offset", [entity(-1, 1)]],
  ["fractional length", [entity(3, 1.5)]],
  ["empty range", [entity(3, 0)]],
  ["range past the text", [entity(3, 8)], true],
  ["start inside a surrogate pair", [entity(1, 1)], true],
  ["end inside a surrogate pair", [entity(0, 1)]],
  ["missing entity type", [{ offset: 3, length: 1, type: {} }], true],
])("rejects %s at the child protocol boundary", async (_name, entities, streamed = false) => {
  const invalid = { ...message(), entities };
  const scriptPath = writeDriver(
    [`const result = ${JSON.stringify(invalid)};`, "delete result.kind;"],
    [
      ...(streamed
        ? [
            "  emit({ type: 'update', update: { ...result, kind: 'message' } });",
            "  result.entities = [];",
          ]
        : []),
      "  emit({ type: 'response', id: request.id, result });",
    ],
  );
  const onUpdate = vi.fn();
  const driver = await startDriver(scriptPath, { onUpdate });
  await expect(driver.send({ text: invalid.text })).rejects.toThrow(/invalid entit/u);
  expect(onUpdate).not.toHaveBeenCalled();
});

it("drains an admitted receipt after stdin closes and rejects new commands", async () => {
  const expected = message();
  const driver = await startDriver(
    writeDriver(
      [`const result = ${JSON.stringify(expected)};`, "delete result.kind;"],
      ["  process.once('beforeExit', () => emit({ type: 'response', id: request.id, result }));"],
    ),
  );
  const admitted = expect(driver.send({ text: expected.text })).resolves.toEqual(expected);
  const closing = driver.close();
  expect(driver.close()).toBe(closing);
  await expect(driver.send({ text: "too late" })).rejects.toThrow(/closed/u);
  await Promise.all([admitted, closing]);
});

it("settles outstanding commands and joins concurrent shutdowns", async () => {
  const driver = await startDriver(writeDriver([], []));
  const sent = expect(driver.send({ text: "no reply" })).rejects.toThrow(/closed/u);
  const closing = driver.close();
  expect(driver.close()).toBe(closing);
  await Promise.all([sent, closing]);
  await expect(driver.send({ text: "after close" })).rejects.toThrow(/closed/u);
});

it("stops a delayed TDLib send before its final effect after lease loss", async () => {
  const root = tempRoot();
  const markerPath = path.join(root, "sent.txt");
  const scriptPath = writeDriver(
    ['import fs from "node:fs";', 'import { setTimeout as delay } from "node:timers/promises";'],
    ["  await delay(1000);", `  fs.writeFileSync(${JSON.stringify(markerPath)}, 'sent');`],
    root,
  );
  const { promise: whenUnhealthy, resolve: revoke } = Promise.withResolvers<Error>();
  const driver = await startDriver(scriptPath, {
    leaseHealth: { assertHealthy() {}, whenUnhealthy },
  });

  const sending = driver.send({ text: "must not send" });
  revoke(new Error("lease revoked"));

  await expect(sending).rejects.toThrow("lease revoked");
  await delay(1_100);
  expect(fs.existsSync(markerPath)).toBe(false);
});

it("keeps the missing upstream status distinct from the proxy's own 502", async () => {
  vi.stubEnv("TELEGRAM_E2E_SKILL_DIR", undefined);
  const runtime = await loadTelegramUserbotSkillRuntime();
  const request = globalThis.fetch;
  using upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("upstream failed"));
  const proxy = await runtime.startApiProxy({
    assertHealthy() {},
    whenUnhealthy: new Promise<Error>(() => {}),
  });
  try {
    const result = await request(`${proxy.apiRoot}/botfixture/sendMessage`, { method: "POST" });
    await result.text();
    expect(upstream).toHaveBeenCalledOnce();
    expect(result.status).toBe(502);
    expect(proxy.messageWriteStatuses()).toEqual(["sendMessage:unrecorded"]);
    expect(proxy.pollingCounts()).toEqual({
      empty: 0,
      nonempty: 0,
      updates: 0,
      http409: 0,
      rateLimited: 0,
      other4xx: 0,
      http5xx: 0,
      invalid: 0,
      fetchFailed: 0,
    });
    const poll = await request(`${proxy.apiRoot}/botfixture/getUpdates`);
    await poll.text();
    expect(poll.status).toBe(502);
    expect(proxy.pollingCounts()?.fetchFailed).toBe(1);
    expect(proxy.pollingCounts()?.http5xx).toBe(0);
  } finally {
    await proxy.close();
  }
});

it("loads the selected repository skill from a different working directory", async () => {
  const repoRoot = tempRoot();
  const skillPath = ".agents/skills/telegram-e2e-userbot";
  for (const relative of [skillPath, "extensions/qa-lab/src/qa-credentials-bootstrap.ts"]) {
    const destination = path.join(repoRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(path.join(process.cwd(), relative), destination, {
      recursive: true,
      filter: (file) => path.basename(file) !== "node_modules",
    });
  }
  vi.stubEnv("TELEGRAM_E2E_SKILL_DIR", undefined);
  fs.writeFileSync(
    path.join(repoRoot, skillPath, "scripts/telegram-tdlib.mjs"),
    'console.log(JSON.stringify({path: process.execPath, version: "fixture"}));',
  );
  const runtime = await loadTelegramUserbotSkillRuntime({ repoRoot });
  await runtime.prepareRuntime();

  expect(runtime.userDriverPath).toBe(path.join(repoRoot, skillPath, "scripts/user-driver.mjs"));
  expect(() => runtime.parseCredential({})).toThrow("unsupported schema or environment");
  const stateRoot = runtime.createStateRoot();
  expect(fs.statSync(stateRoot).isDirectory()).toBe(true);
  fs.rmSync(stateRoot, { recursive: true, force: true });
});
