import {
  handleCommand,
  matchRoute,
  routeKey,
  safeText,
  type Inbound,
  type Reminder,
  type Route,
} from "./reminders.js";

type Bucket = { items: Reminder[]; seen: string[] };
type Store = {
  observe(key: string): Promise<{ value?: Bucket; comparison: string }>;
  compareAndApply(
    key: string,
    comparison: string,
    intent: { operation: "update"; action: "set"; value: Bucket },
  ): Promise<{ status: string }>;
};

export function createScheduler(
  routes: Route[],
  store: Store,
  send: (r: Route, text: string) => Promise<boolean>,
) {
  async function receive(event: { isGroup?: boolean; content: string }, ctx: Inbound, now: number) {
    if (
      event.isGroup !== false ||
      !ctx.messageId ||
      !/^(?:my reminders|list reminders|remind me |change reminder |cancel reminder )/i.test(
        event.content.trim(),
      )
    ) {
      return;
    }
    const route = matchRoute(routes, ctx);
    if (!route) {
      return;
    }
    const key = routeKey(route);
    const snapshot = await store.observe(key);
    const { items, seen } = snapshot.value ?? { items: [], seen: [] };
    if (seen.includes(ctx.messageId)) {
      return {
        handled: true,
        text: "This request was already processed. Send “my reminders” to check.",
      };
    }
    const result = handleCommand(event.content, route, ctx.messageId, items, now);
    if (!result) {
      return;
    }
    if (result.next) {
      const write = await store.compareAndApply(key, snapshot.comparison, {
        operation: "update",
        action: "set",
        value: { items: result.next, seen: [...seen.slice(-63), ctx.messageId] },
      });
      if (write.status !== "applied") {
        return { handled: true, text: "Your reminder list changed. Please try again." };
      }
    }
    return { handled: true, text: result.text };
  }

  async function tick(route: Route, now: number) {
    const key = routeKey(route);
    const snapshot = await store.observe(key);
    const state = snapshot.value;
    const item = state?.items.find((i) => !i.failed && i.due <= now);
    if (!state || !item || !safeText(item.text)) {
      return;
    }
    const claimed = { ...item, failed: true };
    const claim = await store.compareAndApply(key, snapshot.comparison, {
      operation: "update",
      action: "set",
      value: {
        ...state,
        items: state.items.map((i) => (i.id === item.id ? claimed : i)),
      },
    });
    if (claim.status !== "applied") {
      return;
    }
    if (!(await send(route, "Reminder: " + item.text))) {
      return;
    }
    const after = await store.observe(key);
    const latest = after.value;
    if (!latest) {
      return;
    }
    const items = latest.items.flatMap((i) => {
      if (i.id !== item.id || !i.failed || i.due !== item.due) {
        return [i];
      }
      if (!i.repeat) {
        return [];
      }
      const due = i.due + (Math.floor((now - i.due) / i.repeat) + 1) * i.repeat;
      return [{ ...i, due, failed: false }];
    });
    await store.compareAndApply(key, after.comparison, {
      operation: "update",
      action: "set",
      value: { ...latest, items },
    });
  }
  return { receive, tick };
}
export type { Bucket };
