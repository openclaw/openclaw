import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";

const gestures = new Map([
  ["direct", 0],
  ["one", 1],
  ["three", 3],
  ["five", 5],
  ["tools", 1],
  ["short", 0],
  ["reverse", 1],
]);

export function seedHistoryApproach(scenario: string) {
  if (!gestures.has(scenario)) {
    throw new Error(`Unknown approach: ${scenario}`);
  }
  const short = scenario === "short";
  const calls = scenario === "tools" ? 12 : short ? 3 : 0;
  const messages: Array<{ message: Record<string, unknown> }> = [];
  const push = (role: string, text: string, extra: Record<string, unknown> = {}) => {
    messages.push({
      message: {
        role,
        timestamp: 1_780_000_000_000 + messages.length * 1000,
        content: [{ type: "text", text }],
        ...extra,
      },
    });
  };
  const earlier = scenario === "tools" ? 1150 : 60 - 2 * calls;
  for (let i = 0; i < earlier; i++) {
    push(
      i % 2 === 0 ? "user" : "assistant",
      i % 2 === 0
        ? `What did we learn in section ${i / 2 + 1}?`
        : `Section ${(i + 1) / 2} describes the route through the valley.`,
    );
  }
  push("user", "Which route should we take to the lake?");
  for (let i = 0; i < calls; i++) {
    const id = `read-${i}`;
    push("assistant", "", {
      content: [{ type: "toolCall", id, name: "read", arguments: { path: `section-${i}.md` } }],
    });
    push("toolResult", `Trail ${i} is open.`, { toolCallId: id, toolName: "read", isError: false });
  }
  push(
    "assistant",
    short
      ? "Take the north trail."
      : Array.from(
          { length: 120 },
          (_, i) =>
            `Section ${i + 1}: Follow the north trail along the ridge until you reach the next marker.`,
        ).join("\n\n"),
  );
  return messages;
}

type ReadingPane = HTMLElement & { state?: { chatMessages: unknown[] } };
type Frame = {
  time: number;
  count: number;
  top: number;
  lines: Array<{ id: string; y: number; index: number }>;
};
type ReadingWindow = typeof window & {
  readFrame: () => Frame;
  opening: Frame[];
  wheels: { time: number; delta: number; top: number }[];
};

export async function observeHistoryApproach(page: Page, sessionKey: string, scenario: string) {
  const reads: Array<{ start: number; arrival?: number; bytes?: number; count?: number }> = [];
  await page.routeWebSocket("**/*", (socket) => {
    const server = socket.connectToServer();
    const pending = new Map<string, (typeof reads)[number]>();
    socket.onMessage((data) => {
      const frame = JSON.parse(data.toString());
      if (
        frame.method === "chat.history" &&
        frame.params?.sessionKey === sessionKey &&
        frame.params.cursor
      ) {
        const record = { start: Date.now() };
        reads.push(record);
        pending.set(frame.id, record);
      }
      server.send(data);
    });
    server.onMessage(async (data) => {
      const frame = JSON.parse(data.toString());
      const read = pending.get(frame.id);
      if (read) {
        pending.delete(frame.id);
        await sleep(115);
        read.arrival = Date.now();
        read.bytes = Buffer.byteLength(data);
        read.count = frame.payload?.messages?.length;
      }
      socket.send(data);
    });
  });
  await page.addInitScript((captureOpening) => {
    const probe = window as ReadingWindow;
    probe.wheels = [];
    document.addEventListener(
      "wheel",
      (event) => {
        const top = document.querySelector(
          ".chat-pane-cache__pane--active .chat-thread",
        )?.scrollTop;
        if (top !== undefined) {
          probe.wheels.push({ time: Date.now(), delta: event.deltaY, top });
        }
      },
      { capture: true, passive: true },
    );
    probe.readFrame = () => {
      const pane = document.querySelector<ReadingPane>(".chat-pane-cache__pane--active");
      const thread = pane?.querySelector<HTMLElement>(".chat-thread");
      const bounds = thread?.getBoundingClientRect();
      const lines = [];
      if (thread && bounds) {
        for (const line of thread.querySelectorAll<HTMLElement>(
          ".chat-bubble[data-message-id] .chat-text p",
        )) {
          const rect = line.getBoundingClientRect();
          if (
            rect.top < bounds.top + 40 ||
            rect.bottom > bounds.bottom - 160 ||
            !line.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          ) {
            continue;
          }
          const id = line.closest<HTMLElement>(".chat-bubble")!.dataset.messageId;
          const index = Number(line.closest<HTMLElement>(".chat-virtual-row")?.dataset.index);
          const paragraph = Array.prototype.indexOf.call(line.parentElement!.children, line);
          lines.push({ id: `${id}:${paragraph}`, y: rect.top, index });
          if (lines.length === 3) {
            break;
          }
        }
      }
      return {
        time: Date.now(),
        count: pane?.state?.chatMessages.length ?? 0,
        top: thread?.scrollTop ?? -1,
        lines,
      };
    };
    probe.opening = [];
    if (captureOpening) {
      const next = () => {
        probe.opening.push(probe.readFrame());
        if (probe.opening.length < 1800) {
          requestAnimationFrame(next);
        }
      };
      requestAnimationFrame(next);
    }
  }, scenario === "short");
  return async () => {
    const short = scenario === "short";
    const reverse = scenario === "reverse";
    const locator = page.locator(".chat-pane-cache__pane--active .chat-thread");
    await page.waitForFunction(() => {
      const thread = document.querySelector<HTMLElement>(
        ".chat-pane-cache__pane--active .chat-thread",
      );
      return (
        thread &&
        Math.abs(thread.scrollHeight - thread.scrollTop - thread.clientHeight) < 2 &&
        thread
          .querySelector<HTMLElement>(".chat-thread-inner")
          ?.checkVisibility({ visibilityProperty: true })
      );
    });
    await sleep(300);
    const initial = await page.evaluate(() => (window as ReadingWindow).readFrame());
    const inputs = [];
    for (let i = 0; i < gestures.get(scenario)!; i++) {
      await page.mouse.wheel(0, -230);
      await sleep(scenario === "tools" ? 520 : 230);
      inputs.push(await locator.evaluate((el) => el.scrollTop));
    }
    const sent = Date.now();
    const [capture] = await Promise.all([
      page.evaluate(
        async (control) => {
          const probe = window as ReadingWindow;
          const samples = probe.opening;
          const start = performance.now();
          let inserted: number | undefined;
          while (performance.now() - start < 5000) {
            await new Promise(requestAnimationFrame);
            const sample = probe.readFrame();
            if (!control.short) {
              samples.push(sample);
            }
            if (sample.count > 8 || control.reverse || control.short) {
              inserted ??= performance.now();
              if (performance.now() - inserted > 550) {
                break;
              }
            }
          }
          return {
            samples,
            wheels: probe.wheels,
            asset: performance
              .getEntriesByType("resource")
              .map((r) => new URL(r.name).pathname)
              .find((p) => /control-ui-boot-chat-[^-]+\.js$/.test(p)),
          };
        },
        { short, reverse },
      ),
      short ? Promise.resolve() : page.mouse.wheel(0, reverse ? 230 : -1_000_000),
    ]);
    const edge = short ? (reads[0]?.start ?? sent) : (capture.wheels.at(-1)?.time ?? sent);
    const frames = capture.samples.filter((frame) => frame.time >= edge);
    const anchor = frames.find(
      (frame) => frame.top === 0 && frame.count === 8 && frame.lines.length,
    )?.lines[0];
    const final = frames.at(-1)!;
    const positions = frames.map((frame) => frame.lines.find((line) => line.id === anchor?.id));
    const data = frames.find((frame) => frame.count > 8);
    const lastUnstable = frames.findLastIndex(
      (frame, i) =>
        frame.count <= 8 ||
        !positions[i] ||
        positions[i]!.index < 8 ||
        Math.abs(positions[i]!.y - (anchor?.y ?? 0)) > 2,
    );
    const settled = final.lines[0];
    const heldFrom =
      frames.findLastIndex((frame) => {
        const line = frame.lines.find(({ id }) => id === settled?.id);
        return frame.count <= 8 || !line || Math.abs(line.y - settled!.y) > 2;
      }) + 1;
    const stable = short ? settled && frames[heldFrom + 1] : frames[lastUnstable + 2];
    const timing = (at?: number) => (at === undefined ? null : at - edge);
    const question = await page.evaluate(() =>
      JSON.stringify(
        document.querySelector<ReadingPane>(".chat-pane-cache__pane--active")!.state!.chatMessages,
      ).includes("Which route should we take to the lake?"),
    );
    return {
      initial,
      inputs,
      edge,
      reads,
      anchor,
      final,
      question,
      asset: capture.asset,
      wheels: capture.wheels,
      firstDataMs: timing(data?.time),
      stableMs: timing(stable?.time),
      longestGapMs: Math.max(...frames.slice(1).map((frame, i) => frame.time - frames[i]!.time)),
      maxShift: anchor
        ? Math.max(...positions.flatMap((line) => (line ? [Math.abs(line.y - anchor.y)] : [])))
        : null,
      complete: short
        ? Boolean(stable && final.count > 8)
        : reverse
          ? final.count === 8
          : Boolean(anchor && stable && question),
      frames,
    };
  };
}
