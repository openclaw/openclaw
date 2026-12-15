import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";

export const questionCases = [
  { key: "agent:main:question-a", label: "Park survey", code: "PARK-41", tools: 0, short: false },
  {
    key: "agent:main:question-b",
    label: "River survey",
    code: "RIVER-27",
    tools: 12,
    short: false,
  },
  { key: "agent:main:question-c", label: "Trail survey", code: "TRAIL-73", tools: 0, short: true },
];

export function questionTranscript({ code, tools, short }: (typeof questionCases)[number]) {
  const runId = `survey-${code}`;
  const rows: { message: Record<string, unknown> }[] = [];
  const push = (role: string, text: string, extra: Record<string, unknown> = {}) =>
    rows.push({
      message: {
        role,
        content: [{ type: "text", text }],
        timestamp: 1_780_002_000_000 + rows.length * 1000,
        ...extra,
      },
    });
  push("user", "OLD-83: What changed in last year's survey?", { idempotencyKey: "older:user" });
  push("assistant", "The route changed.", { __openclaw: { runId: "older" } });
  push("user", `${code}: Which sections need a second visit this spring?`, {
    idempotencyKey: `${runId}:user`,
  });
  for (let i = 0; i < tools; i++) {
    const id = `visit-${i}`;
    push("assistant", "", {
      __openclaw: { runId },
      content: [{ type: "toolCall", id, name: "read", arguments: { path: `section-${i}.md` } }],
    });
    push("toolResult", `Section ${i}: survey complete.`, {
      toolCallId: id,
      toolName: "read",
      __openclaw: { runId },
    });
  }
  const paragraphs = Array.from(
    { length: short ? 0 : 34 },
    (_, i) =>
      `**Section ${i + 1}.** The team marked the trail at both entrances. Check the eastern approach after the first rain and record any change in the stream level.`,
  );
  push(
    "assistant",
    [...paragraphs, `Survey complete: ${code}. Return to the eastern approach first.`].join("\n\n"),
    { __openclaw: { runId }, stopReason: "stop" },
  );
  return rows;
}

export async function measureQuestionAccess(page: Page, dir: string, limited: boolean) {
  const pending = new Map<string, string>();
  const reads: { key: string; bytes: number; records: number; users: number }[] = [];
  await page.routeWebSocket("**/*", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((data) => {
      const frame: unknown = JSON.parse(data.toString());
      if (
        isRecord(frame) &&
        typeof frame.id === "string" &&
        isRecord(frame.params) &&
        (frame.method === "chat.history" ||
          frame.method === "chat.startup" ||
          frame.params.initialHistory)
      ) {
        pending.set(frame.id, String(frame.params.sessionKey ?? frame.params.key));
      }
      server.send(data);
    });
    let delivery = Promise.resolve();
    server.onMessage((data) => {
      const frame: unknown = JSON.parse(data.toString());
      const key =
        isRecord(frame) && typeof frame.id === "string" ? pending.get(frame.id) : undefined;
      const bytes = Buffer.byteLength(data);
      if (key && isRecord(frame) && isRecord(frame.payload)) {
        const history = isRecord(frame.payload.initialHistory)
          ? frame.payload.initialHistory.payload
          : frame.payload;
        const messages =
          isRecord(history) && Array.isArray(history.messages) ? history.messages : [];
        reads.push({
          key,
          bytes,
          records: messages.length,
          users: messages.filter((row) => isRecord(row) && row.role === "user").length,
        });
      }
      delivery = delivery.then(async () => {
        if (limited && key) {
          await sleep(80 + (bytes * 1000) / 250000);
        }
        socket.send(data);
      });
    });
  });
  return async () => {
    const results = [];
    const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])");
    const thread = pane.locator(".chat-thread");
    const visible = async (text: string) =>
      page.waitForFunction(
        (needle) => {
          const root = document.querySelector(".chat-pane-cache__pane--active .chat-thread");
          if (!root) {
            return false;
          }
          const bounds = root.getBoundingClientRect();
          return [...root.querySelectorAll(".chat-text p")].some((p) => {
            if (!p.textContent?.includes(needle)) {
              return false;
            }
            const rect = p.getBoundingClientRect();
            return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          });
        },
        text,
        { timeout: 10000 },
      );
    for (const item of questionCases) {
      const sessionLink = page
        .locator(
          `.sidebar-recent-session[data-session-key="${item.key}"] a.sidebar-recent-session__link`,
        )
        .first();
      await sessionLink.waitFor({ timeout: 10000 });
      await page.evaluate(() => {
        performance.clearMarks("survey-shift");
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!Reflect.get(entry, "hadRecentInput") && Reflect.get(entry, "value") > 0) {
              performance.mark("survey-shift");
            }
          }
        });
        observer.observe({ type: "layout-shift" });
        window.setTimeout(() => observer.disconnect(), 2000);
      });
      const start = Date.now();
      await sessionLink.click();
      await visible(`Survey complete: ${item.code}`);
      const answerMs = Date.now() - start;
      const loaded = await pane.evaluate((element) => {
        const state: unknown = Reflect.get(element, "state");
        const messages =
          state && typeof state === "object" ? Reflect.get(state, "chatMessages") : undefined;
        const root = element.querySelector(".chat-thread");
        const bounds = root?.getBoundingClientRect();
        const groups =
          bounds && root
            ? [...root.querySelectorAll(".chat-group")].filter((group) => {
                const rect = group.getBoundingClientRect();
                return rect.bottom > bounds.top && rect.top < bounds.bottom;
              }).length
            : 0;
        return {
          groups,
          records: Array.isArray(messages) ? messages.length : 0,
          users: Array.isArray(messages) ? messages.filter((row) => row.role === "user").length : 0,
        };
      });
      const current = () => reads.filter((read) => read.key === item.key);
      const opening = current();
      const shifts = await page.evaluate(() => performance.getEntriesByName("survey-shift").length);
      await page.screenshot({ path: path.join(dir, `${item.code}-answer.png`) });
      const footer = await pane
        .locator(".chat-group--latest-assistant > .chat-group-footer")
        .last()
        .boundingBox({ timeout: 2000 })
        .catch(() => null);
      const button = pane.locator(".chat-question-jump");
      const direct = await button.isVisible();
      const questionStart = Date.now();
      if (direct) {
        await button.click();
      } else if (!item.short) {
        await thread.hover();
        for (let step = 0; step < 32; step++) {
          const delta = await thread.evaluate((root, code) => {
            const target = [...root.querySelectorAll(".chat-text p")].find((p) =>
              p.textContent?.includes(`${code}:`),
            );
            const bounds = root.getBoundingClientRect();
            const rect = target?.getBoundingClientRect();
            if (rect && rect.top >= bounds.top && rect.bottom <= bounds.bottom) {
              return 0;
            }
            return rect && rect.bottom > bounds.bottom ? bounds.height / 2 : -bounds.height / 2;
          }, item.code);
          if (!delta) {
            break;
          }
          await page.mouse.wheel(0, delta);
          await page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              }),
          );
          if (await pane.evaluate((element) => Boolean(Reflect.get(element, "loadingOlder")))) {
            await page.waitForFunction(
              () =>
                !Reflect.get(
                  document.querySelector(".chat-pane-cache__pane--active")!,
                  "loadingOlder",
                ),
              undefined,
              { timeout: 30000 },
            );
          }
        }
      }
      await visible(`${item.code}:`);
      const questionMs = Date.now() - questionStart;
      await page.screenshot({ path: path.join(dir, `${item.code}-question.png`) });
      const retained = await pane.evaluate((element) => {
        const state: unknown = Reflect.get(element, "state");
        const messages =
          state && typeof state === "object" ? Reflect.get(state, "chatMessages") : undefined;
        if (!Array.isArray(messages)) {
          throw new Error("Missing transcript");
        }
        const seq = messages.map((row) => Number(row["__openclaw"]?.seq));
        return {
          count: seq.length,
          consecutive: seq.every((value, i) => value === Number(seq[0]) + i),
        };
      });
      if (
        !retained.consecutive ||
        (item.short && direct) ||
        (direct && current().length !== opening.length + Number(item.tools > 0))
      ) {
        throw new Error(`Unexpected question navigation for ${item.code}`);
      }
      results.push({
        code: item.code,
        answerMs,
        questionMs,
        direct,
        loaded,
        opening,
        reads: current(),
        retained,
        footer,
        shifts,
      });
      if (!item.short) {
        await pane.locator('.chat-scroll-to-bottom[data-visible="true"]').click({ timeout: 5000 });
        await visible(`Survey complete: ${item.code}`);
      }
      if (item.tools && path.basename(dir).startsWith("pair-1-")) {
        const viewport = page.viewportSize();
        if (viewport) {
          for (const width of [1280, 820, 400]) {
            await page.setViewportSize({ width, height: width === 400 ? 844 : 900 });
            await visible(`Survey complete: ${item.code}`);
            await page.mouse.move(0, 0);
            await page.screenshot({
              path: path.join(dir, `${item.code}-${width}.png`),
              animations: "disabled",
            });
          }
          await page.setViewportSize(viewport);
        }
      }
    }
    return results;
  };
}
