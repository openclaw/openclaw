import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import type { OpenClawConfig } from "../../src/config/types.js";
import { evaluateControlUiContext } from "../../ui/src/test-helpers/control-ui-e2e-context.ts";

export async function seedColdChats(
  page: Page,
  env: NodeJS.ProcessEnv,
  config: OpenClawConfig,
  held: () => number,
  appendTranscriptMessages: typeof import("../../src/config/sessions/session-accessor.js").appendTranscriptMessages,
) {
  const keys = Array.from(
    { length: 20 },
    (_, i) => `agent:main:dashboard:${String(i + 1).padStart(8, "0")}-1659-4000-8000-000000000001`,
  );
  for (const [i, key] of keys.entries()) {
    const { sessionId } = await evaluateControlUiContext(
      page,
      (app, params) =>
        app.gateway.snapshot.client!.request<{ sessionId: string }>("sessions.create", params),
      { key, agentId: "main", label: `Synthetic chat ${i}` },
    );
    assert(sessionId);
    const messages = Array.from({ length: 6 }, (_, j) => ({
      message: {
        role: j % 2 ? "assistant" : "user",
        content: [
          { type: "text", text: `${j % 2 ? "Answer" : "Question"} ${i}/${Math.floor(j / 2)}` },
        ],
        timestamp: Date.now() - 10000 + j,
      },
    }));
    await appendTranscriptMessages(
      { agentId: "main", sessionKey: key, sessionId, env },
      { config, messages },
    );
  }
  for (const queued of [false, true]) {
    await evaluateControlUiContext(
      page,
      async (app, args) => {
        const client = app.gateway.snapshot.client!;
        for (const [index, sessionKey] of args.keys.entries()) {
          await client.request("chat.send", {
            sessionKey,
            message: args.queued ? `Pending ${index}.` : `Continue ${index}.`,
            idempotencyKey: crypto.randomUUID(),
            ...(args.queued ? { queueMode: "followup" } : {}),
          });
        }
      },
      { keys, queued },
    );
    const deadline = Date.now() + 90000;
    while (held() < keys.length && Date.now() < deadline) {
      await delay(100);
    }
    assert.equal(held(), keys.length, "Expected one active provider stream per conversation");
  }
  await evaluateControlUiContext(page, async (app) => {
    await app.gateway.snapshot.client!.request("chat.metadata", {
      agentId: "main",
      includeModels: false,
    });
  });
  return keys;
}

const profiles = [
  { name: "local", ms: 0, rate: 0 },
  { name: "delay", ms: 115, rate: 0 },
  { name: "32KiB", ms: 150, rate: 32768 },
  { name: "8KiB", ms: 250, rate: 8192 },
];
type Opening = {
  method: string;
  initial: boolean;
  requestBytes: number;
  hint?: string;
  cursor: boolean;
  replyBytes?: number;
  commandBytes?: number;
  revision?: string;
  records?: number;
  pending?: number;
};
type History = {
  metadata?: { commands?: unknown[] };
  stateRevision?: { commands?: string };
  messages?: unknown[];
  pendingInputs?: { items?: unknown[] };
};

export async function measureColdChats(
  page: Page,
  open: (page: Page) => Promise<void>,
  keys: string[],
  sample: number,
) {
  let profile = { name: "prime", ms: 0, rate: 0 };
  let openings: Opening[] = [];
  let sockets = 0;
  let commandReads = 0;
  await page.routeWebSocket(/.*/, (socket) => {
    sockets++;
    const server = socket.connectToServer();
    const requests = new Map<string, Opening>();
    socket.onMessage((data) => {
      const { id, method, params } = JSON.parse(data.toString());
      if (method === "chat.metadata" || method === "commands.list") {
        commandReads++;
      }
      if (["sessions.messages.subscribe", "chat.startup", "chat.history"].includes(method)) {
        const history = params.initialHistory ?? params;
        const record = {
          method,
          initial: method !== "sessions.messages.subscribe" || Boolean(params.initialHistory),
          requestBytes: Buffer.byteLength(data),
          hint: history.knownState?.commands,
          cursor: history.cursor !== undefined,
        };
        requests.set(id, record);
        openings.push(record);
      }
      server.send(data);
    });
    server.onMessage((data) => {
      const frame: { id: string; payload?: History & { initialHistory?: { payload?: History } } } =
        JSON.parse(data.toString());
      const record = requests.get(frame.id);
      if (record) {
        requests.delete(frame.id);
        const history = frame.payload?.initialHistory?.payload ?? frame.payload;
        record.replyBytes = Buffer.byteLength(data);
        record.commandBytes = Buffer.byteLength(JSON.stringify(history?.metadata?.commands) ?? "");
        record.revision = history?.stateRevision?.commands;
        record.records = history?.messages?.length;
        record.pending = history?.pendingInputs?.items?.length;
        if (record.initial && profile.ms) {
          setTimeout(
            () => socket.send(data),
            profile.ms + (profile.rate ? (1000 * record.replyBytes) / profile.rate : 0),
          );
          return;
        }
      }
      socket.send(data);
    });
  });
  const start = performance.now();
  await open(page);
  const startupMs = performance.now() - start;
  const targets = await page.waitForFunction((all) => {
    const rows = document.querySelectorAll(".sidebar-recent-session[data-session-key]");
    const indexes = Array.from(rows, (row) =>
      all.indexOf(row.getAttribute("data-session-key") ?? ""),
    );
    const visible = [...new Set(indexes.filter((index) => index >= 0))];
    return visible.length >= 5 ? visible : undefined;
  }, keys);
  const visible = await targets.jsonValue();
  await targets.dispose();
  assert(visible);
  const results = [];
  let firstPickerHash: string | undefined;
  const socketCount = sockets;
  for (let n = 0; n <= profiles.length; n++) {
    if (n > 0) {
      profile = profiles[(sample + n - 1) % profiles.length]!;
    }
    const index = visible[n]!;
    const link = page
      .locator(
        `.sidebar-recent-session[data-session-key="${keys[index]}"] a.sidebar-recent-session__link`,
      )
      .first();
    openings = [];
    commandReads = 0;
    await page.evaluate(() =>
      document.addEventListener(
        "click",
        () => Reflect.set(window, "coldChatStart", performance.now()),
        { once: true, capture: true },
      ),
    );
    await link.click();
    const times = await page.evaluate(async (i) => {
      const begin = Number(Reflect.get(window, "coldChatStart"));
      let textMs = 0,
        queueMs = 0;
      while (performance.now() - begin < 20000) {
        await new Promise(requestAnimationFrame);
        const pane = document.querySelector(".chat-pane-cache__pane--active");
        if (!pane) {
          continue;
        }
        const count = (selector: string, text: string) =>
          [...pane.querySelectorAll(selector)].filter(
            (el) => el.checkVisibility() && el.textContent?.includes(text),
          ).length;
        const question = count(".chat-bubble", `Question ${i}/2`);
        const answer = count(".chat-bubble", `Answer ${i}/2`);
        const queue = count(".chat-queue__text", `Pending ${i}.`);
        if (question > 1 || answer > 1 || queue > 1) {
          throw new Error("Duplicate chat content");
        }
        if (question && answer) {
          textMs ||= performance.now() - begin;
        }
        if (queue) {
          queueMs ||= performance.now() - begin;
        }
        if (textMs && queueMs) {
          return { textMs, queueMs };
        }
      }
      throw new Error(`Chat not ready (text=${Boolean(textMs)}, queue=${Boolean(queueMs)})`);
    }, index);
    const pane = page.locator(".chat-pane-cache__pane--active");
    const composer = pane.locator('textarea[aria-label="Chat composer"]');
    await composer.fill("/");
    const picker = pane.locator(".slash-menu-item");
    await picker.first().waitFor();
    const menu = await picker.evaluateAll((rows) =>
      rows.map((row) => [row.textContent, row.matches(":disabled,[aria-disabled=true]")]),
    );
    const pickerHash = createHash("sha256").update(JSON.stringify(menu)).digest("hex");
    await composer.fill("");
    assert.equal(sockets, socketCount);
    const historyRequests = openings.filter((row) => row.initial);
    assert.equal(historyRequests.length, 1, JSON.stringify(openings));
    const opening = historyRequests[0]!;
    assert(!opening.cursor && opening.pending === 1, JSON.stringify(opening));
    if (n > 0) {
      assert(opening.revision, JSON.stringify(opening));
    }
    firstPickerHash ??= pickerHash;
    assert.equal(pickerHash, firstPickerHash, "The available command picker changed");
    results.push({
      profile: profile.name,
      ...times,
      openings,
      commandReads,
      pickerHash,
      options: menu.length,
    });
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage");
  const heap = await cdp.send("Runtime.getHeapUsage");
  await cdp.detach();
  return { startupMs, heap: heap.usedSize, results };
}
